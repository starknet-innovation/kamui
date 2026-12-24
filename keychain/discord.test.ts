// The browser's witness for a Discord token, against the fixtures the contract's own tests accept.
import { expect, test } from 'bun:test';
import { hash } from 'starknet';
import { DISCORD_CERTS, limbs4096 } from '@kamui/shared/discord';
import { loginWitness } from './src/proving';

const COMBINED = `${import.meta.dir}/../contracts/tests/data/combined`;
const b64 = (n: bigint) => Buffer.from(n.toString(16).padStart(1024, '0'), 'hex').toString('base64url');
const join = (limbs: bigint[]) => limbs.reduce((n, limb, i) => n | (limb << (96n * BigInt(i))), 0n);

async function fixture() {
  const felts = (await Bun.file(`${COMBINED}/list.txt`).text()).trim().split('\n').map(BigInt);
  const witness = felts.slice(-1548);
  const modulus = join(witness.slice(0, 43));
  const signature = b64(join(witness.slice(43, 86)));
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k' })).toString('base64url');
  const key = { kid: 'k', kty: 'RSA', alg: 'RS256', use: 'sig', e: 'AQAB', n: b64(modulus) };
  return {
    witness,
    jwt: `${header}.e30.${signature}`,
    key,
    stored: hash.computePoseidonHashOnElements(limbs4096(modulus)),
  };
}

const reader = (stored: string, keys: unknown, status = 200) => ({
  signal: new AbortController().signal,
  call: async (entrypoint: string) => {
    expect(entrypoint).toBe('get_key_hash_4096');
    return [stored];
  },
  send: (async (url: string) => {
    expect(url).toBe(DISCORD_CERTS);
    return Response.json({ keys }, { status });
  }) as unknown as typeof fetch,
});

test('the witness is limb for limb the one the contract accepts', async () => {
  const { witness, jwt, key, stored } = await fixture();
  expect(await loginWitness(jwt, 'https://discord.com', reader(stored, [key]))).toEqual(witness);
});

test('a key Discord does not publish, or the registry does not hold, is refused', async () => {
  const { jwt, key, stored } = await fixture();
  for (const [hash, keys] of [
    ['0x1', [key]],
    [stored, []],
    [stored, [{ ...key, kid: 'other' }]],
    [stored, [{ ...key, n: 'AQ' }]],
    [stored, null],
  ] as const)
    await expect(loginWitness(jwt, 'https://discord.com', reader(hash, keys))).rejects.toThrow(
      'invalid registered RSA key',
    );
  await expect(loginWitness(jwt, 'https://discord.com', reader(stored, [key], 503))).rejects.toThrow(
    'could not be read',
  );
});
