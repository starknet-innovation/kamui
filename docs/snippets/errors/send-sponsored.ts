// Send a prepared session call through your sponsor route, and turn a refusal into a sentence.
import { KamuiSponsorError, describeSponsorError, sponsor } from '@starknetfoundation/kamui-sdk';
import type { Call } from 'starknet';

const SPONSOR_ROUTE = '/api/kamui/sponsor';
const MAX_ATTEMPTS = 3;

declare function show(sentence: string): void; // your app's UI
declare function reconcile(): Promise<void>; // look the session's nonce up on chain before signing again

/** The transaction hash, or null when the refusal was shown to the user or handed to `reconcile`. */
export async function send(call: Call): Promise<string | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await sponsor(SPONSOR_ROUTE, call);
    } catch (error) {
      // Not a sponsor refusal (or SDK 0.2.0, which throws a plain Error): let it surface.
      if (!(error instanceof KamuiSponsorError)) throw error;
      const { title, retry } = describeSponsorError(error.code);
      if (retry === 'now' && attempt < MAX_ATTEMPTS) {
        // RELAYER_BUSY: nothing was sent or spent. Wait as long as the answer asks, then send the same call.
        await new Promise((resolve) => setTimeout(resolve, error.retryAfterMs ?? 1000));
        continue;
      }
      if (retry === 'check-chain') {
        await reconcile(); // the transaction may be on chain: never send the same work again blind
        return null;
      }
      show(title); // a sentence, never the code
      return null;
    }
  }
}
