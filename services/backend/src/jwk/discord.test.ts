import { expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { discord, discordClient } from '@kamui/shared/discord';
import { RpcError, type Call } from 'starknet';
import { checkEvents } from '../services/watcher/verification';
import { watcherConfig } from '../services/watcher/config';
import { syncOnce, type Ctx } from '../services/rotator/jwk-rotator';
import { prepareDeployment } from '../services/recovery/authenticated-deploy';
import type { RecoverContext } from '../services/recovery/recover';
import { accountAddress, expectedNonce, extractIdentity } from '../social-account';
import { extractJwt, verifyJwt, JwksCache } from './verification';
import { filterEligibleKeys, modulusHash } from './modulus';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 4096 });
const key = {
  kid: 'local',
  kty: 'RSA',
  alg: 'RS256',
  use: 'sig',
  e: 'AQAB',
  n: publicKey.export({ format: 'jwk' }).n!,
};
const limbs = filterEligibleKeys([key], discord.iss).get(key.kid)!;
const nonce = '0x' + expectedNonce('0x222', '0x333').toString(16);
function jwt(changes: Record<string, unknown> = {}) {
  const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const payload = b64({
    iss: discord.iss,
    aud: [discord.client],
    nonce,
    sub: 'local',
    exp: now + 3600,
    iat: now,
    ...changes,
  });
  const message = b64({ alg: key.alg, kid: key.kid }) + '.' + payload;
  return message + '.' + sign('RSA-SHA256', Buffer.from(message), privateKey).toString('base64url');
}

test('Discord only accepts one pinned audience and verifies the unchanged signed bytes', async () => {
  const token = extractJwt(jwt({ azp: discord.client }));
  expect(token.aud).toBe(discord.client);
  expect(await verifyJwt(token, [key])).toBe(key);
  for (const wrong of [
    { aud: discord.client },
    { aud: ['wrong'] },
    { aud: [discord.client, 'other'] },
    { azp: 'other' },
    { iss: 'https://accounts.google.com' },
  ]) {
    expect(() => extractJwt(jwt(wrong))).toThrow('BAD_PAYLOAD');
  }
  await expect(verifyJwt(token, [{ ...key, e: 'Aw' }])).rejects.toThrow('UNKNOWN_KID');
});
test('Discord is disabled unless the application, network, class and registry match', () => {
  const { account, registry, client } = discord;
  expect(discordClient(undefined, 'SN_MAIN', account, registry)).toBe('');
  expect(discordClient(client, 'SN_SEPOLIA', account, registry)).toBe(client);
  for (const args of [
    [client, 'SN_MAIN', account, registry],
    [client, 'SN_SEPOLIA', '0x1', registry],
    [client, 'SN_SEPOLIA', account, '0x1'],
    ['wrong', 'SN_SEPOLIA', account, registry],
  ] as const) {
    expect(() => discordClient(args[0], args[1], args[2], args[3])).toThrow('DISCORD_PROFILE_MISMATCH');
  }
});
test('authenticated deployment checks the full Discord key before sponsoring', async () => {
  const raw = jwt();
  const identity = extractIdentity(extractJwt(raw), '0x7');
  const account = accountAddress(discord.client, identity, discord.account);
  const req = { jwt: raw, account, newPubkey: '0x222', blinding: '0x333', pepper: '0x7', signature: ['0x1', '0x2'] };
  const stored = limbs.slice();
  const ctx = {
    chain: 'SN_SEPOLIA',
    classHash: discord.account,
    registryAddress: discord.registry,
    audiences: { [discord.iss]: discord.client },
    pepper: { mainnet: false, serviceUrl: 'http://localhost:9' },
    deploysPerHour: 10,
    jwks: new JwksCache({
      send: async (url) => {
        expect(url).toBe(discord.certs);
        return Response.json({ keys: [key] });
      },
    }),
    provider: {
      getClassHashAt: async () => {
        throw new RpcError({ code: 20, message: 'Contract not found' } as any, 'starknet_getClassHashAt', {});
      },
      callContract: async (call: Call) => {
        expect(call.entrypoint).toBe('get_discord_key');
        return stored.map(String);
      },
    },
  } as unknown as RecoverContext;
  const run = await prepareDeployment(req, '127.0.0.1', ctx);
  const journal = { beforeSend: async () => {} };
  await expect(run(journal)).rejects.toThrow('KEY_PROOF_REQUIRED');
  stored[42] = stored[42]! ^ 1n;
  await expect(run(journal)).rejects.toThrow('KEY_NOT_IN_REGISTRY');
  await expect(prepareDeployment(req, '127.0.0.1', { ...ctx, classHash: '0x1' })).rejects.toThrow('WRONG_CLASS');
});
test('rotator and watcher agree on 48 limbs and reject ambiguous sets', async () => {
  const sent: Call[] = [];
  const ctx: Ctx = {
    registryContractAddress: discord.registry,
    fromBlock: 0,
    provider: {
      getEvents: async () => ({ events: [] }),
      callContract: async () => {
        throw Error('UNKNOWN_KID');
      },
      waitForTransaction: async () => ({}),
    },
    registryOwner: {
      execute: async (calls) => {
        sent.push(...calls);
        return { transaction_hash: '0x1' };
      },
    },
    fetchJwks: async (iss) => ({ iss, keys: [key], headers: new Headers() }),
  };
  await syncOnce(ctx, discord.iss);
  expect(sent.map((c) => c.entrypoint)).toEqual(['set_discord_key']);
  expect((sent[0]!.calldata as string[]).slice(-48).map(BigInt)).toEqual(limbs);
  expect(watcherConfig('SN_SEPOLIA', { SN_SEPOLIA_REGISTRY_ADDRESS: discord.registry }).publishedIssuers).toContain(
    discord.iss,
  );
  const event = {
    kind: 'set' as const,
    iss: discord.iss,
    kid: key.kid,
    modulusHash: modulusHash(limbs),
    blockNumber: 1,
    transactionHash: '0x1',
  };
  const published = new Map([[discord.iss, [key]]]);
  expect(checkEvents([event], new Map()).alerts[0]?.reason).toBe('UNKNOWN_ISSUER');
  expect(checkEvents([event], published).verified).toBe(1);
  expect(checkEvents([{ ...event, modulusHash: 1n }], published).alerts[0]?.reason).toBe('MODULUS_MISMATCH');
  for (const keys of [[], [key, key], [{ ...key, e: 'Aw' }]])
    expect(() => filterEligibleKeys(keys, discord.iss)).toThrow();
  await expect(syncOnce({ ...ctx, registryContractAddress: '0x1' }, discord.iss)).rejects.toThrow(
    'DISCORD_PROFILE_MISMATCH',
  );
});
