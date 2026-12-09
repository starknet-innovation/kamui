// Kamui: a Cloud KMS client for one secp256k1 signing key version (EC_SIGN_SECP256K1_SHA256, HSM).
//
// Plain REST over fetch, no Google SDK: two GETs (version metadata, public key) and one POST
// (asymmetricSign). Every request is bound to the full key version name, so it can never land on
// another version, key or project. Integrity: the public key's PEM is checked against its CRC32C,
// each asymmetricSign carries a CRC32C of the digest that KMS must confirm, and the returned
// signature is checked against its own CRC32C.
//
// Error messages are fixed codes (KMS_*). They never include a token, a key name, a signature or
// a response body.
//
// Adapted from the registry-admin Cloud KMS k1 provider (infra/aws/registry-admin/gcp-kms.ts) and
// the pepper service's metadata-server token cache (services/pepper/src/gcp-kms.ts); copied, not
// imported, because the backend cannot depend on those packages.
import { execFile } from 'node:child_process';

export const GCP_KMS_ENDPOINT = 'https://cloudkms.googleapis.com/v1/';
export const METADATA_TOKEN_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';

/** A full, immutable key *version* name. Key names without a version and `-/latest` are refused. */
export const GCP_KEY_VERSION = /^projects\/(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]{1,20})\/locations\/[a-z0-9-]{1,63}\/keyRings\/[A-Za-z0-9_-]{1,63}\/cryptoKeys\/[A-Za-z0-9_-]{1,63}\/cryptoKeyVersions\/[1-9][0-9]{0,9}$/;

export const KMS_ALGORITHM = 'EC_SIGN_SECP256K1_SHA256';
export const KMS_PROTECTION = 'HSM';
const RESPONSE_LIMIT = 64 * 1024;

/** JSON body read with a byte cap enforced while streaming (never buffers past `limit`). */
export async function readLimitedJson(res: Response, limit = RESPONSE_LIMIT): Promise<unknown> {
  if (Number(res.headers.get('content-length') || 0) > limit || !res.body) throw new Error();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new Error(); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}
const TIMEOUT_MS = 10_000;
/** A cached metadata token is renewed this long before it expires. */
const TOKEN_MARGIN_MS = 5 * 60_000;
/** gcloud tokens carry no expiry; reuse one for at most this long. */
const GCLOUD_TOKEN_TTL_MS = 5 * 60_000;

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export type TokenSource = () => Promise<string>;

/** CRC32C (Castagnoli, reflected 0x82F63B78), as Cloud KMS uses for integrity fields. */
const CRC32C_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32c(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of data) c = CRC32C_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Cloud KMS encodes int64 CRCs as decimal JSON strings; accept only an exact match. */
function crcMatches(field: unknown, bytes: Uint8Array): boolean {
  if (typeof field !== 'string' && typeof field !== 'number') return false;
  if (!/^[0-9]{1,10}$/.test(String(field))) return false;
  return BigInt(field) === BigInt(crc32c(bytes));
}

/**
 * The service's own access token from the metadata server (Cloud Run, GCE), cached until shortly
 * before it expires. Concurrent callers share one refresh.
 */
