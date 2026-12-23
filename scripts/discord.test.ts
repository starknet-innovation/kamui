import { expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { attempt, checkToken } from './discord';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 4096 });
const { n, e } = publicKey.export({ format: 'jwk' });
const key = { kty: 'RSA', kid: 'local', alg: 'RS256', use: 'sig', n: n!, e: e! };
const iss = 'https://discord.com';
const client = '123';
function signed(overrides: Record<string, unknown> = {}) {
  const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss, sub: 'local', aud: [client], nonce: 'expected', iat: now, exp: now + 60, ...overrides };
  const data = encode({ alg: key.alg, kid: key.kid }) + '.' + encode(claims);
  return data + '.' + sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url');
}

test('code exchange binds the signed token to this attempt and reports the registry mismatch', async () => {
  const login = attempt(client, async (url, init) => {
    if (url === iss + '/api/oauth2/keys') return Response.json({ keys: [key] });
    expect(url).toBe(iss + '/api/oauth2/token');
    expect(init.redirect).toBe('error');
    const body = init.body as URLSearchParams;
    expect(body.get('redirect_uri')).toBe(params.get('redirect_uri'));
    expect(body.get('code')).toBe('local');
    expect(createHash('sha256').update(body.get('code_verifier')!).digest('base64url')).toBe(
      params.get('code_challenge')!,
    );
    return Response.json({ id_token: signed({ nonce: params.get('nonce') }) });
  });
  const params = login.url.searchParams;
  expect(params.get('nonce')).toMatch(/^0x[0-9a-f]+$/);
  expect(params.get('scope')).toBe('openid');
  expect(params.get('code_challenge_method')).toBe('S256');
  const callback = new URLSearchParams({ iss, state: params.get('state')!, code: 'local' });
  expect(await login.finish(callback)).toEqual({
    verified: true,
    audience: 'singleton matching application ID',
    authorizedParty: 'absent',
    rsaBits: [4096],
    discordKeys: 1,
    legacyEligibleKeys: 0,
    legacyRejected: ['modulus'],
  });
  await expect(login.finish(callback)).rejects.toThrow('Invalid callback');
});

test('wrong state, issuer, duplicate code and scope denial never reach the token endpoint', async () => {
  let calls = 0;
  const login = attempt(client, async () => {
    calls++;
    return Response.json({});
  });
  const state = login.url.searchParams.get('state')!;
  for (const params of [
    new URLSearchParams({ iss, state: 'other', code: 'x' }),
    new URLSearchParams({ iss: 'other', state, code: 'x' }),
    new URLSearchParams({ iss, state, code: 'x' }),
  ]) {
    if (params.get('state') === state && params.get('iss') === iss) params.append('code', 'y');
    await expect(login.finish(params)).rejects.toThrow('Invalid callback');
  }
  await expect(login.finish(new URLSearchParams({ iss, state, error: 'invalid_scope' }))).rejects.toThrow('openid');
  expect(calls).toBe(0);
});

test('an access token alone cannot identify a device', async () => {
  const login = attempt(client, async () => Response.json({ token_type: 'Bearer' }));
  await expect(
    login.finish(new URLSearchParams({ iss, state: login.url.searchParams.get('state')!, code: 'x' })),
  ).rejects.toThrow('no ID token');
});

test('rejects invalid signatures, missing claims, wrong bindings and stale tokens', () => {
  const check = (raw: string) => checkToken(raw, [key], client, 'expected');
  for (const override of [
    { iss: 'other' },
    { aud: 'other' },
    { nonce: 'other' },
    { nonce: undefined },
    { sub: '' },
    { iat: 1 },
    { exp: 1 },
  ])
    expect(() => check(signed(override))).toThrow();
  expect(() => check(signed().split('.').slice(0, 2).join('.') + '.AA')).toThrow('Signature failed');
});

test('requires a single matching audience and checks azp when present', () => {
  const check = (aud: unknown, azp?: string) => checkToken(signed({ aud, azp }), [key], client, 'expected');
  for (const aud of [client, [], [123], ['other'], [client, 'other'], [client, client]])
    expect(() => check(aud)).toThrow('audience');
  expect(() => check([client], 'other')).toThrow('Authorized party');
  expect(check([client], client).verified).toBe(true);
});
