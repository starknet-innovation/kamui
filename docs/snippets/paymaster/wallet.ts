// The browser side: a Kamui wallet whose calls your own paymaster pays for.
import { KamuiWallet } from '@starknetfoundation/kamui-sdk';
import { RpcProvider } from 'starknet';

export const GAME = '0x2f8ce9fcc5f6e165ab5dcccf865c4c08e7d752d6b930938195683eef9f43dfc';
export const provider = new RpcProvider({ nodeUrl: 'https://YOUR-SEPOLIA-RPC' });

export const kamui = new KamuiWallet({
  keychainUrl: 'https://sepolia.kamui.page',
  provider,
  // Session calls and calls approved with `approveInKeychain` are both posted here, signed.
  sponsor: '/api/paymaster',
  session: () => ({
    appName: 'My game',
    validUntil: Math.floor(Date.now() / 1000) + 24 * 3600,
    maxCalls: 200,
    calls: [{ to: GAME, entrypoint: 'ping' }],
  }),
});
