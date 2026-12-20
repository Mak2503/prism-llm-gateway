import { connect } from '../src/db.js';
import { requestProtection } from '../src/generation.js';
import { modelModerator } from '../src/moderation.js';
import { openRouterAdapter, openRouterEmbedder, openRouterStreamAdapter, openRouterUsageLookup } from '../src/openrouter.js';
import { startWorker } from '../src/worker.js';

const origin = process.env.PRISM_TEST_PROVIDER_ORIGIN;
if (!origin) throw new Error('Set PRISM_TEST_PROVIDER_ORIGIN to the local test provider.');
const fixtureFetch: typeof fetch = (resource, options) => {
  const { pathname, search } = new URL(String(resource));
  return fetch(new URL(pathname + search, origin), options);
};
const pool = connect();
const generate = openRouterAdapter('test-key', fixtureFetch);
const stop = startWorker(pool, requestProtection(), {
  generate,
  moderate: modelModerator(generate),
  stream: openRouterStreamAdapter('test-key', fixtureFetch),
  embed: openRouterEmbedder('test-key', fixtureFetch),
  lookupUsage: openRouterUsageLookup('test-key', fixtureFetch),
});

process.once('SIGTERM', async () => {
  await stop();
  await pool.end();
  process.disconnect?.();
});
process.send?.('started');
