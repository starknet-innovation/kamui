// Shared Google Cloud KMS REST primitives used by services/backend, services/pepper, and
// infra/aws/registry-admin: key-version validation, CRC32C integrity checks, bounded JSON
// streaming, and GCE/Cloud Run metadata + gcloud CLI bearer-token sources.
import { execFile } from 'node:child_process';

export const GCP_KMS_ENDPOINT = 'https://cloudkms.googleapis.com/v1/';
export const METADATA_TOKEN_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';

/** A full, immutable key *version* name (accepts both string and numeric GCP project IDs). */
export const GCP_KEY_VERSION =
  /^projects\/(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]{1,20})\/locations\/[a-z0-9-]{1,63}\/keyRings\/[A-Za-z0-9_-]{1,63}\/cryptoKeys\/[A-Za-z0-9_-]{1,63}\/cryptoKeyVersions\/[1-9][0-9]{0,9}$/;

export const GCP_KMS_RESPONSE_LIMIT = 64 * 1024;
const TIMEOUT_MS = 10_000;
/** A cached metadata token is renewed this long before it expires. */
const TOKEN_MARGIN_MS = 5 * 60_000;
/** gcloud tokens carry no expiry; reuse one for at most this long when cached. */
const GCLOUD_TOKEN_TTL_MS = 5 * 60_000;

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export type TokenSource = () => Promise<string>;
export type GcpTokenMode = 'gcloud' | 'adc';

/** JSON body read with a byte cap enforced while streaming (never buffers past `limit`). */
export async function readLimitedJson(res: Response, limit = GCP_KMS_RESPONSE_LIMIT): Promise<unknown> {
  if (Number(res.headers.get('content-length') || 0) > limit || !res.body) throw new Error();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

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
export function crcMatches(field: unknown, bytes: Uint8Array): boolean {
  if (typeof field !== 'string' && typeof field !== 'number') return false;
  if (!/^[0-9]{1,10}$/.test(String(field))) return false;
  return BigInt(field) === BigInt(crc32c(bytes));
}

export interface MetadataTokenOptions {
  httpError?: string;
  malformedError?: string;
}

/**
 * The service's own access token from the metadata server (Cloud Run, GCE), cached until shortly
 * before it expires. Concurrent callers share one refresh.
 */
export function metadataTokenSource(
  send: Fetch = fetch,
  now: () => number = Date.now,
  options: MetadataTokenOptions = {},
): TokenSource {
  const httpError = options.httpError ?? 'KMS_TOKEN_UNAVAILABLE';
  const malformedError = options.malformedError ?? 'KMS_TOKEN_UNAVAILABLE';
  let cached: { token: string; renewAt: number } | undefined;
  let pending: Promise<string> | undefined;
  async function refresh(): Promise<string> {
    let res: Response;
    try {
      res = await send(METADATA_TOKEN_URL, {
        headers: { 'Metadata-Flavor': 'Google' },
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new Error(httpError);
    }
    if (!res.ok) throw new Error(httpError);
    let body: { access_token?: unknown; expires_in?: unknown } | null;
    try {
      body = (await readLimitedJson(res)) as typeof body;
    } catch {
      throw new Error(malformedError);
    }
    if (!body || typeof body.access_token !== 'string' || !body.access_token || typeof body.expires_in !== 'number') {
      throw new Error(malformedError);
    }
    cached = { token: body.access_token, renewAt: now() + body.expires_in * 1000 - TOKEN_MARGIN_MS };
    return body.access_token;
  }
  return async () => {
    if (cached && now() < cached.renewAt) return cached.token;
    pending ??= refresh().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}

/**
 * Operator tooling only: `gcloud auth print-access-token` (user login) or
 * `gcloud auth application-default print-access-token` (Application Default Credentials).
 * Runs without a shell; the token is used only as a bearer token and never printed.
 * Pass `ttlMs: 0` when the caller manages its own caching/expiry.
 */
export function gcloudTokenSource(
  mode: GcpTokenMode = 'gcloud',
  now: () => number = Date.now,
  ttlMs: number = GCLOUD_TOKEN_TTL_MS,
): TokenSource {
  const args = mode === 'adc' ? ['auth', 'application-default', 'print-access-token'] : ['auth', 'print-access-token'];
  let cached: { token: string; at: number } | undefined;
  return async () => {
    if (ttlMs > 0 && cached && now() - cached.at < ttlMs) return cached.token;
    const token = await new Promise<string>((resolve, reject) => {
      execFile('gcloud', args, { timeout: 30_000, maxBuffer: 16 * 1024, windowsHide: true }, (error, stdout) => {
        const value = String(stdout ?? '').trim();
        if (error || !/^[A-Za-z0-9._~+/-]{20,4096}=*$/.test(value)) reject(new Error('KMS_TOKEN_UNAVAILABLE'));
        else resolve(value);
      });
    });
    if (ttlMs > 0) cached = { token, at: now() };
    return token;
  };
}
