import { createApp } from './app.js';
import { connect } from './db.js';
import { dashboardSettings } from './dashboard.js';
import { requestProtection } from './generation.js';
import { configuredOpenRouter } from './openrouter.js';
import { startWorker } from './worker.js';

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? '3000');

if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error('PORT must be an integer between 1 and 65535.');
}

const protection = process.env.DATABASE_URL ? requestProtection() : undefined;
const pool = protection ? connect() : undefined;
const live = process.env.PRISM_OPENROUTER_ENABLED === '1';
const inlineWorker = process.env.PRISM_INLINE_WORKER !== '0';
const openRouter = pool && live && inlineWorker ? configuredOpenRouter() : undefined;
if (pool && live && inlineWorker && !openRouter) throw new Error('Set OPENROUTER_API_KEY_FILE for the inline worker.');
const app = createApp(pool, protection, live, dashboardSettings());
let stopWorker: ReturnType<typeof startWorker> | undefined;
let stopping = false;

const server = app.listen(port, host, (error) => {
  if (error) {
    console.error('Failed to start Prism:', error.message);
    process.exitCode = 1;
    void pool?.end();
    return;
  }

  console.log(`Prism is listening on ${host}:${port}`);
  if (!stopping && pool && protection && inlineWorker) {
    stopWorker = startWorker(pool, protection, openRouter);
  }
});

function shutdown() {
  if (stopping) return;
  stopping = true;
  const workerStopped = stopWorker?.() ?? Promise.resolve();
  server.close(() => { void workerStopped.then(() => pool?.end()); });
}

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
