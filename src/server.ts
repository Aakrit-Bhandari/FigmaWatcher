import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { db, type Watcher } from './db.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getFile, getMe, parseFigmaUrl } from './figma.js';
import crypto from 'node:crypto';
import { getSetting, setSetting, getToken, saveToken } from './settings.js';
import { runWatcher, runningIds } from './snapshot.js';
import { applySchedule, runAllWatchers, startScheduler } from './scheduler.js';

const app = Fastify({ logger: true });

// The dashboard calls this API from another host. CORS_ORIGIN is "*" or a comma-separated list.
app.addHook('onRequest', async (req, reply) => {
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || !origin) return;
  const allowed = (process.env.CORS_ORIGIN ?? '*').split(',').map((s) => s.trim()).filter(Boolean);
  if (!allowed.includes('*') && !allowed.includes(origin)) return;
  reply.header('Access-Control-Allow-Origin', origin);
  reply.header('Vary', 'Origin');
  reply.header('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  reply.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return reply.code(204).send();
});

// Refuse to expose an unprotected dashboard (it can change the token and run checks).
const loopback = ['127.0.0.1', 'localhost', '::1'].includes(config.host);
if (!loopback && !config.dashboardPassword) {
  throw new Error('HOST is not loopback: set DASHBOARD_PASSWORD before exposing this server.');
}
if (config.dashboardPassword) {
  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/health' || req.method === 'OPTIONS') return;
    const h = req.headers.authorization ?? '';
    const given = Buffer.from(h.startsWith('Basic ') ? h.slice(6) : '', 'base64').toString().split(':').slice(1).join(':');
    const a = Buffer.from(given), b = Buffer.from(config.dashboardPassword);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return;
    return reply.header('WWW-Authenticate', 'Basic realm="Figma Watcher"').code(401).send({ error: 'Login required' });
  });
}

// Serves before/after/diff PNGs at /files/<relative path>. Only the snapshots folder is exposed.
await app.register(fastifyStatic, { root: config.snapshotsDir, prefix: '/files/' });

await app.register(fastifyStatic, {
  root: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public'),
  decorateReply: false,
});

const fileUrl = (rel: string | null) => (rel ? `${config.publicUrl}/files/${rel.split('\\').join('/')}` : null);

/** Register a Figma link. Baseline capture starts immediately in the background. */
app.post('/api/watchers', async (req, reply) => {
  const { url, nodeIds } = req.body as { url?: string; nodeIds?: string[] };
  const parsed = url ? parseFigmaUrl(url) : null;
  if (!parsed) return reply.code(400).send({ error: 'Provide a valid Figma file URL in "url"' });

  const existing = db.prepare('SELECT id FROM watchers WHERE file_key = ?').get(parsed.fileKey) as { id: string } | undefined;
  if (existing) return reply.code(409).send({ error: 'Already watching this file', id: existing.id });

  let file;
  try {
    file = await getFile(parsed.fileKey, 1); // validates token + access
  } catch (e) {
    return reply.code(400).send({ error: `Cannot access Figma file: ${String(e)}` });
  }

  const id = randomUUID();
  db.prepare('INSERT INTO watchers (id, file_key, file_name, url, scope) VALUES (?, ?, ?, ?, ?)').run(
    id, parsed.fileKey, file.name, url, nodeIds?.length ? JSON.stringify(nodeIds) : null,
  );

  runWatcher(id, { force: true }).catch((e) => app.log.error(e, 'baseline capture failed'));
  return reply.code(202).send({ id, fileName: file.name, status: 'baseline_started' });
});

app.get('/api/watchers', async () =>
  db.prepare(`
    SELECT w.*, (SELECT COUNT(*) FROM snapshots s WHERE s.watcher_id = w.id AND s.status = 'complete') AS snapshots,
           (SELECT COUNT(*) FROM changes c WHERE c.watcher_id = w.id) AS total_changes
    FROM watchers w ORDER BY created_at DESC`).all(),
);

app.delete('/api/watchers/:id', async (req, reply) => {
  const { id } = req.params as { id: string };
  const r = db.prepare('DELETE FROM watchers WHERE id = ?').run(id);
  return r.changes ? reply.code(204).send() : reply.code(404).send({ error: 'Not found' });
});

