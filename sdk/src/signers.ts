// Owners of several kinds. An owner is `(kind, pubkey)`; a STARK owner keeps signing `[r, s]`,
// any owner may sign the envelope `['KAMUI_SIGNER_V1', slot, kind, payload...]`, which the account
// routes to the verifier class of that kind. See contracts/src/owners.cairo and
// contracts/src/signer/. This module builds the payloads on the client side: a passkey through
// WebAuthn, a Starknet wallet through SNIP-12 typed data, a device key through the Stark curve.
//
// Nothing here talks to the chain. The slot an owner occupies comes from `KamuiReader.ownerSlot`,
// and the caller adds the envelope with `ownerEnvelope` once it knows it.
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { ec, hash, typedData as snip12, type TypedData } from 'starknet';
import { MAX_OWNERS } from './constants.js';
import { sameFelt, shortStringFelt, shortStringText, signHash, toHex } from './utils.js';

/** First felt of an owner envelope: the short string `KAMUI_SIGNER_V1`. */
export const OWNER_ENVELOPE_TAG = shortStringFelt('KAMUI_SIGNER_V1');
/** An envelope is `[tag, slot, kind, payload...]`, with these bounds on its length. */
export const OWNER_ENVELOPE_MIN_LEN = 5;
export const OWNER_ENVELOPE_MAX_LEN = 128;

/** The owner kinds the account class ships with, as the short strings the contract uses. */
export const OWNER_KINDS = {
  STARK: shortStringFelt('STARK'),
  WEBAUTHN_P256: shortStringFelt('WEBAUTHN_P256'),
  STARK_SNIP12: shortStringFelt('STARK_SNIP12'),
  /** Kinds whose verifier classes enter an account through the timelocked registry. */
  P256: shortStringFelt('P256'),
  SECP256K1: shortStringFelt('SECP256K1'),
  EIP191_SECP256K1: shortStringFelt('EIP191_SECP256K1'),
  EIP712_SECP256K1: shortStringFelt('EIP712_SECP256K1'),
  ED25519: shortStringFelt('ED25519'),
  JWT_ES256: shortStringFelt('JWT_ES256'),
  JWT_ES256_APPLE_SUB: shortStringFelt('JWT_ES256_APPLE_SUB'),
} as const;
export type OwnerKind = (typeof OWNER_KINDS)[keyof typeof OWNER_KINDS];

/** The three secp256k1 kinds an Ethereum wallet can own an account under. */
export const EVM_KINDS: readonly OwnerKind[] = [OWNER_KINDS.SECP256K1, OWNER_KINDS.EIP191_SECP256K1, OWNER_KINDS.EIP712_SECP256K1];

/** How an approval screen should name a kind. */
export function ownerKindName(kind: string): string {
  if (sameFelt(kind, OWNER_KINDS.STARK)) return 'device key';
  if (sameFelt(kind, OWNER_KINDS.WEBAUTHN_P256)) return 'passkey';
  if (sameFelt(kind, OWNER_KINDS.STARK_SNIP12)) return 'Starknet wallet';
  if (sameFelt(kind, OWNER_KINDS.P256)) return 'P-256 key';
  if (EVM_KINDS.some((k) => sameFelt(kind, k))) return 'Ethereum wallet';
  if (sameFelt(kind, OWNER_KINDS.ED25519)) return 'Solana wallet';
  if (sameFelt(kind, OWNER_KINDS.JWT_ES256) || sameFelt(kind, OWNER_KINDS.JWT_ES256_APPLE_SUB)) return 'Apple ID';
  return 'unknown signer';
}

/**
 * L2 gas a fee estimate adds for `__validate__` of each kind, because the estimate itself runs
 * without the signature (an estimate with the real signature would prompt the user twice). Taken
 * from devnet receipts: a passkey transaction validates in about 89M L2 gas, a Starknet wallet
 * owner in 1.5M, a device key in 1.4M. The devnet test checks these still cover the receipts.
 * The kinds added through the registry: an EIP-191 owner's whole transaction took 25.6M L2 gas
 * on devnet (the devnet test prints it), so the three secp256k1 kinds get 60M; Ed25519 and raw
 * P-256 carry snforge figures doubled; the JWT kinds are provisional until measured on devnet.
 */
export const OWNER_VALIDATE_GAS: Record<OwnerKind, bigint> = {
  [OWNER_KINDS.STARK]: 2_000_000n,
  [OWNER_KINDS.WEBAUTHN_P256]: 100_000_000n,
  [OWNER_KINDS.STARK_SNIP12]: 3_000_000n,
  [OWNER_KINDS.P256]: 40_000_000n,
  [OWNER_KINDS.SECP256K1]: 60_000_000n,
  [OWNER_KINDS.EIP191_SECP256K1]: 60_000_000n,
  [OWNER_KINDS.EIP712_SECP256K1]: 60_000_000n,
  [OWNER_KINDS.ED25519]: 50_000_000n,
  [OWNER_KINDS.JWT_ES256]: 120_000_000n,
  [OWNER_KINDS.JWT_ES256_APPLE_SUB]: 120_000_000n,
};

/** Curve constants. secp256r1 (P-256) for passkeys, the Stark curve order for wallets. */
export const P256_PRIME = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
export const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
export const P256_HALF_ORDER = P256_ORDER >> 1n;
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
export const STARK_ORDER = 0x800000000000010ffffffffffffffffb781126dcae7b2321e66a241adc64d2fn;

/** What the WebAuthn verifier accepts, in bytes. Mirrors contracts/src/signer/webauthn_p256.cairo. */
export const WEBAUTHN_LIMITS = { authDataMin: 37, authDataMax: 256, clientDataMin: 81, clientDataMax: 512 } as const;
const CLIENT_DATA_PREFIX = '{"type":"webauthn.get","challenge":"';
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

/**
 * Something that signs as an owner: a device key, a passkey, a Starknet wallet. `sign` returns the
 * kind's bare payload (no tag, slot or kind); `ownerEnvelope` wraps it. `pubkey` is what the
 * account stores for the owner, as felts.
 */
export interface OwnerSigner {
  readonly kind: OwnerKind;
  readonly pubkey: string[];
  sign(messageHash: string): Promise<string[]>;
}

