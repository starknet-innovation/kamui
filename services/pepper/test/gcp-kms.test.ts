// The Cloud KMS key holder, against a fake Cloud KMS REST API and a fake metadata server that
// compute HMAC-SHA-256 locally. Google itself is not called: what is tested is that the service
// sends the right requests (one key version, CRC32C on the data), checks what comes back, turns
// MACs into the same peppers as the in-memory deriver, and refuses a key it should not use.
import { describe, expect, test } from 'bun:test';
import { createHmac, randomBytes } from 'node:crypto';
import { clientAddress, gcpKmsSettings, keySource, loadGcpKmsDeriver, trustedProxyHops } from '../src/config';
import { encodeInput, inMemoryDeriver, keyCheckValue } from '../src/derive';
import { assertGcpPepperKey, crc32c, gcpKms, KMS_ENDPOINT, METADATA_TOKEN_URL, metadataTokenSource, type Fetch, type GcpKeyInfo, readLimitedJson } from '../src/gcp-kms';

const GOOGLE = 'https://accounts.google.com';
const KEY = 'projects/kamui-pepper/locations/europe-west1/keyRings/kamui-pepper-sepolia/cryptoKeys/pepper';
const VERSION = `${KEY}/cryptoKeyVersions/1`;
const TOKEN = 'fake-access-token';

type Version = { name?: string; algorithm?: string; state?: string; protectionLevel?: string; importJob?: string; importTime?: string };
type Tamper = { name?: string; verifiedDataCrc32c?: boolean; macCrc32c?: string; mac?: string };

function fakeGoogle(key: Uint8Array, opts: { purpose?: string; version?: Version; tamper?: Tamper; tokenStatus?: number; kmsStatus?: number } = {}) {
  const calls: { url: string; method: string; auth?: string; body?: Record<string, unknown> }[] = [];
  const messages: Uint8Array[] = [];
  let tokenRequests = 0;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const send: Fetch = async (url, init = {}) => {
    const headers = new Headers(init.headers);
    if (url === METADATA_TOKEN_URL) {
      tokenRequests++;
      if (headers.get('metadata-flavor') !== 'Google') return json(403, {});
      return json(opts.tokenStatus ?? 200, { access_token: TOKEN, expires_in: 3599, token_type: 'Bearer' });
    }
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method: init.method ?? 'GET', auth: headers.get('authorization') ?? undefined, body });
    if (headers.get('authorization') !== `Bearer ${TOKEN}`) return json(401, {});
    if (opts.kmsStatus) return json(opts.kmsStatus, { error: { message: 'echo of the request' } });
    if (url === `${KMS_ENDPOINT}/${KEY}`) return json(200, { name: KEY, purpose: opts.purpose ?? 'MAC' });
    if (url === `${KMS_ENDPOINT}/${VERSION}`)
      return json(200, { name: VERSION, algorithm: 'HMAC_SHA256', state: 'ENABLED', protectionLevel: 'HSM', generateTime: '2026-12-01T00:00:00Z', ...opts.version });
    if (url === `${KMS_ENDPOINT}/${VERSION}:macSign` && init.method === 'POST') {
      const data = Uint8Array.from(Buffer.from(body.data, 'base64'));
      messages.push(data);
      const mac = createHmac('sha256', key).update(data).digest();
      return json(200, {
        name: VERSION,
        mac: mac.toString('base64'),
        verifiedDataCrc32c: body.dataCrc32c === String(crc32c(data)),
        macCrc32c: String(crc32c(mac)),
        protectionLevel: 'HSM',
        ...opts.tamper,
      });
    }
    return json(404, {});
  };
  return { send, calls, messages, tokenRequests: () => tokenRequests };
}

const newKey = () => Uint8Array.from(randomBytes(32));
const env = (key: Uint8Array, extra: Record<string, string> = {}) => ({ GCP_KMS_KEY_VERSION: VERSION, PEPPER_KEY_CHECK: keyCheckValue(key), ...extra });

describe('CRC32C', () => {
  test('matches the standard check values', () => {
    expect(crc32c(new TextEncoder().encode('123456789'))).toBe(0xe3069283);
    expect(crc32c(new Uint8Array(0))).toBe(0);
    expect(crc32c(new Uint8Array(32))).toBe(0x8a9136aa);
  });
});

