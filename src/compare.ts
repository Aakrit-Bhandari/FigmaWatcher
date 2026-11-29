import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
import { config } from './config.js';

export interface NodeRow {
  node_id: string;
  name: string | null;
  page: string | null;
  width: number | null;
  height: number | null;
  sha256: string | null;
  path: string | null;
}

export type ChangeType = 'added' | 'removed' | 'modified' | 'resized';

export interface Change {
  node_id: string;
  name: string | null;
  page: string | null;
  type: ChangeType;
  diff_ratio: number | null;
  before_path: string | null;
  after_path: string | null;
  diff_path: string | null;
}

/** A frame the comparer decided was the same as last time, so it was not flagged. */
export interface Match {
  node_id: string;
  name: string | null;
  page: string | null;
  reason: 'identical' | 'below_threshold';
  diff_ratio: number | null;
  before_path: string | null;
  after_path: string | null;
}

export interface CompareResult {
  changes: Change[];
  matches: Match[];
}

export const safeName = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, '_');

/** Pad (transparent) to a common canvas so pixelmatch can compare frames of different sizes. */
function pad(img: PNG, w: number, h: number): Buffer {
  if (img.width === w && img.height === h) return img.data;
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < img.height; y++) {
    img.data.copy(out, y * w * 4, y * img.width * 4, (y + 1) * img.width * 4);
  }
  return out;
}

export function compareSnapshots(
  prev: NodeRow[],
  next: NodeRow[],
  watcherId: string,
  toSnapshotId: number,
): CompareResult {
  const prevMap = new Map(prev.map((n) => [n.node_id, n]));
  const nextMap = new Map(next.map((n) => [n.node_id, n]));
  const changes: Change[] = [];
  const matches: Match[] = [];

  for (const cur of next) {
    const old = prevMap.get(cur.node_id);

    if (!old) {
      changes.push({
        node_id: cur.node_id, name: cur.name, page: cur.page, type: 'added',
        diff_ratio: null, before_path: null, after_path: cur.path, diff_path: null,
      });
      continue;
    }

    // Render failed on either side -> can't judge, skip (don't report false changes)
    if (!old.sha256 || !cur.sha256 || !old.path || !cur.path) continue;

    // Byte-identical PNG. Still return it: an image edit that the render did not
    // pick up looks exactly like this, and it would otherwise vanish from the feed.
    if (old.sha256 === cur.sha256) {
      matches.push({
        node_id: cur.node_id, name: cur.name, page: cur.page, reason: 'identical',
        diff_ratio: 0, before_path: old.path, after_path: cur.path,
      });
      continue;
    }

    const a = PNG.sync.read(fs.readFileSync(path.join(config.snapshotsDir, old.path)));
    const b = PNG.sync.read(fs.readFileSync(path.join(config.snapshotsDir, cur.path)));
    const W = Math.max(a.width, b.width);
    const H = Math.max(a.height, b.height);
    const sizeChanged = a.width !== b.width || a.height !== b.height;

    const diff = new PNG({ width: W, height: H });
    const changedPixels = pixelmatch(pad(a, W, H), pad(b, W, H), diff.data, W, H, {
      threshold: config.pixelThreshold,
      includeAA: false, // ignore anti-aliasing noise
    });
    const ratio = changedPixels / (W * H);

    // Below the noise floor and same size -> not flagged, but still returned.
    if (!sizeChanged && ratio < config.minChangeRatio) {
      matches.push({
        node_id: cur.node_id, name: cur.name, page: cur.page, reason: 'below_threshold',
        diff_ratio: ratio, before_path: old.path, after_path: cur.path,
      });
      continue;
    }

    const diffRel = path.join(watcherId, String(toSnapshotId), 'diff', `${safeName(cur.node_id)}.png`);
    const diffAbs = path.join(config.snapshotsDir, diffRel);
    fs.mkdirSync(path.dirname(diffAbs), { recursive: true });
    fs.writeFileSync(diffAbs, PNG.sync.write(diff));

    changes.push({
      node_id: cur.node_id, name: cur.name, page: cur.page,
      type: sizeChanged ? 'resized' : 'modified',
      diff_ratio: ratio, before_path: old.path, after_path: cur.path, diff_path: diffRel,
    });
  }

  for (const old of prev) {
    if (!nextMap.has(old.node_id)) {
      changes.push({
        node_id: old.node_id, name: old.name, page: old.page, type: 'removed',
        diff_ratio: null, before_path: old.path, after_path: null, diff_path: null,
      });
    }
  }
  return { changes, matches };
}