/** The signature the account routes to the verifier of `kind` for the owner in `slot`. */
export function ownerEnvelope(slot: number, kind: string, payload: string[]): string[] {
  if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_OWNERS) throw new Error(`signers: slot ${slot} is not one of the ${MAX_OWNERS} owner slots`);
  const envelope = [OWNER_ENVELOPE_TAG, toHex(slot), toHex(kind), ...payload.map((felt) => toHex(felt))];
  if (envelope.length < OWNER_ENVELOPE_MIN_LEN || envelope.length > OWNER_ENVELOPE_MAX_LEN) {
    throw new Error(`signers: an envelope of ${envelope.length} felts is outside [${OWNER_ENVELOPE_MIN_LEN}, ${OWNER_ENVELOPE_MAX_LEN}]`);
  }
  return envelope;
}

/** Whether a signature is an owner envelope (by its tag), whatever its length. */
export function isOwnerEnvelope(signature: readonly string[]): boolean {
  return signature.length > 0 && sameFelt(signature[0]!, OWNER_ENVELOPE_TAG);
}

/** `poseidon(kind, pubkey...)`: what `get_owners` lists for an owner that is not a bare Stark key. */
export function ownerCommitment(kind: string, pubkey: readonly string[]): string {
  return hash.computePoseidonHashOnElements([toHex(kind), ...pubkey.map((felt) => toHex(felt))]);
}

/** The felt `get_owners` and `remove_owner` use for an owner: the key itself for a Stark key, the commitment otherwise. */
export function ownerKey(kind: string, pubkey: readonly string[]): string {
  if (sameFelt(kind, OWNER_KINDS.STARK) && pubkey.length === 1) return toHex(pubkey[0]!);
  return ownerCommitment(kind, pubkey);
}

// Bytes.

export function bytesToBigInt(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

/** A non-negative integer as 32 big-endian bytes. Throws above 2^256. */
export function be32(value: bigint): Uint8Array {
  if (value < 0n || value >= 1n << 256n) throw new Error('signers: value does not fit 32 bytes');
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  return out;
}

/** A u256 as the two felts Cairo reads: low, then high. */
export function u256Felts(value: bigint): [string, string] {
  if (value < 0n || value >= 1n << 256n) throw new Error('signers: value does not fit a u256');
  return [toHex(value & ((1n << 128n) - 1n)), toHex(value >> 128n)];
}

/** Cairo's `ByteArray` serialisation: full 31-byte words, the pending word, its length. */
export function byteArrayFelts(bytes: Uint8Array): string[] {
  const full = Math.floor(bytes.length / 31);
  const words: string[] = [];
  for (let i = 0; i < full; i++) words.push(toHex(bytesToBigInt(bytes.subarray(i * 31, i * 31 + 31))));
  const rest = bytes.subarray(full * 31);
  return [toHex(full), ...words, toHex(bytesToBigInt(rest)), toHex(rest.length)];
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function toBase64Url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : undefined;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : undefined;
    out += B64[a >> 2]! + B64[((a & 3) << 4) | ((b ?? 0) >> 4)]!;
    if (b !== undefined) out += B64[((b & 15) << 2) | ((c ?? 0) >> 6)]!;
    if (c !== undefined) out += B64[c & 63]!;
  }
  return out;
}

