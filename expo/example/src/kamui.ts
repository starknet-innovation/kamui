// The app's one wallet, outside any component.
import { KamuiExpoWallet } from '@starknetfoundation/kamui-expo';
import { RpcProvider } from 'starknet';

const domain = process.env.EXPO_PUBLIC_KAMUI_DOMAIN ?? 'mygame.example';

/** A test contract on Sepolia that counts its pings. */
export const PING = '0x2f8ce9fcc5f6e165ab5dcccf865c4c08e7d752d6b930938195683eef9f43dfc';

export const wallet = new KamuiExpoWallet({
  domain,
  provider: new RpcProvider({ nodeUrl: process.env.EXPO_PUBLIC_RPC_URL ?? 'https://YOUR-SEPOLIA-RPC' }),
  // Your server adds the sponsorship credential. Anything in the app can be read by its users.
  sponsor: `https://${domain}/api/kamui/sponsor`,
  session: () => ({
    appName: 'Kamui ping',
    validUntil: Math.floor(Date.now() / 1000) + 24 * 3600,
    maxCalls: 50,
    calls: [{ to: PING, entrypoint: 'ping' }],
  }),
});
