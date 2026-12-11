import { afterAll, beforeAll, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { DEFAULT_POSTGRES_POOL_MAX, initializePostgres, openPostgresPool, postgresPoolMax, postgresTls, postgresUrl, storageBackend } from './postgres';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('storage configuration cannot silently fall back after PostgreSQL selection', () => {
  expect(storageBackend({})).toBe('sqlite');
  expect(storageBackend({ DATABASE_URL: 'postgres://localhost/kamui' })).toBe('postgres');
  expect(() => storageBackend({ STORAGE_BACKEND: 'postgres' })).toThrow('DATABASE_URL_REQUIRED');
  expect(() => storageBackend({ STORAGE_BACKEND: 'other' })).toThrow('STORAGE_BACKEND_INVALID');
  expect(() => storageBackend({ STORAGE_BACKEND: 'sqlite', DATABASE_URL: 'postgres://localhost/kamui' })).toThrow('DATABASE_URL_WITH_SQLITE');
  expect(() => storageBackend({ DATABASE_URL: 'postgres://localhost/kamui', RECOVERY_DB: 'old.sqlite' })).toThrow('SQLITE_PATHS_WITH_POSTGRES');
  expect(() => postgresUrl('https://secret.invalid')).toThrow('DATABASE_URL_INVALID');
});

test('DATABASE_POOL_MAX defaults to 5 and validates positive integers up to 100', () => {
  expect(postgresPoolMax({})).toBe(DEFAULT_POSTGRES_POOL_MAX);
  expect(postgresPoolMax({ DATABASE_POOL_MAX: '' })).toBe(DEFAULT_POSTGRES_POOL_MAX);
  expect(postgresPoolMax({ DATABASE_POOL_MAX: '1' })).toBe(1);
  expect(postgresPoolMax({ DATABASE_POOL_MAX: '12' })).toBe(12);
  expect(postgresPoolMax({ DATABASE_POOL_MAX: '100' })).toBe(100);
  expect(() => postgresPoolMax({ DATABASE_POOL_MAX: '0' })).toThrow('DATABASE_POOL_MAX_INVALID');
  expect(() => postgresPoolMax({ DATABASE_POOL_MAX: '-2' })).toThrow('DATABASE_POOL_MAX_INVALID');
  expect(() => postgresPoolMax({ DATABASE_POOL_MAX: '101' })).toThrow('DATABASE_POOL_MAX_INVALID');
  expect(() => postgresPoolMax({ DATABASE_POOL_MAX: '3.5' })).toThrow('DATABASE_POOL_MAX_INVALID');
  expect(() => postgresPoolMax({ DATABASE_POOL_MAX: 'abc' })).toThrow('DATABASE_POOL_MAX_INVALID');
});

test('DATABASE_CA_FILE: unset keeps the URL sslmode; set, it must hold PEM certificates and verifies without a host name', () => {
  expect(postgresTls({})).toEqual({});
  const dir = mkdtempSync(join(tmpdir(), 'kamui-ca-'));
  expect(() => postgresTls({ DATABASE_CA_FILE: join(dir, 'missing.pem') })).toThrow('DATABASE_CA_FILE_UNREADABLE');
  writeFileSync(join(dir, 'empty.pem'), 'not a certificate\n');
  expect(() => postgresTls({ DATABASE_CA_FILE: join(dir, 'empty.pem') })).toThrow('DATABASE_CA_FILE_INVALID');
  const cert = (body: string) => `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
  writeFileSync(join(dir, 'two.pem'), cert('QUFB') + cert('QkJC'));
  const tls = (postgresTls({ DATABASE_CA_FILE: join(dir, 'two.pem') }) as { tls: { ca: string[]; rejectUnauthorized: boolean; checkServerIdentity: () => unknown } }).tls;
  expect(tls.ca).toEqual([cert('QUFB').trim(), cert('QkJC').trim()]);
  expect(tls.rejectUnauthorized).toBe(true);
  expect(tls.checkServerIdentity()).toBeUndefined();
});

// Against a PostgreSQL whose certificate is issued by KAMUI_TEST_POSTGRES_CA_FILE for a name that
// is NOT the host in KAMUI_TEST_POSTGRES_TLS_URL (as with Cloud SQL behind a PSC endpoint IP).
// KAMUI_TEST_POSTGRES_OTHER_CA_FILE is an unrelated CA. See infra/gcp/README.md.
const tlsIntegration = process.env.KAMUI_TEST_POSTGRES_TLS_URL && process.env.KAMUI_TEST_POSTGRES_CA_FILE && process.env.KAMUI_TEST_POSTGRES_OTHER_CA_FILE ? test : test.skip;
tlsIntegration('DATABASE_CA_FILE verifies the server chain (verify-ca) and refuses a server from another CA', async () => {
  const tlsUrl = process.env.KAMUI_TEST_POSTGRES_TLS_URL!;
  const right = process.env.KAMUI_TEST_POSTGRES_CA_FILE!;
  const other = process.env.KAMUI_TEST_POSTGRES_OTHER_CA_FILE!;
  const pool = await openPostgresPool(tlsUrl, { DATABASE_CA_FILE: right });
  try {
    const [row] = await pool.sql`SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()`;
    expect(row.ssl).toBe(true);
  } finally { await pool.close(); }
  // Even with sslmode=require in the URL, a server whose chain does not verify is refused.
  const requireUrl = new URL(tlsUrl); requireUrl.searchParams.set('sslmode', 'require');
  await expect(openPostgresPool(requireUrl.toString(), { DATABASE_CA_FILE: other })).rejects.toMatchObject({ code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' });
  // A bundle holding the old and the new CA (a Cloud SQL CA rotation) verifies.
  const dir = mkdtempSync(join(tmpdir(), 'kamui-ca-'));
  writeFileSync(join(dir, 'bundle.pem'), readFileSync(other, 'utf8') + readFileSync(right, 'utf8'));
  const rotated = await openPostgresPool(tlsUrl, { DATABASE_CA_FILE: join(dir, 'bundle.pem') });
  await rotated.close();
});

const integration = process.env.KAMUI_TEST_POSTGRES_URL ? test : test.skip;
let admin: SQL;
let sql: SQL;
let url: string;
const db = `kamui_storage_${randomUUID().replaceAll('-', '')}`;
beforeAll(async () => {
  if (!process.env.KAMUI_TEST_POSTGRES_URL) return;
  admin = new SQL(process.env.KAMUI_TEST_POSTGRES_URL);
  await admin.unsafe(`CREATE DATABASE ${db}`);
  const target = new URL(process.env.KAMUI_TEST_POSTGRES_URL); target.pathname = `/${db}`; url = target.toString();
  sql = new SQL(url);
});
afterAll(async () => {
  if (!admin) return;
  await sql.close();
  await admin.unsafe(`DROP DATABASE ${db} WITH (FORCE)`);
  await admin.close();
});

integration('pool supports concurrent clients and recovers automatically after a transient backend drop', async () => {
  const first = await openPostgresPool(url, { DATABASE_POOL_MAX: '4' });
  const second = await openPostgresPool(url, { DATABASE_POOL_MAX: '2' });
  try {
    await first.sql`CREATE TABLE pool_probe (id INTEGER PRIMARY KEY)`;
    await second.sql`INSERT INTO pool_probe (id) VALUES (1)`;
    // Terminate every idle/active session belonging to the backend pool, simulating a Cloud SQL blip.
    await sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${db} AND application_name = 'kamui-backend'`;
    // Pool must reconnect automatically on subsequent queries without killing the process.
    let recovered = false;
    for (let i = 0; i < 5 && !recovered; i++) {
      try {
        await first.sql`INSERT INTO pool_probe (id) VALUES (${2 + i}) ON CONFLICT DO NOTHING`;
        recovered = true;
      } catch { await Bun.sleep(25); }
    }
    expect(recovered).toBe(true);
    const [{ n }] = await second.sql`SELECT COUNT(*)::INTEGER AS n FROM pool_probe`;
    expect(n).toBeGreaterThanOrEqual(2);
  } finally {
    await second.close();
    await first.close();
  }
});

