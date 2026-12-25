// JWT parsing and RS256 verification against the issuer's JWKS.
//
// Ported from keep-starknet-strange/social-account (MIT), backend/src/jwk/verification.ts at
// commit e1681348afbf5fc55ea410ea7ef93e1df575e969. See ../THIRD_PARTY.md.
// Changes: typed errors, claim type checks, an injectable clock and JWKS fetcher, a strict
// JWKS fetch (https only, no redirects, size cap, deadline) with a cache bounded in staleness,
// `iat` and token-age checks, and the audience check moved in here.
import { DISCORD_CERTS, DISCORD_ISS, discordModulus, tokenAudience } from '@kamui/shared/discord';
import { FACEBOOK_CERTS, FACEBOOK_ISS } from '@kamui/shared/facebook';
import { TWITCH_CERTS, TWITCH_ISS } from '@kamui/shared/twitch';
import { readLimitedJson } from '@kamui/shared/gcp-kms-core';
import { ApiError } from './errors';

export const ISSUERS = [
  { name: 'google', iss: 'https://accounts.google.com', certs: 'https://www.googleapis.com/oauth2/v3/certs' },
  { name: 'apple', iss: 'https://appleid.apple.com', certs: 'https://appleid.apple.com/auth/keys' },
  { name: 'discord', iss: DISCORD_ISS, certs: DISCORD_CERTS },
  { name: 'facebook', iss: FACEBOOK_ISS, certs: FACEBOOK_CERTS },
  { name: 'twitch', iss: TWITCH_ISS, certs: TWITCH_CERTS },
] as const;
export type IssuerName = (typeof ISSUERS)[number]['name'];

export type Jwk = { kid: string; kty: string; alg?: string; use?: string; n: string; e: string };
/** Returns the issuer's current signing keys. Injected so tests never reach the network. */
export type JwksFetcher = (iss: string) => Promise<Jwk[]>;

export type Jwt = {
  kid: string;
  iss: string;
  aud: string;
  sub: string;
  nonce: string;
  exp: number;
  iat: number;
  /** `header.payload`, the bytes the issuer signed. */
  messageToSign: Uint8Array<ArrayBuffer>;
  signature: Uint8Array<ArrayBuffer>;
};

