import 'dotenv/config';
import path from 'node:path';

// Vercel’s filesystem is read-only except /tmp. SQLite and snapshots go there.
const dataDir = path.resolve(
  process.env.DATA_DIR ?? (process.env.VERCEL ? '/tmp/data' : './data'),
);

export const config = {
  figmaToken: process.env.FIGMA_TOKEN ?? '',
  port: Number(process.env.PORT ?? 3000),
  host: process.env.HOST ?? '127.0.0.1', // loopback only unless you opt in
  dashboardPassword: process.env.DASHBOARD_PASSWORD ?? '',
  dataDir,
  snapshotsDir: path.join(dataDir, 'snapshots'), // only this folder is served over HTTP
  cronUtc: process.env.CRON_UTC ?? '0 2 * * *',
  scale: Number(process.env.EXPORT_SCALE ?? 1),
  pixelThreshold: Number(process.env.PIXEL_THRESHOLD ?? 0.1),
  minChangeRatio: Number(process.env.MIN_CHANGE_RATIO ?? 0.00005),
  slackWebhook: process.env.SLACK_WEBHOOK_URL || '',
  genericWebhook: process.env.GENERIC_WEBHOOK_URL || '',
  publicUrl: (process.env.PUBLIC_URL ?? 'http://localhost:3000').replace(/\/$/, ''),
};

