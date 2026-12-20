import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { ApiError } from './errors.js';

export const scopes = ['generate', 'read', 'cancel', 'usage'] as const;
export type Scope = (typeof scopes)[number];
export type Identity = { tenant_id: string; principal_id: string };

const uuidPattern = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const uuid = new RegExp(`^${uuidPattern}$`, 'i');
export const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const bearer = new RegExp(`^Bearer prism_(${uuidPattern})\\.([A-Za-z0-9_-]{43})$`, 'i');

function verifier(secret: string) {
  return createHash('sha256').update(secret).digest();
}

export async function authenticate(client: PoolClient, authorization: string | undefined, scope: Scope | readonly Scope[]) {
  const unauthenticated = new ApiError(401, 'unauthorized', 'A valid Prism API key is required.');
  const match = authorization?.match(bearer);
  if (!match) throw unauthenticated;

  const { rows: [key] } = await client.query<Identity & { verifier: Buffer; scopes: Scope[] }>(`
    SELECT k.tenant_id, k.principal_id, k.verifier, k.scopes
    FROM prism_api_keys k
    JOIN prism_principals p ON (p.tenant_id, p.id) = (k.tenant_id, k.principal_id)
    JOIN prism_tenants t ON t.id = k.tenant_id
    WHERE k.id = $1 AND k.revoked_at IS NULL AND p.disabled_at IS NULL AND t.disabled_at IS NULL
    FOR SHARE OF k, p, t
  `, [match[1]]);
  if (!key || !timingSafeEqual(key.verifier, verifier(match[2]))) throw unauthenticated;
  const required = typeof scope === 'string' ? [scope] : scope;
  if (!required.every((permission) => key.scopes.includes(permission))) {
    throw new ApiError(403, 'forbidden', 'The API key lacks the required permission.');
  }
  return { tenant_id: key.tenant_id, principal_id: key.principal_id };
}

export async function issueKey(client: PoolClient, owner: Identity, permissions: readonly Scope[], replaces?: string) {
  const id = randomUUID();
  const secret = randomBytes(32).toString('base64url');
  await client.query(`
    INSERT INTO prism_api_keys (id, tenant_id, principal_id, verifier, scopes)
    VALUES ($1, $2, $3, $4, $5)
  `, [id, owner.tenant_id, owner.principal_id, verifier(secret), permissions]);
  await client.query(`
    INSERT INTO prism_key_events (key_id, action, replaces_key_id) VALUES ($1, $2, $3)
  `, [id, replaces ? 'rotated' : 'issued', replaces ?? null]);
  return { key_id: id, api_key: `prism_${id}.${secret}` };
}
