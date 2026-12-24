// Discord: RSA-4096 keys and an `aud` in a list. The tokens and the key are the ones the contract's
// tests use (contracts/tests/data/combined), so both sides are held to the same answers.
import { expect, test } from 'bun:test';
import { byteArray, CallData } from 'starknet';
import { DISCORD_ISS, LIMBS_4096, discordModulus, limbs4096, tokenAudience } from '@kamui/shared/discord';
import { setLogSink } from '../log';
import { planSync, syncOnce, type Ctx } from '../services/rotator/jwk-rotator';
import { checkPass } from '../services/watcher/verification';
import { KEY_SET_4096_SELECTOR, byteArraysFromFelts, filterEligibleKeys, modulusHash, storedKeyHash } from './modulus';
import { extractJwt, verifyJwt, type Jwk } from './verification';

const REGISTRY = '0xabc';
const hex = (n: bigint) => '0x' + n.toString(16);

/** A fixture: header, payload and kid as byte arrays, then the modulus (43) and the hint, whose first 43 limbs are the signature. */
async function fixture(name: string) {
  const felts = (await Bun.file(`${import.meta.dir}/../../../../contracts/tests/data/combined/${name}.txt`).text())
    .trim()
    .split('\n');
  const head = felts.slice(0, felts.length - 43 - 1505);
  const [header, payload, kid] = byteArraysFromFelts(head.map((felt) => hex(BigInt(felt))));
  const number = (from: number) =>
    felts.slice(from, from + 43).reduce((n, limb, i) => n | (BigInt(limb) << (96n * BigInt(i))), 0n);
  const b64 = (n: bigint) => Buffer.from(n.toString(16).padStart(1024, '0'), 'hex').toString('base64url');
  const modulus = number(head.length);
  const key: Jwk = { kid: kid!, kty: 'RSA', alg: 'RS256', use: 'sig', e: 'AQAB', n: b64(modulus) };
  return { jwt: `${header}.${payload}.${b64(number(head.length + 43))}`, key, modulus };
}

test('a token the contract accepts is accepted here, with the audience out of its list', async () => {
  for (const name of ['list', 'long']) {
    const { jwt, key } = await fixture(name);
    const token = extractJwt(jwt);
    expect(token.iss).toBe(DISCORD_ISS);
    expect(token.aud).toBe('1'.repeat(19));
    expect(await verifyJwt(token, [key])).toBe(key);
  }
});

test('an audience form the contract refuses is refused here', async () => {
  for (const name of ['string', 'two_auds', 'aud_object']) {
    const { jwt } = await fixture(name);
    expect(() => extractJwt(jwt)).toThrow('BAD_PAYLOAD');
  }
  expect(tokenAudience({ iss: DISCORD_ISS, aud: [] })).toBeUndefined();
  // Only Discord sends a list.
  expect(() =>
    extractJwt(
      `${btoa('{"alg":"RS256","kid":"k"}')}.${btoa('{"iss":"https://accounts.google.com","aud":["a"],"sub":"1","nonce":"0x1","exp":2,"iat":1}')}.AA`,
    ),
  ).toThrow('BAD_PAYLOAD');
});

test('a tampered token, and a key of the wrong size under a Discord token, are refused', async () => {
  const { jwt, key } = await fixture('list');
  const token = extractJwt(jwt);
  const other = await fixture('long');
  await expect(verifyJwt({ ...token, signature: extractJwt(other.jwt).signature }, [key])).rejects.toThrow(
    'BAD_SIGNATURE',
  );
  await expect(verifyJwt(token, [{ ...key, n: Buffer.alloc(256, 0xff).toString('base64url') }])).rejects.toThrow(
    'UNKNOWN_KID',
  );
});

test('only a canonical, odd, full-size RS256 signing key is a Discord key', async () => {
  const { key, modulus } = await fixture('list');
  expect(discordModulus(key)).toBe(modulus);
  const encode = (n: bigint) => Buffer.from(n.toString(16).padStart(1024, '0'), 'hex').toString('base64url');
  const wrong: Partial<Jwk>[] = [
    { kty: 'EC' },
    { alg: 'RS512' },
    { alg: undefined },
    { use: 'enc' },
    { e: 'AQAC' },
    { n: encode(modulus - 1n) },
    { n: encode(modulus >> 1n) },
    { n: `${key.n}=` },
    { n: `A${key.n}` },
    { n: `${key.n.slice(0, -1)}B` },
  ];
  for (const change of wrong) expect(discordModulus({ ...key, ...change })).toBeNull();
  expect(() => limbs4096(1n << 4096n)).toThrow();
  expect(() => limbs4096(-1n)).toThrow();
});

