// The Node.js example's round trip, with the browser and the keychain played by the test.
import { expect, test } from 'bun:test';
import {
  loadConnection,
  storeConnection,
  newKeyPair,
  toFragment,
  type Connection,
} from '@starknetfoundation/kamui-sdk';
import type { ProviderInterface } from 'starknet';
import { connect, renew, type NodeConnectOptions } from '../snippets/node/connect';

const PORT = 18_765;
const origin = `http://localhost:${PORT}`;
const soon = Math.floor(Date.now() / 1000) + 3600;

function setup() {
  const data = new Map<string, string>();
  const store = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
  const spent: Connection = {
    account: '0x1',
    chainId: '0x2',
    classHash: '0x3',
    session: { ...newKeyPair(), validUntil: soon, maxCalls: 1 },
  };
  storeConnection(spent, store);
  // Alive, whatever it has spent: the account counts calls by their nonces.
  const provider = {
    callContract: async () => [`0x${soon.toString(16)}`, '0x1', '0x0', '0x1'],
  } as unknown as ProviderInterface;
  const options: NodeConnectOptions = {
    provider,
    store,
    port: PORT,
    keychainUrl: 'https://keychain.example',
    validUntil: soon + 3600,
    maxCalls: 10,
    calls: [{ to: '0x4', entrypoint: 'ping' }],
  };
  return { data, store, spent, options };
}

test('connect returns a session that is out of calls, and renew gets it more under the same key', async () => {
  const { data, store, spent, options } = setup();
  expect(await connect(options)).toEqual(spent);

  const renewing = renew(spent, options);
  await Bun.sleep(50);
  expect(await (await fetch(`${origin}/start`)).text()).toContain('https://keychain.example/connect#kamui=');
  const { id } = JSON.parse(data.get('kamui.pending')!) as { id: string };
  const answer = toFragment({ v: 1, id, ok: true, account: '0x1', chainId: '0x2', classHash: '0x3' });
  expect(await (await fetch(`${origin}/answer`, { method: 'POST', body: answer })).text()).toContain('Connected');

  const renewed = await renewing;
  expect(renewed.session.publicKey).toBe(spent.session.publicKey);
  expect(renewed.session.maxCalls).toBe(10);
  expect(loadConnection(store)).toEqual(renewed);
});
