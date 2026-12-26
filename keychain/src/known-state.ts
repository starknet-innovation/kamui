// Hands the pinned pipeline the state a transaction is expected to read before the first execution.
//
// prover/<release>/public-pipeline.mjs runs the executor until it misses a read, fetches that one,
// asks for a new storage proof and starts again, compiling every class each time. It takes the
// executor and the RPC as arguments, so this wraps both: while an expected read is absent the
// executor is not run and the read is reported as missed at once, and the answers come from one
// storage proof fetched up front. The pipeline itself, its checks and the executor are unchanged:
// each value is authenticated against the block's state root as before, and a read that was not
// expected is a real miss, handled as before.
import type { StorageReads } from './proving-reads';

type Head = { class_hash: string; nonce: string };
type ProofNode = { left: string; right: string } | { child: string; path: string; length: number };
type NodeList = { node_hash: string; node: ProofNode }[];
type Query = {
  class_hashes: string[];
  contract_addresses: string[];
  contracts_storage_keys: { contract_address: string; storage_keys: string[] }[];
};
type StorageProof = {
  contracts_proof: { contract_leaves_data: (Head & { storage_root?: string | null })[] };
  contracts_storage_proofs: NodeList[];
};
type Read = { kind: string; address: string; key?: string };

/** The parts of the pinned AnchoredRpc (anchored-rpc.mjs) the pipeline uses. */
export type StateRpc = {
  readonly anchor: unknown;
  read(request: Read): Promise<{ value: string }>;
  getClass(classHash: string): Promise<unknown>;
  getStorageProof(query: Query): Promise<{ proof: StorageProof }>;
  capture(): Promise<{ sha256: string }>;
};
type Prepare = (proofInput: Uint8Array, classInput: Uint8Array, request: Uint8Array) => string;
export type Prepared = { result: { hints: unknown; execution: unknown }; capture: { sha256: string } };
/** `preparePublicInvocation` of the pinned public-pipeline.mjs. */
type Pipeline = (prepare: Prepare, rpc: StateRpc, request: unknown) => Promise<Prepared>;

export type KnownState = {
  heads: Map<string, Head>;
  classes: Map<string, unknown>;
  query: Query;
  answer: { proof: StorageProof };
};

const felt = (value: string) => `0x${BigInt(value).toString(16)}`;
const ZERO = '0x0';
const KEY_BITS = 251;

/**
 * The value a storage proof holds for a key: zero where the path shows that the key is not set,
 * undefined where the proof does not reach it. The executor checks the hashes; this only looks up.
 */
export function provedValue(nodes: Map<string, ProofNode>, root: string, key: string): string | undefined {
  const path = BigInt(key);
  let at = root;
  let left = KEY_BITS;
  while (left > 0) {
    if (at === ZERO) return ZERO;
    const node = nodes.get(at);
    if (!node) return undefined;
    if ('left' in node) {
      left -= 1;
      at = felt((path >> BigInt(left)) & 1n ? node.right : node.left);
      continue;
    }
    left -= node.length;
    if (left < 0) return undefined;
    if (((path >> BigInt(left)) & ((1n << BigInt(node.length)) - 1n)) !== BigInt(node.path)) return ZERO;
    at = felt(node.child);
  }
  return at;
}

/** The contracts and classes, then one proof for everything, each step in parallel. */
export async function fetchKnownState(rpc: StateRpc, sender: string, reads: StorageReads[]): Promise<KnownState> {
  const addresses = [...new Set([sender, ...reads.map((r) => r.address)].map(felt))].sort();
  const heads = new Map(
    await Promise.all(
      addresses.map(async (address): Promise<[string, Head]> => {
        const [classHash, nonce] = await Promise.all([
          rpc.read({ kind: 'class_hash', address }),
          rpc.read({ kind: 'nonce', address }),
        ]);
        return [address, { class_hash: felt(classHash.value), nonce: felt(nonce.value) }];
      }),
    ),
  );
  const hashes = [...new Set([...heads.values()].map((h) => h.class_hash))].filter((h) => h !== ZERO).sort();
  // In the order the pipeline asks, so that its own query can be recognised.
  const query: Query = {
    class_hashes: hashes,
    contract_addresses: addresses,
    contracts_storage_keys: reads
      .map((r) => ({ contract_address: felt(r.address), storage_keys: [...new Set(r.keys.map(felt))].sort() }))
      .sort((a, b) => a.contract_address.localeCompare(b.contract_address)),
  };
  const [answer, classes] = await Promise.all([
    rpc.getStorageProof(query),
    Promise.all(hashes.map(async (hash): Promise<[string, unknown]> => [hash, await rpc.getClass(hash)])),
  ]);
  return { heads, classes: new Map(classes), query, answer };
}

