// The proving step of the login proof with a release's threaded module, in its own Worker
// (/prover-worker.js). It is prover/<release>/public-prover-worker.mjs with one difference: the page
// starts it before the input is ready (early-workers.ts), and it loads the module, checks its hash
// and starts the threads meanwhile. The loader, the threads and the checks are imported from the
// pinned release as it is served.
//
// PublicRunController uses it in place of the pinned Worker, posts it the same message and reads
// the same answers. Nothing is logged, and no private input is here before that message.

type WasmPin = { bytes: number; sha256: string };
/** What the page posts first. */
export type EarlyProver = { load: string; expectedWasm: WasmPin; threads: number };
/** What the controller posts once the execution step is done. */
type Prove = { id: string; pie: ArrayBuffer };
type Api = {
  init(): Promise<unknown>;
  prove(pie: Uint8Array): Promise<{ proof: Uint8Array; output_preimage: string[] }>;
  memory(): Promise<Record<string, number>>;
  close(): void;
};
type Post = (message: unknown) => void;

/** The run, once there is one. An error before that is kept in `ready` and told to it. */
let run: string | undefined;
const tell = (message: object) => {
  if (run !== undefined) (self as unknown as { postMessage: Post }).postMessage({ id: run, ...message });
};

async function load({ load: prover, expectedWasm, threads }: EarlyProver) {
  const start = performance.now();
  const pinned = (file: string) => import(new URL(prover + file, location.origin).href);
  const [{ loadThreadedProver }, { PROVER_BUILDS }, { assertProofProfile }] = await Promise.all([
    pinned('threaded-prover.mjs'),
    pinned('prover-builds.mjs'),
    pinned('prover-profile.mjs'),
  ]);
  if (!PROVER_BUILDS.threads?.available) throw new Error('Prover build unavailable for the V2 circuit');
  const api: Api = await loadThreadedProver(
    // The release names it from its own folder.
    new URL(PROVER_BUILDS.threads.url, new URL(prover, location.origin)).href,
    (message: string) => tell({ kind: 'panic', message }),
    (stage: object) => tell({ kind: 'stage', ...stage }),
    expectedWasm,
    { threads },
  );
  const load_ms = performance.now() - start;
  const init = performance.now();
  await api.init();
  return { api, assertProofProfile, load_ms, init_ms: performance.now() - init };
}

let ready: ReturnType<typeof load> | undefined;

async function prove({ pie }: Prove) {
  const start = performance.now();
  if (!ready) throw new Error('The prover was not loaded');
  if (!(pie instanceof ArrayBuffer) || !pie.byteLength) throw new Error('Missing browser-generated PIE');
  const { api, assertProofProfile, load_ms, init_ms } = await ready;
  tell({ kind: 'phase', phase: 'recursive proving' });
  const proving = performance.now();
  const result = await api.prove(new Uint8Array(pie));
  const prove_ms = performance.now() - proving;
  const memory = await api.memory();
  api.close();
  assertProofProfile(result.proof);
  // The load and the start overlap the execution step, so `total_ms` can be less than the sum.
  const report = { load_ms, init_ms, prove_ms, total_ms: performance.now() - start, ...memory };
  tell({
    kind: 'proof',
    ok: true,
    proof: Array.from(result.proof),
    output_preimage: result.output_preimage,
    report: { ...report, proof_bytes: result.proof.length },
  });
}

self.onmessage = (event: MessageEvent<EarlyProver | Prove>) => {
  // As in the pinned Worker: a message from the page that made this Worker has no origin and no source.
  if (event.origin !== '' || event.source !== null || !event.isTrusted || !event.data) return;
  if ('load' in event.data) {
    ready ??= load(event.data);
    ready.catch(() => {}); // Told to the run, when it comes.
    return;
  }
  run = event.data.id;
  prove(event.data).catch((error) =>
    tell({ kind: 'error', ok: false, error: String(error), ...(error?.code && { code: error.code }) }),
  );
};