export function fromBase64Url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) throw new Error('signers: not base64url');
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of text) {
    buffer = (buffer << 6) | B64.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

export function bytesToHex(bytes: Uint8Array): string {
  return '0x' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function hexToBytes(hex: string, length?: number): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (!/^[0-9a-fA-F]*$/.test(clean)) throw new Error('signers: not hex');
  const padded = length === undefined ? (clean.length % 2 ? '0' + clean : clean) : clean.padStart(length * 2, '0');
  if (length !== undefined && padded.length !== length * 2) throw new Error(`signers: expected ${length} bytes`);
  const out = new Uint8Array(padded.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
}

// P-256 keys.

export type P256PublicKey = { x: Uint8Array; y: Uint8Array };

const mod = (a: bigint, m: bigint) => ((a % m) + m) % m;

/** Whether `(x, y)` is on secp256r1. */
export function isOnP256(x: bigint, y: bigint): boolean {
  if (x < 0n || y < 0n || x >= P256_PRIME || y >= P256_PRIME) return false;
  const left = mod(y * y, P256_PRIME);
  const right = mod(x * x * x - 3n * x + P256_B, P256_PRIME);
  return left === right;
}

/**
 * Checks a P-256 point the way the verifier does at registration, and a little more: 32 bytes
 * each, below the prime, not `(0, 0)`, on the curve. Throws otherwise.
 */
export function checkP256PublicKey(key: P256PublicKey): { x: bigint; y: bigint } {
  if (key.x.length !== 32 || key.y.length !== 32) throw new Error('signers: a P-256 coordinate is 32 bytes');
  const x = bytesToBigInt(key.x);
  const y = bytesToBigInt(key.y);
  if (x === 0n && y === 0n) throw new Error('signers: the point at infinity is not a public key');
  if (!isOnP256(x, y)) throw new Error('signers: the public key is not on P-256');
  return { x, y };
}

/** `[x_low, x_high, y_low, y_high]`: a passkey's pubkey as the account stores it. */
export function p256PubkeyFelts(key: P256PublicKey): string[] {
  const { x, y } = checkP256PublicKey(key);
  return [...u256Felts(x), ...u256Felts(y)];
}

/** The inverse of `p256PubkeyFelts`, for an owner read from the account. */
export function p256PublicKeyFromFelts(pubkey: readonly string[]): P256PublicKey {
  if (pubkey.length !== 4) throw new Error('signers: a passkey pubkey is 4 felts');
  const [xl, xh, yl, yh] = pubkey.map((felt) => BigInt(felt)) as [bigint, bigint, bigint, bigint];
  for (const limb of [xl, xh, yl, yh]) if (limb < 0n || limb >= 1n << 128n) throw new Error('signers: a pubkey limb is not a u128');
  const key = { x: be32((xh << 128n) | xl), y: be32((yh << 128n) | yl) };
  checkP256PublicKey(key);
  return key;
}

/** The DER prefix of a P-256 SubjectPublicKeyInfo (`ecPublicKey`, `prime256v1`, uncompressed point). */
const P256_SPKI_PREFIX = hexToBytes('3059301306072a8648ce3d020106082a8648ce3d03010703420004');

/** The key inside the 91-byte SPKI `getPublicKey()` returns for an ES256 credential. Anything else is refused. */
export function passkeyPublicKeyFromSpki(spki: Uint8Array): P256PublicKey {
  if (spki.length !== 91 || !bytesEqual(spki.subarray(0, P256_SPKI_PREFIX.length), P256_SPKI_PREFIX)) {
    throw new Error('signers: not a P-256 SubjectPublicKeyInfo');
  }
  const key = { x: spki.slice(27, 59), y: spki.slice(59, 91) };
  checkP256PublicKey(key);
  return key;
}

// A bounded CBOR reader: enough for an attestation object and a COSE key, nothing else.
type Cbor = bigint | Uint8Array | string | Map<bigint | string, Cbor>;

function readCbor(bytes: Uint8Array, offset: number, depth: number): { value: Cbor; next: number } {
  if (depth > 4) throw new Error('signers: CBOR nested too deep');
  if (offset >= bytes.length) throw new Error('signers: CBOR ended early');
  const initial = bytes[offset]!;
  const major = initial >> 5;
  const info = initial & 0x1f;
  let length: bigint;
  let next = offset + 1;
  if (info < 24) length = BigInt(info);
  else if (info <= 27) {
    const size = 1 << (info - 24);
    if (next + size > bytes.length) throw new Error('signers: CBOR ended early');
    length = bytesToBigInt(bytes.subarray(next, next + size));
    next += size;
  } else throw new Error('signers: CBOR indefinite lengths are not accepted');
  const take = (n: bigint) => {
    if (n > 65536n || next + Number(n) > bytes.length) throw new Error('signers: CBOR item too long');
    const slice = bytes.subarray(next, next + Number(n));
    next += Number(n);
    return slice;
  };
  switch (major) {
    case 0: return { value: length, next };
    case 1: return { value: -1n - length, next };
    case 2: return { value: new Uint8Array(take(length)), next };
    case 3: return { value: new TextDecoder().decode(take(length)), next };
    case 5: {
      const map = new Map<bigint | string, Cbor>();
      if (length > 64n) throw new Error('signers: CBOR map too large');
      for (let i = 0n; i < length; i++) {
        const key = readCbor(bytes, next, depth + 1);
        if (typeof key.value !== 'bigint' && typeof key.value !== 'string') throw new Error('signers: CBOR map key must be an integer or a string');
        if (map.has(key.value)) throw new Error('signers: CBOR duplicate map key');
        const value = readCbor(bytes, key.next, depth + 1);
        map.set(key.value, value.value);
        next = value.next;
      }
      return { value: map, next };
    }
    default: throw new Error(`signers: CBOR major type ${major} is not accepted here`);
  }
}

/** The ES256 key in a COSE_Key map: `kty 2`, `alg -7`, `crv 1`, 32-byte `x` and `y`. */
function coseEs256Key(map: Cbor): P256PublicKey {
  if (!(map instanceof Map)) throw new Error('signers: COSE key is not a map');
  if (map.get(1n) !== 2n) throw new Error('signers: COSE key is not EC2');
  if (map.get(3n) !== -7n) throw new Error('signers: COSE key is not ES256');
  if (map.get(-1n) !== 1n) throw new Error('signers: COSE key is not P-256');
  const x = map.get(-2n);
  const y = map.get(-3n);
  if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array)) throw new Error('signers: COSE key has no coordinates');
  const key = { x: new Uint8Array(x), y: new Uint8Array(y) };
  checkP256PublicKey(key);
  return key;
}

/**
 * The credential's public key from an attestation object, for browsers that do not implement
 * `getPublicKey()`: `authData` must carry attested credential data (AT flag), and the COSE key
 * must be ES256 on P-256.
 */
export function passkeyPublicKeyFromAttestation(attestationObject: Uint8Array): P256PublicKey {
  const { value, next } = readCbor(attestationObject, 0, 0);
  if (next !== attestationObject.length) throw new Error('signers: attestation object has trailing bytes');
  if (!(value instanceof Map)) throw new Error('signers: attestation object is not a map');
  const authData = value.get('authData');
  if (!(authData instanceof Uint8Array)) throw new Error('signers: attestation object has no authData');
  if (authData.length < 37 + 16 + 2) throw new Error('signers: authData too short for attested credential data');
  if ((authData[32]! & FLAG_AT) === 0) throw new Error('signers: authData carries no credential data');
  const idLength = (authData[53]! << 8) | authData[54]!;
  if (idLength < 16 || idLength > 1023) throw new Error('signers: credential id length out of range');
  const keyOffset = 55 + idLength;
  if (keyOffset >= authData.length) throw new Error('signers: authData ended before the credential key');
  const key = readCbor(authData, keyOffset, 0);
  return coseEs256Key(key.value);
}

// P-256 signatures.

export type P256Signature = { r: bigint; s: bigint };

/** Range checks, then low-s: a signature with `s > n/2` is replaced by its mirror `n - s`. */
export function normalizeP256Signature(sig: P256Signature): P256Signature {
  if (sig.r <= 0n || sig.r >= P256_ORDER || sig.s <= 0n || sig.s >= P256_ORDER) throw new Error('signers: P-256 signature out of range');
  return { r: sig.r, s: sig.s > P256_HALF_ORDER ? P256_ORDER - sig.s : sig.s };
}

/**
 * Strict DER `ECDSA-Sig-Value`: a SEQUENCE of two INTEGERs, short-form lengths, no trailing
 * bytes, minimal integer encodings, never negative. What authenticators return.
 */