integration('pool runs concurrent queries across multiple connections without blocking on an open transaction', async () => {
  const pool = await openPostgresPool(url, { DATABASE_POOL_MAX: '3' });
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  try {
    const transaction = pool.sql.begin(async tx => {
      const [{ pid: txPid }] = await tx`SELECT pg_backend_pid() AS pid`;
      entered();
      await gate;
      await tx`SELECT 1`;
      return txPid;
    });
    await started;
    const [{ pid: outsidePid }] = await pool.sql`SELECT pg_backend_pid() AS pid`;
    release();
    const txPid = await transaction;
    expect(outsidePid).not.toBe(txPid);
  } finally { release(); await pool.close(); }
});

integration('version-one upgrade preserves replay state and initializes spending paused', async () => {
  await initializePostgres(sql);
  await sql.unsafe('DROP TABLE funding_debits, funding_control');
  await sql`UPDATE kamui_storage_meta SET value = '1' WHERE key = 'schema_version'`;
  await sql`INSERT INTO registry_used_messages(message, expires) VALUES ('0x777', 9999999999)`;
  await initializePostgres(sql);
  expect((await sql`SELECT value FROM kamui_storage_meta WHERE key = 'schema_version'`)[0].value).toBe('3');
  expect((await sql`SELECT message FROM registry_used_messages WHERE message = '0x777'`)).toHaveLength(1);
  expect((await sql`SELECT paused FROM funding_control WHERE key = 'global'`)[0].paused).toBe(true);
  await sql`UPDATE funding_control SET paused = false WHERE key = 'global'`;
  await initializePostgres(sql);
  expect((await sql`SELECT paused FROM funding_control WHERE key = 'global'`)[0].paused).toBe(false);
});

