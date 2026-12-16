import { connect } from './db.js';
import { requestProtection } from './generation.js';
import { configuredOpenRouterAdapter } from './openrouter.js';
import { startWorker } from './worker.js';

const protection = requestProtection();
const openRouter = configuredOpenRouterAdapter();
const pool = connect();
const stopWorker = startWorker(pool, protection, openRouter);
let stopping = false;

async function shutdown() {
  if (stopping) return;
  stopping = true;
  await stopWorker();
  await pool.end();
}

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
console.log('Prism worker started');
