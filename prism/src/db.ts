import dotenv from 'dotenv';
import { readFileSync } from 'node:fs';
import pg from 'pg';

const { error } = dotenv.config({ path: new URL('../.env', import.meta.url), quiet: true });
if (error && error.code !== 'ENOENT') throw error;

export function connect(config = { url: process.env.DATABASE_URL, passwordFile: process.env.DATABASE_PASSWORD_FILE }) {
  if (!config.url) throw new Error('Set DATABASE_URL to run the PostgreSQL gateway.');
  const url = new URL(config.url);
  if (config.passwordFile) url.password = readFileSync(config.passwordFile, 'utf8').trimEnd();
  const connectionString = url.href;
  const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 3_000, statement_timeout: 5_000 });
  pool.on('error', () => console.error('Prism lost an idle database connection.'));
  return pool;
}

export async function transaction<T>(pool: pg.Pool, run: (client: pg.PoolClient) => Promise<T>) {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}
