// The popup example after a blocked popup: the keychain's answer comes back in the page's address.
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { beginConnect, beginExecute, outsideExecutionCall, toFragment } from '@starknetfoundation/kamui-sdk';

const storage = new Map<string, string>();
const localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
};
const location = { origin: 'https://game.example', pathname: '/', hash: '', search: '' };
const history = { state: null, replaceState: () => void (location.hash = '') };
const originalGlobals = Object.getOwnPropertyDescriptors(globalThis);
const request = { keychainUrl: 'https://keychain.example', redirectUri: 'https://game.example/' };
const call = { contractAddress: '0x4', entrypoint: 'upgrade', calldata: [] };
const pendingId = (key: string) => (JSON.parse(storage.get(key)!) as { id: string }).id;

beforeEach(() => {
  storage.clear();
  location.hash = '';
  const window = { location, history, opener: null, close() {}, addEventListener() {}, removeEventListener() {} };
  for (const [key, value] of Object.entries({ window, location, history, localStorage }))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
});

afterEach(() => {
  mock.restore();
  for (const key of ['window', 'location', 'history', 'localStorage']) {
    const original = originalGlobals[key as keyof typeof originalGlobals];
    if (original) Object.defineProperty(globalThis, key, original);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

const start = async () => (await import('../snippets/popup/connect')).start();

test('an approved transaction is sent, once, and leaves the address', async () => {
  const signed = outsideExecutionCall('0x1', [call], 7n, { executeBefore: Math.floor(Date.now() / 1000) + 600 }, [
    '0x5',
    '0x6',
  ]);
  beginExecute({ ...request, calls: [call], send: 'app' }, localStorage);
  location.hash = toFragment({
    v: 1,
    id: pendingId('kamui.pending.execute'),
    ok: true,
    account: '0x1',
    calldata: signed.calldata as string[],
  });
  const fetched = spyOn(globalThis, 'fetch').mockImplementation((async () =>
    Response.json({ transaction_hash: '0xabc' })) as unknown as typeof fetch);
  const page = await start();
  expect(location.hash).toBe('');
  expect(page?.error).toBeNull();
  expect(await page?.sent).toBe('0xabc');
  expect(fetched).toHaveBeenCalledTimes(1);
  expect(await (await start())?.sent).toBeNull();
  expect(fetched).toHaveBeenCalledTimes(1);
});

test('an approval the user left unanswered does not lose a later connection, or its refusal', async () => {
  const later = {
    ...request,
    validUntil: Math.floor(Date.now() / 1000) + 3600,
    maxCalls: 1,
    calls: [{ to: '0x4', entrypoint: 'move' }],
  };
  beginExecute({ ...request, calls: [call], send: 'app' }, localStorage);
  beginConnect(later, localStorage);
  location.hash = toFragment({
    v: 1,
    id: pendingId('kamui.pending'),
    ok: true,
    account: '0x1',
    chainId: '0x2',
    classHash: '0x3',
  });
  const page = await start();
  expect(page?.error).toBeNull();
  expect(page?.connection?.account).toBe('0x1');

  beginConnect(later, localStorage);
  location.hash = toFragment({ v: 1, id: pendingId('kamui.pending'), ok: false, error: 'denied by the user' });
  expect((await start())?.error).toBe('keychain: denied by the user');
});

test('a refused approval is reported', async () => {
  beginExecute({ ...request, calls: [call], send: 'app' }, localStorage);
  location.hash = toFragment({
    v: 1,
    id: pendingId('kamui.pending.execute'),
    ok: false,
    error: 'cancelled by the user',
  });
  expect((await start())?.error).toBe('keychain: cancelled by the user');
});

test('a refusal is reported and leaves the address', async () => {
  beginConnect(
    {
      ...request,
      validUntil: Math.floor(Date.now() / 1000) + 3600,
      maxCalls: 1,
      calls: [{ to: '0x4', entrypoint: 'move' }],
    },
    localStorage,
  );
  location.hash = toFragment({ v: 1, id: pendingId('kamui.pending'), ok: false, error: 'denied by the user' });
  const page = await start();
  expect(page?.connection).toBeNull();
  expect(page?.error).toBe('keychain: denied by the user');
  expect(location.hash).toBe('');
});
