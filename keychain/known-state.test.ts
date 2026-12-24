// The state a login proof is expected to read, fetched before the first execution. The pipeline and
// the RPC here are the pinned releases' own; the node is made up, and so is the executor: it reads
// a list of slots, stops at the first one it was not given, and refuses a value that is not the
// node's, as the real one does from the proof.
import { describe, expect, test } from 'bun:test';
import { hash } from 'starknet';
import { PROVERS } from './server-config';
import { prepareWithKnownState, provedValue, type StateRpc } from './src/known-state';
import { proveJwtReads, type StorageReads } from './src/proving-reads';

const hex = (v: bigint | number | string) => `0x${BigInt(v).toString(16)}`;
const name = (text: string) => hex(hash.starknetKeccak(text));
const [EXECUTOR, ACCOUNT, REGISTRY, BLOCK] = ['0xe0', '0xa0', '0xb0', '0xb10c'];
/** Sepolia, the hosted class: its storage names have no prefix. */
const FIRST_CLASS = '0x617c76d33e18b19a99a49333a9af850dddd6e790cddaf83ec20d11840b3a2a8';
const LOGIN = {
  account: ACCOUNT,
  classHash: FIRST_CLASS,
  registry: REGISTRY,
  iss: 'https://accounts.google.com',
  kid: 'test-kid',
};
const SECRET = '0x5ec4e7';
const REQUEST = { captured_chain_id: '0x1', transaction: { sender_address: EXECUTOR, calldata: [SECRET] } };

type Storage = Map<string, string>;
type Node = { left: string; right: string } | { child: string; path: string; length: number };

/** A storage trie of made-up node hashes: the shape of a real proof, for a lookup that checks no hash. */
function trie(storage: Storage, salt: string) {
  const nodes = new Map<string, Node>();
  let count = 0;
  const put = (node: Node) => {
    const id = hex(BigInt(hash.starknetKeccak(`${salt} ${count++}`)));
    nodes.set(id, node);
    return id;
  };
  const bits = (key: string) => BigInt(key).toString(2).padStart(251, '0');
  const build = (keys: string[], depth: number): string => {
    if (depth === 251) return storage.get(keys[0]!)!;
    let end = depth;
    while (end < 251 && keys.every((k) => bits(k)[end] === bits(keys[0]!)[end])) end++;
    if (end > depth) {
      const path = hex(`0b${bits(keys[0]!).slice(depth, end)}`);
      return put({ child: build(keys, end), path, length: end - depth });
    }
    const side = (bit: string) =>
      build(
        keys.filter((k) => bits(k)[depth] === bit),
        depth + 1,
      );
    return put({ left: side('0'), right: side('1') });
  };
  const root = storage.size ? build([...storage.keys()], 0) : '0x0';
  return { root, nodes: [...nodes].map(([node_hash, node]) => ({ node_hash, node })) };
}

/** Everything `prove_jwt` reads for this login, with a value for each. */
const expected = proveJwtReads(LOGIN);
const stateOf = (reads: StorageReads[]): Map<string, Storage> =>
  new Map(reads.map((r) => [r.address, new Map(r.keys.map((key, i) => [key, hex(i + 7)]))]));

type Answer = (method: string, params: Record<string, unknown>) => unknown;
/** A node that holds `state`; `change` may replace an answer. */
function node(
  state: Map<string, Storage>,
  change: (method: string, answer: unknown, nth: number) => unknown = (_, a) => a,
) {
  const calls: { method: string; params: unknown }[] = [];
  const tries = new Map([...state].map(([address, storage]) => [address, trie(storage, address)]));
  const answers: Record<string, Answer> = {
    starknet_chainId: () => '0x1',
    starknet_specVersion: () => '0.10.0',
    starknet_getBlockWithTxHashes: () => ({
      status: 'ACCEPTED_ON_L2',
      block_number: 1,
      block_hash: BLOCK,
      parent_hash: '0x1',
      new_root: '0x2',
    }),
    starknet_getNonce: () => '0x0',
    starknet_getClassHashAt: (_, p) => `${p.contract_address}c`,
    starknet_getClass: (_, p) => ({ class: p.class_hash }),
    starknet_getStorageAt: (_, p) => state.get(String(p.contract_address))?.get(String(p.key)) ?? '0x0',
    starknet_getStorageProof: (_, p) => {
      const addresses = p.contract_addresses as string[];
      const storage = p.contracts_storage_keys as { contract_address: string }[];
      return {
        classes_proof: [],
        contracts_proof: {
          nodes: [],
          contract_leaves_data: addresses.map((a) => ({
            class_hash: `${a}c`,
            nonce: '0x0',
            storage_root: tries.get(a)?.root ?? '0x0',
          })),
        },
        contracts_storage_proofs: storage.map((s) => tries.get(s.contract_address)?.nodes ?? []),
        global_roots: { block_hash: BLOCK, classes_tree_root: '0x3', contracts_tree_root: '0x4' },
      };
    },
  };
  const count = (method: string) => calls.filter((c) => c.method === method).length;
  const transport = async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    const answer = change(method, answers[method]!(method, params), count(method));
    return answer instanceof Error ? { error: { code: -32603, message: answer.message } } : { result: answer };
  };
  return { transport, calls, count };
}

