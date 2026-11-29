import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pLimit from 'p-limit';
import { config } from './config.js';
import { db, type Watcher } from './db.js';
import { collectNodes, downloadImage, getFile, getImageUrls, type FigmaFile, type TrackedNode } from './figma.js';
import { compareSnapshots, safeName, type NodeRow } from './compare.js';
import { notifyChanges } from './notify.js';

const running = new Set<string>();

export type RunResult =
  | { status: 'busy' }
  | { status: 'skipped'; reason: string }
  | { status: 'baseline'; snapshotId: number; nodes: number }
  | { status: 'compared'; snapshotId: number; nodes: number; changes: number; matches: number; additionsOnly?: boolean };

export async function runWatcher(watcherId: string, opts: { force?: boolean } = {}): Promise<RunResult> {
  if (running.has(watcherId)) return { status: 'busy' };
  running.add(watcherId);
  try {
    const r = await run(watcherId, !!opts.force);
    saveResult(watcherId, r);
    return r;
  } catch (e) {
    saveResult(watcherId, { status: 'error', message: String(e).slice(0, 300) });
    throw e;
  } finally {
    running.delete(watcherId);
  }
}

async function run(watcherId: string, force: boolean): Promise<RunResult> {
  const w = db.prepare('SELECT * FROM watchers WHERE id = ?').get(watcherId) as Watcher | undefined;
  if (!w) throw new Error('Watcher not found');

  const file = await getFile(w.file_key);
  db.prepare("UPDATE watchers SET last_checked_at = datetime('now'), file_name = ? WHERE id = ?").run(file.name, w.id);

  const scope = w.scope ? (JSON.parse(w.scope) as string[]) : null;
  const nodes = collectNodes(file.document, scope);

  // A scheduled check leaves saved frames alone. It only stores frames that were not in the last snapshot.
  if (!force) {
    const prevSnap = db
      .prepare("SELECT id FROM snapshots WHERE watcher_id = ? AND status = 'complete' ORDER BY id DESC LIMIT 1")
      .get(w.id) as { id: number } | undefined;
    if (prevSnap) return captureNewDesigns(w, file, prevSnap.id, nodes);
  }

  const snapshotId = Number(
    db.prepare('INSERT INTO snapshots (watcher_id, figma_version) VALUES (?, ?)').run(w.id, file.version)
      .lastInsertRowid,
  );

  try {
    // 1. Render all frames in Figma
    const urls = await getImageUrls(w.file_key, nodes.map((n) => n.id));

    // 2. Download + hash, a few at a time
    const dirRel = path.join(w.id, String(snapshotId));
    fs.mkdirSync(path.join(config.snapshotsDir, dirRel), { recursive: true });
    const limit = pLimit(5);

    const rows: NodeRow[] = await Promise.all(
      nodes.map((n) =>
        limit(async (): Promise<NodeRow> => {
          const url = urls[n.id];
          if (!url) {
            return { node_id: n.id, name: n.name, page: n.page, width: null, height: null, sha256: null, path: null };
          }
          try {
            const buf = await downloadImage(url);
            const rel = path.join(dirRel, `${safeName(n.id)}.png`);
            fs.writeFileSync(path.join(config.snapshotsDir, rel), buf);
            return {
              node_id: n.id, name: n.name, page: n.page,
              width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), // PNG IHDR
              sha256: crypto.createHash('sha256').update(buf).digest('hex'),
              path: rel,
            };
          } catch (e) {
            console.error(`[snapshot] download failed for ${n.id}:`, e);
            return { node_id: n.id, name: n.name, page: n.page, width: null, height: null, sha256: null, path: null };
          }
        }),
      ),
    );

    const insertNode = db.prepare(
      `INSERT INTO snapshot_nodes (snapshot_id, node_id, name, page, width, height, sha256, path)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    db.transaction(() => {
      for (const r of rows) insertNode.run(snapshotId, r.node_id, r.name, r.page, r.width, r.height, r.sha256, r.path);
    })();

    // 3. Compare against the previous completed snapshot (if any)
    const prevSnap = db
      .prepare("SELECT id FROM snapshots WHERE watcher_id = ? AND status = 'complete' ORDER BY id DESC LIMIT 1")
      .get(w.id) as { id: number } | undefined;

    let result: RunResult = { status: 'baseline', snapshotId, nodes: rows.length };

    if (prevSnap) {
      const prevRows = db.prepare('SELECT * FROM snapshot_nodes WHERE snapshot_id = ?').all(prevSnap.id) as NodeRow[];
      const { changes, matches } = compareSnapshots(prevRows, rows, w.id, snapshotId);

      const insertChange = db.prepare(
        `INSERT INTO changes (watcher_id, from_snapshot, to_snapshot, node_id, name, page, type,
                              diff_ratio, before_path, after_path, diff_path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertMatch = db.prepare(
        `INSERT INTO matches (watcher_id, from_snapshot, to_snapshot, node_id, name, page, reason,
                              diff_ratio, before_path, after_path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      db.transaction(() => {
        for (const c of changes) {
          insertChange.run(w.id, prevSnap.id, snapshotId, c.node_id, c.name, c.page, c.type,
            c.diff_ratio, c.before_path, c.after_path, c.diff_path);
        }
        for (const m of matches) {
          insertMatch.run(w.id, prevSnap.id, snapshotId, m.node_id, m.name, m.page, m.reason,
            m.diff_ratio, m.before_path, m.after_path);
        }
      })();

      result = { status: 'compared', snapshotId, nodes: rows.length, changes: changes.length, matches: matches.length };
      if (changes.length) await notifyChanges({ ...w, file_name: file.name }, snapshotId, changes);
    }

    db.prepare("UPDATE snapshots SET status = 'complete' WHERE id = ?").run(snapshotId);
    db.prepare('UPDATE watchers SET last_version = ?, last_modified = ? WHERE id = ?').run(file.version, file.lastModified, w.id);
    return result;
  } catch (e) {
    db.prepare("UPDATE snapshots SET status = 'failed', error = ? WHERE id = ?").run(String(e), snapshotId);
    throw e;
  }
}

/**
 * Scheduled check. Existing frames keep the image already stored. Only a frame that
 * was not in the last snapshot is rendered and saved, and it is reported as a new design.
 */
async function captureNewDesigns(w: Watcher, file: FigmaFile, prevId: number, nodes: TrackedNode[]): Promise<RunResult> {
  const prevRows = db.prepare('SELECT * FROM snapshot_nodes WHERE snapshot_id = ?').all(prevId) as NodeRow[];
  const prevById = new Map(prevRows.map((r) => [r.node_id, r]));
  const fresh = nodes.filter((n) => !prevById.has(n.id));

  if (!fresh.length) {
    db.prepare('UPDATE watchers SET last_version = ?, last_modified = ? WHERE id = ?').run(file.version, file.lastModified, w.id);
    return { status: 'skipped', reason: 'No new designs' };
  }

  const snapshotId = Number(
    db.prepare('INSERT INTO snapshots (watcher_id, figma_version) VALUES (?, ?)').run(w.id, file.version).lastInsertRowid,
  );

  try {
    const insertNode = db.prepare(
      `INSERT INTO snapshot_nodes (snapshot_id, node_id, name, page, width, height, sha256, path)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    db.transaction(() => {
      for (const n of nodes) {
        const old = prevById.get(n.id);
        if (!old) continue;
        insertNode.run(snapshotId, n.id, n.name, n.page, old.width, old.height, old.sha256, old.path);
      }
    })();

    const urls = await getImageUrls(w.file_key, fresh.map((n) => n.id));
    const dirRel = path.join(w.id, String(snapshotId));
    fs.mkdirSync(path.join(config.snapshotsDir, dirRel), { recursive: true });
    const limit = pLimit(5);
    const rows = await Promise.all(fresh.map((n) => limit(() => saveRendered(dirRel, n, urls[n.id]))));

    const insertChange = db.prepare(
      `INSERT INTO changes (watcher_id, from_snapshot, to_snapshot, node_id, name, page, type,
                            diff_ratio, before_path, after_path, diff_path)
       VALUES (?, ?, ?, ?, ?, ?, 'added', NULL, NULL, ?, NULL)`,
    );
    db.transaction(() => {
      for (const r of rows) {
        insertNode.run(snapshotId, r.node_id, r.name, r.page, r.width, r.height, r.sha256, r.path);
        insertChange.run(w.id, prevId, snapshotId, r.node_id, r.name, r.page, r.path);
      }
    })();

    db.prepare("UPDATE snapshots SET status = 'complete' WHERE id = ?").run(snapshotId);
    db.prepare('UPDATE watchers SET last_version = ?, last_modified = ? WHERE id = ?').run(file.version, file.lastModified, w.id);

    const changes = rows.map((r) => ({
      node_id: r.node_id, name: r.name, page: r.page, type: 'added' as const,
      diff_ratio: null, before_path: null, after_path: r.path, diff_path: null,
    }));
    await notifyChanges({ ...w, file_name: file.name }, snapshotId, changes);

    return { status: 'compared', snapshotId, nodes: nodes.length, changes: fresh.length, matches: 0, additionsOnly: true };
  } catch (e) {
    db.prepare("UPDATE snapshots SET status = 'failed', error = ? WHERE id = ?").run(String(e), snapshotId);
    throw e;
  }
}

async function saveRendered(dirRel: string, n: TrackedNode, url: string | null): Promise<NodeRow> {
  if (!url) return { node_id: n.id, name: n.name, page: n.page, width: null, height: null, sha256: null, path: null };
  try {
    const buf = await downloadImage(url);
    const rel = path.join(dirRel, `${safeName(n.id)}.png`);
    fs.writeFileSync(path.join(config.snapshotsDir, rel), buf);
    return {
      node_id: n.id, name: n.name, page: n.page,
      width: buf.readUInt32BE(16), height: buf.readUInt32BE(20),
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
      path: rel,
    };
  } catch (e) {
    console.error(`[snapshot] download failed for ${n.id}:`, e);
    return { node_id: n.id, name: n.name, page: n.page, width: null, height: null, sha256: null, path: null };
  }
}

export const runningIds = () => [...running];

function saveResult(id: string, r: object) {
  db.prepare('UPDATE watchers SET last_result = ? WHERE id = ?').run(JSON.stringify({ ...r, at: new Date().toISOString() }), id);
}
