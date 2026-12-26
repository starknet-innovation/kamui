// The execution step of the login proof, in its own Worker (/execution-worker.js). It is
// prover/<release>/public-execution-worker.mjs with three differences. The state the transaction is
// expected to read is fetched before the first execution (known-state.ts). And the page may start
// this Worker before the transaction is ready (early-workers.ts): it says which release to load,
// then which state to fetch. A read at a block that the node does not have yet is repeated for a few
// seconds (new-block.ts). Everything that executes, checks or talks to the RPC is imported from
// the pinned release as it is served.
//
// PublicRunController uses it in place of the pinned Worker and reads the same message back.
// Nothing private leaves the page: only public reads go to the RPC, and no error is logged.
import { fetchKnownState, type Prepared, prepareWithKnownState } from './known-state';
import { patientTransport } from './new-block';
import type { StorageReads } from './proving-reads';

type Source = { endpoint: string; block_id: { block_hash: string }; prover: string; reads: StorageReads[] };
/** What the controller posts: `source` is passed on from proving.ts as it is. */
type Start = {
  id: string;
  request: { transaction: { sender_address: string } };
  source: Source;
};
/** What the page may post before: the release's path, then the state the transaction will read. */
export type EarlyExecution = { load: string } | { state: Source; sender: string };
type Post = (message: unknown, transfer?: Transferable[]) => void;
const post: Post = (message, transfer = []) =>
  (self as unknown as { postMessage: Post }).postMessage(message, transfer);

/** A module of the release, as it is served. */
const pinned = (prover: string, file: string) => import(new URL(prover + file, location.origin).href);

/** The executor, ready to run, and the pipeline that drives it. */
async function load(prover: string) {
  const [executor, { preparePublicInvocation }] = await Promise.all([
    pinned(prover, 'auth/browser_virtual_os.js'),
    pinned(prover, 'public-pipeline.mjs'),
  ]);
  return { executor, wasm: await executor.default(), preparePublicInvocation };
}

/** The RPC at the block, and the state the transaction is expected to read. */
async function anchor({ endpoint, block_id, prover, reads }: Source, sender: string) {
  const transport = await pinned(prover, 'anchored-rpc.mjs');
  const rpc = new transport.AnchoredRpc(patientTransport(transport.liveTransport(endpoint)), { endpoint });
  await rpc.resolve(block_id);
  const known = fetchKnownState(rpc, sender, reads);
  known.catch(() => {}); // Handled where it is used, which can be later.
  return { rpc, known };
}

/** What the page asked for before the transaction, by what it was asked for. */
const loads = new Map<string, ReturnType<typeof load>>();
const anchors = new Map<string, ReturnType<typeof anchor>>();
const anchorKey = (source: Source, sender: string) => JSON.stringify([source, sender]);

/**
 * The state, as soon as the block is known. An answer that is missing here fails all of it, and it
 * is asked again in full.
 */
async function anchorEarly(source: Source, sender: string) {
  const anchored = await anchor(source, sender);
  await anchored.known;
  return anchored;
}

function prepareEarly(message: EarlyExecution) {
  const early = 'load' in message ? load(message.load) : anchorEarly(message.state, message.sender);
  early.catch(() => {}); // Tried again when the transaction comes.
  if ('load' in message) loads.set(message.load, early as ReturnType<typeof load>);
  else anchors.set(anchorKey(message.state, message.sender), early as ReturnType<typeof anchor>);
}

async function execute({ id, request, source }: Start) {
  const start = performance.now();
  const sender = request.transaction.sender_address;
  const loadNow = () => load(source.prover);
  const anchorNow = () => anchor(source, sender);
  // What was started early, or the same work now, also when the early one failed.
  const [{ executor, wasm, preparePublicInvocation }, { rpc, known }] = await Promise.all([
    loads.get(source.prover)?.catch(loadNow) ?? loadNow(),
    anchors.get(anchorKey(source, sender))?.catch(anchorNow) ?? anchorNow(),
  ]);
  const init_ms = performance.now() - start;
  post({ id, kind: 'phase', phase: 'authenticated acquisition and execution' });
  const acquisition = performance.now();
  const prepared: Prepared = await prepareWithKnownState(
    preparePublicInvocation,
    executor.public_preexecute,
    rpc,
    request,
    source.reads,
    known,
  );
  const acquisition_execution_witness_ms = performance.now() - acquisition;
  post({ id, kind: 'phase', phase: 'virtual OS and PIE' });
  const os = performance.now();
  const result = executor.run_virtual_os(new TextEncoder().encode(JSON.stringify(prepared.result.hints)));
  let pie: Uint8Array<ArrayBuffer>;
  let output: unknown;
  try {
    pie = result.pie_bytes();
    output = JSON.parse(result.output_json());
  } finally {
    result.free();
  }
  const report = {
    init_ms,
    acquisition_execution_witness_ms,
    virtual_os_ms: performance.now() - os,
    total_ms: performance.now() - start,
    wasm_linear_memory_bytes: wasm.memory.buffer.byteLength,
    ...JSON.parse(executor.allocation_metrics()),
    pie_bytes: pie.byteLength,
  };
  const { execution } = prepared.result;
  const capture = { sha256: prepared.capture.sha256 };
  post({ id, kind: 'execution', ok: true, pie: pie.buffer, output, execution, capture, anchor: rpc.anchor, report }, [
    pie.buffer,
  ]);
}

self.onmessage = (event: MessageEvent<Start | EarlyExecution>) => {
  // As in the pinned Worker: a message from the page that made this Worker has no origin and no source.
  if (event.origin !== '' || event.source !== null || !event.isTrusted || !event.data) return;
  const { data } = event;
  if ('load' in data || 'state' in data) return prepareEarly(data);
  if (!data.source) return;
  const { id } = data;
  execute(data).catch((error) => post({ id, kind: 'error', ok: false, error: String(error) }));
};