test('an empty key set, or one with a key the contract cannot use, is an error and never a retirement', async () => {
  const { key } = await fixture('list');
  expect(() => filterEligibleKeys([], DISCORD_ISS)).toThrow('DISCORD_KEYS_EMPTY');
  expect(() => filterEligibleKeys([key, { ...key, kid: 'x', e: 'Aw' }], DISCORD_ISS)).toThrow('DISCORD_KEY_INVALID');
  expect(() => filterEligibleKeys([key, key], DISCORD_ISS)).toThrow('DISCORD_KEY_INVALID');
  expect(filterEligibleKeys([key], DISCORD_ISS).get(key.kid)).toHaveLength(LIMBS_4096);
});

/** A registry that holds `stored` as its only 4096-bit key. */
function registry(kid: string, stored: bigint | null) {
  const asked: string[] = [];
  const provider = {
    callContract: async (call: { entrypoint: string; calldata: string[] }) => {
      asked.push(call.entrypoint);
      expect(byteArraysFromFelts(call.calldata)).toEqual([DISCORD_ISS, kid]);
      if (stored === null) throw new Error('UNKNOWN_KID');
      return [hex(stored)];
    },
    getEvents: async () => ({
      events:
        stored === null
          ? []
          : [
              {
                keys: [KEY_SET_4096_SELECTOR, hex(stored)],
                data: CallData.compile([
                  byteArray.byteArrayFromString(DISCORD_ISS),
                  byteArray.byteArrayFromString(kid),
                ]) as string[],
                block_number: 5,
                transaction_hash: '0x1',
              },
            ],
    }),
    waitForTransaction: async () => ({}),
    getClassHashAt: async () => '0x1',
  };
  return { asked, provider };
}

test('the registry is asked for the hash of a Discord key; another failure is not "no key"', async () => {
  const { key, modulus } = await fixture('list');
  const want = modulusHash(limbs4096(modulus));
  const held = registry(key.kid, want);
  expect(
    await storedKeyHash({ provider: held.provider, registryContractAddress: REGISTRY }, DISCORD_ISS, key.kid),
  ).toBe(want);
  expect(held.asked).toEqual(['get_key_hash_4096']);
  expect(
    await storedKeyHash(
      { provider: registry(key.kid, null).provider, registryContractAddress: REGISTRY },
      DISCORD_ISS,
      key.kid,
    ),
  ).toBeNull();
  const old = {
    callContract: async () => {
      throw new Error('ENTRYPOINT_NOT_FOUND');
    },
  };
  await expect(
    storedKeyHash({ provider: old, registryContractAddress: REGISTRY }, DISCORD_ISS, key.kid),
  ).rejects.toThrow('ENTRYPOINT_NOT_FOUND');
});

test('the rotator writes a missing Discord key with set_key_4096, as a span, and nothing when it is held', async () => {
  const { key, modulus } = await fixture('list');
  const limbs = limbs4096(modulus);
  const quiet = setLogSink(() => {});
  try {
    for (const [stored, calls] of [
      [null, 1],
      [modulusHash(limbs), 0],
    ] as const) {
      const sent: { entrypoint: string; calldata: string[] }[] = [];
      const ctx = {
        provider: registry(key.kid, stored).provider,
        registryContractAddress: REGISTRY,
        fromBlock: 0,
        fetchJwks: async (iss: string) => ({ iss, keys: [key], headers: new Headers() }),
        registryOwner: {
          execute: async (batch: any) => {
            sent.push(...batch);
            return { transaction_hash: '0x1' };
          },
        },
      } as unknown as Ctx;
      await syncOnce(ctx, DISCORD_ISS);
      expect(sent).toHaveLength(calls);
      if (!calls) continue;
      expect(sent[0]!.entrypoint).toBe('set_key_4096');
      // Issuer variant 2, the kid, then a length and the 43 limbs.
      expect(sent[0]!.calldata.map(BigInt)).toEqual([
        2n,
        ...(CallData.compile([byteArray.byteArrayFromString(key.kid)]) as string[]).map(BigInt),
        43n,
        ...limbs,
      ]);
    }
  } finally {
    if (typeof quiet === 'function') setLogSink(quiet as never);
  }
  expect(planSync(new Map([[key.kid, limbs]]), new Map([[key.kid, 1n]]))).toEqual({
    add: [],
    replace: [key.kid],
    remove: [],
  });
});

test('the watcher checks a written Discord key against what Discord publishes', async () => {
  const { key, modulus } = await fixture('list');
  const run = (stored: bigint) =>
    checkPass({
      provider: registry(key.kid, stored).provider,
      registryAddress: REGISTRY,
      fromBlock: 0,
      publishedIssuers: [],
      publishedIssuersWhenInRegistry: [DISCORD_ISS],
      fetchKeys: async () => [key],
    } as never);
  const good = await run(modulusHash(limbs4096(modulus)));
  expect(good.alerts).toEqual([]);
  // The key event is not also reported as an unknown change to the registry.
  expect([...good.governance, ...good.governanceHistory]).toEqual([]);
  expect(good.verified).toBe(2);
  const bad = await run(7n);
  expect(bad.alerts.map((alert) => alert.reason)).toEqual(['MODULUS_MISMATCH', 'MODULUS_MISMATCH']);
});
