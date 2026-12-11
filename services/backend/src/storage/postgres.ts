// PostgreSQL bootstrap and resilient connection pool. Never log the URL.
import { SQL } from 'bun';
import { readFileSync } from 'node:fs';
import { FUNDING_SCHEMA_SQL, FUNDING_V3_MIGRATION_SQL } from '../services/sponsor/funding';
import { REGISTRY_SCHEMA_SQL } from '../services/registry/postgres-store';
import { RECOVERY_POSTGRES_SCHEMA } from '../services/recovery/postgres-store';

export const POSTGRES_LOCK_NAMESPACE = 1262570837;
export const DEFAULT_POSTGRES_POOL_MAX = 5;

export function postgresUrl(value: string | undefined): string {
  if (!value) throw new Error('DATABASE_URL_REQUIRED');
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw new Error('DATABASE_URL_INVALID'); }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) throw new Error('DATABASE_URL_INVALID');
  return value;
}

export function postgresPoolMax(env: Record<string, string | undefined> = process.env): number {
  const raw = env.DATABASE_POOL_MAX;
  if (!raw) return DEFAULT_POSTGRES_POOL_MAX;
  if (!/^[1-9]\d*$/.test(raw)) throw new Error('DATABASE_POOL_MAX_INVALID');
  const max = Number(raw);
  if (!Number.isSafeInteger(max) || max < 1 || max > 100) throw new Error('DATABASE_POOL_MAX_INVALID');
  return max;
}

/**
 * TLS for every PostgreSQL connection the backend opens, from DATABASE_CA_FILE (a PEM file with
 * one or more CA certificates). When set, the server's certificate chain must verify against
 * those CAs (libpq `verify-ca`): an impostor without a certificate issued by that CA is refused,
 * as is a server that does not offer TLS. The host name is deliberately not checked: Cloud SQL
 * is reached through a Private Service Connect endpoint IP that no certificate names. This
 * option overrides any `sslmode` in DATABASE_URL (Bun applies the explicit `tls` object).
 * Unset: the URL's `sslmode` applies, and `require` encrypts without authenticating the server.
 */
export function postgresTls(env: Record<string, string | undefined> = process.env): { tls: { ca: string[]; rejectUnauthorized: true; checkServerIdentity: () => undefined } } | {} {
  const path = env.DATABASE_CA_FILE;
  if (!path) return {};
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch { throw new Error('DATABASE_CA_FILE_UNREADABLE'); }
  const ca = text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  if (!ca?.length) throw new Error('DATABASE_CA_FILE_INVALID');
  return { tls: { ca, rejectUnauthorized: true, checkServerIdentity: () => undefined } };
}

export function storageBackend(env: Record<string, string | undefined>): 'sqlite' | 'postgres' {
  const backend = env.STORAGE_BACKEND || (env.DATABASE_URL ? 'postgres' : 'sqlite');
  if (backend !== 'sqlite' && backend !== 'postgres') throw new Error('STORAGE_BACKEND_INVALID');
  if (backend === 'postgres') {
    postgresUrl(env.DATABASE_URL);
    if (env.REGISTRY_DB || env.RECOVERY_DB) throw new Error('SQLITE_PATHS_WITH_POSTGRES');
  } else if (env.DATABASE_URL) throw new Error('DATABASE_URL_WITH_SQLITE');
  return backend;
}

/**
 * Resilient PostgreSQL connection pool with startup durability checks and automatic reconnect
 * on transient connection drops. Concurrent funding debits, replay checks, and recovery job
 * transitions serialize via transaction-scoped advisory locks (`pg_advisory_xact_lock`).
 */
export async function openPostgresPool(url: string, env: Record<string, string | undefined> = process.env): Promise<{ sql: SQL; close(): Promise<void> }> {
  let closing = false;
  const sql = new SQL(postgresUrl(url), {
    ...postgresTls(env),
    max: postgresPoolMax(env),
    idleTimeout: 30,
    maxLifetime: 1800,
    connectionTimeout: 5,
    connection: { application_name: 'kamui-backend', synchronous_commit: 'on', statement_timeout: '15000', lock_timeout: '5000' },
  });
  try {
    const [fsync] = await sql.unsafe('SHOW fsync');
    const [pages] = await sql.unsafe('SHOW full_page_writes');
    if (fsync.fsync !== 'on' || pages.full_page_writes !== 'on') throw new Error('POSTGRES_DURABILITY_REQUIRED');
    return {
      sql,
      async close() {
        if (closing) return;
        closing = true;
        await sql.close({ timeout: 5 });
      },
    };
  } catch (error) {
    closing = true;
    await sql.close({ timeout: 0 });
    throw error;
  }
}

/** Versioned, transactional first schema. No data cutover or replay-state reset. */
export async function initializePostgres(sql: SQL, _binding?: string): Promise<void> {
  await sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(${POSTGRES_LOCK_NAMESPACE}, 2)`;
    await tx.unsafe('CREATE TABLE IF NOT EXISTS kamui_storage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const [version] = await tx`SELECT value FROM kamui_storage_meta WHERE key = 'schema_version'`;
    if (version && !['1', '2', '3'].includes(version.value)) throw new Error('POSTGRES_SCHEMA_VERSION_UNSUPPORTED');
    await tx.unsafe(REGISTRY_SCHEMA_SQL);
    await tx.unsafe(RECOVERY_POSTGRES_SCHEMA);
    await tx.unsafe(FUNDING_SCHEMA_SQL);
    if (version?.value !== '3') await tx.unsafe(FUNDING_V3_MIGRATION_SQL);
    await tx`INSERT INTO kamui_storage_meta (key, value) VALUES ('schema_version', '3') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  });
}