/** The values of the expected slots, from the proof. */
function provedValues({ query, answer }: KnownState): Map<string, string> {
  const values = new Map<string, string>();
  query.contracts_storage_keys.forEach(({ contract_address, storage_keys }, i) => {
    const leaf = answer.proof.contracts_proof.contract_leaves_data[query.contract_addresses.indexOf(contract_address)];
    if (!leaf?.storage_root) return;
    const root = felt(leaf.storage_root);
    const nodes = new Map(answer.proof.contracts_storage_proofs[i]!.map((n) => [felt(n.node_hash), n.node]));
    for (const key of storage_keys) {
      const value = provedValue(nodes, root, key);
      if (value !== undefined) values.set(`${contract_address} ${key}`, value);
    }
  });
  return values;
}

/** The executor and the RPC as the pipeline sees them once the expected state is here. */
function withKnownState(prepare: Prepare, rpc: StateRpc, known: KnownState): { prepare: Prepare; rpc: StateRpc } {
  const values = provedValues(known);
  const expected: Read[] = known.query.contracts_storage_keys.flatMap(({ contract_address, storage_keys }) =>
    storage_keys.map((key) => ({ address: contract_address, key, kind: 'storage' })),
  );
  const wanted = JSON.stringify(known.query);
  // The pipeline asks for a proof before each execution, naming every read it holds so far.
  let next: Read | undefined;
  const pending = (query: Query) => {
    const held = new Set(
      query.contracts_storage_keys.flatMap((c) => c.storage_keys.map((key) => `${c.contract_address} ${key}`)),
    );
    return expected.find((read) => !held.has(`${read.address} ${read.key}`));
  };
  /** Only what the pipeline looks at before it calls the executor, which is not run on this. */
  const placeholder = (query: Query): StorageProof => ({
    contracts_proof: { contract_leaves_data: query.contract_addresses.map((a) => known.heads.get(a)!) },
    contracts_storage_proofs: [],
  });
  return {
    prepare: (...input) => {
      if (next) throw new Error(`BROWSER_STATE_MISS:${JSON.stringify(next)}`);
      return prepare(...input);
    },
    rpc: {
      get anchor() {
        return rpc.anchor;
      },
      async read(request) {
        const value = request.kind === 'storage' ? values.get(`${request.address} ${request.key}`) : undefined;
        return value === undefined ? rpc.read(request) : { value };
      },
      getClass: async (classHash) => known.classes.get(classHash) ?? rpc.getClass(classHash),
      async getStorageProof(query) {
        next = pending(query);
        if (next) return { proof: placeholder(query) };
        return JSON.stringify(query) === wanted ? known.answer : rpc.getStorageProof(query);
      },
      capture: () => rpc.capture(),
    },
  };
}

/**
 * The pinned pipeline with the expected state fetched first. Whatever goes wrong with that, a read
 * that fails or a run that ends in an error, leads to the pipeline exactly as it is without it.
 * `fetched` is that state when the caller already asked for it, with the same `rpc`.
 */
export async function prepareWithKnownState(
  pipeline: Pipeline,
  prepare: Prepare,
  rpc: StateRpc,
  request: { transaction: { sender_address: string } },
  reads: StorageReads[],
  fetched: Promise<KnownState> = fetchKnownState(rpc, request.transaction.sender_address, reads),
): Promise<Prepared> {
  try {
    const known = await fetched;
    const wrapped = withKnownState(prepare, rpc, known);
    return await pipeline(wrapped.prepare, wrapped.rpc, request);
  } catch {
    return pipeline(prepare, rpc, request);
  }
}
