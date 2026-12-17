import type { PoolClient } from 'pg';
import type { requestProtection } from './generation.js';

export const eventRetention = 3_600_000;
export const maxOutputBytes = 64 * 1024;
export const maxDeltaEvents = 4_096;

export type EventKind = 'delta' | 'terminal';
type Event = { kind: EventKind; payload: object };
export type StoredEvent = { kind: EventKind; sequence: number; payload_ciphertext: Buffer };

export function validOutput(text: string) {
  return !text.includes('\0') && !/[\uD800-\uDFFF]/u.test(text);
}

export function textEvents(text: string): Event[] {
  return (text.match(/.{1,512}/gsu) ?? []).map((part) => ({ kind: 'delta', payload: { text: part } }));
}

export async function appendEvents(client: PoolClient, id: string, events: Event[], protection: ReturnType<typeof requestProtection>) {
  const { rows: [{ previous }] } = await client.query<{ previous: number }>(`
    UPDATE prism_operations SET event_count = event_count + $2 WHERE id = $1 RETURNING event_count - $2 AS previous
  `, [id, events.length]);
  const sequences = events.map((_, index) => previous + index + 1);
  const kinds = events.map(({ kind }) => kind);
  const ciphertexts = events.map(({ kind, payload }, index) => protection.encryptEvent(id, sequences[index], kind, payload));
  await client.query(`
    INSERT INTO prism_operation_events (operation_id, sequence, kind, payload_ciphertext)
    SELECT $1, sequence, kind, ciphertext FROM unnest($2::integer[], $3::text[], $4::bytea[]) AS events(sequence, kind, ciphertext)
  `, [id, sequences, kinds, ciphertexts]);
}
