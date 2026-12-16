import type { PoolClient } from 'pg';

export const eventRetention = 3_600_000;
export const maxOutputBytes = 64 * 1024;
export const maxDeltaEvents = 4_096;

type Event = { kind: 'delta' | 'terminal'; payload: object };
export type StoredEvent = Event & { sequence: number };

export function validOutput(text: string) {
  return !text.includes('\0') && !/[\uD800-\uDFFF]/u.test(text);
}

export function textEvents(text: string): Event[] {
  return (text.match(/.{1,512}/gsu) ?? []).map((part) => ({ kind: 'delta', payload: { text: part } }));
}

export async function appendEvents(client: PoolClient, id: string, events: Event[]) {
  await client.query(`
    WITH updated AS (
      UPDATE prism_operations SET event_count = event_count + $3 WHERE id = $1 RETURNING event_count - $3 AS previous
    )
    INSERT INTO prism_operation_events (operation_id, sequence, kind, payload)
    SELECT $1, previous + position, item->>'kind', item->'payload' FROM updated,
      jsonb_array_elements($2::jsonb) WITH ORDINALITY AS elements(item, position)
  `, [id, JSON.stringify(events), events.length]);
}
