// Registers an app with Kamui, or replaces a lost sponsor token. The app belongs to a Starknet
// account of yours, which signs the request: no transaction and no fee.
import type { TypedData } from 'starknet';

/** A starknet.js `Account`, or the account object of a connected wallet. */
export type AppOwner = { address: string; signMessage(data: TypedData): Promise<unknown> };

export function appRequest(
  chainId: string,
  action: 'create app' | 'reset token',
  app: string,
  timestamp: number,
  nonce: string,
): TypedData {
  const text = (name: string) => ({ name, type: 'shortstring' });
  return {
    types: {
      StarknetDomain: [text('name'), text('version'), text('chainId'), text('revision')],
      KamuiApp: [
        text('Action'),
        { name: 'App', type: 'string' },
        { name: 'Timestamp', type: 'timestamp' },
        { name: 'Nonce', type: 'felt' },
      ],
    },
    primaryType: 'KamuiApp',
    domain: { name: 'Kamui apps', version: '1', chainId, revision: '1' },
    message: { Action: action, App: app, Timestamp: timestamp, Nonce: nonce },
  };
}

async function send(
  api: string,
  path: string,
  owner: AppOwner,
  chainId: string,
  action: 'create app' | 'reset token',
  app: string,
  field: 'name' | 'appKey',
) {
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(31))).toString('hex')}`;
  const signed = await owner.signMessage(appRequest(chainId, action, app, timestamp, nonce));
  // A wallet returns a list of felts; starknet.js's own signer returns `{ r, s }`.
  const { r, s } = signed as { r: bigint; s: bigint };
  const signature = (Array.isArray(signed) ? signed : [r, s]).map((felt) => `0x${BigInt(felt).toString(16)}`);
  const response = await fetch(`${api}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account: owner.address, [field]: app, timestamp, nonce, signature }),
  });
  const answer = await response.json();
  if (!response.ok) throw new Error(answer.error);
  return answer;
}

/** `api` is e.g. `https://sepolia.kamui.page/api`. Store the token in your server's secrets: it is shown once. */
export const registerApp = (
  api: string,
  owner: AppOwner,
  chainId: string,
  name: string,
): Promise<{ appKey: string; token: string }> => send(api, '/apps/signup', owner, chainId, 'create app', name, 'name');

/** Every earlier token of the app stops working at once. */
export const resetToken = (api: string, owner: AppOwner, chainId: string, appKey: string): Promise<{ token: string }> =>
  send(api, '/apps/token/reset', owner, chainId, 'reset token', appKey, 'appKey');