/** Stands in for `public_preexecute`: needs `reads`, in this order, with the values of `state`. */
function executor(state: Map<string, Storage>, reads: StorageReads[]) {
  let runs = 0;
  const parse = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes));
  const miss = (read: object) => new Error(`BROWSER_STATE_MISS:${JSON.stringify(read)}`);
  const prepare = (proofInput: Uint8Array, classInput: Uint8Array) => {
    runs++;
    const { query, storage_reads } = parse(proofInput);
    const classes = parse(classInput).map((c: { class_hash: string }) => c.class_hash);
    const values = new Map(
      storage_reads.map((r: { address: string; key: string; value: string }) => [`${r.address} ${r.key}`, r.value]),
    );
    for (const { address, keys } of reads) {
      if (!query.contract_addresses.includes(address)) throw miss({ kind: 'class_hash', address });
      if (!classes.includes(`${address}c`)) throw new Error('class missing');
      const key = keys.find((k) => !values.has(`${address} ${k}`));
      if (key) throw miss({ kind: 'storage', address, key });
    }
    for (const [at, value] of values) {
      const [address, key] = String(at).split(' ') as [string, string];
      if ((state.get(address)?.get(key) ?? '0x0') !== value) throw new Error('storage value does not match the proof');
    }
    const read = reads.flatMap((r) => r.keys.map((key) => values.get(`${r.address} ${key}`)));
    return JSON.stringify({ hints: read, execution: {} });
  };
  return { prepare, runs: () => runs };
}

for (const { dir } of new Map(Object.values(PROVERS).map((p) => [p.dir, p])).values()) {
  describe(`the pinned pipeline of ${dir} with the expected state`, async () => {
    const { AnchoredRpc } = await import(`./${dir}/anchored-rpc.mjs`);
    const { preparePublicInvocation } = await import(`./${dir}/public-pipeline.mjs`);

    /** One run against `state`, whose executor needs `actual`, told to expect `reads` (nothing: today's pipeline). */
    async function run(options: {
      actual?: StorageReads[];
      reads?: StorageReads[];
      change?: Parameters<typeof node>[1];
    }) {
      const actual = options.actual ?? expected;
      const state = stateOf(actual);
      const served = node(state, options.change);
      const execution = executor(state, actual);
      const rpc: StateRpc & { resolve(): Promise<unknown> } = new AnchoredRpc(served.transport);
      await rpc.resolve();
      const { result } = options.reads
        ? await prepareWithKnownState(preparePublicInvocation, execution.prepare, rpc, REQUEST, options.reads)
        : await preparePublicInvocation(execution.prepare, rpc, REQUEST);
      return { hints: result.hints, runs: execution.runs(), calls: served.calls, count: served.count };
    }

    test('runs the executor once, on one proof and no single storage read, with the same result', async () => {
      const before = await run({});
      const after = await run({ reads: expected });
      expect(after.hints).toEqual(before.hints);
      expect(before.runs).toBe(31);
      expect(before.count('starknet_getStorageAt')).toBe(28);
      expect(before.count('starknet_getStorageProof')).toBe(31);
      expect(after.runs).toBe(1);
      expect(after.count('starknet_getStorageAt')).toBe(0);
      expect(after.count('starknet_getStorageProof')).toBe(1);
      expect(after.calls).toHaveLength(13);
    });

    test('names the same contracts, classes and slots to the node as before, and nothing of the request', async () => {
      const last = (calls: { method: string; params: unknown }[]) =>
        calls.filter((c) => c.method === 'starknet_getStorageProof').at(-1);
      const before = await run({});
      const after = await run({ reads: expected });
      expect(last(after.calls)).toEqual(last(before.calls)!);
      expect(JSON.stringify(after.calls)).not.toContain(SECRET);
    });

    test('a read nobody expected is fetched on demand, one more run for each', async () => {
      const more = [expected[0]!, { address: ACCOUNT, keys: [...expected[1]!.keys, name('original_aud'), '0x77'] }];
      const after = await run({ actual: more, reads: expected });
      expect(after.hints).toEqual((await run({ actual: more })).hints);
      expect(after.runs).toBe(3);
      expect(after.count('starknet_getStorageAt')).toBe(2);
    });

    test('a wrong expectation costs an extra key in the proof and changes nothing else', async () => {
      const wrong = proveJwtReads({ ...LOGIN, kid: 'another-kid' });
      const before = await run({});
      const after = await run({ reads: wrong });
      expect(after.hints).toEqual(before.hints);
      // The account's three slots were right; the 25 of the key are read on demand.
      expect(after.runs).toBe(26);
      expect(after.count('starknet_getStorageAt')).toBe(25);
    });

    test('a contract that is not the one expected is found on demand', async () => {
      const elsewhere = proveJwtReads({ ...LOGIN, registry: '0xb1' });
      const after = await run({ reads: elsewhere });
      expect(after.hints).toEqual((await run({})).hints);
    });

    test('when the reads up front fail, the pipeline runs as it does today', async () => {
      const refused = await run({
        reads: expected,
        change: (method, answer, nth) =>
          method === 'starknet_getStorageProof' && nth === 1 ? new Error('unavailable') : answer,
      });
      expect(refused.hints).toEqual((await run({})).hints);
      expect(refused.runs).toBe(31);
    });

    test('a false value in the first proof is refused by the executor, then read as today', async () => {
      const lied = await run({
        reads: expected,
        change: (method, answer, nth) => {
          if (method !== 'starknet_getStorageProof' || nth !== 1) return answer;
          const proof = structuredClone(answer) as { contracts_storage_proofs: { node: { child?: string } }[][] };
          for (const { node: n } of proof.contracts_storage_proofs.flat()) if (n.child === '0x7') n.child = '0x666';
          return proof;
        },
      });
      expect(lied.hints).toEqual((await run({})).hints);
      expect(lied.runs).toBe(32);
    });

    test('a proof without its storage nodes leaves the values to single reads', async () => {
      const bare = await run({
        reads: expected,
        change: (method, answer, nth) =>
          method === 'starknet_getStorageProof' && nth === 1
            ? { ...(answer as object), contracts_storage_proofs: [[], []] }
            : answer,
      });
      expect(bare.hints).toEqual((await run({})).hints);
      expect(bare.runs).toBe(1);
      expect(bare.count('starknet_getStorageAt')).toBe(28);
    });
  });
}