export function metadataTokenSource(send: Fetch = fetch, now: () => number = Date.now): TokenSource {
  let cached: { token: string; renewAt: number } | undefined;
  let pending: Promise<string> | undefined;
  async function refresh(): Promise<string> {
    let body: { access_token?: unknown; expires_in?: unknown } | null;
    try {
      const res = await send(METADATA_TOKEN_URL, { headers: { 'Metadata-Flavor': 'Google' }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) throw new Error();
      body = (await readLimitedJson(res)) as typeof body;
    } catch { throw new Error('KMS_TOKEN_UNAVAILABLE'); }
    if (!body || typeof body.access_token !== 'string' || !body.access_token || typeof body.expires_in !== 'number')
      throw new Error('KMS_TOKEN_UNAVAILABLE');
    cached = { token: body.access_token, renewAt: now() + body.expires_in * 1000 - TOKEN_MARGIN_MS };
    return body.access_token;
  }
  return async () => {
    if (cached && now() < cached.renewAt) return cached.token;
    pending ??= refresh().finally(() => { pending = undefined; });
    return pending;
  };
}

/**
 * Operator tooling only: `gcloud auth print-access-token` (user login) or
 * `gcloud auth application-default print-access-token` (ADC). Runs without a shell; the token is
 * used only as a bearer token and never printed.
 */
export function gcloudTokenSource(mode: 'gcloud' | 'adc', now: () => number = Date.now): TokenSource {
  const args = mode === 'adc' ? ['auth', 'application-default', 'print-access-token'] : ['auth', 'print-access-token'];
  let cached: { token: string; at: number } | undefined;
  return async () => {
    if (cached && now() - cached.at < GCLOUD_TOKEN_TTL_MS) return cached.token;
    const token = await new Promise<string>((resolve, reject) => {
      execFile('gcloud', args, { timeout: 30_000, maxBuffer: 16 * 1024, windowsHide: true }, (error, stdout) => {
        const value = String(stdout ?? '').trim();
        if (error || !/^[A-Za-z0-9._~+/-]{20,4096}=*$/.test(value)) reject(new Error('KMS_TOKEN_UNAVAILABLE'));
        else resolve(value);
      });
    });
    cached = { token, at: now() };
    return token;
  };
}

/** The key version as Cloud KMS describes it, after the checks in `publicKey()`. */
export interface KmsKeyInfo {
  name: string;
  algorithm: string;
  protectionLevel: string;
  state: string;
  /** Uncompressed SEC1 point, `0x04` + x + y, lowercase hex. */
  publicKey: string;
}

export interface Secp256k1Kms {
  readonly keyVersion: string;
  /** Version metadata and public key, refused unless secp256k1 / HSM / ENABLED / generated in KMS. */
  describe(): Promise<KmsKeyInfo>;
  /** Signs the exact 32-byte digest and returns the DER signature. */
  signDigest(digest: Uint8Array): Promise<Uint8Array>;
}

/**
 * Canonical RFC 5280 SubjectPublicKeyInfo for id-ecPublicKey / secp256k1 with an uncompressed point.
 * Accept this exact DER structure only: no BER, other OIDs, compressed points or trailing bytes.
 * The point itself is validated by the signer (gcp-kms-signer.ts).
 */
const SPKI_PREFIX = Buffer.from('3056301006072a8648ce3d020106052b8104000a034200', 'hex');
export function pemToSec1(pem: string): string {
  const match = /^-----BEGIN PUBLIC KEY-----\r?\n([A-Za-z0-9+/=\r\n]+?)\r?\n?-----END PUBLIC KEY-----\r?\n?$/.exec(pem);
  if (!match) throw new Error('KMS_PUBLIC_KEY_INVALID');
  const der = Buffer.from(match[1]!.replace(/\s+/g, ''), 'base64');
  if (der.length !== SPKI_PREFIX.length + 65 || !der.subarray(0, SPKI_PREFIX.length).equals(SPKI_PREFIX) || der[SPKI_PREFIX.length] !== 4)
    throw new Error('KMS_PUBLIC_KEY_INVALID');
  return `0x${der.subarray(SPKI_PREFIX.length).toString('hex')}`;
}

export function gcpSecp256k1Kms(keyVersion: string, deps: { fetch?: Fetch; token?: TokenSource } = {}): Secp256k1Kms {
  if (!GCP_KEY_VERSION.test(keyVersion)) throw new Error('KMS_CONFIG_INVALID');
  const send = deps.fetch ?? fetch;
  const token = deps.token ?? metadataTokenSource(send);

  /** Sanitized request: provider error bodies, the token and the key name never reach the caller. */
  async function call(path: string, failure: string, body?: unknown): Promise<Record<string, unknown>> {
    let bearer: string;
    try { bearer = await token(); } catch { throw new Error('KMS_TOKEN_UNAVAILABLE'); }
    if (typeof bearer !== 'string' || !bearer) throw new Error('KMS_TOKEN_UNAVAILABLE');
    try {
      const res = await send(GCP_KMS_ENDPOINT + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: `Bearer ${bearer}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) throw new Error();
      const data = await readLimitedJson(res) as Record<string, unknown> | null;
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
      return data as Record<string, unknown>;
    } catch { throw new Error(failure); }
  }

  return {
    keyVersion,
    async describe() {
      const version = await call(keyVersion, 'KMS_PUBLIC_KEY_UNAVAILABLE');
      if (version.name !== keyVersion) throw new Error('KMS_INTEGRITY_INVALID');
      if (version.algorithm !== KMS_ALGORITHM) throw new Error('KMS_KEY_ALGORITHM_INVALID');
      if (version.protectionLevel !== KMS_PROTECTION) throw new Error('KMS_KEY_PROTECTION_INVALID');
      if (version.state !== 'ENABLED') throw new Error('KMS_KEY_NOT_ENABLED');
      // Imported material existed outside the HSM at some point; the relayer key must be generated there.
      if (version.importJob !== undefined || version.importTime !== undefined) throw new Error('KMS_KEY_IMPORTED');
      const key = await call(`${keyVersion}/publicKey`, 'KMS_PUBLIC_KEY_UNAVAILABLE');
      if (key.name !== keyVersion) throw new Error('KMS_INTEGRITY_INVALID');
      if (key.algorithm !== KMS_ALGORITHM) throw new Error('KMS_KEY_ALGORITHM_INVALID');
      if (key.protectionLevel !== undefined && key.protectionLevel !== KMS_PROTECTION) throw new Error('KMS_KEY_PROTECTION_INVALID');
      if (typeof key.pem !== 'string' || key.pem.length > 1024) throw new Error('KMS_PUBLIC_KEY_INVALID');
      if (!crcMatches(key.pemCrc32c, new TextEncoder().encode(key.pem))) throw new Error('KMS_INTEGRITY_INVALID');
      return { name: keyVersion, algorithm: KMS_ALGORITHM, protectionLevel: KMS_PROTECTION, state: 'ENABLED', publicKey: pemToSec1(key.pem) };
    },
    async signDigest(digest) {
      if (!(digest instanceof Uint8Array) || digest.length !== 32) throw new Error('KMS_HASH_INVALID');
      // `digest.sha256` carries the precomputed 32-byte Starknet hash; KMS signs it as given.
      const out = await call(`${keyVersion}:asymmetricSign`, 'KMS_SIGN_UNAVAILABLE', {
        digest: { sha256: Buffer.from(digest).toString('base64') },
        digestCrc32c: String(crc32c(digest)),
      });
      if (out.name !== keyVersion || out.verifiedDigestCrc32c !== true) throw new Error('KMS_INTEGRITY_INVALID');
      if (out.protectionLevel !== undefined && out.protectionLevel !== KMS_PROTECTION) throw new Error('KMS_KEY_PROTECTION_INVALID');
      if (typeof out.signature !== 'string' || out.signature.length > 200 || !/^[A-Za-z0-9+/]+={0,2}$/.test(out.signature))
        throw new Error('KMS_SIGNATURE_INVALID');
      const der = Uint8Array.from(Buffer.from(out.signature, 'base64'));
      if (!crcMatches(out.signatureCrc32c, der)) throw new Error('KMS_INTEGRITY_INVALID');
      return der;
    },
  };
}
