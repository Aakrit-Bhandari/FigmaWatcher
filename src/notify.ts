import { config } from './config.js';
import type { Change } from './compare.js';
import type { Watcher } from './db.js';

export async function notifyChanges(w: Watcher, snapshotId: number, changes: Change[]) {
  const link = `${config.publicUrl}/api/watchers/${w.id}/changes?snapshotId=${snapshotId}`;
  const lines = changes.slice(0, 10).map((c) => {
    const pct = c.diff_ratio != null ? ` (${(c.diff_ratio * 100).toFixed(2)}% pixels)` : '';
    return `• [${c.type}] ${c.page} / ${c.name}${pct}`;
  });
  if (changes.length > 10) lines.push(`…and ${changes.length - 10} more`);

  const onlyAdded = changes.length > 0 && changes.every((c) => c.type === 'added');
  const headline = onlyAdded
    ? `A new design has been added to "${w.file_name}"`
    : `*Figma changes in "${w.file_name}"*: ${changes.length} frame(s) changed`;
  const text = `${headline}\n` + lines.join('\n') + `\n${link}`;

  const jobs: Promise<unknown>[] = [];
  if (config.slackWebhook) {
    jobs.push(post(config.slackWebhook, { text }));
  }
  if (config.genericWebhook) {
    jobs.push(post(config.genericWebhook, { watcherId: w.id, file: w.file_name, snapshotId, link, changes }));
  }
  // One failing channel must not block the others or fail the run.
  const results = await Promise.allSettled(jobs);
  results.forEach((r) => r.status === 'rejected' && console.error('[notify] failed:', r.reason));
}

async function post(url: string, body: unknown) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Webhook ${res.status}`);
}
