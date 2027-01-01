// Kamui adapter for the pinned Apache-2.0 SNIP-36 runtime. All witnesses stay in memory.
import { CallData, byteArray, hash, RpcError, RpcProvider, num } from 'starknet';
import { DISCORD_CERTS, DISCORD_ISS, discordModulus, limbs4096, rsa4096Witness } from '@kamui/shared/discord';
import { init, rsa2048Sha256CalldataBuilder } from 'garaga';
import { DEFAULT_PROVER, hasThreads, MAINNET_PROVER_RPC, PROVERS, type ProverName, SEPOLIA_PROVER_RPC, SEPOLIA_PROVER_RPC_FALLBACK } from '../server-config';
import { assertTokenLastsForProving, clientProofFacts, decodeIdToken, identity, recoveryMessage, V2_HEADER, V2_HEADER_9EC459A7, type ClientProver } from '../../sdk/src';
import { type EarlyWorkers, PROVING_FAILED, startEarlyWorkers } from './early-workers';
import { t } from './i18n';
import { NEW_BLOCK_WAITS_MS } from './new-block';
import { proveJwtReads } from './proving-reads';

type WasmPin = { bytes: number; sha256: string };
/**
 * What each pinned release makes: the circuit its proofs start with, and the prover module the
 * loader must get (`threads`: its second module, for the same proofs with several threads).
 * proving.test.ts checks them against the release's own files.
 */
export const PROVER_PROFILES: Record<ProverName, { header: string; wasm: WasmPin; threads?: WasmPin }> = {
  'v1.1.2': { header: V2_HEADER, wasm: { bytes: 76739466, sha256: '5d8170484a5eebc82ca9c6d650bfb3eb639d8e4313ef89df1e3c3a326ff64918' } },
  'v2.0.0': { header: V2_HEADER_9EC459A7, wasm: { bytes: 69461373, sha256: '06a75c9c7b45fcdaebf46bbb5a2bcf8f99f1e6202d34b061e83657c7d4351116' } },
  'v2.0.1': { header: V2_HEADER_9EC459A7, wasm: { bytes: 69420332, sha256: 'ffd324935d9267f8b98265474540c4ef3fa5f90d4d3294a3d3e517d931f805e0' } },
  'v2.1.0': {
    header: V2_HEADER_9EC459A7,
    wasm: { bytes: 69420332, sha256: 'ffd324935d9267f8b98265474540c4ef3fa5f90d4d3294a3d3e517d931f805e0' },
    threads: { bytes: 65270888, sha256: '3898072c1e8adc1c53cb7be7758dff8f018737b1de8c9d775f4bd3f776eb67cb' },
  },
  'v2.2.0': {
    header: V2_HEADER_9EC459A7,
    wasm: { bytes: 69420332, sha256: 'ffd324935d9267f8b98265474540c4ef3fa5f90d4d3294a3d3e517d931f805e0' },
    threads: { bytes: 71082880, sha256: '39a33efb08377d4466d70b0bfdd214179b5699334ecc744dd3cd2b27e3a9af76' },
  },
  'v2.3.0': {
    header: V2_HEADER_9EC459A7,
    wasm: { bytes: 69420332, sha256: 'ffd324935d9267f8b98265474540c4ef3fa5f90d4d3294a3d3e517d931f805e0' },
    threads: { bytes: 71667111, sha256: '2f03a6cc1a3ef86720392a9f96b252c35c21d9b8c2172e6785e1f355f34444e0' },
  },
  'v2.3.1': {
    header: V2_HEADER_9EC459A7,
    wasm: { bytes: 69420332, sha256: 'ffd324935d9267f8b98265474540c4ef3fa5f90d4d3294a3d3e517d931f805e0' },
    threads: { bytes: 72562462, sha256: '34a84ae979a8747d5cfa534b22600e1ba923e09532893235f183a21a734a94b2' },
  },
};
// Kept identical to the pinned upstream read-only transport allow-list. The transport falls
// back to PROVING_RPC_FALLBACK_ENDPOINT by itself, so both origins must be allowed to connect.
// One definition, shared with server.ts's connect allow-list.
export const PROVING_RPC_ENDPOINT = SEPOLIA_PROVER_RPC;
export const PROVING_RPC_FALLBACK_ENDPOINT = SEPOLIA_PROVER_RPC_FALLBACK;
const PROVING_TIMEOUT_MS = 20 * 60_000;
const MEMORY64 = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 5, 3, 1, 4, 1]);
/** A module with shared memory, an atomic load and a SIMD constant: what the threaded module is made of. */
const THREADS = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 5, 4, 1, 3, 1, 1, 10, 30, 1, 28, 0,
  65, 0, 254, 16, 2, 0, 26, 253, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 26, 11,
]);
/** Chromium's client hints and memory size. Other browsers have neither. */
type Device = {
  userAgentData?: { mobile?: unknown; platform?: unknown };
  deviceMemory?: unknown;
  maxTouchPoints?: unknown;
  hardwareConcurrency?: unknown;
  userAgent?: unknown;
};
const device = () => globalThis.navigator as Device | undefined;
/** The memory a phone must report for the threaded module. A phone sold with 8 GB reports 8. */
const PHONE_MEMORY_GB = 8;
/**
 * The cores an iPad must report. No browser there reports the memory. WebKit reports 4 below eight
 * cores and 8 from there on, which leaves out every iPhone so far and the iPads with less.
 */
