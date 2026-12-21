import { describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { openBackendStorage, sameBinding } from './backend-storage';
import { setLogSink } from '../log';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const url = process.env.KAMUI_TEST_POSTGRES_URL;
const binding = '0x534e5f5345504f4c4941:0x123';

test('PostgreSQL factory refuses ambiguous SQLite paths before opening any store', async () => {
  await expect(openBackendStorage({ STORAGE_BACKEND: 'postgres', DATABASE_URL: 'postgres://localhost/unused', REGISTRY_DB: '/unused/registry.sqlite' }, binding, () => {})).rejects.toThrow('SQLITE_PATHS_WITH_POSTGRES');
  await expect(openBackendStorage({ STORAGE_BACKEND: 'postgres' }, binding, () => {})).rejects.toThrow('DATABASE_URL_REQUIRED');
});

test('a leftover REGISTRY_JOURNAL_MODE other than DELETE is logged as ignored', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kamui-journal-'));
  const lines: string[] = [];
  const previous = setLogSink((line) => { lines.push(line); });
  try {
    const obsoleteValue = 'invalid-mode-test-value';
    const storage = await openBackendStorage({ REGISTRY_DB: join(dir, 'registry.sqlite'), REGISTRY_JOURNAL_MODE: obsoleteValue }, binding, () => {});
    expect((storage.store as { journalMode: string }).journalMode).toBe('delete');
    await storage.close();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: 'registry_journal_mode_ignored', used: 'DELETE' });
    expect(lines[0]).not.toContain(obsoleteValue);
    lines.length = 0;
    await (await openBackendStorage({ REGISTRY_DB: join(dir, 'registry.sqlite'), REGISTRY_JOURNAL_MODE: 'delete' }, binding, () => {})).close();
    expect(lines).toHaveLength(0);
  } finally {
    setLogSink(previous);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a recovery store bound to a legacy class opens with its binding unchanged, and logged; any other binding refuses', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kamui-legacy-binding-'));
  const env = { REGISTRY_DB: join(dir, 'registry.sqlite'), RECOVERY_DB: join(dir, 'recovery.sqlite') };
  const lines: string[] = [];
  const previous = setLogSink((line) => { lines.push(line); });
  try {
    await (await openBackendStorage(env, '0x534e5f5345504f4c4941:0x1', () => {})).close();
    await expect(openBackendStorage(env, '0x534e5f5345504f4c4941:0x2', () => {})).rejects.toThrow('RECOVERY_DB_NETWORK_MISMATCH');
    await (await openBackendStorage(env, { current: '0x534e5f5345504f4c4941:0x2', legacy: ['0x534e5f5345504f4c4941:0x1'] }, () => {})).close();
    expect(lines.map((line) => JSON.parse(line))).toEqual([expect.objectContaining({ event: 'recovery_db_legacy_binding', binding: '0x534e5f5345504f4c4941:0x1', current: '0x534e5f5345504f4c4941:0x2' })]);
    // Not rewritten: the image from before the class change (current 0x1, no legacy list) still opens it after a rollback.
    await (await openBackendStorage(env, '0x534e5f5345504f4c4941:0x1', () => {})).close();
    await expect(openBackendStorage(env, { current: '0x534e5f5345504f4c4941:0x3', legacy: ['0x534e5f5345504f4c4941:0x2'] }, () => {})).rejects.toThrow('RECOVERY_DB_NETWORK_MISMATCH');
  } finally {
    setLogSink(previous);
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(['registry.sqlite', 'recovery.sqlite'])('converting %s from WAL can be retried after closing another connection', async (file) => {
  const dir = mkdtempSync(join(tmpdir(), 'kamui-wal-'));
  const path = join(dir, file);
  const env = { REGISTRY_DB: join(dir, 'registry.sqlite'), RECOVERY_DB: join(dir, 'recovery.sqlite') };
  try {
    const existing = new Database(path);
    try {
      existing.exec('PRAGMA journal_mode = WAL; CREATE TABLE example (value TEXT); INSERT INTO example VALUES (\'retained\')');
      await expect(openBackendStorage(env, binding, () => {})).rejects.toThrow('SQLITE_JOURNAL_MODE_BUSY');
    } finally { existing.close(); }

    await (await openBackendStorage(env, binding, () => {})).close();
    const reopened = new Database(path, { readonly: true });
    try {
      expect(reopened.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
      expect(reopened.query('SELECT value FROM example').get()).toEqual({ value: 'retained' });
    } finally { reopened.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

describe.skipIf(!url)('PostgreSQL backend storage factory (explicit disposable database)', () => {
  test('initializes shared stores, rejects a concurrent writer and preserves data on reopen', async () => {
    const database = 'kamui_factory_' + randomUUID().replaceAll('-', '');
    const admin = new SQL(url!);
    let inspector: SQL | undefined;
    let first: Awaited<ReturnType<typeof openBackendStorage>> | undefined;
    let reopened: Awaited<ReturnType<typeof openBackendStorage>> | undefined;
    let leaseLost = 0;
    try {
      await admin.unsafe(`CREATE DATABASE "${database}"`);
      const target = new URL(url!);
      target.pathname = '/' + database;
      const env = { STORAGE_BACKEND: 'postgres', DATABASE_URL: target.toString(), REGISTRY_JOURNAL_MODE: 'WAL' };
      const lines: string[] = [];
      const previous = setLogSink((line) => { lines.push(line); });
      try {
        first = await openBackendStorage(env, binding, () => { leaseLost++; });
      } finally { setLogSink(previous); }
      expect(lines.map((line) => JSON.parse(line).event)).not.toContain('registry_journal_mode_ignored');
      expect(first.backend).toBe('postgres');
      expect(first.recoveryJobs.durable).toBe(true);
      expect(first.store.journalMode).toBe('postgresql');
      inspector = new SQL(target.toString());
      expect((await inspector`SELECT value FROM kamui_storage_meta WHERE key = 'schema_version'`)[0].value).toBe('3');
      expect((await inspector`SELECT value FROM recovery_meta WHERE key = 'binding'`)[0].value).toBe(binding);
      const now = 1_800_000_000;
      const session = { publicKey: '0x2', origin: 'https://app.example', validUntil: now + 3600, maxCalls: 2, maxFeePerTx: '0x0', calls: [], limits: [] };
      expect(await first.store.put('0x1', session, now)).toBe(true);
      expect(await first.store.useOnce('0xabc', now + 300, now)).toBe(true);
      await expect(openBackendStorage(env, binding, () => {})).rejects.toThrow('POSTGRES_WRITER_ALREADY_RUNNING');
      await first.close();
      first = undefined;
      // A wrong network/class cannot silently adopt this persisted database.
      await expect(openBackendStorage(env, 'different-binding', () => {})).rejects.toThrow('RECOVERY_DB_NETWORK_MISMATCH');
      reopened = await openBackendStorage(env, binding, () => { leaseLost++; });
      expect(await reopened.store.list('0x1', now)).toEqual([{ ...session, createdAt: now }]);
      expect(await reopened.store.useOnce('0xabc', now + 300, now)).toBe(false);
      expect(leaseLost).toBe(0);
    } finally {
      await first?.close();
      await reopened?.close();
      await inspector?.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      await admin.close();
    }
  });
});

test('bindings compare the class as a felt, so a legacy hash written with other padding or case still matches', () => {
  expect(sameBinding('0x534e5f4d41494e:0x0abc', '0x534e5f4d41494e:0xABC')).toBe(true);
  expect(sameBinding('0x534e5f4d41494e:0xabc', '0x534e5f5345504f4c4941:0xabc')).toBe(false);
  expect(sameBinding('0x534e5f4d41494e:0xabc', '0x534e5f4d41494e:0xabd')).toBe(false);
  expect(sameBinding('not-a-binding', 'not-a-binding')).toBe(true);
  // A class part that is not a felt (test fixtures) still matches itself, and nothing else.
  expect(sameBinding('chain:class', 'chain:class')).toBe(true);
  expect(sameBinding('chain:class', 'other-chain:class')).toBe(false);
  expect(sameBinding('chain:class', 'chain:other')).toBe(false);
});
