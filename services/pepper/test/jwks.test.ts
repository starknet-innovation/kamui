// The strict JWKS fetch (audit finding M5 / M11): https only, no redirects, a size cap, a
// deadline, and a bound on how stale cached keys may be served.
import { describe, expect, test } from 'bun:test';
import { ApiError } from '../src/errors';
import { cachedJwks, fetchKeySet, type Fetch, strictJwksFetcher } from '../src/jwt';
import { GOOGLE, makeIssuer } from './helpers';

const CERTS = 'https://www.googleapis.com/oauth2/v3/certs';

const jsonResponse = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init });

describe('fetchKeySet', () => {
  test('returns the key set and asks with redirect: error, an accept header and a signal', async () => {
    const issuer = await makeIssuer('kid-1');
    let seen: { url: string; init: RequestInit } | undefined;
    const send: Fetch = async (url, init) => {
      seen = { url, init };
      return jsonResponse({ keys: [issuer.jwk] });
    };
    expect(await fetchKeySet(CERTS, send)).toEqual([issuer.jwk]);
    expect(seen!.url).toBe(CERTS);
    expect(seen!.init.redirect).toBe('error');
    expect(seen!.init.signal).toBeInstanceOf(AbortSignal);
    expect((seen!.init.headers as Record<string, string>).accept).toBe('application/json');
  });

  test('refuses a redirect: a 3xx response, a changed URL, or a send that throws on redirect: error', async () => {
    await expect(
      fetchKeySet(
        CERTS,
        async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/keys' } }),
      ),
    ).rejects.toThrow('JWKS_REDIRECT_REFUSED');
    const moved = jsonResponse({ keys: [] });
    Object.defineProperty(moved, 'url', { value: 'https://evil.example/keys' });
    await expect(fetchKeySet(CERTS, async () => moved)).rejects.toThrow('JWKS_REDIRECT_REFUSED');
    // What a real fetch does with redirect: 'error': it rejects.
    await expect(
      fetchKeySet(CERTS, async () => {
        throw new TypeError('unexpected redirect');
      }),
    ).rejects.toThrow('JWKS_FETCH_FAILED');
  });

  test('refuses a plain http URL without sending anything', async () => {
    let sent = 0;
    await expect(
      fetchKeySet('http://www.googleapis.com/oauth2/v3/certs', async () => (sent++, jsonResponse({ keys: [] }))),
    ).rejects.toThrow('JWKS_URL_NOT_HTTPS');
    expect(sent).toBe(0);
  });

  test('refuses a body over the cap: by Content-Length before reading, and while streaming without one', async () => {
    let pulls = 0;
    const big = () =>
      new ReadableStream<Uint8Array>(
        {
          pull(c) {
            pulls++;
            if (pulls > 1000) c.close();
            else c.enqueue(new Uint8Array(1024).fill(0x20));
          },
        },
        { highWaterMark: 0 },
      ); // no eager pull: the count below is what was read
    await expect(
      fetchKeySet(
        CERTS,
        async () => new Response(big(), { status: 200, headers: { 'content-length': String(1024 * 1024) } }),
      ),
    ).rejects.toThrow('JWKS_RESPONSE_REFUSED');
    expect(pulls).toBe(0);
    await expect(fetchKeySet(CERTS, async () => new Response(big(), { status: 200 }))).rejects.toThrow(
      'JWKS_RESPONSE_REFUSED',
    );
    // 64 KiB is 64 chunks; the read stopped soon after, not at a megabyte.
    expect(pulls).toBeGreaterThan(60);
    expect(pulls).toBeLessThan(100);
    // The cap is a parameter.
    await expect(fetchKeySet(CERTS, async () => jsonResponse({ keys: [] }), { maxBytes: 4 })).rejects.toThrow(
      'JWKS_RESPONSE_REFUSED',
    );
  });

  test('refuses a non-2xx answer, a body that is not JSON, and JSON that is not a key set', async () => {
    await expect(fetchKeySet(CERTS, async () => new Response('', { status: 500 }))).rejects.toThrow(
      'JWKS_FETCH_FAILED',
    );
    await expect(fetchKeySet(CERTS, async () => new Response('<html>', { status: 200 }))).rejects.toThrow(
      'JWKS_RESPONSE_REFUSED',
    );
    await expect(fetchKeySet(CERTS, async () => jsonResponse({ keys: 'nope' }))).rejects.toThrow(
      'JWKS_RESPONSE_REFUSED',
    );
    await expect(fetchKeySet(CERTS, async () => jsonResponse({ keys: [{ kid: 'a' }] }))).rejects.toThrow(
      'JWKS_RESPONSE_REFUSED',
    );
    await expect(fetchKeySet(CERTS, async () => jsonResponse([]))).rejects.toThrow('JWKS_RESPONSE_REFUSED');
  });

  test('skips keys it cannot use instead of refusing the set, and refuses a set with none', async () => {
    const issuer = await makeIssuer('kid-1');
    const ec = { kid: 'ec-1', kty: 'EC', crv: 'P-256', x: 'x', y: 'y', alg: 'ES256', use: 'sig' };
    const noKid = { ...issuer.jwk, kid: undefined };
    const keys = await fetchKeySet(CERTS, async () => jsonResponse({ keys: [ec, issuer.jwk, null, 'x', noKid] }));
    expect(keys).toEqual([issuer.jwk]);
    await expect(fetchKeySet(CERTS, async () => jsonResponse({ keys: [ec] }))).rejects.toThrow('JWKS_RESPONSE_REFUSED');
    await expect(fetchKeySet(CERTS, async () => jsonResponse({ keys: [] }))).rejects.toThrow('JWKS_RESPONSE_REFUSED');
  });

  test('gives up at the deadline and aborts the request, even if the server never answers', async () => {
    let signal: AbortSignal | undefined;
    const hang: Fetch = (_url, init) => {
      signal = init.signal as AbortSignal;
      return new Promise(() => {});
    };
    await expect(fetchKeySet(CERTS, hang, { timeoutMs: 20 })).rejects.toThrow('JWKS_TIMEOUT');
    expect(signal!.aborted).toBe(true);
  });

  test('also gives up when the headers arrive and the body then stalls', async () => {
    const stalled = new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) }), {
      status: 200,
    });
    await expect(fetchKeySet(CERTS, async () => stalled, { timeoutMs: 20 })).rejects.toThrow('JWKS_TIMEOUT');
  });
});

