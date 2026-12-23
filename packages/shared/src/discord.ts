import { sameClass } from './account-classes';

export const discord = {
  iss: 'https://discord.com',
  certs: 'https://discord.com/api/oauth2/keys',
  client: '1584919464749703261',
  account: '0x645d1cfa4e1d7798cefca744a24099fa7a8a2af60f9e8d009b0df4f92db5ff6',
  registry: '0x5e36d20ab87f230d3613f7d26e6841c9712a5613f144a56d51dae3743941d57',
} as const;

export function discordClient(
  client: string | undefined,
  chain: string,
  account: string | undefined,
  registry: string | undefined,
) {
  if (!client) return '';
  if (
    client !== discord.client ||
    chain !== 'SN_SEPOLIA' ||
    !sameClass(account, discord.account) ||
    !sameClass(registry, discord.registry)
  )
    throw Error('DISCORD_PROFILE_MISMATCH');
  return client;
}

// Project the audience for account derivation only. Signature checks use the original bytes.
export function discordAudience(payload: Record<string, unknown>) {
  const { aud, azp } = payload;
  return Array.isArray(aud) &&
    aud.length === 1 &&
    aud[0] === discord.client &&
    (azp === undefined || azp === discord.client)
    ? discord.client
    : undefined;
}

export function discordKey(k: { kty: string; alg?: string; use?: string; e: string; n: string }) {
  if (k.kty !== 'RSA' || k.alg !== 'RS256' || k.use !== 'sig' || k.e !== 'AQAB' || k.n.length !== 683) return false;
  const bytes = Buffer.from(k.n, 'base64url');
  return bytes.length === 512 && bytes.toString('base64url') === k.n && bytes[0]! >= 128 && (bytes[511]! & 1) === 1;
}