export function parseDerSignature(der: Uint8Array): P256Signature {
  if (der.length < 8 || der[0] !== 0x30) throw new Error('signers: DER signature must start with SEQUENCE');
  const total = der[1]!;
  if (total >= 0x80 || total + 2 !== der.length) throw new Error('signers: DER sequence length does not match');
  let offset = 2;
  const integer = (): bigint => {
    if (der[offset] !== 0x02) throw new Error('signers: DER expected INTEGER');
    const length = der[offset + 1]!;
    if (length === 0 || length >= 0x80 || offset + 2 + length > der.length) throw new Error('signers: DER integer length out of range');
    const body = der.subarray(offset + 2, offset + 2 + length);
    if (body[0]! & 0x80) throw new Error('signers: DER integer is negative');
    if (body[0] === 0x00 && length > 1 && (body[1]! & 0x80) === 0) throw new Error('signers: DER integer is not minimal');
    offset += 2 + length;
    const digits = body[0] === 0x00 ? body.subarray(1) : body;
    if (digits.length > 32) throw new Error('signers: DER integer longer than 32 bytes');
    return bytesToBigInt(digits);
  };
  const r = integer();
  const s = integer();
  if (offset !== der.length) throw new Error('signers: DER signature has trailing bytes');
  return normalizeP256Signature({ r, s });
}

/** A raw `r || s` signature (64 bytes), as Web Crypto produces it. */
export function parseRawP256Signature(raw: Uint8Array): P256Signature {
  if (raw.length !== 64) throw new Error('signers: a raw P-256 signature is 64 bytes');
  return normalizeP256Signature({ r: bytesToBigInt(raw.subarray(0, 32)), s: bytesToBigInt(raw.subarray(32)) });
}

/** `[r_low, r_high, s_low, s_high]`. */
export function p256SignatureFelts(sig: P256Signature): string[] {
  const { r, s } = normalizeP256Signature(sig);
  return [...u256Felts(r), ...u256Felts(s)];
}

// WebAuthn.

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
 * is refused unless `framed` says the passkey is meant to be used from the keychain's own frame
 * inside an app's page (frame mode).
 */
export function checkClientData(clientData: Uint8Array, messageHash: string, expectedOrigin?: string, framed = false): { origin: string } {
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
  if (parsed.crossOrigin === true && !framed) throw new Error('signers: the passkey was used inside a frame of another origin');
  return { origin: parsed.origin };
}

/**
 * The verifier's payload for `messageHash`: `ByteArray(authenticatorData)`, `ByteArray(clientDataJSON)`,
 * `r`, `s` (low form). Checks everything the verifier checks first, so a payload the contract would
 * refuse never costs a transaction.
 */
