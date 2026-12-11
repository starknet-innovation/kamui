import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureSqlite } from './sqlite';

test('a file database ends in DELETE mode and an in-memory one in memory mode', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kamui-sqlite-'));
  try {
    const file = new Database(join(dir, 'x.sqlite'), { create: true });
    configureSqlite(file);
    expect(file.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
    file.close();
    const memory = new Database(':memory:');
    configureSqlite(memory);
    expect(memory.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'memory' });
    memory.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a journal mode SQLite kept without an error is refused, and the database is closed', () => {
  let closed = false;
  const db = {
    exec() {},
    query: () => ({ get: () => ({ journal_mode: 'wal' }) }),
    close() { closed = true; },
  } as unknown as Database;
  expect(() => configureSqlite(db)).toThrow('SQLITE_JOURNAL_MODE_UNCHANGED');
  expect(closed).toBe(true);
});
