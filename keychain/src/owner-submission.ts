// Both the account page and session approval send management calls. A site's one-off
// transaction uses the app endpoint instead. Never report success before acceptance.
import type { Call } from 'starknet';
import { config, provider } from './context';
import { sendChange } from './paying';
import type { Signing } from './owner';

/**
 * `send` hands the signed call over: by default through `sendChange`, which offers to pay from the
 * account once Kamui's budget is spent.
 */
export function ownerSubmission(
  signing: Signing,
  onWaiting: () => void,
  send: (url: string, call: Call, calls: Call[]) => Promise<string> = (url, call, calls) =>
    sendChange(signing, url, call, calls),
) {
  return async (calls: Call[], endpoint: '/wallet/sponsor' | '/sponsor'): Promise<string> => {
    const call = await signing.outside(calls, Math.floor(Date.now() / 1000) + 600);
    const transaction = await send(`${config.apiUrl}${endpoint}`, call, calls);
    onWaiting();
    await provider.waitForTransaction(transaction, { errorStates: ['REVERTED'] });
    return transaction;
  };
}

export type Submit = ReturnType<typeof ownerSubmission>;
