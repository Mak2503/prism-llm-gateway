import type { PoolClient } from 'pg';
import type { EventKind } from './events.js';
import { requestProtection } from './generation.js';

export async function migrateOutputEncryption(client: PoolClient) {
  let protection: ReturnType<typeof requestProtection> | undefined;
  for (;;) {
    const { rows } = await client.query<{ operation_id: string; content: string }>(`
      SELECT operation_id, content FROM prism_results WHERE content_ciphertext IS NULL ORDER BY operation_id LIMIT 128
    `);
    if (!rows.length) break;
    const { encryptResult } = protection ??= requestProtection();
    await client.query(`
      UPDATE prism_results r SET content_ciphertext = batch.ciphertext
      FROM unnest($1::uuid[], $2::bytea[]) AS batch(operation_id, ciphertext)
      WHERE r.operation_id = batch.operation_id
    `, [rows.map(({ operation_id }) => operation_id), rows.map(({ operation_id, content }) => encryptResult(operation_id, content))]);
  }

  for (;;) {
    const { rows } = await client.query<{ operation_id: string; sequence: number; kind: EventKind; payload: object }>(`
      SELECT operation_id, sequence, kind, payload FROM prism_operation_events
      WHERE payload_ciphertext IS NULL ORDER BY operation_id, sequence LIMIT 128
    `);
    if (!rows.length) break;
    const { encryptEvent } = protection ??= requestProtection();
    await client.query(`
      UPDATE prism_operation_events e SET payload_ciphertext = batch.ciphertext
      FROM unnest($1::uuid[], $2::integer[], $3::bytea[]) AS batch(operation_id, sequence, ciphertext)
      WHERE (e.operation_id, e.sequence) = (batch.operation_id, batch.sequence)
    `, [rows.map(({ operation_id }) => operation_id), rows.map(({ sequence }) => sequence),
      rows.map(({ operation_id, sequence, kind, payload }) => encryptEvent(operation_id, sequence, kind, payload))]);
  }

  // A table rewrite removes the old column contents from the current relations.
  await client.query(`
    ALTER TABLE prism_results ALTER COLUMN content_ciphertext SET NOT NULL, DROP COLUMN content;
    ALTER TABLE prism_operation_events ALTER COLUMN payload_ciphertext SET NOT NULL, DROP COLUMN payload;
    CLUSTER prism_results USING prism_results_pkey;
    CLUSTER prism_operation_events USING prism_operation_events_pkey;
    ALTER TABLE prism_results SET WITHOUT CLUSTER;
    ALTER TABLE prism_operation_events SET WITHOUT CLUSTER;
  `);
}
