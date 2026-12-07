import { createApp } from './app.js';
import { connect } from './db.js';
import { requestProtection } from './generation.js';
import { startWorker } from './worker.js';

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? '3000');

if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error('PORT must be an integer between 1 and 65535.');
}

const protection = process.env.DATABASE_URL ? requestProtection() : undefined;
const pool = protection ? connect() : undefined;
const app = createApp(pool, protection);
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
  if (!stopping && pool && protection && process.env.PRISM_INLINE_WORKER !== '0') {
    stopWorker = startWorker(pool, protection);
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
