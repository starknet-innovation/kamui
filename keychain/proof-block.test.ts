import { expect, test } from 'bun:test';
import { RpcProvider } from 'starknet';
import { proofBlock, proofFetch } from './src/proof-block';

function fixture() {
  const reads: string[] = [];
  const heights: (number | string)[] = [];
  const delays: number[] = [];
  const abort = new AbortController();
  const provider = {
    getChainId: async () => '0x1',
    getBlockNumber: async () => 100 + heights.length,
    getBlockWithTxHashes: async (height: number | string) => {
      heights.push(height);
      return { block_hash: '0x' + height, block_number: height };
    },
    getClassHashAt: async (_: string, hash: string) => {
      reads.push('account ' + hash);
      return '0x1';
    },
    getNonceForAddress: async (_: string, hash: string) => {
      reads.push('nonce ' + hash);
      return hash;
    },
    callContract: async (_: unknown, hash: string) => {
      reads.push('key ' + hash);
      return [hash];
    },
  };
  const run = (chain = 'SN_SEPOLIA') =>
    proofBlock(
      provider as unknown as Parameters<typeof proofBlock>[0],
      chain,
      '0x1',
      '0x2',
      { contractAddress: '0x3', entrypoint: 'get_key' },
      abort.signal,
      async (ms) => {
        delays.push(ms);
      },
    );
  return { provider, heights, reads, delays, run, abort };
}

test('a missing block discards both reads before retrying at a fresh buffered height', async () => {
  const f = fixture();
  const call = f.provider.callContract;
  f.provider.callContract = async (key, hash) => {
    const result = await call(key, hash);
    if (f.heights.length === 1) throw { baseError: { code: 24 } };
    return result;
  };
  const { block, nonce, limbs } = await f.run();
  expect(f.heights).toEqual([94, 95]);
  expect(f.reads).toEqual(['account 0x94', 'nonce 0x94', 'key 0x94', 'account 0x95', 'nonce 0x95', 'key 0x95']);
  expect([block.block_hash, nonce, ...limbs]).toEqual(['0x95', '0x95', '0x95']);
});

test('a deployment newer than the buffered block waits for the account before fetching the key', async () => {
  const f = fixture();
  f.provider.getClassHashAt = async () => {
    if (f.heights.length < 3) throw { baseError: { code: 20 } };
    return '0x1';
  };
  await f.run();
  expect(f.reads).toEqual(['nonce 0x96', 'key 0x96']);
});

test('network retries are bounded and cancellation stops the next attempt', async () => {
  const f = fixture();
  f.provider.callContract = async () => {
    throw new Error('prover: temporary RPC failure');
  };
  await expect(f.run()).rejects.toThrow('temporary RPC failure');
  expect(f.delays).toEqual([2000, 4000, 8000, 12000, 16000]);
  const g = fixture();
  g.provider.callContract = async () => {
    g.abort.abort();
    throw { baseError: { code: 24 } };
  };
  await expect(g.run()).rejects.toThrow();
  expect(g.delays).toEqual([]);
});

test('registry reverts fail immediately and mainnet still reads latest', async () => {
  const f = fixture();
  f.provider.callContract = async () => {
    throw Error('UNKNOWN_KID');
  };
  await expect(f.run()).rejects.toThrow('UNKNOWN_KID');
  expect(f.delays).toEqual([]);
  const g = fixture();
  await g.run('SN_MAIN');
  expect(g.heights).toEqual(['latest']);
});

test('the real RPC client retries a non-JSON gateway failure and a JSON-RPC missing block', async () => {
  let attempts = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const { id, method } = (await request.json()) as { id: number; method: string };
      const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result });
      switch (method) {
        case 'starknet_specVersion':
          return reply('0.10.0');
        case 'starknet_chainId':
          return reply('0x534e5f5345504f4c4941');
        case 'starknet_blockNumber':
          return ++attempts === 1 ? new Response('busy', { status: 503 }) : reply(100);
        case 'starknet_getBlockWithTxHashes':
          return reply({ block_hash: '0x123', block_number: 94 });
        case 'starknet_getClassHashAt':
          return reply('0x42');
        case 'starknet_getNonce':
          return reply('0x1');
        case 'starknet_call':
          if (attempts === 2)
            return Response.json({ jsonrpc: '2.0', id, error: { code: 24, message: 'Block not found' } });
          return reply(['0x5']);
        default:
          return new Response('unexpected', { status: 400 });
      }
    },
  });
  const { signal } = new AbortController();
  try {
    const rpc = new RpcProvider({
      nodeUrl: server.url.href,
      baseFetch: (input, init) => proofFetch(input, init, signal),
    });
    const result = await proofBlock(
      rpc,
      'SN_SEPOLIA',
      '0x1',
      '0x2',
      { contractAddress: '0x3', entrypoint: 'get_key' },
      signal,
      async () => {},
    );
    expect(result.limbs).toEqual(['0x5']);
    expect(attempts).toBe(3);
  } finally {
    server.stop(true);
  }
});
