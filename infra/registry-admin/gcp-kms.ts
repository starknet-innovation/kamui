/**
 * Google Cloud KMS k1 provider for the operator-only registry admin signer.
 * REST over fetch; read-only key calls plus `asymmetricSign`. No key mutation, RPC or broadcast path.
 * Access tokens come from the operator's own gcloud login and are never logged or persisted.
 */
import {
  crc32c,
  crcMatches,
  GCP_KEY_VERSION,
  GCP_KMS_ENDPOINT,
  gcloudTokenSource as coreGcloudTokenSource,
  readLimitedJson,
  type GcpTokenMode,
  type TokenSource,
} from '@kamui/shared/gcp-kms-core';
import { spkiKey, type K1Provider } from './signer';

export { crc32c, GCP_KEY_VERSION, GCP_KMS_ENDPOINT, type GcpTokenMode, type TokenSource };

const ALGORITHM = 'EC_SIGN_SECP256K1_SHA256';
const PROTECTION = 'HSM';
const TOKEN_TTL_MS = 5 * 60_000;

/**
 * `gcloud` (default): `gcloud auth print-access-token` (the operator's user login).
 * `adc`: `gcloud auth application-default print-access-token` (Application Default Credentials).
 * Both run gcloud without a shell; stdout is used only as a bearer token and never echoed.
 */
export function gcloudTokenSource(mode: GcpTokenMode = 'gcloud'): TokenSource {
  // Uncached here because gcpKmsProvider manages caching and idle-expiry timers itself.
  return coreGcloudTokenSource(mode, Date.now, 0);
}

export function tokenModeFromEnv(env: Record<string, string | undefined> = process.env): GcpTokenMode {
  const value = env.KAMUI_GCP_TOKEN_SOURCE ?? 'gcloud';
  if (value !== 'gcloud' && value !== 'adc') throw new Error('KMS_CONFIG_INVALID');
  return value;
}

export interface GcpKmsOptions {
  tokenSource?: TokenSource;
  fetch?: typeof fetch;
  /** Optional `x-goog-user-project` for ADC user credentials that need an explicit quota project. */
  quotaProject?: string;
  /** Token mode when no tokenSource is given; defaults to KAMUI_GCP_TOKEN_SOURCE in process.env. */
  tokenMode?: GcpTokenMode;
  now?: () => number;
  /** Timer used to drop the cached token on expiry even while idle (tests inject one). */
  setTimer?: (fn: () => void, ms: number) => unknown;
}

function defaultTimer(fn: () => void, ms: number): unknown {
  const handle = setTimeout(fn, ms);
  // An idle provider must not keep the process alive just to forget its token.
  (handle as { unref?: () => void }).unref?.();
  return handle;
}

export function gcpKmsProvider(keyVersion: string, options: GcpKmsOptions = {}): K1Provider {
  if (!GCP_KEY_VERSION.test(keyVersion)) throw new Error('KMS_CONFIG_INVALID');
  if (options.quotaProject !== undefined && !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(options.quotaProject))
    throw new Error('KMS_CONFIG_INVALID');
  const tokenSource = options.tokenSource ?? gcloudTokenSource(options.tokenMode ?? tokenModeFromEnv());
  const send = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? defaultTimer;
  let cached: { token: string; at: number } | undefined;
  async function token(): Promise<string> {
    if (cached && now() - cached.at < TOKEN_TTL_MS) return cached.token;
    cached = undefined;
    let value: string;
    try { value = await tokenSource(); } catch { throw new Error('KMS_TOKEN_UNAVAILABLE'); }
    if (typeof value !== 'string' || !value) throw new Error('KMS_TOKEN_UNAVAILABLE');
    const entry = { token: value, at: now() };
    cached = entry;
    // Drop the reference on expiry even if no further request comes; a newer entry is kept.
    setTimer(() => { if (cached === entry) cached = undefined; }, TOKEN_TTL_MS);
    return value;
  }
  /** Sanitized request: provider error bodies, token and key name never reach the caller. */
  async function call(path: string, failure: string, body?: unknown): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = { authorization: `Bearer ${await token()}`, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (options.quotaProject) headers['x-goog-user-project'] = options.quotaProject;
    try {
      const response = await send(GCP_KMS_ENDPOINT + path, {
        method: body === undefined ? 'GET' : 'POST', headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error', signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error();
      const data = await readLimitedJson(response);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
      return data as Record<string, unknown>;
    } catch { throw new Error(failure); }
  }
  return {
    kind: 'gcp', keyId: keyVersion,
    async publicKey() {
      const version = await call(keyVersion, 'KMS_PUBLIC_KEY_UNAVAILABLE');
      if (version.name !== keyVersion || version.algorithm !== ALGORITHM
        || version.protectionLevel !== PROTECTION || version.state !== 'ENABLED')
        throw new Error('KMS_KEY_METADATA_INVALID');
      const key = await call(`${keyVersion}/publicKey`, 'KMS_PUBLIC_KEY_UNAVAILABLE');
      if (key.name !== keyVersion || key.algorithm !== ALGORITHM
        || (key.protectionLevel !== undefined && key.protectionLevel !== PROTECTION)
        || typeof key.pem !== 'string') throw new Error('KMS_KEY_METADATA_INVALID');
      if (!crcMatches(key.pemCrc32c, new TextEncoder().encode(key.pem))) throw new Error('KMS_INTEGRITY_INVALID');
      const match = /^-----BEGIN PUBLIC KEY-----\r?\n([A-Za-z0-9+/=\r\n]+?)\r?\n?-----END PUBLIC KEY-----\r?\n?$/.exec(key.pem);
      if (!match) throw new Error('KMS_PUBLIC_KEY_INVALID');
      return spkiKey(Uint8Array.from(Buffer.from(match[1].replace(/\s+/g, ''), 'base64')));
    },
    async signDigest(digest) {
      if (!(digest instanceof Uint8Array) || digest.length !== 32) throw new Error('KMS_HASH_INVALID');
      // `digest.sha256` carries the precomputed 32-byte Starknet hash; KMS does not hash it again.
      const result = await call(`${keyVersion}:asymmetricSign`, 'KMS_SIGN_UNAVAILABLE', {
        digest: { sha256: Buffer.from(digest).toString('base64') },
        digestCrc32c: String(crc32c(digest)),
      });
      if (result.name !== keyVersion || result.verifiedDigestCrc32c !== true)
        throw new Error('KMS_INTEGRITY_INVALID');
      if (result.protectionLevel !== undefined && result.protectionLevel !== PROTECTION)
        throw new Error('KMS_KEY_METADATA_INVALID');
      if (typeof result.signature !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(result.signature)
        || result.signature.length > 200) throw new Error('KMS_SIGNATURE_INVALID');
      const der = Uint8Array.from(Buffer.from(result.signature, 'base64'));
      if (!crcMatches(result.signatureCrc32c, der)) throw new Error('KMS_INTEGRITY_INVALID');
      return der;
    },
  };
}
