import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

fs.mkdirSync(config.snapshotsDir, { recursive: true });

export const db = new Database(path.join(config.dataDir, 'watcher.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// SQLite's datetime('now') is UTC, which matches the UTC schedule.
db.exec(`
CREATE TABLE IF NOT EXISTS watchers (
  id TEXT PRIMARY KEY,
  file_key TEXT NOT NULL UNIQUE,
  file_name TEXT,
  url TEXT,
  scope TEXT,                 -- JSON array of node ids, null = whole file
  last_version TEXT,          -- Figma file version of the last completed snapshot
  last_modified TEXT,         -- Figma lastModified of the last completed snapshot
  last_checked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  watcher_id TEXT NOT NULL REFERENCES watchers(id) ON DELETE CASCADE,
  figma_version TEXT,
  status TEXT NOT NULL DEFAULT 'running',   -- running | complete | failed
  error TEXT,
  taken_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS snapshot_nodes (
  snapshot_id INTEGER NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  name TEXT,
  page TEXT,
  width INTEGER,
  height INTEGER,
  sha256 TEXT,                -- null when Figma failed to render this node
  path TEXT,                  -- relative to snapshotsDir
  PRIMARY KEY (snapshot_id, node_id)
);

CREATE TABLE IF NOT EXISTS changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  watcher_id TEXT NOT NULL REFERENCES watchers(id) ON DELETE CASCADE,
  from_snapshot INTEGER NOT NULL,
  to_snapshot INTEGER NOT NULL,
  node_id TEXT NOT NULL,
  name TEXT,
  page TEXT,
  type TEXT NOT NULL,         -- added | removed | modified | resized
  diff_ratio REAL,
  before_path TEXT,
  after_path TEXT,
  diff_path TEXT,
  detected_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_changes_watcher ON changes(watcher_id, to_snapshot);

CREATE TABLE IF NOT EXISTS matches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  watcher_id TEXT NOT NULL REFERENCES watchers(id) ON DELETE CASCADE,
  from_snapshot INTEGER NOT NULL,
  to_snapshot INTEGER NOT NULL,
  node_id TEXT NOT NULL,
  name TEXT,
  page TEXT,
  reason TEXT NOT NULL,          -- identical | below_threshold
  diff_ratio REAL,
  before_path TEXT,
  after_path TEXT
);
CREATE INDEX IF NOT EXISTS idx_matches_snapshot ON matches(watcher_id, to_snapshot);
`);

export interface Watcher {
  id: string;
  file_key: string;
  file_name: string | null;
  url: string | null;
  scope: string | null;
  last_version: string | null;
  last_modified: string | null;
  last_checked_at: string | null;
  created_at: string;
}

try { db.exec('ALTER TABLE watchers ADD COLUMN last_result TEXT'); } catch { /* already there */ }
try { db.exec('ALTER TABLE watchers ADD COLUMN last_modified TEXT'); } catch { /* already there */ }

// A check dies with the process. Leave it failed instead of "running" forever.
db.prepare(
  "UPDATE snapshots SET status = 'failed', error = 'Server stopped before this check finished' WHERE status = 'running'",
).run();
