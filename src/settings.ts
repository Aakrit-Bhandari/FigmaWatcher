import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db } from './db.js';
import { config } from './config.js';

db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)');

export const getSetting = (k: string) =>
  (db.prepare('SELECT value FROM settings WHERE key = ?').get(k) as { value: string } | undefined)?.value;

export function setSetting(k: string, v: string | null) {
  if (v === null) db.prepare('DELETE FROM settings WHERE key = ?').run(k);
  else db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);
}

/** AES-256-GCM key: SECRET_KEY env if set, otherwise a random key file (mode 600) next to the DB. */
function key(): Buffer {
  if (process.env.SECRET_KEY) return crypto.scryptSync(process.env.SECRET_KEY, 'figma-watcher', 32);
  const f = path.join(config.dataDir, '.secret');
  if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  return Buffer.from(fs.readFileSync(f, 'utf8').trim(), 'hex');
}

function seal(text: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return 'v1:' + Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}

function unseal(v: string): string {
  if (!v.startsWith('v1:')) return v; // legacy plaintext value
  const b = Buffer.from(v.slice(3), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

export const saveToken = (t: string) => setSetting('figma_token', seal(t));

/** Token saved from the UI (encrypted at rest) wins; .env is the fallback. Never sent to the browser. */
export function getToken(): string {
  const v = getSetting('figma_token');
  if (v) { try { return unseal(v); } catch { return ''; } }
  return config.figmaToken;
}
