// PostgreSQL bootstrap and the single API/operator writer lease. Never log the URL.
import { SQL } from 'bun';
import { readFileSync } from 'node:fs';
import { FUNDING_SCHEMA_SQL, FUNDING_V3_MIGRATION_SQL } from '../services/sponsor/funding';
import { SPONSOR_APPS_SCHEMA_SQL } from '../services/sponsor/apps';
import { SIGNUP_PASSES_SCHEMA_SQL } from '../services/sponsor/passes';
import { REGISTRY_SCHEMA_SQL } from '../services/registry/postgres-store';
import { RECOVERY_POSTGRES_SCHEMA } from '../services/recovery/postgres-store';

export const POSTGRES_WRITER_LOCK = [1262570837, 1] as const;
/** Seconds one connection attempt may take. */
export const POSTGRES_CONNECT_TIMEOUT_S = 10;
/**
 * Waits between connection attempts at startup: 5 attempts, about 65 s at most with the timeout
 * above. A Cloud SQL instance that is up can still miss one connect while a new revision's
 * network comes up (kamui#153); the platform's startup probe must allow this long.
 */
export const POSTGRES_CONNECT_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;

/**
 * Failures to reach the server, which a later attempt can fix. Everything else fails at once:
 * another writer holding the lease, durability settings, TLS and authentication refusals.
 */
const TRANSIENT_CONNECT_CODES = new Set([
  'ERR_POSTGRES_CONNECTION_TIMEOUT', 'ERR_POSTGRES_CONNECTION_REFUSED', 'ERR_POSTGRES_CONNECTION_CLOSED',
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN',
]);

export function transientPostgresConnectError(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && TRANSIENT_CONNECT_CODES.has(code) ? code : null;
}

export function postgresUrl(value: string | undefined): string {
  if (!value) throw new Error('DATABASE_URL_REQUIRED');
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw new Error('DATABASE_URL_INVALID'); }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) throw new Error('DATABASE_URL_INVALID');
  return value;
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

/** One connection owns both the session lock and every data transaction. A separate
 * lease connection would leave an overlap window when only that connection died.
 * The pool is terminally closed on loss; it must never reconnect without a new lease.
 */
export async function acquirePostgresWriterLock(url: string, onLost: () => void = () => {}, env: Record<string, string | undefined> = process.env): Promise<{ sql: SQL; close(): Promise<void> }> {
  let closing = false;
  let acquired = false;
  let lost = false;
  const fail = () => {
    if (!acquired || closing || lost) return;
    lost = true;
    void sql.close({ timeout: 0 }).catch(() => {});
    onLost();
  };
  const sql = new SQL(postgresUrl(url), {
    ...postgresTls(env),
    max: 1, idleTimeout: 0, maxLifetime: 0, connectionTimeout: POSTGRES_CONNECT_TIMEOUT_S,
    connection: { application_name: 'kamui-writer-lease', synchronous_commit: 'on', statement_timeout: '15000', lock_timeout: '5000' },
    onclose: fail,
    onconnect: () => { if (acquired) fail(); },
  });
  try {
    const [row] = await sql`SELECT pg_try_advisory_lock(${POSTGRES_WRITER_LOCK[0]}, ${POSTGRES_WRITER_LOCK[1]}) AS acquired`;
    if (!row.acquired) throw new Error('POSTGRES_WRITER_ALREADY_RUNNING');
    acquired = true;
    const [fsync] = await sql.unsafe('SHOW fsync');
    const [pages] = await sql.unsafe('SHOW full_page_writes');
    if (fsync.fsync !== 'on' || pages.full_page_writes !== 'on') throw new Error('POSTGRES_DURABILITY_REQUIRED');
    return { sql, async close() {
      if (closing) return;
      closing = true;
      await sql.close({ timeout: 0 });
    } };
  } catch (error) {
    closing = true;
    await sql.close({ timeout: 0 });
    throw error;
  }
}

/**
 * acquirePostgresWriterLock, tried again after a transient connection failure
 * (transientPostgresConnectError) with POSTGRES_CONNECT_RETRY_DELAYS_MS between attempts.
 * `onRetry` gets the attempt that failed and its error code, never the URL.
 */
export async function acquirePostgresWriterLockWithRetry(
  url: string,
  onLost: () => void,
  env: Record<string, string | undefined> = process.env,
  options: {
    delaysMs?: readonly number[];
    onRetry?: (attempt: number, code: string) => void;
    sleep?: (ms: number) => Promise<void>;
    acquire?: typeof acquirePostgresWriterLock;
  } = {},
): Promise<{ sql: SQL; close(): Promise<void> }> {
  const { delaysMs = POSTGRES_CONNECT_RETRY_DELAYS_MS, onRetry = () => {}, sleep = (ms) => Bun.sleep(ms), acquire = acquirePostgresWriterLock } = options;
  for (let attempt = 1; ; attempt++) {
    try {
      return await acquire(url, onLost, env);
    } catch (error) {
      const code = transientPostgresConnectError(error);
      const delay = delaysMs[attempt - 1];
      if (!code || delay === undefined) throw error;
      onRetry(attempt, code);
      await sleep(delay);
    }
  }
}

/** Versioned, transactional first schema. No data cutover or replay-state reset. */
export async function initializePostgres(sql: SQL, _binding?: string): Promise<void> {
  await sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(${POSTGRES_WRITER_LOCK[0]}, 2)`;
    await tx.unsafe('CREATE TABLE IF NOT EXISTS kamui_storage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const [version] = await tx`SELECT value FROM kamui_storage_meta WHERE key = 'schema_version'`;
    if (version && !['1', '2', '3'].includes(version.value)) throw new Error('POSTGRES_SCHEMA_VERSION_UNSUPPORTED');
    await tx.unsafe(REGISTRY_SCHEMA_SQL);
    await tx.unsafe(RECOVERY_POSTGRES_SCHEMA);
    await tx.unsafe(FUNDING_SCHEMA_SQL);
    await tx.unsafe(SPONSOR_APPS_SCHEMA_SQL);
    await tx.unsafe(SIGNUP_PASSES_SCHEMA_SQL);
    if (version?.value !== '3') await tx.unsafe(FUNDING_V3_MIGRATION_SQL);
    await tx`INSERT INTO kamui_storage_meta (key, value) VALUES ('schema_version', '3') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  });
}
