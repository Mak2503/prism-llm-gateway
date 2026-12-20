import type { Pool } from 'pg';
import type { requestProtection } from './generation.js';
import type { configuredOpenRouter } from './openrouter.js';
import { expireRetainedData, processNext } from './operations.js';
import { reconcileNextUsage } from './reconciliation.js';
import { logEvent, safeCode } from './telemetry.js';

const pollInterval = 250;
const maxRetryDelay = 30_000;

export function startWorker(pool: Pool, protection: ReturnType<typeof requestProtection>, openRouter?: ReturnType<typeof configuredOpenRouter>) {
  let timer: NodeJS.Timeout | undefined;
  let activeWork: Promise<void>;
  let nextCleanup = 0;
  let nextReconciliation = 0;
  let delay = pollInterval;
  let stopping = false;

  function tick() {
    if (stopping) return;
    activeWork = (async () => {
      let stage = 'retention cleanup';
      try {
        if (Date.now() >= nextCleanup) {
          await expireRetainedData(pool);
          nextCleanup = Date.now() + 60_000;
        }
        stage = 'generation processing';
        await processNext(pool, protection, openRouter?.generate, openRouter?.embed, openRouter?.stream, openRouter?.moderate);
        if (openRouter && !stopping && Date.now() >= nextReconciliation) {
          stage = 'provider usage reconciliation';
          await reconcileNextUsage(pool, openRouter.lookupUsage);
          nextReconciliation = Date.now() + 1_000;
        }
        delay = pollInterval;
      } catch (error) {
        delay = delay === pollInterval ? 1_000 : Math.min(delay * 2, maxRetryDelay);
        logEvent('gateway.worker_failed', { stage, code: safeCode(error), delay_ms: delay, failure_source: 'gateway' }, 'error');
      } finally {
        if (!stopping) timer = setTimeout(tick, delay);
      }
    })();
  }

  tick();
  return async function stopWorker() {
    stopping = true;
    clearTimeout(timer);
    await activeWork;
  };
}
