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
import {
  crc32c,
  crcMatches,
  GCP_KEY_VERSION,
  GCP_KMS_ENDPOINT,
  gcloudTokenSource,
  METADATA_TOKEN_URL,
  metadataTokenSource,
  readLimitedJson,
  type Fetch,
  type TokenSource,
} from '@kamui/shared/gcp-kms-core';

export {
  crc32c,
  GCP_KEY_VERSION,
  GCP_KMS_ENDPOINT,
  gcloudTokenSource,
  METADATA_TOKEN_URL,
  metadataTokenSource,
  readLimitedJson,
  type Fetch,
  type TokenSource,
};

export const KMS_ALGORITHM = 'EC_SIGN_SECP256K1_SHA256';
export const KMS_PROTECTION = 'HSM';
const TIMEOUT_MS = 10_000;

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
