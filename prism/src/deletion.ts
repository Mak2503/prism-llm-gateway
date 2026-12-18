import { randomUUID } from 'node:crypto';
import { link, open, readFile, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { PoolClient } from 'pg';
import { lockAdmission } from './admission.js';
import { uuid } from './auth.js';

type Entry = {
  operation_id: string;
  tenant_id: string;
  principal_id: string;
  deleted_at: string;
  idempotency_key_hash: string | null;
};

async function readJson(path: string) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function publish(directory: string, name: string, value: object) {
  const path = join(directory, name);
  const temporary = join(directory, `.pending-${randomUUID()}`);
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(`${JSON.stringify(value)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await link(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const parent = await open(directory, 'r');
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } finally {
    await unlink(temporary);
  }
  return readJson(path);
}

function entry(value: unknown, id: string): Entry {
  const record = value as Partial<Entry> | null;
  if (record?.operation_id !== id || !uuid.test(record.tenant_id ?? '') || !uuid.test(record.principal_id ?? '') ||
      typeof record.deleted_at !== 'string' || !Number.isFinite(Date.parse(record.deleted_at)) ||
      !(record.idempotency_key_hash === null || /^[a-f0-9]{64}$/.test(record.idempotency_key_hash ?? ''))) {
    throw new Error('Invalid Prism deletion journal record.');
  }
  return record as Entry;
}

async function openJournal(client: PoolClient, allowInitialize: boolean) {
  await lockAdmission(client);
  const directory = process.env.PRISM_DELETION_JOURNAL_DIR;
  const { rows: [binding] } = await client.query<{ journal_id: string }>('SELECT journal_id FROM prism_deletion_journal');
  if (!directory) {
    if (binding || !allowInitialize) throw new Error('Set PRISM_DELETION_JOURNAL_DIR to the existing journal.');
    return;
  }
  let manifest = await readJson(join(directory, 'journal.json'));
  if (manifest === undefined && allowInitialize && !binding) {
    const files = await readdir(directory);
    if (files.some((file) => file.endsWith('.json') && file !== 'journal.json')) {
      throw new Error('Prism deletion journal manifest is missing.');
    }
    manifest = await publish(directory, 'journal.json', { id: randomUUID() });
  }
  if (typeof manifest?.id !== 'string' || !uuid.test(manifest.id) || (binding && binding.journal_id !== manifest.id)) {
    throw new Error('The existing Prism deletion journal is missing or does not match this database.');
  }
  if (!binding) await client.query('INSERT INTO prism_deletion_journal (journal_id) VALUES ($1)', [manifest.id]);
  return directory;
}

async function applyDeletion(client: PoolClient, record: Entry) {
  const { operation_id, tenant_id, principal_id, deleted_at, idempotency_key_hash } = record;
  const { rows: [operation] } = await client.query(`
    SELECT tenant_id, principal_id FROM prism_operations WHERE id = $1 FOR UPDATE
  `, [operation_id]);
  if (operation && (operation.tenant_id !== tenant_id || operation.principal_id !== principal_id)) {
    throw new Error('Prism deletion journal owner does not match the restored operation.');
  }
  const inserted = await client.query(`
    INSERT INTO prism_deleted_operations (operation_id, tenant_id, principal_id, deleted_at, idempotency_key_hash)
    VALUES ($1, $2, $3, $4, $5) ON CONFLICT (operation_id) DO NOTHING
  `, [operation_id, tenant_id, principal_id, deleted_at, idempotency_key_hash ? Buffer.from(idempotency_key_hash, 'hex') : null]);
  if (!inserted.rowCount) return false;

  await client.query(`
    INSERT INTO prism_usage (operation_id, input_tokens, output_tokens, estimated)
    SELECT id, CASE WHEN provider_started_at IS NULL THEN 0 ELSE input_tokens END,
      CASE WHEN provider_started_at IS NULL THEN 0 ELSE reserved_tokens - input_tokens END, provider_started_at IS NOT NULL
    FROM prism_operations WHERE id = $1 ON CONFLICT (operation_id) DO NOTHING
  `, [operation_id]);
  await client.query(`
    UPDATE prism_operations SET deleted_at = $2, event_count = 0,
      status = CASE WHEN terminal_at IS NULL THEN 'canceled' ELSE status END,
      terminal_at = coalesce(terminal_at, greatest(accepted_at, $2)),
      next_attempt_at = NULL, routing_lease_id = NULL, routing_lease_until = NULL
    WHERE id = $1
  `, [operation_id, deleted_at]);
  await client.query(`
    UPDATE prism_provider_attempts SET outcome = 'deleted_while_in_flight', finished_at = clock_timestamp()
    WHERE operation_id = $1 AND finished_at IS NULL
  `, [operation_id]);
  await client.query('DELETE FROM prism_outbox WHERE operation_id = $1', [operation_id]);
  await client.query('DELETE FROM prism_results WHERE operation_id = $1', [operation_id]);
  await client.query('DELETE FROM prism_operation_events WHERE operation_id = $1', [operation_id]);
  await client.query('DELETE FROM prism_idempotency_claims WHERE operation_id = $1', [operation_id]);
  await client.query('DELETE FROM prism_routing_cache WHERE (tenant_id, principal_id) = ($1, $2)', [tenant_id, principal_id]);
  return true;
}

export async function replayDeletions(client: PoolClient, restoring = false) {
  const directory = await openJournal(client, !restoring);
  if (!directory) return 0;
  const files = (await readdir(directory)).filter((file) => file.endsWith('.json') && file !== 'journal.json').sort();
  const known = new Set(files);
  const { rows: applied } = await client.query<{ operation_id: string }>('SELECT operation_id FROM prism_deleted_operations');
  if (applied.some(({ operation_id }) => !known.has(`${operation_id}.json`))) {
    throw new Error('The Prism deletion journal is missing previously applied records.');
  }
  let count = 0;
  for (const file of files) {
    const id = file.slice(0, -5);
    if (!uuid.test(id)) throw new Error('Invalid Prism deletion journal filename.');
    if (await applyDeletion(client, entry(await readJson(join(directory, file)), id))) count++;
  }
  return count;
}

export async function deleteOperation(client: PoolClient, id: string) {
  const directory = await openJournal(client, false);
  if (!directory) throw new Error('Set PRISM_DELETION_JOURNAL_DIR to the existing journal.');
  const { rows: [operation] } = await client.query<{
    operation_id: string; tenant_id: string; principal_id: string; idempotency_key_hash: string | null;
  }>(`
    SELECT id AS operation_id, tenant_id, principal_id, encode(idempotency_key_hash, 'hex') AS idempotency_key_hash
    FROM prism_operations WHERE id = $1 FOR UPDATE
  `, [id]);
  if (!operation) throw new Error('Operation not found.');
  const record = entry(await publish(directory, `${operation.operation_id}.json`, {
    ...operation, deleted_at: new Date().toISOString(),
  }), operation.operation_id);
  await applyDeletion(client, record);
  return { operation_id: record.operation_id, deleted_at: record.deleted_at };
}