describe('Cloud KMS deriver', () => {
  test('gives the same pepper as the in-memory deriver for the same key', async () => {
    const key = newKey();
    const google = fakeGoogle(key);
    const { deriver } = await loadGcpKmsDeriver(env(key), gcpKms(VERSION, { fetch: google.send }));
    for (const [iss, sub] of [[GOOGLE, '1'], [GOOGLE, '123456789012345678901'], ['https://appleid.apple.com', 'abc.def']] as const) {
      expect(await deriver.derive(iss, sub)).toBe(await inMemoryDeriver(key, 1).derive(iss, sub));
    }
  });

  test('sends macSign on the configured version only, with the data CRC32C and a bearer token', async () => {
    const google = fakeGoogle(newKey());
    const kms = gcpKms(VERSION, { fetch: google.send });
    await kms.client.generateMac(encodeInput(GOOGLE, 'sub-1'));
    const sign = google.calls.at(-1)!;
    expect(sign.url).toBe(`${KMS_ENDPOINT}/${VERSION}:macSign`);
    expect(sign.method).toBe('POST');
    expect(sign.auth).toBe(`Bearer ${TOKEN}`);
    expect(Buffer.from(google.messages[0]!).equals(Buffer.from(encodeInput(GOOGLE, 'sub-1')))).toBe(true);
    expect(sign.body!.dataCrc32c).toBe(String(crc32c(encodeInput(GOOGLE, 'sub-1'))));
  });

  test('refuses a response that fails an integrity check or names another version', async () => {
    const message = encodeInput(GOOGLE, 'x');
    const cases: [Tamper, RegExp][] = [
      [{ verifiedDataCrc32c: false }, /request integrity/],
      [{ macCrc32c: '1' }, /response integrity/],
      [{ mac: Buffer.alloc(32, 1).toString('base64') }, /response integrity/],
      [{ name: `${KEY}/cryptoKeyVersions/2` }, /another key version/],
    ];
    for (const [tamper, error] of cases) {
      const kms = gcpKms(VERSION, { fetch: fakeGoogle(newKey(), { tamper }).send });
      await expect(kms.client.generateMac(message)).rejects.toThrow(error);
    }
    const short = Buffer.alloc(16, 7);
    const kms = gcpKms(VERSION, { fetch: fakeGoogle(newKey(), { tamper: { mac: short.toString('base64'), macCrc32c: String(crc32c(short)) } }).send });
    await expect(kms.client.generateMac(message)).rejects.toThrow(/32-byte/);
  });

  test('a KMS error surfaces as an error with the status only, never the body', async () => {
    const kms = gcpKms(VERSION, { fetch: fakeGoogle(newKey(), { kmsStatus: 403 }).send });
    const error = await kms.client.generateMac(encodeInput(GOOGLE, 'x')).then(() => null, (e: Error) => e);
    expect(error?.message).toBe('Cloud KMS: request failed with HTTP 403');
  });

  test('refuses a key version name that is not a full version name', () => {
    for (const bad of [KEY, `${KEY}/cryptoKeyVersions/0`, `${VERSION}/x`, `//${VERSION}`, `projects/p/${VERSION}`, `${VERSION}:macSign`, '']) {
      expect(() => gcpKms(bad)).toThrow(/full Cloud KMS key version name/);
    }
    expect(() => gcpKms('projects/123456789012/locations/global/keyRings/r/cryptoKeys/k/cryptoKeyVersions/12')).not.toThrow();
  });
});

describe('metadata server token', () => {
  test('is fetched with Metadata-Flavor and cached until shortly before it expires', async () => {
    const google = fakeGoogle(newKey());
    let now = 1_000_000;
    const token = metadataTokenSource(google.send, () => now);
    expect(await Promise.all([token(), token()])).toEqual([TOKEN, TOKEN]);
    expect(google.tokenRequests()).toBe(1);
    now += 3000_000;
    await token();
    expect(google.tokenRequests()).toBe(1);
    now += 400_000; // within five minutes of expiry
    await token();
    expect(google.tokenRequests()).toBe(2);
  });

  test('a metadata failure is an error, and the next call tries again', async () => {
    const google = fakeGoogle(newKey(), { tokenStatus: 500 });
    const token = metadataTokenSource(google.send);
    await expect(token()).rejects.toThrow(/no access token/);
    await expect(token()).rejects.toThrow(/no access token/);
    expect(google.tokenRequests()).toBe(2);
  });
});

