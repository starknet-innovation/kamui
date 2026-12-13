// Both the account page and session approval send management calls. A site's one-off
// transaction uses the app endpoint instead. Never report success before acceptance.
import type { Call } from 'starknet';
import { sponsor } from '../../sdk/src';
import { config, provider } from './context';
import type { Signing } from './owner';

export function ownerSubmission(signing: Signing, onWaiting: () => void) {
  return async (calls: Call[], endpoint: '/wallet/sponsor' | '/sponsor'): Promise<string> => {
    const call = await signing.outside(calls, Math.floor(Date.now() / 1000) + 600);
    const transaction = await sponsor(`${config.apiUrl}${endpoint}`, call);
    onWaiting();
    await provider.waitForTransaction(transaction, { errorStates: ['REVERTED'] });
    return transaction;
  };
}

export type Submit = ReturnType<typeof ownerSubmission>;