/** Manual trigger. ?force=true re-captures even if the Figma version is unchanged. */
app.post('/api/watchers/:id/run', async (req, reply) => {
  const { id } = req.params as { id: string };
  const { force } = req.query as { force?: string };
  if (!db.prepare('SELECT 1 FROM watchers WHERE id = ?').get(id)) return reply.code(404).send({ error: 'Not found' });
  return runWatcher(id, { force: force === 'true' });
});

app.post('/api/run-all', async (_req, reply) => {
  void runAllWatchers(true);
  return reply.code(202).send({ status: 'started' });
});

app.get('/api/watchers/:id/snapshots', async (req) => {
  const { id } = req.params as { id: string };
  return db.prepare(`
    SELECT s.*, (SELECT COUNT(*) FROM changes c WHERE c.to_snapshot = s.id) AS change_count
    FROM snapshots s WHERE watcher_id = ? ORDER BY id DESC LIMIT 100`).all(id);
});

/** Frames the comparer treated as the same image, so they were not flagged. */
function identicalMatches(watcherId: string, snapshotId: number) {
  return db.prepare(`
    SELECT n.node_id, n.name, n.page, 'identical' AS reason, 0 AS diff_ratio,
           p.path AS before_path, n.path AS after_path
    FROM snapshot_nodes n
    JOIN snapshot_nodes p ON p.node_id = n.node_id AND p.sha256 = n.sha256 AND p.sha256 IS NOT NULL
    WHERE n.snapshot_id = ?
      AND n.sha256 IS NOT NULL
      AND p.snapshot_id = (
        SELECT MAX(id) FROM snapshots
        WHERE watcher_id = ? AND status = 'complete' AND id < ?
      )
      AND NOT EXISTS (
        SELECT 1 FROM changes c WHERE c.to_snapshot = n.snapshot_id AND c.node_id = n.node_id
      )
    ORDER BY n.page, n.name
  `).all(snapshotId, watcherId, snapshotId);
}

app.get('/api/watchers/:id/matches', async (req) => {
  const { id } = req.params as { id: string };
  const { snapshotId } = req.query as { snapshotId?: string };
  if (!snapshotId) return [];
  const sid = Number(snapshotId);
  const stored = db.prepare(
    'SELECT * FROM matches WHERE watcher_id = ? AND to_snapshot = ? ORDER BY page, name',
  ).all(id, sid) as { node_id: string; name: string | null; page: string | null; reason: string; diff_ratio: number | null; before_path: string | null; after_path: string | null }[];
  const rows = stored.length ? stored : identicalMatches(id, sid) as typeof stored;
  return rows.map((m) => ({
    node_id: m.node_id,
    name: m.name,
    page: m.page,
    reason: m.reason,
    diff_ratio: m.diff_ratio,
    before_url: fileUrl(m.before_path),
    after_url: fileUrl(m.after_path),
  }));
});

/** The dashboard feed: flagged frames with before / after / diff image URLs. */
app.get('/api/watchers/:id/changes', async (req) => {
  const { id } = req.params as { id: string };
  const { snapshotId, limit } = req.query as { snapshotId?: string; limit?: string };
  const rows = snapshotId
    ? db.prepare('SELECT * FROM changes WHERE watcher_id = ? AND to_snapshot = ? ORDER BY diff_ratio DESC').all(id, Number(snapshotId))
    : db.prepare('SELECT * FROM changes WHERE watcher_id = ? ORDER BY id DESC LIMIT ?').all(id, Math.min(Number(limit ?? 100), 500));

  return (rows as any[]).map((c) => ({
    ...c,
    before_url: fileUrl(c.before_path),
    after_url: fileUrl(c.after_path),
    diff_url: fileUrl(c.diff_path),
  }));
});

app.get('/api/settings', async () => {
  const t = getToken();
  return {
    hasToken: !!t, tokenHint: t ? '…' + t.slice(-4) : null, user: getSetting('figma_user') || null,
    dailyUtc: getSetting('daily_utc') || null, runAt: getSetting('run_at') || null,
    running: runningIds(), now: new Date().toISOString(),
  };
});

