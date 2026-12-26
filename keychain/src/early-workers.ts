// The two Workers of a login proof, started before what they need is ready. The page asks for the
// pepper, looks up the account, reads the block and the issuer's key, then the first Worker
// executes, then the second proves. Loading a Worker's modules needs none of that, so both load
// meanwhile, and the state the execution reads is fetched as soon as the block is known.
//
// The pinned PublicRunController still runs the proof: `create` is its `workerFactory`.
import type { EarlyExecution } from './execution-worker';
import type { EarlyProver } from './prover-worker';

/** The names the pinned controller uses. */
const PINNED_EXECUTION = './public-execution-worker.mjs';
const PINNED_PROVER = './public-prover-worker.mjs';

export const PROVING_FAILED = 'Browser proving failed. Try a fresh sign-in in desktop Chrome with enough free memory.';

type State = Extract<EarlyExecution, { state: unknown }>;

export function startEarlyWorkers(args: {
  /** The release's files, as a path on this origin. */
  assets: string;
  /** What to prove with. Without it, or without threads, the pinned Worker is used, not started early. */
  threads?: Omit<EarlyProver, 'load'>;
}) {
  let fail!: (reason: Error) => void;
  const failed = new Promise<never>((_, reject) => (fail = reject));
  failed.catch(() => {}); // Nobody may be waiting for it yet.
  const start = (path: string, message: EarlyExecution | EarlyProver) => {
    const worker = new Worker(new URL(path, location.origin), { type: 'module' });
    // The controller sets its own handler only when it needs the Worker.
    worker.addEventListener('error', () => fail(new Error(PROVING_FAILED)));
    worker.postMessage(message);
    return worker;
  };
  const execution = start('/execution-worker.js', { load: args.assets });
  const prover = args.threads && start('/prover-worker.js', { load: args.assets, ...args.threads });
  return {
    /** Rejects when a Worker could not start or broke. */
    failed,
    /** Fetches the state, once the block is known. */
    fetchState: (state: State) => execution.postMessage(state),
    create(url: string): Worker {
      if (url === PINNED_EXECUTION) return execution;
      if (url === PINNED_PROVER && prover) return prover;
      return new Worker(new URL(url, new URL(args.assets, location.origin)), { type: 'module' });
    },
    /** Ends both, used or not. */
    close() {
      execution.terminate();
      prover?.terminate();
    },
  };
}

export type EarlyWorkers = ReturnType<typeof startEarlyWorkers>;
