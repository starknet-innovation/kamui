// Local experiment only. No account, pepper, registry writes or persistent credentials.
import { createPublicKey, verify } from 'node:crypto';
import { authUrl, beginLogin, exchangeDiscordCode } from '../sdk/src/login';
import { newKeyPair } from '../sdk/src/utils';
import { filterEligibleKeys, strictEligibleKeys } from '../services/backend/src/jwk/modulus';
import { fetchKeySet, type Fetch, type Jwk } from '../services/pepper/src/jwt';

import * as pepper from '../services/pepper/src/jwt';
import * as backend from '../services/backend/src/jwk/verification';
import { discord } from '../packages/shared/src/discord';

class ProbeError extends Error {}
const issuer = 'https://discord.com';
const oauth = issuer + '/api/oauth2';
const port = 48136;
const origin = `http://127.0.0.1:${port}`;
const redirect = origin + '/callback';

export function keyReport(keys: Jwk[]) {
  const { eligible, ineligible } = strictEligibleKeys(keys);
  return {
    rsaBits: keys.map((k) => createPublicKey({ key: k, format: 'jwk' }).asymmetricKeyDetails?.modulusLength),
    discordKeys: filterEligibleKeys(keys, issuer).size,
    legacyEligibleKeys: eligible.size,
    legacyRejected: ineligible.map((k) => k.reason),
  };
}

function readPart(part: string): Record<string, unknown> {
  try {
    const obj = JSON.parse(Buffer.from(part, 'base64url').toString());
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
  } catch {}
  throw new ProbeError('Invalid JWT JSON');
}

export function checkToken(raw: string, keys: Jwk[], client: string, nonce: string) {
  const parts = raw.split('.');
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) throw new ProbeError('Malformed ID token');
  const [header, payload, signature] = parts;
  const meta = readPart(header);
  if (meta.alg !== 'RS256' || typeof meta.kid !== 'string' || !meta.kid)
    throw new ProbeError('Expected RS256 and a signing key ID');
  const matches = keys.filter((k) => k.kid === meta.kid);
  const key = matches[0];
  if (matches.length !== 1 || !key || key.kty !== 'RSA' || key.use !== 'sig' || key.alg !== 'RS256')
    throw new ProbeError('Signing key unavailable');
  const publicKey = createPublicKey({ key, format: 'jwk' });
  if (!verify('RSA-SHA256', Buffer.from(header + '.' + payload), publicKey, Buffer.from(signature, 'base64url')))
    throw new ProbeError('Signature failed');
  return validateClaims(readPart(payload), client, nonce, key);
}

function validateClaims(token: Record<string, unknown>, client: string, nonce: string, key: Jwk) {
  if (token.iss !== issuer || token.nonce !== nonce) throw new ProbeError('Issuer or device nonce mismatch');
  if (!Array.isArray(token.aud) || token.aud.length !== 1 || token.aud[0] !== client)
    throw new ProbeError('Expected exactly one matching Discord audience');
  if (token.azp !== undefined && token.azp !== client) throw new ProbeError('Authorized party mismatch');
  if (
    typeof token.sub !== 'string' ||
    !token.sub ||
    typeof token.exp !== 'number' ||
    typeof token.iat !== 'number' ||
    !Number.isSafeInteger(token.exp) ||
    !Number.isSafeInteger(token.iat)
  )
    throw new ProbeError('Invalid subject or timestamps');
  const now = Date.now() / 1000;
  if (token.exp <= now || token.iat > now + 60 || token.iat < now - 300 || token.exp <= token.iat)
    throw new ProbeError('Invalid token lifetime');
  return {
    verified: true,
    audience: 'singleton matching application ID',
    authorizedParty: token.azp === undefined ? 'absent' : 'matched',
    ...keyReport([key]),
  };
}

export function attempt(client: string, send: Fetch = fetch) {
  if (!/^\d{1,20}$/.test(client)) throw new ProbeError('Expected a numeric Discord application ID');
  const login = beginLogin('discord', newKeyPair().publicKey);
  const { state, nonce } = login;
  const url = new URL(authUrl(login, client, redirect));
  let used = false;
  async function finish(params: URLSearchParams) {
    if (
      used ||
      params.get('state') !== state ||
      params.get('iss') !== issuer ||
      new Set(params.keys()).size !== params.size
    )
      throw new ProbeError('Invalid callback');
    used = true;
    const code = params.get('code');
    if (params.get('error') === 'invalid_scope') throw new ProbeError('Discord rejected the openid scope');
    if (!code || params.has('error')) throw new ProbeError('Authorization declined or missing code');
    const { idToken, claims } = await exchangeDiscordCode(params.toString(), login, client, redirect, send);
    const keys = await fetchKeySet(oauth + '/keys', send);
    const report = checkToken(idToken, keys, client, nonce);
    if (client !== discord.client) return report;
    const parsed = pepper.extractJwt(idToken);
    await pepper.verifyJwt(parsed, {
      audiences: { [issuer]: [client] },
      lookupKey: async (_, kid) => keys.find((k) => k.kid === kid),
      now: Date.now,
    });
    await backend.verifyJwt(backend.extractJwt(idToken), keys);
    const json = Buffer.from(idToken.split('.')[1], 'base64url').toString();
    const obj = JSON.parse(json);
    return {
      ...report,
      servicesVerified: true,
      remainingSeconds: claims.exp - Math.floor(Date.now() / 1000),
      compact: JSON.stringify(obj) === json,
      nestedExtras: Object.entries(obj).some(([k, v]) => k !== 'aud' && v !== null && typeof v === 'object'),
    };
  }
  return { url, finish, consumed: () => used };
}

function listen(client: string) {
  const login = attempt(client);
  const headers = {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    development: false,
    idleTimeout: 20,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== 'GET' || req.headers.get('host') !== url.host || url.origin !== origin)
        return new Response(null, { status: 400 });
      if (url.pathname === '/')
        return new Response(null, { status: 302, headers: { ...headers, Location: login.url.href } });
      if (url.pathname !== '/callback') return new Response(null, { status: 404 });
      if (login.consumed()) return new Response(null, { status: 409 });
      try {
        const result = await login.finish(url.searchParams);
        console.log(result);
        return new Response(
          'Discord signature and device nonce verified. Check the terminal for key compatibility. No account was created.',
          { headers },
        );
      } catch (error) {
        const message = failure(error);
        console.error(message);
        if (login.consumed()) process.exitCode = 1;
        return new Response(message, { status: 400, headers });
      } finally {
        if (login.consumed()) {
          clearTimeout(timer);
          void server.stop();
        }
      }
    },
  });
  const timer = setTimeout(() => {
    console.error('Discord login timed out');
    process.exitCode = 1;
    void server.stop();
  }, 300000);
  console.log(`Open ${origin}/ within five minutes. Registered redirect URI must be ${redirect}`);
}

// Never echo upstream errors, OAuth responses, credentials or identity claims.
function failure(error: unknown) {
  return error instanceof ProbeError
    ? error.message
    : 'Discord check failed. Check connectivity and ID token format, including the nonce claim.';
}

if (import.meta.main) {
  try {
    console.log(keyReport(await fetchKeySet(oauth + '/keys')));
    if (process.env.DISCORD_CLIENT_ID) listen(process.env.DISCORD_CLIENT_ID);
    else console.log('Public key check only. Set DISCORD_CLIENT_ID for the local sign-in test.');
  } catch (error) {
    console.error(failure(error));
    process.exitCode = 1;
  }
}