describe('Cloud KMS key checks', () => {
  const good: GcpKeyInfo = { name: VERSION, purpose: 'MAC', algorithm: 'HMAC_SHA256', state: 'ENABLED', protectionLevel: 'HSM', imported: false };

  test('accepts the key the design calls for', () => {
    expect(() => assertGcpPepperKey(good)).not.toThrow();
  });

  test('refuses any other kind of key', () => {
    expect(() => assertGcpPepperKey({ ...good, purpose: 'ENCRYPT_DECRYPT' })).toThrow(/purpose/);
    expect(() => assertGcpPepperKey({ ...good, algorithm: 'HMAC_SHA512' })).toThrow(/HMAC_SHA256/);
    expect(() => assertGcpPepperKey({ ...good, state: 'DISABLED' })).toThrow(/not enabled/);
    expect(() => assertGcpPepperKey({ ...good, state: 'DESTROY_SCHEDULED' })).toThrow(/not enabled/);
    expect(() => assertGcpPepperKey({ ...good, protectionLevel: 'EXTERNAL' }, true)).toThrow(/HSM/);
    expect(() => assertGcpPepperKey({ ...good, imported: true })).toThrow(/generated by Cloud KMS/);
  });

  test('a SOFTWARE key only with the explicit development opt-in', () => {
    expect(() => assertGcpPepperKey({ ...good, protectionLevel: 'SOFTWARE' })).toThrow(/HSM/);
    expect(() => assertGcpPepperKey({ ...good, protectionLevel: 'SOFTWARE' }, true)).not.toThrow();
  });

  test('describe reads the key and the version', async () => {
    const info = await gcpKms(VERSION, { fetch: fakeGoogle(newKey(), { version: { importJob: `${KEY}/importJobs/j` } }).send }).describe();
    expect(info).toEqual({ ...good, imported: true });
  });

  test('describe strips only the final version suffix, even from a ring or key named cryptoKeyVersions', async () => {
    for (const key of [
      'projects/kamui-pepper/locations/europe-west1/keyRings/cryptoKeyVersions/cryptoKeys/pepper',
      'projects/kamui-pepper/locations/europe-west1/keyRings/kamui-pepper-sepolia/cryptoKeys/cryptoKeyVersions',
    ]) {
      const version = `${key}/cryptoKeyVersions/3`;
      const urls: string[] = [];
      const send: Fetch = async (url, init = {}) => {
        if (url === METADATA_TOKEN_URL) return new Response(JSON.stringify({ access_token: TOKEN, expires_in: 3599 }));
        urls.push(url);
        if (url === `${KMS_ENDPOINT}/${key}`) return new Response(JSON.stringify({ name: key, purpose: 'MAC' }));
        if (url === `${KMS_ENDPOINT}/${version}`) return new Response(JSON.stringify({ name: version, algorithm: 'HMAC_SHA256', state: 'ENABLED', protectionLevel: 'HSM' }));
        return new Response('{}', { status: 404 });
      };
      const info = await gcpKms(version, { fetch: send }).describe();
      expect(info).toMatchObject({ purpose: 'MAC', algorithm: 'HMAC_SHA256', state: 'ENABLED' });
      expect(urls.sort()).toEqual([`${KMS_ENDPOINT}/${key}`, `${KMS_ENDPOINT}/${version}`].sort());
    }
  });
});

describe('Cloud KMS startup', () => {
  test('starts only with a matching key check value', async () => {
    const key = newKey();
    const { deriver, key: info } = await loadGcpKmsDeriver(env(key, { PEPPER_KEY_VERSION: '2' }), gcpKms(VERSION, { fetch: fakeGoogle(key).send }));
    expect(deriver.version).toBe(2);
    expect(info.protectionLevel).toBe('HSM');
  });

  test('refuses to start without a key check value', async () => {
    const kms = gcpKms(VERSION, { fetch: fakeGoogle(newKey()).send });
    await expect(loadGcpKmsDeriver({ GCP_KMS_KEY_VERSION: VERSION }, kms)).rejects.toThrow(/PEPPER_KEY_CHECK is required with PEPPER_KEY_SOURCE=gcp-kms/);
  });

  test('refuses another key, and never prints the check value it computed', async () => {
    const other = newKey();
    const error = await loadGcpKmsDeriver(env(newKey()), gcpKms(VERSION, { fetch: fakeGoogle(other).send })).then(() => null, (e: Error) => e);
    expect(error?.message).toMatch(/does not match/);
    expect(error?.message).not.toContain(keyCheckValue(other));
  });

  test('refuses a SOFTWARE or imported key before asking it for any MAC', async () => {
    const key = newKey();
    for (const version of [{ protectionLevel: 'SOFTWARE' }, { importTime: '2026-12-01T00:00:00Z' }, { state: 'DISABLED' }]) {
      const google = fakeGoogle(key, { version });
      await expect(loadGcpKmsDeriver(env(key), gcpKms(VERSION, { fetch: google.send }))).rejects.toThrow(/Cloud KMS key/);
      expect(google.messages).toHaveLength(0);
    }
    const google = fakeGoogle(key, { version: { protectionLevel: 'SOFTWARE' } });
    await expect(loadGcpKmsDeriver(env(key, { GCP_KMS_ALLOW_SOFTWARE_KEY: 'true' }), gcpKms(VERSION, { fetch: google.send }))).resolves.toBeDefined();
  });

  test('refuses a key whose purpose is not MAC', async () => {
    const key = newKey();
    await expect(loadGcpKmsDeriver(env(key), gcpKms(VERSION, { fetch: fakeGoogle(key, { purpose: 'ASYMMETRIC_SIGN' }).send }))).rejects.toThrow(/purpose/);
  });
});

