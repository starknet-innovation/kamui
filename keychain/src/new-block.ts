// Reads at a block the node has just reported. The public endpoint is several nodes, and the next
// one may not have the newest block for a moment: it answers "Block not found". Both the page
// (`readAtNewBlock` in proving.ts) and the execution Worker ask again on that answer alone.

/** Waits between the tries: about 8 seconds in all. */
export const NEW_BLOCK_WAITS_MS = [250, 500, 1000, 1500, 2000, 2750];

/** `BLOCK_NOT_FOUND` of the Starknet JSON-RPC specification. */
const BLOCK_NOT_FOUND = 24;

type Answer = { result?: unknown; error?: { code: number } };
/** A transport of the pinned anchored-rpc.mjs. */
type Transport = (method: string, params: unknown) => Promise<Answer>;

/** The transport, waiting for the node to have the block. The last answer is returned as it is. */
export function patientTransport(
  transport: Transport,
  sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
): Transport {
  return async (method, params) => {
    for (const wait of NEW_BLOCK_WAITS_MS) {
      const answer = await transport(method, params);
      if (answer.error?.code !== BLOCK_NOT_FOUND) return answer;
      await sleep(wait);
    }
    return transport(method, params);
  };
}
