import { afterAll, beforeAll, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { acquirePostgresWriterLock, initializePostgres, postgresTls, postgresUrl, storageBackend } from './postgres';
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
  const lease = await acquirePostgresWriterLock(tlsUrl, () => {}, { DATABASE_CA_FILE: right });
  try {
    const [row] = await lease.sql`SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()`;
    expect(row.ssl).toBe(true);
  } finally { await lease.close(); }
  // Even with sslmode=require in the URL, a server whose chain does not verify is refused.
  const requireUrl = new URL(tlsUrl); requireUrl.searchParams.set('sslmode', 'require');
  await expect(acquirePostgresWriterLock(requireUrl.toString(), () => {}, { DATABASE_CA_FILE: other })).rejects.toMatchObject({ code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' });
  // A bundle holding the old and the new CA (a Cloud SQL CA rotation) verifies.
  const dir = mkdtempSync(join(tmpdir(), 'kamui-ca-'));
  writeFileSync(join(dir, 'bundle.pem'), readFileSync(other, 'utf8') + readFileSync(right, 'utf8'));
  const rotated = await acquirePostgresWriterLock(tlsUrl, () => {}, { DATABASE_CA_FILE: join(dir, 'bundle.pem') });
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

integration('exclusive lease blocks another API/operator and releases on close', async () => {
  const first = await acquirePostgresWriterLock(url);
  try { await expect(acquirePostgresWriterLock(url)).rejects.toThrow('POSTGRES_WRITER_ALREADY_RUNNING'); }
  finally { await first.close(); }
  const next = await acquirePostgresWriterLock(url);
  await next.close();
});

integration('losing the writer session closes its data pool and forbids reconnection', async () => {
  let lost = 0;
  const lease = await acquirePostgresWriterLock(url, () => { lost++; });
  try {
    await lease.sql`CREATE TABLE lease_probe (id INTEGER PRIMARY KEY)`;
    await sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${db} AND application_name = 'kamui-writer-lease'`;
    const deadline = Date.now() + 8000;
    while (!lost && Date.now() < deadline) await Bun.sleep(10);
    expect(lost).toBe(1);
    const writes = await Promise.allSettled(Array.from({ length: 8 }, (_, id) => lease.sql`INSERT INTO lease_probe (id) VALUES (${id})`));
    expect(writes.every(result => result.status === 'rejected')).toBe(true);
    await expect(lease.sql.begin(tx => tx`INSERT INTO lease_probe (id) VALUES (${99})`)).rejects.toThrow();
    const [{ n }] = await sql`SELECT COUNT(*)::INTEGER AS n FROM lease_probe`;
    expect(n).toBe(0);
    // Another writer can acquire after loss, but the old pool stays permanently closed.
    const replacement = await acquirePostgresWriterLock(url);
    try {
      await replacement.sql`INSERT INTO lease_probe (id) VALUES (${1})`;
      await expect(lease.sql`INSERT INTO lease_probe (id) VALUES (${2})`).rejects.toThrow();
      const [{ n }] = await replacement.sql`SELECT COUNT(*)::INTEGER AS n FROM lease_probe`;
      expect(n).toBe(1);
      expect(lost).toBe(1);
    } finally { await replacement.close(); }
  } finally { await lease.close(); }
});

integration('transactions use the locked session and queue outside queries until commit', async () => {
  const lease = await acquirePostgresWriterLock(url);
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  try {
    const [{ pid }] = await lease.sql`SELECT pg_backend_pid() AS pid`;
    const transaction = lease.sql.begin(async tx => {
      const [{ pid: txPid }] = await tx`SELECT pg_backend_pid() AS pid`;
      expect(txPid).toBe(pid);
      entered();
      await gate;
      await tx`SELECT 1`;
    });
    await started;
    let completed = false;
    const outside = Promise.resolve(lease.sql`SELECT pg_backend_pid() AS pid`).then(rows => {
      completed = true;
      expect(rows[0].pid).toBe(pid);
    });
    await Bun.sleep(25);
    expect(completed).toBe(false);
    release();
    await Promise.all([transaction, outside]);
    expect(completed).toBe(true);
    await expect(acquirePostgresWriterLock(url)).rejects.toThrow('POSTGRES_WRITER_ALREADY_RUNNING');
  } finally { release(); await lease.close(); }
});

integration('version-one upgrade preserves replay state and initializes spending paused', async () => {
  await initializePostgres(sql);
  await sql.unsafe('DROP TABLE funding_debits, funding_control');
  await sql`UPDATE kamui_storage_meta SET value = '1' WHERE key = 'schema_version'`;
  await sql`INSERT INTO registry_used_messages(message, expires) VALUES ('0x777', 9999999999)`;
  await initializePostgres(sql);
  expect((await sql`SELECT value FROM kamui_storage_meta WHERE key = 'schema_version'`)[0].value).toBe('4');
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
  expect((await sql`SELECT value FROM kamui_storage_meta WHERE key = 'schema_version'`)[0].value).toBe('4');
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