describe('Cloud KMS settings', () => {
  test('the key source accepts gcp-kms', () => {
    expect(keySource({ PEPPER_KEY_SOURCE: 'gcp-kms' })).toBe('gcp-kms');
    expect(() => keySource({ PEPPER_KEY_SOURCE: 'gcp' })).toThrow();
  });

  test('the version must be a full name; the SOFTWARE opt-in is strict', () => {
    expect(gcpKmsSettings({ GCP_KMS_KEY_VERSION: VERSION })).toEqual({ keyVersion: VERSION, allowSoftwareKey: false });
    expect(gcpKmsSettings({ GCP_KMS_KEY_VERSION: VERSION, GCP_KMS_ALLOW_SOFTWARE_KEY: 'true' }).allowSoftwareKey).toBe(true);
    expect(() => gcpKmsSettings({ GCP_KMS_KEY_VERSION: VERSION, GCP_KMS_ALLOW_SOFTWARE_KEY: 'yes' })).toThrow();
    expect(() => gcpKmsSettings({ GCP_KMS_KEY_VERSION: KEY })).toThrow(/full/);
    expect(() => gcpKmsSettings({})).toThrow(/full/);
  });
});

describe('client address behind proxies', () => {
  test('TRUST_PROXY: false, true (one hop) or a hop count', () => {
    expect(trustedProxyHops({})).toBe(0);
    expect(trustedProxyHops({ TRUST_PROXY: 'false' })).toBe(0);
    expect(trustedProxyHops({ TRUST_PROXY: 'true' })).toBe(1);
    expect(trustedProxyHops({ TRUST_PROXY: '2' })).toBe(2);
    expect(() => trustedProxyHops({ TRUST_PROXY: 'yes' })).toThrow();
    expect(() => trustedProxyHops({ TRUST_PROXY: '0' })).toThrow();
  });

  test('behind a Google external load balancer (2): the client, not the LB, and not a spoofed entry', () => {
    expect(clientAddress('203.0.113.7, 34.111.1.1', 2, '169.254.1.1')).toBe('203.0.113.7');
    expect(clientAddress('6.6.6.6, 203.0.113.7, 34.111.1.1', 2, '169.254.1.1')).toBe('203.0.113.7');
    expect(clientAddress('34.111.1.1', 2, '169.254.1.1')).toBe('169.254.1.1');
  });

  test('one proxy (true) keeps the previous behaviour: the last entry', () => {
    expect(clientAddress('6.6.6.6, 203.0.113.7', 1, '10.0.0.1')).toBe('203.0.113.7');
    expect(clientAddress(null, 1, '10.0.0.1')).toBe('10.0.0.1');
    expect(clientAddress('6.6.6.6', 0, '10.0.0.1')).toBe('10.0.0.1');
    expect(clientAddress(null, 0, undefined)).toBe('unknown');
  });
});

test('readLimitedJson cancels an oversized stream at the cap', async () => {
  let pulled = 0;
  const endless = new ReadableStream<Uint8Array>({ pull(c) { pulled++; c.enqueue(new Uint8Array(16 * 1024).fill(32)); } });
  expect(await readLimitedJson(new Response(endless))).toBeNull();
  expect(pulled).toBeLessThan(10);
  expect(await readLimitedJson(new Response('{}', { headers: { 'content-length': String(1 << 20) } }))).toBeNull();
  expect(await readLimitedJson(new Response('{"a":1}'))).toEqual({ a: 1 });
});
