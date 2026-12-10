// Without a wallet library: the same session as a get-starknet v4 wallet object (`request`, `on`, `off`).
import { RpcProvider } from 'starknet';
import { KamuiWallet, injectKamuiWallet, type SessionAccount } from '@starknetfoundation/kamui-sdk';

const provider = new RpcProvider({ nodeUrl: 'https://YOUR-SEPOLIA-RPC' });
const GAME = '0x2f8ce9fcc5f6e165ab5dcccf865c4c08e7d752d6b930938195683eef9f43dfc';

export const wallet = new KamuiWallet({
  keychainUrl: 'https://sepolia.kamui.page',
  provider,
  sponsor: '/api/kamui/sponsor',
  session: () => ({
    appName: 'My game',
    validUntil: Math.floor(Date.now() / 1000) + 24 * 3600,
    maxCalls: 200,
    calls: [{ to: GAME, entrypoint: 'ping' }],
  }),
});

// Lists Kamui next to extension wallets: as `window.starknet_kamui` for anything that scans
// `window.starknet_*` or reads that key (get-starknet v4, starknet-react's `injected({ id: 'kamui' })`),
// and announced with `starknet:announceWallet` for discovery that listens. Returns how to undo it.
export const uninject = injectKamuiWallet(wallet);

/**
 * Call on every page load. Null until the user has connected. The result is a starknet.js
 * `Account` whose `execute` goes through the wallet (sponsored, within the session's calls).
 */
export async function kamuiAccount(): Promise<SessionAccount | null> {
  // Reads the keychain's answer if the user just came back, then checks the session on chain.
  if (!(await wallet.resume())) return null;
  return wallet.account();
}

/** From a click. Leaves the page; `kamuiAccount()` returns the account on the next load. */
export function connectKamui(): void {
  void wallet.request({ type: 'wallet_requestAccounts' });
}