describe('a value looked up in a storage proof', () => {
  const storage: Storage = new Map([
    ['0x5', '0x51'],
    ['0x6', '0x61'],
    [hex((1n << 251n) - 1n), '0x71'],
  ]);
  const { root, nodes } = trie(storage, 'lookup');
  const byHash = new Map(nodes.map((n) => [n.node_hash, n.node]));
  test('is the leaf of a set key, and zero for a key the path rules out', () => {
    for (const [key, value] of storage) expect(provedValue(byHash, root, key)).toBe(value);
    for (const key of ['0x0', '0x4', '0x7', '0x500']) expect(provedValue(byHash, root, key)).toBe('0x0');
    expect(provedValue(new Map(), '0x0', '0x5')).toBe('0x0');
  });
  test('is unknown where the proof stops short', () => {
    expect(provedValue(new Map(), root, '0x5')).toBeUndefined();
    byHash.delete([...byHash].find(([, n]) => 'child' in n && n.child === '0x51')?.[0] ?? '');
    expect(provedValue(byHash, root, '0x5')).toBeUndefined();
  });
});

describe('the slots prove_jwt reads', () => {
  test('are the 25 of the registered key, by issuer and key id, and three of the account', () => {
    const [registry, account] = expected as [StorageReads, StorageReads];
    expect(registry.address).toBe(REGISTRY);
    expect(registry.keys).toHaveLength(25);
    expect(registry.keys.map((key, i) => BigInt(key) - BigInt(i))).toEqual(Array(25).fill(BigInt(registry.keys[0]!)));
    expect(account.address).toBe(ACCOUNT);
    expect(account.keys).toEqual(['last_recovery', 'identity', 'Owners_anchor'].map(name));
  });
  test('differ by issuer and by key id', () => {
    const bases = [LOGIN, { ...LOGIN, kid: 'other' }, { ...LOGIN, iss: 'https://appleid.apple.com' }].map(
      (login) => proveJwtReads(login)[0]!.keys[0],
    );
    expect(new Set(bases).size).toBe(3);
  });
  test('for the next class are the ones its source reads: a field read there and not listed here fails', async () => {
    const contracts = `${import.meta.dir}/../contracts`;
    const classes = (await Bun.file(`${contracts}/next-account-classes.txt`).text()).trim().split('\n');
    const source = await Bun.file(`${contracts}/src/social/component.cairo`).text();
    const start = source.lastIndexOf('fn prove_jwt(');
    const body = source.slice(start, source.indexOf('fn recover(', start));
    const fields = [...body.matchAll(/self\.(\w+)\.read\(\)/g)].map((m) => m[1]!);
    expect(fields).toContain('Social_identity');
    for (const classHash of classes) {
      const keys = proveJwtReads({ ...LOGIN, classHash })[1]!.keys;
      // The original application is read only for a token of another one.
      const listed = [...fields.filter((field) => field !== 'Social_original_aud'), 'Owners_anchor'].map(name);
      expect(keys.toSorted()).toEqual(listed.toSorted());
    }
  });
  test('for a Discord token are the one hash of its key, in the map the registry keeps them in', async () => {
    const login = { ...LOGIN, iss: 'https://discord.com' };
    const [discord] = proveJwtReads(login) as [StorageReads];
    expect(discord.keys).toHaveLength(1);
    const registry = await Bun.file(`${import.meta.dir}/../contracts/src/jwt/registry.cairo`).text();
    expect(registry).toContain('keys_4096: Map<(felt252, felt252), felt252>,');
    expect(discord.keys[0]).not.toBe(proveJwtReads(LOGIN)[0]!.keys[0]);
  });
});