const IPAD_CORES = 8;
/** Where an iPad is offered the login proof. Mainnet waits for results of whole sign-ins (issue #16). */
const IPAD_CHAINS = ['SN_SEPOLIA'];

/**
 * The module of `prover` this page proves with. Threads need a release that has them and a page
 * that got the server's isolation headers (server-config.ts). Anything else gets the module every
 * release has.
 */
export function proverBuild(prover: ProverName): 'threads' | 'standard' {
  return hasThreads(prover) && globalThis.crossOriginIsolated === true && typeof SharedArrayBuffer === 'function' && WebAssembly.validate(THREADS)
    ? 'threads' : 'standard';
}
/**
 * The module the page that proves will use. Chromium isolates every page of the keychain. Firefox
 * and Safari isolate only the page the issuer returns to (`callbackHeaders` in server-config.ts),
 * so the page that offers the sign-in is not isolated yet.
 */
export function expectedBuild(prover: ProverName): 'threads' | 'standard' {
  return device()?.userAgentData === undefined && hasThreads(prover) && WebAssembly.validate(THREADS) ? 'threads' : proverBuild(prover);
}
/**
 * A phone or tablet: by the client hints, and in a browser without them by a touch screen and the
 * system it names. An iPad says it is a Mac, and no Mac has a touch screen.
 */
export function onPhone(): boolean {
  const { userAgentData: hints, maxTouchPoints, userAgent } = device() ?? {};
  if (hints) return hints.mobile === true || hints.platform === 'Android';
  return Number(maxTouchPoints) > 0 && /Android|iPhone|iPad|iPod|Macintosh/.test(String(userAgent));
}
/** An iPad, in any of its browsers: all are WebKit, without client hints, and most say it is a Mac. */
function onIpad(): boolean {
  return onPhone() && !device()?.userAgentData && /iPad|Macintosh/.test(String(device()?.userAgent));
}
/** An iPad that may make the proof. Those of 2018 and 2020 with 8 cores can have 4 or 6 GB, so the page warns first. */
const ipadProves = (chain?: string) =>
  onIpad() && Number(device()?.hardwareConcurrency) >= IPAD_CORES && IPAD_CHAINS.includes(chain ?? '');
/**
 * How many threads the threaded module gets: up to eight, one per core. By itself it takes four at
 * most. Measured on a computer and a phone in CLIENT_PROVING.md.
 */
