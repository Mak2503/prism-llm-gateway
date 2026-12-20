import type { Pool, PoolClient } from 'pg';
import { lockAdmission } from './admission.js';
import { transaction } from './db.js';
import type { UsageLookup } from './openrouter.js';
import { recordEvent } from './telemetry.js';

const maxLookups = 4;

export async function queueUsageReconciliation(client: PoolClient, operationId: string) {
  await client.query(`
    INSERT INTO prism_usage_reconciliation (operation_id, attempt_no)
    SELECT o.id, a.attempt_no FROM prism_operations o
    JOIN prism_usage u ON u.operation_id = o.id
    JOIN prism_provider_attempts a ON (a.operation_id, a.attempt_no) = (o.id, o.attempt_count)
    WHERE o.id = $1 AND u.estimated AND a.provider = 'openrouter' AND a.provider_request_id IS NOT NULL
    ON CONFLICT (operation_id) DO NOTHING
  `, [operationId]);
}

export async function reconcileNextUsage(pool: Pool, lookup: UsageLookup) {
  // The lookup counter fences writes after a worker loses its claim. Repeating a metadata GET is safe.
  const { rows: [claim] } = await pool.query<{
    operation_id: string; lookup_count: number; provider_request_id: string; completed_at: Date | null;
  }>(`
    WITH due AS (
      SELECT r.operation_id, a.provider_request_id
      FROM prism_usage_reconciliation r
      JOIN prism_provider_attempts a USING (operation_id, attempt_no)
      WHERE r.completed_at IS NULL AND r.lookup_after <= clock_timestamp()
      ORDER BY r.lookup_after, r.operation_id LIMIT 1 FOR UPDATE OF r SKIP LOCKED
    )
    UPDATE prism_usage_reconciliation r SET
      lookup_count = least(r.lookup_count + 1, $1),
      lookup_after = clock_timestamp() + interval '15 seconds',
      completed_at = CASE WHEN r.lookup_count >= $1 THEN clock_timestamp() END
    FROM due WHERE r.operation_id = due.operation_id
    RETURNING r.operation_id, r.lookup_count, due.provider_request_id, r.completed_at
  `, [maxLookups]);
  if (!claim) return false;
  if (claim.completed_at) return true;

  const result = await lookup(claim.provider_request_id);
  const params = [claim.operation_id, claim.lookup_count];
  if (result.status === 'confirmed') {
    await transaction(pool, async (client) => {
      await lockAdmission(client);
      const updated = await client.query(`
        UPDATE prism_usage_reconciliation SET input_tokens = $3, output_tokens = $4, completed_at = clock_timestamp()
        WHERE operation_id = $1 AND lookup_count = $2 AND completed_at IS NULL
      `, [...params, result.inputTokens, result.outputTokens]);
      if (updated.rowCount) await recordEvent(client, 'usage.reconciled', {
        operation_id: claim.operation_id, provider: 'openrouter',
        input_tokens: result.inputTokens, output_tokens: result.outputTokens, estimated: false,
      });
    });
    return true;
  }

  if (result.status === 'retry' && claim.lookup_count < maxLookups) {
    const delay = Math.max(2_000 * 4 ** (claim.lookup_count - 1), result.retryAfterMs ?? 0);
    if (delay <= 3_600_000) {
      await pool.query(`
        UPDATE prism_usage_reconciliation SET lookup_after = clock_timestamp() + $3::double precision * interval '1 millisecond'
        WHERE operation_id = $1 AND lookup_count = $2 AND completed_at IS NULL
      `, [...params, delay]);
      return true;
    }
  }

  await pool.query(`
    UPDATE prism_usage_reconciliation SET completed_at = clock_timestamp()
    WHERE operation_id = $1 AND lookup_count = $2 AND completed_at IS NULL
  `, params);
  return true;
}
