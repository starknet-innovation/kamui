import { expect, test } from 'bun:test';
import {
  acquirePostgresWriterLock,
  acquirePostgresWriterLockWithRetry,
  POSTGRES_CONNECT_RETRY_DELAYS_MS,
  POSTGRES_CONNECT_TIMEOUT_S,
  transientPostgresConnectError,
} from './postgres';

const coded = (code: string) => Object.assign(new Error(code), { code });
const lease = { sql: {} as never, close: async () => {} };

function harness(failures: unknown[]) {
  const calls = { acquire: 0, slept: [] as number[], retries: [] as [number, string][] };
  const options = {
    acquire: (async () => {
      calls.acquire++;
      const failure = failures.shift();
      if (failure) throw failure;
      return lease;
    }) as unknown as typeof acquirePostgresWriterLock,
    sleep: async (ms: number) => {
      calls.slept.push(ms);
    },
    onRetry: (attempt: number, code: string) => {
      calls.retries.push([attempt, code]);
    },
  };
  return { calls, options };
}

test('a connect that times out or is refused at startup is tried again, with backoff, and succeeds (kamui#153)', async () => {
  const { calls, options } = harness([
    coded('ERR_POSTGRES_CONNECTION_TIMEOUT'),
    coded('ERR_POSTGRES_CONNECTION_REFUSED'),
  ]);
  expect(await acquirePostgresWriterLockWithRetry('postgres://unused', () => {}, {}, options)).toBe(lease);
  expect(calls.acquire).toBe(3);
  expect(calls.slept).toEqual([1_000, 2_000]);
  expect(calls.retries).toEqual([
    [1, 'ERR_POSTGRES_CONNECTION_TIMEOUT'],
    [2, 'ERR_POSTGRES_CONNECTION_REFUSED'],
  ]);
});

test('after the last attempt the connection error is thrown; the whole wait stays near a minute', async () => {
  const { calls, options } = harness(Array.from({ length: 9 }, () => coded('ERR_POSTGRES_CONNECTION_TIMEOUT')));
  await expect(acquirePostgresWriterLockWithRetry('postgres://unused', () => {}, {}, options)).rejects.toMatchObject({
    code: 'ERR_POSTGRES_CONNECTION_TIMEOUT',
  });
  expect(calls.acquire).toBe(POSTGRES_CONNECT_RETRY_DELAYS_MS.length + 1);
  const worst =
    calls.acquire * POSTGRES_CONNECT_TIMEOUT_S * 1000 + POSTGRES_CONNECT_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
  expect(worst).toBeGreaterThanOrEqual(60_000);
  expect(worst).toBeLessThanOrEqual(70_000);
});

test('another writer, durability, TLS and authentication refusals fail at once: a retry cannot fix them', async () => {
  for (const failure of [
    new Error('POSTGRES_WRITER_ALREADY_RUNNING'),
    new Error('POSTGRES_DURABILITY_REQUIRED'),
    coded('UNABLE_TO_VERIFY_LEAF_SIGNATURE'),
    coded('ERR_POSTGRES_SERVER_ERROR'),
    new Error('DATABASE_CA_FILE_UNREADABLE'),
  ]) {
    const { calls, options } = harness([failure]);
    await expect(acquirePostgresWriterLockWithRetry('postgres://unused', () => {}, {}, options)).rejects.toBe(failure);
    expect(calls.acquire).toBe(1);
    expect(calls.slept).toEqual([]);
  }
});

test("Bun's own error for an unreachable server is one the startup retries", async () => {
  const error = await acquirePostgresWriterLock('postgres://u:p@127.0.0.1:9/db', () => {}, {}).catch((e) => e);
  expect(transientPostgresConnectError(error)).toBe('ERR_POSTGRES_CONNECTION_REFUSED');
  expect(transientPostgresConnectError(new Error('plain'))).toBeNull();
  expect(transientPostgresConnectError(undefined)).toBeNull();
});