app.put('/api/settings/token', async (req, reply) => {
  const token = ((req.body as { token?: string })?.token ?? '').trim();
  if (!token) return reply.code(400).send({ error: 'Paste your Figma access token' });
  try {
    const me = await getMe(token);
    saveToken(token);
    setSetting('figma_user', me.handle || me.email || 'Figma user');
    return { ok: true, user: me.handle || me.email };
  } catch (e) {
    return reply.code(401).send({ error: String((e as Error).message) });
  }
});

app.delete('/api/settings/token', async (_req, reply) => {
  setSetting('figma_token', null); setSetting('figma_user', null);
  return reply.code(204).send();
});

/** { dailyUtc: "HH:MM" | null, runAt: ISO | null } - send only the field you want to change. */
app.put('/api/settings/schedule', async (req, reply) => {
  const b = req.body as { dailyUtc?: string | null; runAt?: string | null };
  if (b.dailyUtc !== undefined) {
    if (b.dailyUtc !== null && !/^([01]\d|2[0-3]):[0-5]\d$/.test(b.dailyUtc)) return reply.code(400).send({ error: 'Use HH:MM (UTC)' });
    setSetting('daily_utc', b.dailyUtc ?? '');
    applySchedule();
  }
  if (b.runAt !== undefined) {
    if (b.runAt !== null && !(Date.parse(b.runAt) > Date.now())) return reply.code(400).send({ error: 'Pick a time in the future' });
    setSetting('run_at', b.runAt ? new Date(b.runAt).toISOString() : null);
  }
  return { ok: true };
});

/** Run history across all files: what was checked, when, and how many frames changed. */
app.get('/api/activity', async () =>
  db.prepare(`
    SELECT s.id, s.watcher_id, w.file_name, s.status, s.error, s.taken_at,
      (SELECT COUNT(*) FROM changes c WHERE c.to_snapshot = s.id) AS change_count,
      (SELECT COUNT(*) FROM changes c WHERE c.to_snapshot = s.id AND c.type = 'added') AS added_count,
      (SELECT COUNT(*) FROM snapshot_nodes n WHERE n.snapshot_id = s.id) AS frames,
      CASE
        WHEN EXISTS (SELECT 1 FROM matches m WHERE m.to_snapshot = s.id)
        THEN (SELECT COUNT(*) FROM matches m WHERE m.to_snapshot = s.id)
        ELSE (
          SELECT COUNT(*) FROM snapshot_nodes n
          JOIN snapshot_nodes p ON p.node_id = n.node_id AND p.sha256 = n.sha256 AND p.sha256 IS NOT NULL
          WHERE n.snapshot_id = s.id AND n.sha256 IS NOT NULL
            AND p.snapshot_id = (
              SELECT MAX(id) FROM snapshots
              WHERE watcher_id = s.watcher_id AND status = 'complete' AND id < s.id
            )
            AND NOT EXISTS (SELECT 1 FROM changes c WHERE c.to_snapshot = s.id AND c.node_id = n.node_id)
        )
      END AS match_count,
      s.id = (SELECT MIN(id) FROM snapshots WHERE watcher_id = s.watcher_id) AS is_baseline
    FROM snapshots s JOIN watchers w ON w.id = s.watcher_id ORDER BY s.id DESC LIMIT 50`).all(),
);

/** Everything that went wrong: failed runs, plus frames Figma could not render in each file's latest good snapshot. */
app.get('/api/failures', async () => ({
  runs: db.prepare(`
    SELECT s.id, s.watcher_id, w.file_name, s.error, s.taken_at FROM snapshots s
    JOIN watchers w ON w.id = s.watcher_id WHERE s.status = 'failed' ORDER BY s.id DESC LIMIT 50`).all(),
  frames: db.prepare(`
    SELECT s.watcher_id, w.file_name, n.node_id, n.name, n.page, s.taken_at FROM snapshot_nodes n
    JOIN snapshots s ON s.id = n.snapshot_id JOIN watchers w ON w.id = s.watcher_id
    WHERE n.sha256 IS NULL AND s.id = (SELECT MAX(id) FROM snapshots WHERE watcher_id = s.watcher_id AND status = 'complete')
    ORDER BY w.file_name, n.page, n.name LIMIT 300`).all(),
}));

app.get('/health', async () => ({ ok: true }));

// Vercel invokes the exported app. listen() never returns there, so requests hang.
export default app;

if (!process.env.VERCEL) {
  startScheduler();
  await app.listen({ port: config.port, host: config.host });
}