export function webauthnPayload(assertion: WebAuthnAssertion, messageHash: string, expectedOrigin?: string, framed = false): string[] {
  parseAuthenticatorData(assertion.authenticatorData);
  checkClientData(assertion.clientDataJSON, messageHash, expectedOrigin, framed);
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

// The browser's credentials container, reduced to what this module uses, so a test can supply one.

export type PasskeyCreateOptions = {
  rp: { id: string; name: string };
  user: { id: Uint8Array; name: string; displayName: string };
  challenge: Uint8Array;
  pubKeyCredParams: { type: 'public-key'; alg: number }[];
  authenticatorSelection: { residentKey: 'required'; requireResidentKey: true; userVerification: 'required' };
  attestation: 'none';
  excludeCredentials?: { type: 'public-key'; id: Uint8Array }[];
  timeout: number;
  extensions: { credProps: true };
};

export type PasskeyGetOptions = {
  challenge: Uint8Array;
  rpId: string;
  allowCredentials?: { type: 'public-key'; id: Uint8Array }[];
  userVerification: 'required';
  timeout: number;
};

export type PasskeyCreated = {
  rawId: ArrayBuffer;
  response: {
    clientDataJSON: ArrayBuffer;
    attestationObject: ArrayBuffer;
    getPublicKey?: () => ArrayBuffer | null;
    getPublicKeyAlgorithm?: () => number;
    getTransports?: () => string[];
  };
  getClientExtensionResults?: () => { credProps?: { rk?: boolean } };
};

export type PasskeyAsserted = {
  rawId: ArrayBuffer;
  response: {
    clientDataJSON: ArrayBuffer;
    authenticatorData: ArrayBuffer;
    signature: ArrayBuffer;
    userHandle: ArrayBuffer | null;
  };
};

export interface PasskeyCredentials {
  create(options: { publicKey: PasskeyCreateOptions }): Promise<PasskeyCreated | null>;
  get(options: { publicKey: PasskeyGetOptions }): Promise<PasskeyAsserted | null>;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const ES256 = -7;

function browserCredentials(): PasskeyCredentials {
  const nav = (globalThis as { navigator?: { credentials?: unknown } }).navigator;
  if (!nav?.credentials) throw new Error('signers: this browser has no credentials API');
  return nav.credentials as PasskeyCredentials;
}

/**
 * Whether this browser has WebAuthn at all: enough to sign in with a passkey that lives on a
 * security key, a phone or a password manager, which `passkeysAvailable` does not see, and to
 * register one there. Gate sign-in and registration buttons on this and let the browser offer
 * whatever authenticators it has.
 */
export function webAuthnAvailable(): boolean {
  const g = globalThis as { PublicKeyCredential?: unknown; navigator?: { credentials?: { get?: unknown } } };
  return typeof g.PublicKeyCredential === 'function' && typeof g.navigator?.credentials?.get === 'function';
}

/** Whether this device has a user-verifying platform authenticator. Security keys, phones and password managers are not counted: gate neither signing in with a passkey nor registering one on this. */
export async function passkeysAvailable(): Promise<boolean> {
  const pkc = (globalThis as { PublicKeyCredential?: { isUserVerifyingPlatformAuthenticatorAvailable?: () => Promise<boolean> } }).PublicKeyCredential;
  if (!pkc?.isUserVerifyingPlatformAuthenticatorAvailable) return false;
  try {
    return await pkc.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

export type PasskeyRecord = {
  credentialId: Uint8Array;
  publicKey: P256PublicKey;
  /** Whether the authenticator said the credential is discoverable (needed to sign in on another device). Null when it did not say. */
  discoverable: boolean | null;
  transports: string[];
};

/**
 * Registers a passkey for `account` on the authenticator: ES256 only, resident, user-verified, no
 * attestation. `user.id` is the account address, so a later discoverable sign-in returns it.
 * Returns the credential and its public key, checked on the curve. Nothing is sent to the chain.
 */
export async function registerPasskey(args: {
  rpId: string;
  rpName: string;
  account: string;
  label: string;
  excludeCredentialIds?: Uint8Array[];
  credentials?: PasskeyCredentials;
  timeoutMs?: number;
}): Promise<PasskeyRecord> {
  const credentials = args.credentials ?? browserCredentials();
  const created = await credentials.create({
    publicKey: {
      rp: { id: args.rpId, name: args.rpName },
      user: { id: be32(BigInt(args.account)), name: args.label, displayName: args.label },
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [{ type: 'public-key', alg: ES256 }],
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      attestation: 'none',
      ...(args.excludeCredentialIds?.length ? { excludeCredentials: args.excludeCredentialIds.map((id) => ({ type: 'public-key' as const, id })) } : {}),
      timeout: args.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      extensions: { credProps: true },
    },
  });
  if (!created) throw new Error('signers: the browser returned no credential');
  const algorithm = created.response.getPublicKeyAlgorithm?.();
  if (algorithm !== undefined && algorithm !== ES256) throw new Error(`signers: the authenticator chose algorithm ${algorithm}, not ES256`);
  const spki = created.response.getPublicKey?.();
  const publicKey = spki ? passkeyPublicKeyFromSpki(new Uint8Array(spki)) : passkeyPublicKeyFromAttestation(new Uint8Array(created.response.attestationObject));
  const rk = created.getClientExtensionResults?.().credProps?.rk;
  return {
    credentialId: new Uint8Array(created.rawId),
    publicKey,
    discoverable: typeof rk === 'boolean' ? rk : null,
    transports: created.response.getTransports?.() ?? [],
  };
}

export type DiscoveredPasskey = {
  credentialId: Uint8Array;
  /** The account the passkey was registered for, from `userHandle`; null when the handle is not a 32-byte address. */
  account: string | null;
  /** The assertion over a random challenge, to find which owner the passkey is (`findPasskeyOwner`). */
  assertion: WebAuthnAssertion;
  challengeHash: string;
};

/**
 * Asks the authenticator for any passkey it holds for `rpId`, with no credential named: the way a
 * new device finds the account. The assertion signs a random challenge; it proves nothing to the
 * chain and is only used to match the passkey against the account's owners.
 */
export async function discoverPasskey(args: { rpId: string; credentials?: PasskeyCredentials; timeoutMs?: number }): Promise<DiscoveredPasskey> {
  const credentials = args.credentials ?? browserCredentials();
  const challengeHash = bytesToHex(crypto.getRandomValues(new Uint8Array(31)));
  const asserted = await credentials.get({
    publicKey: { challenge: be32(BigInt(challengeHash)), rpId: args.rpId, userVerification: 'required', timeout: args.timeoutMs ?? DEFAULT_TIMEOUT_MS },
  });
  if (!asserted) throw new Error('signers: the browser returned no assertion');
  const handle = asserted.response.userHandle ? new Uint8Array(asserted.response.userHandle) : null;
  const account = handle && handle.length === 32 && bytesToBigInt(handle) < 1n << 251n && bytesToBigInt(handle) !== 0n ? toHex(bytesToBigInt(handle)) : null;
  return {
    credentialId: new Uint8Array(asserted.rawId),
    account,
    assertion: {
      authenticatorData: new Uint8Array(asserted.response.authenticatorData),
      clientDataJSON: new Uint8Array(asserted.response.clientDataJSON),
      signature: new Uint8Array(asserted.response.signature),
    },
    challengeHash,
  };
}

/** Which of the account's passkey owners produced `assertion`: the first candidate it verifies against, or null. */
export async function findPasskeyOwner(
  candidates: { slot: number; pubkey: string[] }[],
  assertion: WebAuthnAssertion,
): Promise<{ slot: number; pubkey: string[]; publicKey: P256PublicKey } | null> {
  for (const candidate of candidates) {
    let publicKey: P256PublicKey;
    try {
      publicKey = p256PublicKeyFromFelts(candidate.pubkey);
    } catch {
      continue;
    }
    if (await verifyWebauthnAssertion(assertion, publicKey)) return { ...candidate, publicKey };
  }
  return null;
}

// Signers.

/** A device key: the Stark curve, payload `[r, s]`. The same signature the account accepts untagged. */
export function starkOwnerSigner(privateKey: string): OwnerSigner {
  const publicKey = ec.starkCurve.getStarkKey(privateKey);
  return {
    kind: OWNER_KINDS.STARK,
    pubkey: [publicKey],
    async sign(messageHash) {
      return signHash(messageHash, privateKey);
    },
  };
}

/**
 * A passkey. `sign` asks the authenticator for an assertion over the message hash and returns the
 * verifier's payload, after checking locally that the assertion is for `rpId`, from `origin` when
 * given, by the named credential, user-verified, and that its signature verifies under the key.
 */
export function passkeyOwnerSigner(args: {
  credentialId: Uint8Array;
  publicKey: P256PublicKey;
  rpId: string;
  origin?: string;
  /** The passkey is used from the keychain's frame inside an app's page, so the browser marks the assertion `crossOrigin`. */
  framed?: boolean;
  credentials?: PasskeyCredentials;
  timeoutMs?: number;
  /** Called with the authenticator's counter after each signature, for clone detection. */
  onSignCount?: (count: number) => void;
}): OwnerSigner {
  const pubkey = p256PubkeyFelts(args.publicKey);
  return {
    kind: OWNER_KINDS.WEBAUTHN_P256,
    pubkey,
    async sign(messageHash) {
      const credentials = args.credentials ?? browserCredentials();
      const asserted = await credentials.get({
        publicKey: {
          challenge: be32(BigInt(messageHash)),
          rpId: args.rpId,
          allowCredentials: [{ type: 'public-key', id: args.credentialId }],
          userVerification: 'required',
          timeout: args.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        },
      });
      if (!asserted) throw new Error('signers: the browser returned no assertion');
      if (!bytesEqual(new Uint8Array(asserted.rawId), args.credentialId)) throw new Error('signers: the authenticator answered with another passkey');
      const assertion: WebAuthnAssertion = {
        authenticatorData: new Uint8Array(asserted.response.authenticatorData),
        clientDataJSON: new Uint8Array(asserted.response.clientDataJSON),
        signature: new Uint8Array(asserted.response.signature),
      };
      const payload = webauthnPayload(assertion, messageHash, args.origin, args.framed);
      if (!(await assertionIsForRpId(assertion.authenticatorData, args.rpId))) throw new Error(`signers: the assertion is not for ${args.rpId}`);
      if (!(await verifyWebauthnAssertion(assertion, args.publicKey))) throw new Error('signers: the assertion does not verify under the registered key');
      args.onSignCount?.(parseAuthenticatorData(assertion.authenticatorData).signCount);
      return payload;
    },
  };
}

/** The chain id as the short string SNIP-12 wants (`SN_MAIN`), from either form. */
export function chainIdName(chainId: string): string {
  return chainId.startsWith('0x') ? shortStringText(chainId) : chainId;
}

/**
 * What a Starknet wallet signs to act for the Kamui `account`: `Approval { Wallet, Hash }` under
 * the domain `{ Kamui, 1, chainId, 1 }`. The wallet hashes it for its own address; the verifier
 * recomputes it with the pubkey's `signer_account`. See contracts/src/signer/snip12.cairo.
 */
export function approvalTypedData(chainId: string, account: string, messageHash: string): TypedData {
  return {
    types: {
      StarknetDomain: [
        { name: 'name', type: 'shortstring' },
        { name: 'version', type: 'shortstring' },
        { name: 'chainId', type: 'shortstring' },
        { name: 'revision', type: 'shortstring' },
      ],
      Approval: [
        { name: 'Wallet', type: 'ContractAddress' },
        { name: 'Hash', type: 'felt' },
      ],
    },
    primaryType: 'Approval',
    domain: { name: 'Kamui', version: '1', chainId: chainIdName(chainId), revision: '1' },
    message: { Wallet: toHex(account), Hash: toHex(messageHash) },
  };
}

/** Whether `[r, s]` is `publicKey`'s Stark signature of `messageHash`. `publicKey` is the x coordinate the account stores. */
export function verifyStarkSignature(messageHash: string, r: string, s: string, publicKey: string): boolean {
  const signature = new ec.starkCurve.Signature(BigInt(r), BigInt(s));
  const x = BigInt(publicKey).toString(16).padStart(64, '0');
  for (const prefix of ['02', '03']) {
    try {
      if (ec.starkCurve.verify(signature, messageHash, prefix + x)) return true;
    } catch {
      // not a point with this parity
    }
  }
  return false;
}

/**
 * `[r, s]` out of what a wallet's `wallet_signTypedData` returns, verified against `publicKey`:
 * a bare `[r, s]`, or the `[1, 0, pubkey, r, s]` a single-signer Argent or Ready account returns.
 * Anything else (a guardian's second signature, a hardware signer) is refused: the verifier needs
 * exactly one Stark signature from the registered key.
 */
export function normalizeWalletSignature(signature: readonly string[], messageHash: string, publicKey: string): [string, string] {
  let pair: [string, string] | null = null;
  if (signature.length === 2) pair = [toHex(signature[0]!), toHex(signature[1]!)];
  else if (signature.length === 5 && sameFelt(signature[0]!, 1) && sameFelt(signature[1]!, 0) && sameFelt(signature[2]!, publicKey)) {
    pair = [toHex(signature[3]!), toHex(signature[4]!)];
  }
  if (!pair) throw new Error(`signers: a wallet signature of ${signature.length} felts is not supported; one Stark signer is needed`);
  for (const felt of pair) if (BigInt(felt) <= 0n || BigInt(felt) >= STARK_ORDER) throw new Error('signers: wallet signature out of range');
  if (!verifyStarkSignature(messageHash, pair[0], pair[1], publicKey)) throw new Error('signers: the wallet signature does not verify under the registered key');
  return pair;
}

/**
 * A Starknet wallet (Ready, Braavos) as an owner: pubkey `[stark_pubkey, wallet_address]`, payload
 * `[r, s]` over the Approval typed data. `signTypedData` is the app's `wallet_signTypedData`;
 * `selectedAddress`, when given, is checked against `walletAddress` before and after signing.
 */
export function walletOwnerSigner(args: {
  account: string;
  chainId: string;
  starkPublicKey: string;
  walletAddress: string;
  signTypedData: (data: TypedData) => Promise<string[]>;
  selectedAddress?: () => Promise<string>;
}): OwnerSigner {
  const assertSelected = async () => {
    if (!args.selectedAddress) return;
    const selected = await args.selectedAddress();
    if (!sameFelt(selected, args.walletAddress)) throw new Error('signers: the wallet has another account selected');
  };
  return {
    kind: OWNER_KINDS.STARK_SNIP12,
    pubkey: [toHex(args.starkPublicKey), toHex(args.walletAddress)],
    async sign(messageHash) {
      await assertSelected();
      const data = approvalTypedData(args.chainId, args.account, messageHash);
      const signature = await args.signTypedData(data);
      await assertSelected();
      const approvalHash = snip12.getMessageHash(data, args.walletAddress);
      return normalizeWalletSignature(signature, approvalHash, args.starkPublicKey);
    },
  };
}

/** A payload of the right shape and size for a fee estimate that skips validation. */
export function placeholderPayload(kind: string): string[] {
  if (sameFelt(kind, OWNER_KINDS.WEBAUTHN_P256)) {
    const authData = new Uint8Array(37);
    authData[32] = FLAG_UP | FLAG_UV;
    const clientData = new TextEncoder().encode(`${CLIENT_DATA_PREFIX}${'A'.repeat(43)}","origin":"https://keychain.example","crossOrigin":false}`);
    return [...byteArrayFelts(authData), ...byteArrayFelts(clientData), '0x1', '0x1', '0x1', '0x1'];
  }
  if (EVM_KINDS.some((k) => sameFelt(kind, k))) return ['0x1', '0x1', '0x1', '0x1', '0x0'];
  if (sameFelt(kind, OWNER_KINDS.P256)) return ['0x1', '0x1', '0x1', '0x1'];
  return ['0x1', '0x1'];
}

//
// Ethereum wallets as owners
//
// An EVM wallet (MetaMask, Rabby, Coinbase Wallet, a Ledger through them) owns a Kamui account
// under one of three secp256k1 kinds, which differ only in what the wallet hashes before signing:
//   SECP256K1         the hash itself (a raw signer, no wallet prompt exposes this)
//   EIP191_SECP256K1  `personal_sign`: keccak("\x19Ethereum Signed Message:\n32" || hash)
//   EIP712_SECP256K1  `eth_signTypedData_v4` over the Kamui domain and `MessageHash(bytes32 hash)`
// The payload is `[r_low, r_high, s_low, s_high, y_parity]` and the stored key the uncompressed
// point `[x_low, x_high, y_low, y_high]`. The verifier recovers the point from the signature and
// compares it with the stored one, so a wallet never has to reveal its public key up front: the
// first signature it makes reveals it, and `evmOwnerSigner` fills `pubkey` from it.
//
// Point recovery, verification and keccak-256 use `@noble/curves` and `@noble/hashes`, the two
// libraries starknet.js itself depends on for the Stark curve (its own keccak is Starknet's, masked
// to 250 bits). Both are declared as peer dependencies so the versions stay the ones starknet
// resolves: 2.x since starknet.js 11, ESM-only, imported by their `.js` subpaths.

/** keccak-256 of `bytes` as an integer. */
function keccak(bytes: Uint8Array): bigint {
  return bytesToBigInt(keccak_256(bytes));
}

/** secp256k1 group order and the largest `s` of a low-form signature (EIP-2). */
export const SECP256K1_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
export const SECP256K1_HALF_ORDER = SECP256K1_ORDER >> 1n;

/** The uncompressed secp256k1 point of an Ethereum key. */
export type EvmPublicKey = { x: bigint; y: bigint };
/** A recoverable secp256k1 signature, `s` in low form and `yParity` 0 or 1. */
export type EvmSignature = { r: bigint; s: bigint; yParity: 0 | 1 };

/** The 20-byte address of a key: the last 20 bytes of keccak(x || y), checksum-free lowercase hex. */
export function evmAddressOf(key: EvmPublicKey): string {
  const digest = keccak(concatBytes(be32(key.x), be32(key.y)));
  return '0x' + (digest & ((1n << 160n) - 1n)).toString(16).padStart(40, '0');
}

/** `[x_low, x_high, y_low, y_high]`. */
export function evmPubkeyFelts(key: EvmPublicKey): string[] {
  return [...u256Felts(key.x), ...u256Felts(key.y)];
}

export function evmPublicKeyFromFelts(pubkey: readonly string[]): EvmPublicKey {
  if (pubkey.length !== 4) throw new Error('signers: a secp256k1 key is four felts');
  const [xl, xh, yl, yh] = pubkey.map(BigInt) as [bigint, bigint, bigint, bigint];
  return { x: (xh << 128n) | xl, y: (yh << 128n) | yl };
}

/**
 * The 65 bytes a wallet returns (`r || s || v`, `v` 27 or 28, or already 0 or 1) as a low-form
 * recoverable signature. A high `s` is folded to `n - s` with the parity flipped, which signs the
 * same message under the same key; `r` or `s` outside `(0, n)` is refused.
 */
export function parseEvmSignature(hex: string): EvmSignature {
  const bytes = hexToBytes(hex);
  if (bytes.length !== 65) throw new Error(`signers: an Ethereum signature is 65 bytes, got ${bytes.length}`);
  const r = bytesToBigInt(bytes.subarray(0, 32));
  let s = bytesToBigInt(bytes.subarray(32, 64));
  let v = bytes[64]!;
  if (v === 27 || v === 28) v -= 27;
  if (v !== 0 && v !== 1) throw new Error(`signers: unexpected recovery byte ${bytes[64]}`);
  if (r <= 0n || r >= SECP256K1_ORDER || s <= 0n || s >= SECP256K1_ORDER) throw new Error('signers: signature scalar out of range');
  if (s > SECP256K1_HALF_ORDER) {
    s = SECP256K1_ORDER - s;
    v = 1 - v;
  }
  return { r, s, yParity: v as 0 | 1 };
}

/** `[r_low, r_high, s_low, s_high, y_parity]`, what the three secp256k1 verifiers read. */
export function evmSignatureFelts(sig: EvmSignature): string[] {
  return [...u256Felts(sig.r), ...u256Felts(sig.s), toHex(sig.yParity)];
}

/** What `personal_sign` hashes when given our 32-byte hash: the EIP-191 prefix, then the hash. */
export function eip191Digest(messageHash: string): Uint8Array {
  const prefix = new TextEncoder().encode('\x19Ethereum Signed Message:\n32');
  return be32(keccak(concatBytes(prefix, be32(BigInt(messageHash)))));
}

const EIP712_DOMAIN_TYPEHASH = 0xa604fff5a27d5951f334ccda7abff3286a8af29caeeb196a6f2b40a1dce7612bn;
const EIP712_NAME_HASH = 0x49b0c98995079c0090c8644f933868755b9d3d3d375ea5913a9ce7fc1c8b5536n; // keccak("Kamui")
const EIP712_VERSION_HASH = 0xc89efdaa54c0f20c7adf612882df0950f5a951637e0307cdcb4c672f298b8bc6n; // keccak("1")
const EIP712_MESSAGE_TYPEHASH = 0xddbb42c14c926ce2b204d00ecc48d770e111c85fe954c1bbbb4a7f6f4b2fbbb9n; // keccak("MessageHash(bytes32 hash)")

/**
 * The typed data an EVM wallet signs for the `EIP712_SECP256K1` kind, as `eth_signTypedData_v4`
 * takes it. The domain carries the Starknet chain id as `chainId` and the account address as
 * `salt`, which is what the verifier recomputes from `get_tx_info` and `get_contract_address`.
 * MetaMask refuses a `chainId` that is not the EVM chain it is connected to, so this kind suits
 * wallets that do not enforce that; `personal_sign` works everywhere.
 */
export function evmTypedData(chainId: string, account: string, messageHash: string) {
  return {
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'salt', type: 'bytes32' },
      ],
      MessageHash: [{ name: 'hash', type: 'bytes32' }],
    },
    primaryType: 'MessageHash',
    domain: {
      name: 'Kamui',
      version: '1',
      chainId: BigInt(chainId).toString(),
      salt: '0x' + BigInt(account).toString(16).padStart(64, '0'),
    },
    message: { hash: '0x' + BigInt(messageHash).toString(16).padStart(64, '0') },
  };
}

/** The EIP-712 digest of `evmTypedData`, the bytes the wallet's key signs. */
export function eip712Digest(chainId: string, account: string, messageHash: string): Uint8Array {
  const keccakWords = (...words: bigint[]) => keccak(concatBytes(...words.map(be32)));
  const domain = keccakWords(EIP712_DOMAIN_TYPEHASH, EIP712_NAME_HASH, EIP712_VERSION_HASH, BigInt(chainId), BigInt(account));
  const struct = keccakWords(EIP712_MESSAGE_TYPEHASH, BigInt(messageHash));
  return be32(keccak(concatBytes(new Uint8Array([0x19, 0x01]), be32(domain), be32(struct))));
}

/** The digest each kind's verifier checks the signature against. */
export function evmDigest(kind: string, messageHash: string, context?: { chainId: string; account: string }): Uint8Array {
  if (sameFelt(kind, OWNER_KINDS.SECP256K1)) return be32(BigInt(messageHash));
  if (sameFelt(kind, OWNER_KINDS.EIP191_SECP256K1)) return eip191Digest(messageHash);
  if (sameFelt(kind, OWNER_KINDS.EIP712_SECP256K1)) {
    if (!context) throw new Error('signers: the EIP-712 kind needs the chain id and the account');
    return eip712Digest(context.chainId, context.account, messageHash);
  }
  throw new Error('signers: not a secp256k1 kind');
}

/** The key that produced `sig` over `digest`, or null when the signature recovers nothing. */
export function recoverEvmPublicKey(digest: Uint8Array, sig: EvmSignature): EvmPublicKey | null {
  try {
    // `Signature#recoverPublicKey` takes the digest as it is. noble 2's top-level
    // `secp256k1.recoverPublicKey` would hash it again (`prehash: true` by default) and recover
    // another key.
    const point = new secp256k1.Signature(sig.r, sig.s).addRecoveryBit(sig.yParity).recoverPublicKey(digest);
    return { x: point.x, y: point.y };
  } catch {
    return null;
  }
}

/** Whether `sig` is `key`'s low-form signature of `digest`. */
export function verifyEvmSignature(digest: Uint8Array, sig: EvmSignature, key: EvmPublicKey): boolean {
  const recovered = recoverEvmPublicKey(digest, sig);
  return recovered !== null && recovered.x === key.x && recovered.y === key.y;
}

/** The subset of EIP-1193 a signer needs. */
export type Eip1193Provider = { request(args: { method: string; params?: unknown[] }): Promise<unknown> };

/**
 * An Ethereum wallet as an owner. `envelope` picks the kind: `personal_sign` (the default, every
 * wallet) or `typed_data` (`eth_signTypedData_v4`, needs `chainId` and `account`). The signer
 * checks that the wallet signed with `address`, folds the signature to low form and, when the
 * key is not known yet, learns it from that first signature: sign the ownership acceptance with
 * `signNewOwnerWith`, then read `pubkey` for `addOwnerOfKindCall`. A wallet with another account
 * selected, or a signature that recovers to another key, is refused.
 */
export function evmOwnerSigner(args: {
  provider: Eip1193Provider;
  address: string;
  publicKey?: EvmPublicKey;
  envelope?: 'personal_sign' | 'typed_data';
  chainId?: string;
  account?: string;
}): OwnerSigner & { publicKey(): EvmPublicKey | undefined } {
  const envelope = args.envelope ?? 'personal_sign';
  const kind = envelope === 'typed_data' ? OWNER_KINDS.EIP712_SECP256K1 : OWNER_KINDS.EIP191_SECP256K1;
  const address = args.address.toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(address)) throw new Error('signers: not an Ethereum address');
  if (envelope === 'typed_data' && (!args.chainId || !args.account)) throw new Error('signers: typed data needs the chain id and the account');
  let known = args.publicKey;
  if (known && evmAddressOf(known) !== address) throw new Error('signers: the public key is not the address given');
  return {
    kind,
    get pubkey() {
      if (!known) throw new Error('signers: the wallet has not signed yet, so its public key is unknown');
      return evmPubkeyFelts(known);
    },
    publicKey: () => known,
    async sign(messageHash) {
      const hash32 = '0x' + BigInt(messageHash).toString(16).padStart(64, '0');
      const raw =
        envelope === 'typed_data'
          ? await args.provider.request({ method: 'eth_signTypedData_v4', params: [address, JSON.stringify(evmTypedData(args.chainId!, args.account!, messageHash))] })
          : await args.provider.request({ method: 'personal_sign', params: [hash32, address] });
      if (typeof raw !== 'string') throw new Error('signers: the wallet returned no signature');
      const sig = parseEvmSignature(raw);
      const digest = evmDigest(kind, messageHash, args.chainId && args.account ? { chainId: args.chainId, account: args.account } : undefined);
      const recovered = recoverEvmPublicKey(digest, sig);
      if (!recovered || evmAddressOf(recovered) !== address) throw new Error('signers: the signature is not from the wallet address given');
      if (known && (known.x !== recovered.x || known.y !== recovered.y)) throw new Error('signers: the signature is from another key');
      known = recovered;
      return evmSignatureFelts(sig);
    },
  };
}

/**
 * The Stark public key a Starknet wallet account signs with, read from the wallet contract:
 * `get_owner` (Argent and Ready), then `get_public_key` (Braavos, OpenZeppelin), then the older
 * `getPublicKey`. Null when none answers with one non-zero felt, which is the case for a wallet
 * with several signers; such a wallet cannot be an owner (see `normalizeWalletSignature`).
 */
export async function readStarkPublicKey(provider: { callContract(call: { contractAddress: string; entrypoint: string; calldata?: string[] }): Promise<string[]> }, walletAddress: string): Promise<string | null> {
  for (const entrypoint of ['get_owner', 'get_public_key', 'getPublicKey']) {
    try {
      const answer = await provider.callContract({ contractAddress: walletAddress, entrypoint, calldata: [] });
      if (answer.length === 1 && BigInt(answer[0]!) !== 0n) return toHex(answer[0]!);
    } catch {
      // not this interface
    }
  }
  return null;
}
