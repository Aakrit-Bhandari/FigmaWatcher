import cron, { type ScheduledTask } from 'node-cron';
import { db } from './db.js';
import { getSetting, setSetting } from './settings.js';
import { runWatcher } from './snapshot.js';

export async function runAllWatchers(force = false) {
  const ids = db.prepare('SELECT id FROM watchers').all() as { id: string }[];
  for (const { id } of ids) {
    try { console.log(`[run] ${id}:`, await runWatcher(id, { force })); }
    catch (e) { console.error(`[run] ${id} failed:`, e); }
  }
}

let daily: ScheduledTask | null = null;

/** Re-reads settings: daily "HH:MM" in UTC ('' = off). Call after every schedule change. */
export function applySchedule() {
  daily?.stop();
  daily = null;
  const t = getSetting('daily_utc');
  if (!t || !/^\d{2}:\d{2}$/.test(t)) return;
  const [h, m] = t.split(':').map(Number);
  daily = cron.schedule(`${m} ${h} * * *`, () => void runAllWatchers(), { timezone: 'UTC' });
  console.log(`[cron] daily at ${t} UTC`);
}

export function startScheduler() {
  if (getSetting('daily_utc') === undefined) setSetting('daily_utc', '02:00');
  applySchedule();
  // one-off "run later": checked every 30s, survives restarts
  setInterval(() => {
    const at = getSetting('run_at');
    if (at && Date.parse(at) <= Date.now()) { setSetting('run_at', null); void runAllWatchers(); }
  }, 30_000);
}