export function issuerOf(iss: string) {
  return ISSUERS.find((i) => i.iss === iss);
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** One deadline for the request and the whole body. */
export const JWKS_TIMEOUT_MS = 5_000;
/** Google's key set is about 2 KiB and Apple's smaller; anything near this size is not one. */
export const JWKS_MAX_BYTES = 64 * 1024;

/**
 * Fetches a key set from exactly `url`, with the rules of the backend's `fetchJwksStrict`
 * (services/backend/src/jwk/verification.ts): https only, `redirect: 'error'` and any 3xx or
 * changed URL refused, the body capped at `maxBytes` while it streams (a larger Content-Length
 * is refused before reading), the whole exchange bounded by `timeoutMs`, and the body checked to
 * be a key set. Errors are fixed `JWKS_*` codes that never quote the response.
 */
export async function fetchKeySet(url: string, send: Fetch = fetch, { timeoutMs = JWKS_TIMEOUT_MS, maxBytes = JWKS_MAX_BYTES } = {}): Promise<Jwk[]> {
  if (!url.startsWith('https://')) throw new Error('JWKS_URL_NOT_HTTPS');
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The race rejects on the deadline even if `send` ignores the signal; the abort errors a real body stream.
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('JWKS_TIMEOUT'));
    }, timeoutMs);
  });
  const work = async (): Promise<Jwk[]> => {
    let res: Response;
    try {
      res = await send(url, { redirect: 'error', headers: { accept: 'application/json' }, signal: controller.signal });
    } catch {
      throw new Error('JWKS_FETCH_FAILED');
    }
    if (res.redirected || (res.status >= 300 && res.status < 400) || (res.url && res.url !== url)) throw new Error('JWKS_REDIRECT_REFUSED');
    if (!res.ok) throw new Error('JWKS_FETCH_FAILED');
    let body: unknown;
    try {
      body = await readLimitedJson(res, maxBytes);
    } catch {
      throw new Error('JWKS_RESPONSE_REFUSED');
    }
    return keySet(body);
  };
  try {
    return await Promise.race([work(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The RSA keys of a key set. A key of another type, or one missing its `kid`, `n` or `e`, is
 * skipped rather than refusing the set: an issuer that adds an EC key next to its RSA keys must
 * not stop sign-in (`verifyJwt` only accepts RSA keys anyway). A body with no `keys` array, or
 * with no usable RSA key at all, is refused, so the cache keeps serving the keys it has.
 */
function keySet(body: unknown): Jwk[] {
  const keys = (body as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys)) throw new Error('JWKS_RESPONSE_REFUSED');
  const usable = keys.filter(
    (k): k is Jwk =>
      !!k && typeof k === 'object' && k.kty === 'RSA' && typeof k.kid === 'string' && !!k.kid && typeof k.n === 'string' && typeof k.e === 'string',
  );
  if (usable.length === 0) throw new Error('JWKS_RESPONSE_REFUSED');
  return usable;
}

/** The issuer's keys from its known certs URL, with the rules of `fetchKeySet`. `send` is injectable for tests. */
export function strictJwksFetcher(send: Fetch = fetch, opts: { timeoutMs?: number; maxBytes?: number } = {}): JwksFetcher {
  return async (iss) => {
    const issuer = issuerOf(iss);
    if (!issuer) throw new ApiError(401, 'WRONG_ISSUER');
    return fetchKeySet(issuer.certs, send, opts);
  };
}

export const fetchJwks: JwksFetcher = strictJwksFetcher();

/** How long keys the issuer last confirmed may be used while it cannot be reached again. */
export const JWKS_MAX_STALE_MS = 24 * 3_600_000;

/**
 * Caches each issuer's keys for `ttlMs`. A `kid` that is not in the cache triggers one
 * refetch, at most every `minRefetchMs`, so a new issuer key works at once and an attacker
 * sending random `kid`s cannot make the service hammer the issuer.
 *
 * When a refetch fails, keys the issuer last confirmed within `maxStaleMs` keep being served;
 * older ones are refused with 503 `JWKS_STALE`, so a key the issuer withdrew cannot verify
 * tokens here indefinitely just because the issuer is unreachable. With no keys at all the
 * answer is 503 `JWKS_UNAVAILABLE`.
 */
export function cachedJwks(
  fetcher: JwksFetcher,
  now: () => number,
  ttlMs = 3_600_000,
  minRefetchMs = 60_000,
  maxStaleMs = JWKS_MAX_STALE_MS,
): (iss: string, kid: string) => Promise<Jwk | undefined> {
  type Entry = { keys: Jwk[]; at: number };
  const cache = new Map<string, Entry>();
  const refresh = async (iss: string, stale: Entry | undefined, age: number): Promise<Entry> => {
    try {
      const entry = { keys: await fetcher(iss), at: now() };
      cache.set(iss, entry);
      return entry;
    } catch (e) {
      if (e instanceof ApiError) throw e;
      if (!stale) throw new ApiError(503, 'JWKS_UNAVAILABLE');
      if (age > maxStaleMs) throw new ApiError(503, 'JWKS_STALE');
      // Within the staleness bound: keep serving the keys the issuer last confirmed.
      return stale;
    }
  };
  return async (iss, kid) => {
    let entry = cache.get(iss);
    const age = entry ? now() - entry.at : Infinity;
    const hit = entry?.keys.find((k) => k.kid === kid);
    if (!entry || age > ttlMs || (!hit && age > minRefetchMs)) entry = await refresh(iss, entry, age);
    return entry.keys.find((k) => k.kid === kid);
  };
}

export function extractJwt(jwt: string): Jwt {
  const parts = jwt.split('.');
  if (parts.length !== 3) throw new ApiError(400, 'BAD_JWT');
  const [header, payload, signature] = parts;

  let h: Record<string, unknown>, p: Record<string, unknown>;
  try {
    const json = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString());
    h = json(header);
    p = json(payload);
  } catch {
    throw new ApiError(400, 'BAD_JWT');
  }
  if (typeof h !== 'object' || h === null || typeof p !== 'object' || p === null) throw new ApiError(400, 'BAD_JWT');

  // RS256 only: `none` and HMAC algorithms are refused here, before any key is looked up.
  if (h.alg !== 'RS256' || typeof h.kid !== 'string' || !h.kid) throw new ApiError(400, 'UNSUPPORTED_ALG');
  const str = (v: unknown) => typeof v === 'string' && v.length > 0;
  const int = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
  // The contract hashes `aud` as one ByteArray: one string, or Discord's list of exactly one.
  p.aud = tokenAudience(p);
  if (!str(p.iss) || !str(p.aud) || !str(p.sub) || !str(p.nonce) || !int(p.exp) || !int(p.iat))
    throw new ApiError(400, 'BAD_PAYLOAD');

  return {
    kid: h.kid,
    iss: p.iss as string,
    aud: p.aud as string,
    sub: p.sub as string,
    nonce: p.nonce as string,
    exp: p.exp as number,
    iat: p.iat as number,
    messageToSign: new Uint8Array(new TextEncoder().encode(`${header}.${payload}`)),
    signature: new Uint8Array(Buffer.from(signature, 'base64url')),
  };
}

export type VerifyOptions = {
  /** Allowed `aud` values per `iss`. An issuer with no entry is refused. */
  audiences: Record<string, readonly string[]>;
  lookupKey: (iss: string, kid: string) => Promise<Jwk | undefined>;
  /** Milliseconds since the epoch. */
  now: () => number;
  /** Tolerance for a token issued slightly in the future by the issuer's clock. */
  iatLeewaySeconds?: number;
  /** Refuse tokens issued longer ago than this, even if not expired. Shrinks the replay window. */
  maxAgeSeconds?: number;
};

/**
 * Checks, in order: known issuer, signature (RS256 against the issuer's key for `kid`),
 * expiry, `iat` not in the future, token age, allowed audience. Nothing from the token is trusted
 * before the signature check except `iss` and `kid`, which only select the key.
 */
export async function verifyJwt(token: Jwt, opts: VerifyOptions): Promise<void> {
  if (!issuerOf(token.iss)) throw new ApiError(401, 'WRONG_ISSUER');

  const jwk = await opts.lookupKey(token.iss, token.kid);
  if (!jwk) throw new ApiError(401, 'UNKNOWN_KID');
  if (jwk.kty !== 'RSA' || (token.iss === DISCORD_ISS && discordModulus(jwk) === null)) throw new ApiError(401, 'UNKNOWN_KID');

  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, token.signature, token.messageToSign);
  if (!ok) throw new ApiError(401, 'BAD_SIGNATURE');

  const nowSeconds = opts.now() / 1000;
  if (token.exp <= nowSeconds) throw new ApiError(401, 'TOKEN_EXPIRED');
  if (token.iat > nowSeconds + (opts.iatLeewaySeconds ?? 60)) throw new ApiError(401, 'TOKEN_NOT_YET_VALID');
  if (opts.maxAgeSeconds !== undefined && token.iat < nowSeconds - opts.maxAgeSeconds) throw new ApiError(401, 'TOKEN_TOO_OLD');
  if (!(opts.audiences[token.iss] ?? []).includes(token.aud)) throw new ApiError(403, 'WRONG_AUDIENCE');
}
