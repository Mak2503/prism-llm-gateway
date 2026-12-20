import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/app.js';
import { connect } from '../src/db.js';
import { requestProtection } from '../src/generation.js';
import { processNext } from '../src/operations.js';

test('an older PostgreSQL backup cannot restore deleted jobs or allow their keys to create new work', async (t) => {
  const testDatabase = process.env.PRISM_TEST_DATABASE_URL;
  assert.ok(testDatabase);
  const schema = `prism_delete_test_${randomBytes(8).toString('hex')}`;
  const journal = await mkdtemp(join(tmpdir(), 'prism-deletion-journal-'));
  const backupDir = await mkdtemp(join(tmpdir(), 'prism-deletion-backup-'));
  const backup = join(backupDir, 'before-delete.dump');
  const dbPasswordFile = process.env.DATABASE_PASSWORD_FILE;
  const admin = connect({ url: testDatabase, passwordFile: dbPasswordFile });
  const adminUrl = new URL(testDatabase);
  adminUrl.searchParams.set('options', `-csearch_path=${schema}`);
  const schemaAdmin = connect({ url: adminUrl.href, passwordFile: dbPasswordFile });
  const runtimeDatabase = process.env.PRISM_TEST_APP_DATABASE_URL;
  const appUrl = new URL(runtimeDatabase ?? testDatabase);
  appUrl.searchParams.set('options', `-csearch_path=${schema}`);
  const app = connect({ url: appUrl.href, passwordFile: runtimeDatabase ? process.env.PRISM_TEST_APP_DATABASE_PASSWORD_FILE : dbPasswordFile });
  const dataKey = randomBytes(32).toString('hex');
  const cliEnv = { ...process.env, DATABASE_URL: adminUrl.href, PRISM_DATA_KEY: dataKey, PRISM_DELETION_JOURNAL_DIR: journal };
  delete cliEnv.PRISM_DATA_KEY_FILE;
  delete process.env.PRISM_DATA_KEY_FILE;
  process.env.PRISM_DATA_KEY = dataKey;
  const protection = requestProtection();
  let server: ReturnType<ReturnType<typeof createApp>['listen']> | undefined;
  let base = '';
  async function stop() {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
  t.after(async () => {
    await stop();
    await Promise.all([app.end(), schemaAdmin.end()]);
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin.end();
      await Promise.all([rm(journal, { recursive: true, force: true }), rm(backupDir, { recursive: true, force: true })]);
    }
  });
  async function start() {
    server = createApp(app, protection, false, { localKeys: true }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    base = `http://127.0.0.1:${address.port}`;
  }

  const ctl = (...args: string[]) => JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', 'src/ctl.ts', ...args], {
    env: cliEnv, encoding: 'utf8',
  }));
  const pgUrl = new URL(testDatabase);
  const pgPassword = dbPasswordFile ? (await readFile(dbPasswordFile, 'utf8')).trimEnd() : decodeURIComponent(pgUrl.password);
  pgUrl.password = '';
  const pgEnv = { ...process.env, PGPASSWORD: pgPassword };

  await admin.query(`CREATE SCHEMA ${schema}`);
  assert.deepEqual(ctl('migrate'), { version: 14 });
  if (runtimeDatabase) await assert.rejects(app.query('DELETE FROM prism_deleted_operations WHERE false'), { code: '42501' });
  const tenant = ctl('create-tenant', 'Deletion test').tenant_id;
  function user(name: string) {
    const principal = ctl('create-principal', tenant, name, 'user').principal_id;
    return { principal, key: ctl('issue-key', tenant, principal, 'generate,read,cancel,usage').api_key };
  }
  const owner = user('Fixture owner');
  const other = user('Another owner');
  function request(key: string, path: string, options: RequestInit = {}) {
    return fetch(`${base}${path}`, { ...options, headers: { Authorization: `Bearer ${key}`, ...options.headers } });
  }
  const submit = (token: string, key: string, content = 'A synthetic deletion test') => request(token, '/v1/generations', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ messages: [{ role: 'user', content }] }),
  });
  async function accept(token: string, key: string) {
    const response = await submit(token, key);
    assert.equal(response.status, 202);
    return response.json();
  }
  async function assertDeleted(response: Response) {
    assert.equal(response.status, 410);
    assert.equal((await response.json()).error.code, 'operation_deleted');
  }

  await start();
  const priorKey = randomUUID();
  const prior = await accept(owner.key, priorKey);
  assert.equal(await processNext(app, protection), true);
  assert.equal((await request(owner.key, prior.links.result)).status, 200);
  const queuedKey = randomUUID();
  const queued = await accept(owner.key, queuedKey);
  await schemaAdmin.query(`
    INSERT INTO prism_routing_cache VALUES ($1, $2, 'test', $3, 'test', $4, now() + interval '1 hour')
  `, [tenant, owner.principal, Buffer.from('test'), Buffer.from('synthetic')]);
  execFileSync('pg_dump', ['--format=custom', '--schema', schema, '--file', backup, '--dbname', pgUrl.href], { env: pgEnv });
  const lateKey = randomUUID();
  const late = await accept(other.key, lateKey);
  for (const op of [prior, queued, late]) assert.equal(ctl('delete-operation', op.id).operation_id, op.id);
  assert.deepEqual(ctl('delete-operation', prior.id), ctl('delete-operation', prior.id));
  assert.equal((await readdir(journal)).filter((file) => file.endsWith('.json')).length, 4);

  async function assertPurged() {
    for (const endpoint of [prior.links.self, prior.links.result, prior.links.events]) {
      await assertDeleted(await request(owner.key, endpoint));
    }
    await assertDeleted(await request(owner.key, queued.links.cancel, { method: 'POST' }));
    await assertDeleted(await request(other.key, late.links.result));
    assert.equal((await request(other.key, prior.links.result)).status, 404);
    await assertDeleted(await submit(owner.key, priorKey));
    await assertDeleted(await submit(owner.key, queuedKey, 'Changed replay payload'));
    await assertDeleted(await submit(other.key, lateKey));
    assert.equal(await processNext(app, protection), false);
    const { rows: [counts] } = await schemaAdmin.query(`
      SELECT (SELECT count(*)::int FROM prism_outbox) AS queued, (SELECT count(*)::int FROM prism_results) AS results,
        (SELECT count(*)::int FROM prism_operation_events) AS events, (SELECT count(*)::int FROM prism_routing_cache) AS cache
    `);
    assert.deepEqual(counts, { queued: 0, results: 0, events: 0, cache: 0 });
    const usage = await (await request(owner.key, '/v1/usage')).json();
    assert.equal(usage.reserved_tokens, 0);
    assert.equal(usage.settled_operations, 2);
    const dashboard = await (await request(owner.key, '/dashboard/api/overview')).json();
    assert.deepEqual(dashboard.operations, []);
    assert.equal(dashboard.today.settled_operations, 2);
    assert.equal((await request(owner.key, `/dashboard/api/operations/${prior.id}`)).status, 404);
    const { rows: [health] } = await app.query(
      'SELECT count(*)::int AS count FROM prism_dashboard_observations WHERE tenant_id = $1', [tenant],
    );
    assert.equal(health.count, 0);
  }

  await assertPurged();
  await stop();
  await schemaAdmin.query(`DROP SCHEMA ${schema} CASCADE`);
  const restoreStarted = performance.now();
  execFileSync('pg_restore', ['--exit-on-error', '--single-transaction', '--dbname', pgUrl.href, backup], { env: pgEnv });
  const restoreMs = performance.now() - restoreStarted;
  assert.equal((await schemaAdmin.query('SELECT count(*)::int AS count FROM prism_results')).rows[0].count, 1);
  const wrongJournal = spawnSync(process.execPath, ['--import', 'tsx', 'src/ctl.ts', 'migrate', '--restore'], {
    env: { ...cliEnv, PRISM_DELETION_JOURNAL_DIR: backupDir }, encoding: 'utf8',
  });
  assert.equal(wrongJournal.status, 1);
  assert.match(wrongJournal.stderr, /journal is missing or does not match/);
  const replayStarted = performance.now();
  assert.deepEqual(ctl('migrate', '--restore'), { version: 14, reapplied_deletions: 3 });
  t.diagnostic(`Isolated backup restore took ${Math.round(restoreMs)} ms. Deletion replay took ${Math.round(performance.now() - replayStarted)} ms.`);
  assert.deepEqual(ctl('migrate', '--restore'), { version: 14, reapplied_deletions: 0 });
  await start();
  await assertPurged();
});