export function provingThreads(prover: ProverName): { threads?: number } {
  if (proverBuild(prover) !== 'threads') return {};
  return { threads: Math.min(8, Math.max(2, globalThis.navigator?.hardwareConcurrency || 2)) };
}
/**
 * Whether this browser can make the login proof with `prover`, for an account on `chain`.
 *
 * The standard module needs a Worker, WebAssembly memory64, and not a phone. It is measured on
 * desktop Chromium with about 8 GB of memory (CLIENT_PROVING.md). Chrome on Android has memory64,
 * and Safari has it since 27.3, on iPhones too, so phones are ruled out by themselves (`onPhone`).
 *
 * The threaded module needs no memory64 and is offered on a phone too, if it reports the memory.
 * Only Chromium reports it, so an iPad goes by its cores (`ipadProves`).
 */
export function provingSupported(prover: ProverName, chain?: string): boolean {
  if (!provingRuntimeAvailable(prover)) return false;
  if (expectedBuild(prover) === 'threads') return !onPhone() || Number(device()?.deviceMemory) >= PHONE_MEMORY_GB || ipadProves(chain);
  return device()?.userAgentData ? device()!.userAgentData!.mobile !== true : !onPhone();
}
/** What the prover needs to start at all, phone or not: a Worker, and WebAssembly threads or memory64. */
export function provingRuntimeAvailable(prover: ProverName): boolean {
  if (typeof Worker === 'undefined' || typeof WebAssembly === 'undefined') return false;
  return expectedBuild(prover) === 'threads' || WebAssembly.validate(MEMORY64);
}
// The primary endpoint per network; the transport itself checks the chain id and falls back.
const PROVING_ENDPOINTS: Record<string, string> = { SN_SEPOLIA: SEPOLIA_PROVER_RPC, SN_MAIN: MAINNET_PROVER_RPC };
/** Accepts only the pinned endpoint of the keychain's own network. */
const UNSUPPORTED = 'Recovery proving requires a recent browser on a computer, with WebAssembly threads or memory64 and enough memory (at least 8 GB device RAM recommended).';
export function assertBrowserProvingSupported(endpoint: string, chain: string, anyDevice = false, prover: ProverName = DEFAULT_PROVER) {
  if (!PROVING_ENDPOINTS[chain] || endpoint !== PROVING_ENDPOINTS[chain]) throw new Error('Browser proving requires the pinned public RPC endpoint of this keychain\'s network.');
  if (!(anyDevice ? provingRuntimeAvailable(prover) : provingSupported(prover, chain))) throw new Error(UNSUPPORTED);
}
const felt = (v: string | bigint | number) => num.toHex(v);
const bytes = (v: string) => Uint8Array.from(atob(v.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const integer = (v: Uint8Array) => BigInt('0x' + Array.from(v, b => b.toString(16).padStart(2, '0')).join(''));
const base64 = (v: Uint8Array) => { let s = ''; for (let i = 0; i < v.length; i += 8192) s += String.fromCharCode(...v.subarray(i, i + 8192)); return btoa(s); };

/**
 * The chain information the virtual transaction commits to, by chain id. The STRK token is the
 * same contract on both networks; the OS config hash a proof carries is derived from the chain id
 * and that token (sdk/src/client-proving.ts). Both mainnet addresses answer symbol() STRK and ETH.
 */
const PROVING_CHAINS: Record<string, { chain_id: string; eth_fee_token_address: string; strk_fee_token_address: string }> = {
  [BigInt('0x534e5f5345504f4c4941').toString()]: {
    chain_id: 'SN_SEPOLIA',
    eth_fee_token_address: '0x216e06f4761eb833ec9fbc9d08ae554427a2e6f23539d669a26d7e9997222b3',
    strk_fee_token_address: '0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d',
  },
  [BigInt('0x534e5f4d41494e').toString()]: {
    chain_id: 'SN_MAIN',
    eth_fee_token_address: '0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7',
    strk_fee_token_address: '0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d',
  },
};

export function createVirtualTransaction(chain: string, executor: string, account: string, calldata: string[], nonce: string) {
  const profile = PROVING_CHAINS[BigInt(chain).toString()];
  if (!profile) throw new Error('prover: browser proving has no pinned profile for this network');
  const zero = { max_amount: '0x0', max_price_per_unit: '0x0' };
  return {
    captured_chain_id: felt(chain),
    chain_info: { chain_id: profile.chain_id, is_l3: false, fee_token_addresses: {
      eth_fee_token_address: profile.eth_fee_token_address,
      strk_fee_token_address: profile.strk_fee_token_address,
    } },
    transaction: { sender_address: felt(executor), calldata: ['0x1', felt(account), hash.getSelectorFromName('prove_jwt'), felt(calldata.length), ...calldata.map(felt)],
      signature: ['0x0', '0x0'], nonce: felt(nonce), resource_bounds: { l1_gas: zero, l1_data_gas: zero, l2_gas: { max_amount: '0x3b9aca00', max_price_per_unit: '0x0' } },
      tip: '0x0', paymaster_data: [], account_deployment_data: [], nonce_data_availability_mode: 'L1', fee_data_availability_mode: 'L1' },
  };
}

type Receipt = { kind: string; proof?: number[]; output_preimage?: string[]; report?: Record<string, unknown>; execution_report?: Record<string, unknown> };

/** Timings and memory sizes from a receipt: numbers only, so no hash of private input leaves it. */
export type ProofMetrics = Record<string, number>;
const METRICS = ['load_ms', 'init_ms', 'prove_ms', 'total_ms', 'wasm_linear_memory_bytes', 'rust_requested_peak_bytes', 'proof_bytes'];
const EXECUTION_METRICS = ['total_ms', 'acquisition_execution_witness_ms', 'virtual_os_ms', 'wasm_linear_memory_bytes', 'rust_requested_peak_bytes'];
function receiptMetrics(receipt: Receipt): ProofMetrics {
  const pick = (from: Record<string, unknown> | undefined, keys: string[], prefix: string) =>
    Object.fromEntries(keys.flatMap((key) => typeof from?.[key] === 'number' ? [[prefix + key, Math.round(from[key] as number)]] : []));
  return { ...pick(receipt.report, METRICS, 'prover_'), ...pick(receipt.execution_report, EXECUTION_METRICS, 'execution_') };
}
type Controller = { start(r: unknown, s: unknown, o: unknown): void; cancel(): void };
type WorkerStatus = { kind: string; phase?: string; code?: string; error?: unknown; message?: unknown };

/**
 * Whether a failed Worker ran out of memory: the release says so with a code, and the panic that
 * can come before that error with Rust's own words. Nothing else of the text is used.
 */
const outOfMemory = (s: WorkerStatus) =>
  s.code === 'out_of_memory' || /memory allocation of \d+ bytes failed/.test(String(s.message ?? s.error ?? ''));

/**
 * Whether the account refused the login token because it was issued before the account's last
 * sign-in or recovery (`STALE_IAT`, contracts/src/social/component.cairo). The proof is of that
 * check, so it fails in the execution step, with the contract's reason as a felt and in quotes.
 */
const staleSignIn = (s: WorkerStatus) => /0x5354414c455f494154\b|'STALE_IAT'/i.test(String(s.error ?? ''));

/** The key id of an RS256 login token's header. */
function loginTokenKid(header: string): string {
  try {
    const h = JSON.parse(new TextDecoder().decode(bytes(header)));
    if (h.alg !== 'RS256' || typeof h.kid !== 'string') throw Error();
    return h.kid;
  } catch { throw new Error('prover: unsupported login token'); }
}

/** The RSA modulus the registry holds, as 24 limbs of 96 bits. */
function registeredModulus(limbs: string[]): bigint {
  if (limbs.length !== 24 || limbs.some(l => BigInt(l) >= 1n << 96n)) throw new Error('prover: invalid registered RSA key');
  return limbs.reduce((n, l, i) => n | BigInt(l) << (96n * BigInt(i)), 0n);
}

/** The RSA signature witness of the login token. */
function signatureWitness(header: string, payload: string, signature: string, modulus: bigint): bigint[] {
  try { return rsa2048Sha256CalldataBuilder(integer(bytes(signature)), new TextEncoder().encode(`${header}.${payload}`), modulus, false); }
  catch { throw new Error('prover: could not prepare the RSA signature witness'); }
}

type KeyReader = { call(entrypoint: string, iss: string, kid: string): Promise<string[]>; signal: AbortSignal; send?: typeof fetch };

/** What the contract checks a token's signature with: the witness, against the key the registry holds. */
export async function loginWitness(jwt: string, iss: string, reader: KeyReader): Promise<bigint[]> {
  const [header, payload, signature] = jwt.split('.');
  const kid = loginTokenKid(header!);
  if (iss === DISCORD_ISS) {
    const modulus = await discordKey(kid, reader);
    const s = integer(bytes(signature!));
    if (s >= modulus) throw new Error('prover: could not prepare the RSA signature witness');
    return rsa4096Witness(s, modulus);
  }
  const modulus = registeredModulus(await reader.call('get_key', iss, kid));
  await init();
  return signatureWitness(header!, payload!, signature!, modulus);
}

/**
 * Discord's key for `kid`. The registry keeps only the hash of a 4096-bit key, so the key comes from
 * Discord and must hash to what the registry holds: that hash is what the contract checks.
 */
async function discordKey(kid: string, reader: KeyReader): Promise<bigint> {
  const invalid = () => new Error('prover: invalid registered RSA key');
  const [stored] = await reader.call('get_key_hash_4096', DISCORD_ISS, kid);
  let keys: Parameters<typeof discordModulus>[0][];
  try {
    const answer = await (reader.send ?? fetch)(DISCORD_CERTS, { signal: reader.signal, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
    if (!answer.ok) throw new Error();
    ({ keys } = await answer.json() as { keys: typeof keys });
  } catch { throw new Error("prover: Discord's signing key could not be read"); }
  const key = Array.isArray(keys) ? keys.find((k) => k?.kid === kid) : undefined;
  const modulus = key ? discordModulus(key) : null;
  if (modulus === null || BigInt(stored!) !== BigInt(hash.computePoseidonHashOnElements(limbs4096(modulus)))) throw invalid();
  return modulus;
}

/** Shows a worker status. No raw worker errors, panics, captures or request data in UI/logs/telemetry. */
function workerStatus(s: WorkerStatus, fail: (message: string) => void, cancelled: () => string, onStatus: (text: string) => void) {
  if ((s.kind === 'error' || s.kind === 'panic') && outOfMemory(s)) fail('Browser proving ran out of memory. Close other tabs and apps and start a fresh sign-in, or use a computer.');
  else if (s.kind === 'error' && staleSignIn(s)) fail('Browser proving refused an old sign-in. Start a fresh sign-in to continue.');
  else if (s.kind === 'error' || s.kind === 'panic') fail(PROVING_FAILED);
  else if (s.kind === 'cancelled') fail(cancelled());
  else if (s.kind === 'phase') onStatus(s.phase === 'recursive proving' ? t.statusVerifying : t.statusPreparingSignIn);
}

/** The proof and its output preimage, once the receipt is a proof of the chosen prover's circuit. */
function checkedReceipt(receipt: Receipt, header: string): { proof: Uint8Array; outputPreimage: string[] } {
  if (receipt.kind !== 'proof' || !receipt.proof || !receipt.output_preimage) throw new Error('prover: no proof returned');
  const proof = Uint8Array.from(receipt.proof);
  const expectedHeader = Uint8Array.from(header.match(/../g)!, x => parseInt(x, 16));
  if (proof.length > 480_000 || proof.length <= expectedHeader.length || !expectedHeader.every((b, i) => proof[i] === b)) throw new Error('prover: incompatible proof profile');
  return { proof, outputPreimage: receipt.output_preimage };
}

/**
 * A read at a block the node has just reported. The public endpoint is several nodes, and the next
 * one may not have the newest block for a moment ("Block not found"). Only that answer is tried
 * again, and the last one is thrown as it is. `check` throws once the sign-in is over.
 */
export async function readAtNewBlock<T>(
  read: () => Promise<T>,
  check: () => void,
  sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }),
): Promise<T> {
  for (const wait of NEW_BLOCK_WAITS_MS) {
    try { return await read(); }
    catch (error) { if (!(error instanceof RpcError && error.isType('BLOCK_NOT_FOUND'))) throw error; }
    check();
    await sleep(wait);
    check();
  }
  return read();
}

/** The module to prove with, and the only bytes the release's loader may run for it. */
export function pinnedBuild(prover: ProverName): { build: 'threads' | 'standard'; expectedWasm: WasmPin } {
  const { wasm, threads } = PROVER_PROFILES[prover];
  return threads && proverBuild(prover) === 'threads' ? { build: 'threads', expectedWasm: threads } : { build: 'standard', expectedWasm: wasm };
}

/**
 * Starts loading what the proof needs, so that it is ready when the sign-in gets there. Hand it to
 * `browserProver`, and close it when the sign-in ends, with or without a proof.
 */
export function startProving(prover: ProverName): EarlyWorkers {
  const { build, expectedWasm } = pinnedBuild(prover);
  const { threads } = provingThreads(prover);
  return startEarlyWorkers({ assets: PROVERS[prover].assets, ...(build === 'threads' && threads ? { threads: { expectedWasm, threads } } : {}) });
}
/**
 * Whether this page can run the module it would load: threads, or memory64. An iPad is offered the
 * proof for the threaded module only, the one that was measured there.
 */
export const canRunProver = (prover: ProverName) =>
  provingRuntimeAvailable(prover) &&
  (proverBuild(prover) === 'threads' || (WebAssembly.validate(MEMORY64) && !(hasThreads(prover) && onIpad())));
/**
 * Refuses on the page that proves when it cannot run the module. The sign-in was offered for the
 * threads this page should have (`expectedBuild`), and it may not have got them.
 */
export function assertCanRunProver(prover: ProverName) {
  if (!canRunProver(prover)) throw new Error(UNSUPPORTED);
}

export function browserProver(args: { chain: string; prover: ProverName; rpcUrl: string; executor: string; registry: string; classHash: string; onStatus: (text: string) => void; signal?: AbortSignal; anyDevice?: boolean; onMetrics?: (metrics: ProofMetrics) => void; workers?: EarlyWorkers }): ClientProver {
  return async (request, anchor) => {
    assertBrowserProvingSupported(args.rpcUrl, args.chain, args.anyDevice, args.prover);
    const lifetime = new AbortController();
    const deadline = Date.now() + PROVING_TIMEOUT_MS;
    let controller: Controller | undefined;
    let workers = args.workers;
    let timedOut = false;
    const interruption = () => new Error(timedOut
      ? 'Browser proving timed out. Start a fresh sign-in to continue.'
      : 'Browser proving cancelled. Start a fresh sign-in to continue.');
    let rejectInterrupted!: (reason: Error) => void;
    const interrupted = new Promise<never>((_, reject) => { rejectInterrupted = reject; });
    const abort = () => {
      lifetime.abort();
      controller?.cancel();
      rejectInterrupted(interruption());
    };
    const timer = setTimeout(() => { timedOut = true; abort(); }, PROVING_TIMEOUT_MS);
    args.signal?.addEventListener('abort', abort, { once: true });
    const check = () => {
      if (Date.now() >= deadline) { timedOut = true; abort(); }
      if (lifetime.signal.aborted) throw interruption();
    };
    const run = async () => {
      if (args.signal?.aborted) abort();
      check();
      assertCanRunProver(args.prover);
      const claims = decodeIdToken(request.jwt);
      assertTokenLastsForProving(claims);
      const provider = new RpcProvider({ nodeUrl: args.rpcUrl, baseFetch: (input, init) => fetch(input, {
        ...init, signal: lifetime.signal, credentials: 'omit', redirect: 'error',
      }) });
      const assets = PROVERS[args.prover].assets;
      const started = workers ??= startProving(args.prover);
      started.failed.catch(rejectInterrupted);
      // Get a key at the SAME base block as the authenticated execution. No private calldata goes to RPC.
      const block = await provider.getBlockWithTxHashes('latest');
      check();
      if (!('block_hash' in block) || !block.block_hash) throw new Error('prover: finalized base block unavailable');
      const [header, payload] = request.jwt.split('.');
      const kid = loginTokenKid(header!);
      const source = {
        endpoint: args.rpcUrl,
        block_id: { block_hash: block.block_hash },
        prover: assets,
        reads: proveJwtReads({ account: request.account, classHash: args.classHash, registry: args.registry, iss: claims.iss, kid }),
      };
      started.fetchState({ state: source, sender: num.toHex(args.executor) });
      const [chain, nonce] = await Promise.all([provider.getChainId(), readAtNewBlock(() => provider.getNonceForAddress(args.executor, block.block_hash), check)]);
      check();
      args.onStatus(t.statusPreparingProof);
      const hint = await loginWitness(request.jwt, claims.iss, {
        signal: lifetime.signal,
        call: (entrypoint, iss, id) => {
          const call = { contractAddress: args.registry, entrypoint, calldata: CallData.compile([byteArray.byteArrayFromString(iss), byteArray.byteArrayFromString(id)]) };
          return readAtNewBlock(() => provider.callContract(call, block.block_hash), check);
        },
      });
      check();
      const calldata = CallData.compile([byteArray.byteArrayFromString(header!), byteArray.byteArrayFromString(payload!), byteArray.byteArrayFromString(kid), hint, request.newPubkey, request.blinding, request.pepper]);
      const virtual = createVirtualTransaction(chain, args.executor, request.account, calldata, nonce);
      const module = await import(new URL(`${assets}public-run-controller.mjs`, location.origin).href);
      check();
      const receipt = await new Promise<Receipt>((resolve, reject) => {
        let finished = false;
        const fail = (message: string) => { if (finished) return; finished = true; controller?.cancel(); reject(new Error(message)); };
        controller = new module.PublicRunController({
          workerFactory: started.create,
          save: async () => {}, // Never persist receipts, private requests, captures or PIE.
          onStatus: (s: WorkerStatus) => workerStatus(s, fail, () => interruption().message, args.onStatus),
          onComplete: (r: Receipt) => { if (!finished) { finished = true; resolve(r); } },
        });
        check();
        args.onStatus(t.statusLoadingVerifier);
        controller!.start(virtual, source, { ...pinnedBuild(args.prover), ...provingThreads(args.prover) });
      });
      check();
      const { proof, outputPreimage } = checkedReceipt(receipt, PROVER_PROFILES[args.prover].header);
      args.onMetrics?.(receiptMetrics(receipt));
      const proofFacts = clientProofFacts(outputPreimage, recoveryMessage(request.account, identity(claims, request.pepper), request.newPubkey, anchor), chain);
      return { proof: base64(proof), proofFacts };
    };
    try {
      // This also bounds imports and transports which ignore AbortSignal. Every continuation
      // checks lifetime before preparing private work or starting another Worker.
      return await Promise.race([interrupted, run()]);
    } finally {
      clearTimeout(timer);
      args.signal?.removeEventListener('abort', abort);
      controller?.cancel();
      workers?.close();
      lifetime.abort();
    }
  };
}
