// The execution step of the login proof, in its own Worker (/execution-worker.js). It is
// prover/<release>/public-execution-worker.mjs with one difference: the state the transaction is
// expected to read is fetched before the first execution (known-state.ts). Everything that
// executes, checks or talks to the RPC is imported from the pinned release as it is served.
//
// PublicRunController starts it in place of the pinned Worker and reads the same message back.
// Nothing private leaves the page: only public reads go to the RPC, and no error is logged.
import { type Prepared, prepareWithKnownState } from './known-state';
import type { StorageReads } from './proving-reads';

/** What the controller posts: `source` is passed on from proving.ts as it is. */
type Start = {
  id: string;
  request: { transaction: { sender_address: string } };
  source: { endpoint: string; block_id: { block_hash: string }; prover: string; reads: StorageReads[] };
};
type Post = (message: unknown, transfer?: Transferable[]) => void;
const post: Post = (message, transfer = []) =>
  (self as unknown as { postMessage: Post }).postMessage(message, transfer);

async function execute({ id, request, source }: Start) {
  const start = performance.now();
  const pinned = (file: string) => import(new URL(source.prover + file, location.origin).href);
  const [executor, transport, { preparePublicInvocation }] = await Promise.all([
    pinned('auth/browser_virtual_os.js'),
    pinned('anchored-rpc.mjs'),
    pinned('public-pipeline.mjs'),
  ]);
  const rpc = new transport.AnchoredRpc(transport.liveTransport(source.endpoint), { endpoint: source.endpoint });
  const [wasm] = await Promise.all([executor.default(), rpc.resolve(source.block_id)]);
  const init_ms = performance.now() - start;
  post({ id, kind: 'phase', phase: 'authenticated acquisition and execution' });
  const acquisition = performance.now();
  const prepared: Prepared = await prepareWithKnownState(
    preparePublicInvocation,
    executor.public_preexecute,
    rpc,
    request,
    source.reads,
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

self.onmessage = (event: MessageEvent<Start>) => {
  // As in the pinned Worker: a message from the page that made this Worker has no origin and no source.
  if (event.origin !== '' || event.source !== null || !event.isTrusted || !event.data?.source) return;
  const { id } = event.data;
  execute(event.data).catch((error) => post({ id, kind: 'error', ok: false, error: String(error) }));
};
