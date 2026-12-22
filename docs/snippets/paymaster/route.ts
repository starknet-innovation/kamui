// POST /api/paymaster on your server. The paymaster key lives only here, never in the browser.
import { PaymasterRpc, RpcProvider, constants } from 'starknet';
import { paymasterRoute } from './handler';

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
  // Anyone can post here. Nobody is paid for until you write this check.
  isAllowed: async () => false,
});
