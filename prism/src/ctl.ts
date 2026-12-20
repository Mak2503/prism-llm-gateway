import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { issueKey, scopes, uuid, type Identity, type Scope } from './auth.js';
import { connect, transaction } from './db.js';
import { deleteOperation, replayDeletions } from './deletion.js';
import { migrateOutputEncryption } from './migrate-output-encryption.js';
import { readMetrics } from './telemetry.js';

const [command, first, second, third] = process.argv.slice(2);

function id(value: string | undefined) {
  if (!value || !uuid.test(value)) throw new Error('Expected a UUID.');
  return value;
}

function name(value: string | undefined) {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > 100) throw new Error('Expected a name of 1 to 100 characters.');
  return trimmed;
}

async function run() {
  const pool = connect();
  try {
    return await transaction(pool, async (client) => {
      switch (command) {
        case 'migrate': {
          if (first !== undefined && first !== '--restore') throw new Error('Expected migrate or migrate --restore.');
          await client.query('SELECT pg_advisory_xact_lock(6147258, 0)');
          await client.query('CREATE TABLE IF NOT EXISTS prism_migrations (version integer PRIMARY KEY)');
          const directory = new URL('../migrations/', import.meta.url);
          const files = (await readdir(directory)).filter((file) => /^\d{3}_.+\.sql$/.test(file)).sort();
          const { rows } = await client.query<{ version: number }>('SELECT version FROM prism_migrations');
          const applied = new Set(rows.map(({ version }) => version));
          for (const file of files) {
            const version = Number(file.slice(0, 3));
            if (applied.has(version)) continue;
            await client.query(await readFile(new URL(file, directory), 'utf8'));
            if (file === '009_encrypt_outputs.sql') await migrateOutputEncryption(client);
            await client.query('INSERT INTO prism_migrations VALUES ($1)', [version]);
            applied.add(version);
          }
          const reapplied_deletions = await replayDeletions(client, first === '--restore');
          const version = Math.max(0, ...applied);
          return first === '--restore' ? { version, reapplied_deletions } : { version };
        }
        case 'delete-operation':
          return deleteOperation(client, id(first));
        case 'metrics': {
          const hours = first === undefined ? 24 : Number(first);
          if (!Number.isInteger(hours) || hours < 1 || hours > 168 || second !== undefined) {
            throw new Error('Choose a metrics window from 1 to 168 hours.');
          }
          return readMetrics(client, hours);
        }
        case 'create-tenant': {
          const tenant_id = randomUUID();
          await client.query('INSERT INTO prism_tenants (id, name) VALUES ($1, $2)', [tenant_id, name(first)]);
          return { tenant_id };
        }
        case 'create-principal': {
          if (third !== 'user' && third !== 'service_account') throw new Error('Choose user or service_account.');
          const tenant_id = id(first);
          const principal_id = randomUUID();
          await client.query(`
            INSERT INTO prism_principals (tenant_id, id, name, kind) VALUES ($1, $2, $3, $4)
          `, [tenant_id, principal_id, name(second), third]);
          return { tenant_id, principal_id };
        }
        case 'link-dashboard-user': {
          const subject = id(first).toLowerCase();
          const tenant_id = id(second).toLowerCase();
          const principal_id = id(third).toLowerCase();
          const { rowCount } = await client.query(`
            INSERT INTO prism_dashboard_identities (subject, tenant_id, principal_id)
            SELECT $1, tenant_id, id FROM prism_principals
            WHERE (tenant_id, id) = ($2, $3) AND kind = 'user' AND disabled_at IS NULL
            ON CONFLICT (subject) DO NOTHING
          `, [subject, tenant_id, principal_id]);
          if (!rowCount) {
            const { rows: [linked] } = await client.query<Identity>('SELECT tenant_id, principal_id FROM prism_dashboard_identities WHERE subject = $1', [subject]);
            if (!linked || linked.tenant_id !== tenant_id || linked.principal_id !== principal_id) {
              throw new Error('An active user principal is required and an existing dashboard link cannot be reassigned.');
            }
          }
          return { subject, tenant_id, principal_id };
        }
        case 'set-dashboard-role': {
          const tenant_id = id(first);
          const principal_id = id(second);
          if (third !== 'admin' && third !== 'member') throw new Error('Choose admin or member.');
          const { rowCount } = await client.query(`
            UPDATE prism_principals SET dashboard_admin = $3
            WHERE (tenant_id, id) = ($1, $2) AND kind = 'user' AND disabled_at IS NULL
          `, [tenant_id, principal_id, third === 'admin']);
          if (!rowCount) throw new Error('An active user principal is required.');
          return { tenant_id, principal_id, role: third };
        }
        case 'set-moderation-policy': {
          const tenant_id = id(first);
          if (second !== 'standard' && second !== 'strict') throw new Error('Choose standard or strict.');
          const { rows: [tenant] } = await client.query<{ moderation_policy: string }>(`
            SELECT moderation_policy FROM prism_tenants WHERE id = $1 FOR UPDATE
          `, [tenant_id]);
          if (!tenant) throw new Error('Tenant not found.');
          const changed = tenant.moderation_policy !== second;
          if (changed) {
            await client.query('UPDATE prism_tenants SET moderation_policy = $2 WHERE id = $1', [tenant_id, second]);
            await client.query(`
              INSERT INTO prism_moderation_policy_events (tenant_id, previous_policy, policy) VALUES ($1, $2, $3)
            `, [tenant_id, tenant.moderation_policy, second]);
          }
          return { tenant_id, moderation_policy: second, changed };
        }
        case 'issue-key': {
          const permissions = third?.split(',') ?? [];
          if (!permissions.length || !permissions.every((scope): scope is Scope => scopes.includes(scope as Scope))) {
            throw new Error(`Choose comma-separated scopes from ${scopes.join(', ')}.`);
          }
          return issueKey(client, { tenant_id: id(first), principal_id: id(second) }, [...new Set(permissions)]);
        }
        case 'rotate-key': {
          const keyId = id(first);
          const { rows: [key] } = await client.query<Identity & { scopes: Scope[] }>(`
            SELECT tenant_id, principal_id, scopes FROM prism_api_keys
            WHERE id = $1 AND revoked_at IS NULL FOR UPDATE
          `, [keyId]);
          if (!key) throw new Error('Active key not found.');
          return issueKey(client, key, key.scopes, keyId);
        }
        case 'revoke-key': {
          const keyId = id(first);
          const { rowCount } = await client.query(`
            UPDATE prism_api_keys SET revoked_at = clock_timestamp() WHERE id = $1 AND revoked_at IS NULL
          `, [keyId]);
          if (rowCount) {
            await client.query("INSERT INTO prism_key_events (key_id, action) VALUES ($1, 'revoked')", [keyId]);
          }
          return { key_id: keyId, revoked: Boolean(rowCount) };
        }
        default:
          throw new Error('Choose a Prism operator command. Use --help to list available commands.');
      }
    });
  } finally {
    await pool.end();
  }
}

if (!command || command === '--help' || command === '-h') {
  console.log(`Prism operator commands
  migrate [--restore]
  delete-operation <operation-id>
  metrics [hours]
  create-tenant <name>
  create-principal <tenant-id> <name> <user|service_account>
  link-dashboard-user <supabase-user-id> <tenant-id> <principal-id>
  set-dashboard-role <tenant-id> <principal-id> <admin|member>
  set-moderation-policy <tenant-id> <standard|strict>
  issue-key <tenant-id> <principal-id> <comma-separated scopes>
  rotate-key <key-id>
  revoke-key <key-id>`);
} else {
  run().then((result) => console.log(JSON.stringify(result))).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Prism command failed.');
    process.exitCode = 1;
  });
}
