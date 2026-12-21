import { afterEach, expect, test } from 'bun:test';
import { makeProvider } from './env';

const PRIMARY = 'https://primary.invalid/rpc';
const FALLBACK = 'https://fallback.invalid/rpc';
const original = { fetch: globalThis.fetch, rpc: process.env.RPC_URL, fallback: process.env.RPC_FALLBACK_URL };

afterEach(() => {
  globalThis.fetch = original.fetch;
  if (original.rpc === undefined) delete process.env.RPC_URL;
  else process.env.RPC_URL = original.rpc;
  if (original.fallback === undefined) delete process.env.RPC_FALLBACK_URL;
  else process.env.RPC_FALLBACK_URL = original.fallback;
});

function node(responses: Record<string, () => Response | Promise<Response>>) {
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input); calls.push(url);
    return responses[url]!();
  }) as typeof fetch;
  return calls;
}

const chain = () => Response.json({ jsonrpc: '2.0', id: 1, result: '0x534e5f5345504f4c4941' });

test('uses only the primary node when it answers', async () => {
  process.env.RPC_URL = PRIMARY; process.env.RPC_FALLBACK_URL = FALLBACK;
  const calls = node({ [PRIMARY]: chain });
  expect(await makeProvider().getChainId()).toBe('0x534e5f5345504f4c4941');
  expect(calls).toEqual([PRIMARY]);
});

test('falls back once on rate limiting, server errors and unreachable nodes', async () => {
  process.env.RPC_URL = PRIMARY; process.env.RPC_FALLBACK_URL = FALLBACK;
  for (const failure of [
    () => new Response('{"jsonrpc":"2.0","id":1,"error":{"code":-32005,"message":"limit"}}', { status: 429 }),
    () => new Response('bad gateway', { status: 502 }),
    () => Promise.reject(new TypeError('unreachable')),
  ]) {
    const calls = node({ [PRIMARY]: failure, [FALLBACK]: chain });
    expect(await makeProvider().getChainId()).toBe('0x534e5f5345504f4c4941');
    expect(calls).toEqual([PRIMARY, FALLBACK]);
  }
});

test('does not retry JSON-RPC errors or fall back without a configured fallback', async () => {
  process.env.RPC_URL = PRIMARY; process.env.RPC_FALLBACK_URL = FALLBACK;
  let calls = node({ [PRIMARY]: () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: 20, message: 'Contract not found' } }) });
  await expect(makeProvider().getClassHashAt('0x1')).rejects.toThrow();
  expect(calls).toEqual([PRIMARY]);

  delete process.env.RPC_FALLBACK_URL;
  calls = node({ [PRIMARY]: () => new Response('limit', { status: 429 }) });
  await expect(makeProvider().getChainId()).rejects.toThrow();
  expect(calls).toEqual([PRIMARY]);
});

test('single-attempt transport disables fallback and redirects', async () => {
  process.env.RPC_URL = PRIMARY; process.env.RPC_FALLBACK_URL = FALLBACK;
  const calls: { url: string; redirect?: RequestRedirect }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), redirect: init?.redirect });
    return new Response('bad gateway', { status: 502 });
  }) as typeof fetch;
  await expect(makeProvider({ singleAttempt: true }).getChainId()).rejects.toThrow();
  expect(calls).toEqual([{ url: PRIMARY, redirect: 'error' }]);
});

test('API invoke broadcasts keep an ambiguous primary answer and reads can still use the fallback', async () => {
  process.env.RPC_URL = PRIMARY;
  process.env.RPC_FALLBACK_URL = FALLBACK;
  const calls: { url: string; redirect?: RequestRedirect }[] = [];
  const invalidNonce = (status = 200) =>
    Response.json({ jsonrpc: '2.0', id: 1, error: { code: 52, message: 'Invalid transaction nonce' } }, { status });
  const provider = makeProvider({ singleAttemptInvoke: true });
  const transaction = {} as Parameters<typeof provider.invokeSignedTx>[0];
  for (const fail of [
    () => Promise.reject(new Error('socket hang up')),
    () => invalidNonce(502),
  ]) {
    calls.length = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, redirect: init?.redirect });
      return url === PRIMARY ? fail() : invalidNonce();
    }) as typeof fetch;
    await expect(provider.invokeSignedTx(transaction)).rejects.toThrow(/socket hang up|HTTP 502/);
    expect(calls).toEqual([{ url: PRIMARY, redirect: 'error' }]);
  }

  const refused = node({ [PRIMARY]: invalidNonce });
  await expect(provider.invokeSignedTx(transaction)).rejects.toMatchObject({ code: 52 });
  expect(refused).toEqual([PRIMARY]);

  const read = node({ [PRIMARY]: () => new Response(null, { status: 502 }), [FALLBACK]: chain });
  expect(await provider.getChainId()).toBe('0x534e5f5345504f4c4941');
  expect(read).toEqual([PRIMARY, FALLBACK]);
});
