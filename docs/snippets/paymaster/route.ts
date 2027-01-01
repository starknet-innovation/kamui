// POST /api/paymaster on your server. The paymaster key lives only here, never in the browser.
import { PaymasterRpc, RpcProvider, constants } from 'starknet';
import { paymasterRoute } from './handler';
import { playerLimits } from './limits';

const GAME = '0x2f8ce9fcc5f6e165ab5dcccf865c4c08e7d752d6b930938195683eef9f43dfc';

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export const POST = paymasterRoute({
  chainId: constants.StarknetChainId.SN_SEPOLIA,
  provider: new RpcProvider({ nodeUrl: setting('STARKNET_RPC_URL') }),
  paymaster: new PaymasterRpc({
    nodeUrl: setting('PAYMASTER_URL'),
    headers: { 'x-paymaster-api-key': setting('PAYMASTER_API_KEY') }, // AVNU's header; yours may differ
    baseFetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) }),
  }),
  // Comma separated: `classHash` in https://sepolia.kamui.page/config.json, and the `classHash` of
  // each of its `legacyClasses` if you also pay for accounts of older classes.
  accountClasses: setting('KAMUI_ACCOUNT_CLASSES').split(','),
  paidCalls: [{ to: GAME, entrypoint: 'ping' }],
  // Also pay when a player approves or renews a session for these calls. See `send` in wallet.ts.
  paysApprovals: true,
  // Anyone can post here. Nobody is paid for until you write `playerOf`: read your login (a cookie,
  // a bearer token) and return the player's id with the Kamui account you linked to it, or null
  // as the account of a player who has not linked one yet.
  isAllowed: playerLimits({ playerOf: async () => null, callsPerMinute: 30, approvalsPerDay: 3 }),
});
