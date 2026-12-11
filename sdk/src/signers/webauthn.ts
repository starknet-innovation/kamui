import { be32, byteArrayFelts, concatBytes, bytesEqual, toBase64Url, sha256 } from './encoding.js';
import { type P256PublicKey, checkP256PublicKey, type P256Signature, normalizeP256Signature, parseDerSignature, parseRawP256Signature, p256SignatureFelts } from './p256.js';

/** What the WebAuthn verifier accepts, in bytes. Mirrors contracts/src/signer/webauthn_p256.cairo. */
export const WEBAUTHN_LIMITS = { authDataMin: 37, authDataMax: 256, clientDataMin: 81, clientDataMax: 512 } as const;
const CLIENT_DATA_PREFIX = '{"type":"webauthn.get","challenge":"';
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;

/** The challenge a passkey signs for `messageHash`: base64url of the 32-byte big-endian hash, 43 characters. */
export function webauthnChallenge(messageHash: string): string {
  return toBase64Url(be32(BigInt(messageHash)));
}

export type WebAuthnAssertion = {
  authenticatorData: Uint8Array;
  clientDataJSON: Uint8Array;
  /** DER from an authenticator, raw `r || s` from Web Crypto, or already parsed. */
  signature: Uint8Array | P256Signature;
};

/** What `authenticatorData` says, after the checks the verifier makes and the ones it leaves to us. */
export function parseAuthenticatorData(authData: Uint8Array): { rpIdHash: Uint8Array; flags: number; signCount: number } {
  if (authData.length < WEBAUTHN_LIMITS.authDataMin || authData.length > WEBAUTHN_LIMITS.authDataMax) {
    throw new Error(`signers: authenticator data of ${authData.length} bytes is outside [${WEBAUTHN_LIMITS.authDataMin}, ${WEBAUTHN_LIMITS.authDataMax}]`);
  }
  const flags = authData[32]!;
  if ((flags & FLAG_UP) === 0) throw new Error('signers: the authenticator did not report user presence');
  if ((flags & FLAG_UV) === 0) throw new Error('signers: the authenticator did not verify the user');
  const signCount = ((authData[33]! << 24) | (authData[34]! << 16) | (authData[35]! << 8) | authData[36]!) >>> 0;
  return { rpIdHash: authData.slice(0, 32), flags, signCount };
}

/**
 * Checks `clientDataJSON` the way the verifier parses it: the exact prefix, the challenge for
 * `messageHash` at byte 36 followed by `",`, and the size bounds. Then, as JSON, the fields the
 * verifier does not look at: `type`, the origin when one is expected, and `crossOrigin`, which
 * is always refused.
 */
export function checkClientData(clientData: Uint8Array, messageHash: string, expectedOrigin?: string): { origin: string } {
  if (clientData.length < WEBAUTHN_LIMITS.clientDataMin || clientData.length > WEBAUTHN_LIMITS.clientDataMax) {
    throw new Error(`signers: client data of ${clientData.length} bytes is outside [${WEBAUTHN_LIMITS.clientDataMin}, ${WEBAUTHN_LIMITS.clientDataMax}]`);
  }
  const text = new TextDecoder().decode(clientData);
  if (!text.startsWith(CLIENT_DATA_PREFIX)) throw new Error('signers: client data does not start with the type and the challenge');
  const challenge = webauthnChallenge(messageHash);
  if (text.slice(36, 79) !== challenge) throw new Error('signers: the passkey signed another challenge');
  if (text[79] !== '"' || text[80] !== ',') throw new Error('signers: unexpected client data after the challenge');
  let parsed: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('signers: client data is not JSON');
  }
  if (parsed.type !== 'webauthn.get' || parsed.challenge !== challenge) throw new Error('signers: client data does not match its bytes');
  if (typeof parsed.origin !== 'string') throw new Error('signers: client data has no origin');
  if (expectedOrigin !== undefined && parsed.origin !== expectedOrigin) throw new Error(`signers: the passkey was used from ${parsed.origin}, not ${expectedOrigin}`);
  if (parsed.crossOrigin === true) throw new Error('signers: the passkey was used inside a frame of another origin');
  return { origin: parsed.origin };
}

/**
 * The verifier's payload for `messageHash`: `ByteArray(authenticatorData)`, `ByteArray(clientDataJSON)`,
 * `r`, `s` (low form). Checks everything the verifier checks first, so a payload the contract would
 * refuse never costs a transaction.
 */
export function webauthnPayload(assertion: WebAuthnAssertion, messageHash: string, expectedOrigin?: string): string[] {
  parseAuthenticatorData(assertion.authenticatorData);
  checkClientData(assertion.clientDataJSON, messageHash, expectedOrigin);
  const sig = assertion.signature instanceof Uint8Array
    ? (assertion.signature.length === 64 ? parseRawP256Signature(assertion.signature) : parseDerSignature(assertion.signature))
    : normalizeP256Signature(assertion.signature);
  return [...byteArrayFelts(assertion.authenticatorData), ...byteArrayFelts(assertion.clientDataJSON), ...p256SignatureFelts(sig)];
}

/** Verifies an assertion against a P-256 key with Web Crypto: `ECDSA(sha256(authData || sha256(clientData)))`. */
export async function verifyWebauthnAssertion(assertion: WebAuthnAssertion, publicKey: P256PublicKey): Promise<boolean> {
  const { x, y } = checkP256PublicKey(publicKey);
  const sig = assertion.signature instanceof Uint8Array
    ? (assertion.signature.length === 64 ? parseRawP256Signature(assertion.signature) : parseDerSignature(assertion.signature))
    : normalizeP256Signature(assertion.signature);
  const key = await crypto.subtle.importKey(
    'raw',
    concatBytes(new Uint8Array([0x04]), be32(x), be32(y)) as BufferSource,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  );
  const data = concatBytes(assertion.authenticatorData, await sha256(assertion.clientDataJSON));
  return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, concatBytes(be32(sig.r), be32(sig.s)) as BufferSource, data as BufferSource);
}

/** Whether `authenticatorData` was produced for `rpId`. The verifier does not check this; the client must. */
export async function assertionIsForRpId(authData: Uint8Array, rpId: string): Promise<boolean> {
  return bytesEqual(parseAuthenticatorData(authData).rpIdHash, await sha256(new TextEncoder().encode(rpId)));
}

/** Fee estimate payload with the same shape as a passkey assertion. */
export function webauthnPlaceholder(): string[] {
  const authData = new Uint8Array(37);
  authData[32] = FLAG_UP | FLAG_UV;
  const clientData = new TextEncoder().encode(`${CLIENT_DATA_PREFIX}${'A'.repeat(43)}","origin":"https://keychain.example","crossOrigin":false}`);
  return [...byteArrayFelts(authData), ...byteArrayFelts(clientData), '0x1', '0x1', '0x1', '0x1'];
}