describe('strictJwksFetcher', () => {
  test('fetches a known issuer from exactly its certs URL and refuses an unknown issuer', async () => {
    const issuer = await makeIssuer('kid-1');
    const urls: string[] = [];
    const fetcher = strictJwksFetcher(async (url) => (urls.push(url), jsonResponse({ keys: [issuer.jwk] })));
    expect(await fetcher(GOOGLE)).toEqual([issuer.jwk]);
    expect(urls).toEqual([CERTS]);
    await expect(fetcher('https://evil.example')).rejects.toEqual(new ApiError(401, 'WRONG_ISSUER'));
    expect(urls.length).toBe(1);
  });
});

describe('cachedJwks staleness bound', () => {
  test('an unreachable issuer: cached keys serve past the TTL, and are refused with 503 after the bound', async () => {
    const issuer = await makeIssuer('kid-1');
    let t = 0;
    let reachable = true;
    const lookup = cachedJwks(
      async () => {
        if (!reachable) throw new Error('JWKS_FETCH_FAILED');
        return [issuer.jwk];
      },
      () => t,
      3_600_000,
      60_000,
      24 * 3_600_000,
    );
    expect(await lookup(GOOGLE, 'kid-1')).toBeDefined();
    reachable = false;
    t = 2 * 3_600_000; // past the TTL, within the bound: the last confirmed keys still serve
    expect(await lookup(GOOGLE, 'kid-1')).toBeDefined();
    t = 24 * 3_600_000; // exactly at the bound still serves
    expect(await lookup(GOOGLE, 'kid-1')).toBeDefined();
    t = 24 * 3_600_000 + 1;
    await expect(lookup(GOOGLE, 'kid-1')).rejects.toEqual(new ApiError(503, 'JWKS_STALE'));
    // Still refused, and still retrying, until the issuer is back.
    await expect(lookup(GOOGLE, 'kid-1')).rejects.toEqual(new ApiError(503, 'JWKS_STALE'));
    reachable = true;
    expect(await lookup(GOOGLE, 'kid-1')).toBeDefined();
  });

  test('the bound is a parameter, and a known-kid hit inside the TTL never refetches', async () => {
    const issuer = await makeIssuer('kid-1');
    let t = 0;
    let fetches = 0;
    const lookup = cachedJwks(
      async () => (fetches++, fetches > 1 ? Promise.reject(new Error('down')) : [issuer.jwk]),
      () => t,
      1_000,
      100,
      5_000,
    );
    expect(await lookup(GOOGLE, 'kid-1')).toBeDefined();
    t = 500;
    expect(await lookup(GOOGLE, 'kid-1')).toBeDefined();
    expect(fetches).toBe(1);
    t = 5_001;
    await expect(lookup(GOOGLE, 'kid-1')).rejects.toEqual(new ApiError(503, 'JWKS_STALE'));
    expect(fetches).toBe(2);
  });
});
