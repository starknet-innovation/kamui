import type { Call, RpcProvider } from 'starknet';

type Reader = Pick<
  RpcProvider,
  'getChainId' | 'getBlockNumber' | 'getBlockWithTxHashes' | 'getNonceForAddress' | 'getClassHashAt' | 'callContract'
>;

// Sepolia RPC replicas can disagree about the latest hash. A freshly deployed
// account may also need several blocks before it exists at the buffered height.
const HEAD_LAG = 6;
const RETRY_MS = [2000, 4000, 8000, 12000, 16000];

// Starknet.js wraps fetch errors in plain Error and parses even non-JSON
// gateway failures as JSON. Preserve a safe marker across that boundary.
const UNAVAILABLE = 'prover: temporary RPC failure';

export async function proofFetch(input: RequestInfo | URL, init: RequestInit | undefined, signal: AbortSignal) {
  const timeout = AbortSignal.timeout(15000);
  try {
    const response = await fetch(input, {
      ...init,
      signal: AbortSignal.any([signal, timeout]),
      credentials: 'omit',
      redirect: 'error',
    });
    if ([408, 429, 502, 503, 504].includes(response.status)) throw new Error(UNAVAILABLE);
    return response;
  } catch (error) {
    signal.throwIfAborted();
    if (timeout.aborted || error instanceof TypeError) throw new Error(UNAVAILABLE);
    throw error;
  }
}

function transient(error: unknown): boolean {
  const code = (error as { baseError?: { code?: number } })?.baseError?.code;
  return code === 24 || (error instanceof Error && error.message === UNAVAILABLE);
}

function wait(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

async function readAt(provider: Reader, height: number | 'latest', executor: string, account: string, key: Call) {
  const block = await provider.getBlockWithTxHashes(height);
  if (!('block_hash' in block) || (height !== 'latest' && block.block_number !== height)) {
    throw new Error('prover: finalized base block unavailable');
  }
  const hash = block.block_hash;
  if (height !== 'latest') {
    try {
      await provider.getClassHashAt(account, hash);
    } catch (error) {
      if ((error as { baseError?: { code?: number } })?.baseError?.code === 20) return null;
      throw error;
    }
  }
  const [nonce, limbs] = await Promise.all([
    provider.getNonceForAddress(executor, hash),
    provider.callContract(key, hash),
  ]);
  return { block, nonce, limbs };
}

// Retry only public reads before starting a Worker. Each attempt discards all
// previous results so the registry, nonce and Worker always share one hash.
export async function proofBlock(
  provider: Reader,
  chain: string,
  executor: string,
  account: string,
  key: Call,
  signal: AbortSignal,
  pause = wait,
) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      const chainId = await provider.getChainId();
      const height = chain === 'SN_SEPOLIA' ? Math.max(0, (await provider.getBlockNumber()) - HEAD_LAG) : 'latest';
      const result = await readAt(provider, height, executor, account, key);
      if (result) return { ...result, chainId };
    } catch (error) {
      if (chain !== 'SN_SEPOLIA' || attempt >= RETRY_MS.length || !transient(error)) throw error;
    }
    signal.throwIfAborted();
    if (attempt >= RETRY_MS.length) throw new Error('prover: account unavailable at the proof block');
    await pause(RETRY_MS[attempt]!, signal);
  }
}