integration('version-two wallet migration preserves paid history and operator pause choice', async () => {
  await initializePostgres(sql);
  await sql.unsafe("ALTER TABLE funding_debits DROP CONSTRAINT funding_debits_kind_check; ALTER TABLE funding_debits ADD CONSTRAINT funding_debits_kind_check CHECK (kind IN ('sponsor','deployment','recovery'))");
  await sql`UPDATE kamui_storage_meta SET value = '2' WHERE key = 'schema_version'`;
  await sql`INSERT INTO funding_debits(id,kind,account,fee,created_at,external) VALUES ('migration-existing','recovery','0x1',123,1,false)`;
  await sql`UPDATE funding_control SET paused = false WHERE key = 'global'`;
  await initializePostgres(sql);
  expect((await sql`SELECT value FROM kamui_storage_meta WHERE key = 'schema_version'`)[0].value).toBe('3');
  expect((await sql`SELECT fee::text AS fee FROM funding_debits WHERE id = 'migration-existing'`)[0].fee).toBe('123');
  expect((await sql`SELECT paused FROM funding_control WHERE key = 'global'`)[0].paused).toBe(false);
  await sql`INSERT INTO funding_debits(id,kind,account,fee,created_at,external) VALUES ('migration-wallet','wallet','0x1',1,2,false)`;
  expect((await sql`SELECT kind FROM funding_debits WHERE id = 'migration-wallet'`)[0].kind).toBe('wallet');
});

integration('schema initialization is repeatable and refuses unknown versions', async () => {
  await initializePostgres(sql);
  await initializePostgres(sql);
  await sql`UPDATE kamui_storage_meta SET value = '999' WHERE key = 'schema_version'`;
  await expect(initializePostgres(sql)).rejects.toThrow('POSTGRES_SCHEMA_VERSION_UNSUPPORTED');
});
