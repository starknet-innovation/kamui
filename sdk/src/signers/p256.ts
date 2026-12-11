import { bytesToBigInt, be32, u256Felts } from './encoding.js';

export const P256_PRIME = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
export const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
export const P256_HALF_ORDER = P256_ORDER >> 1n;
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;

export type P256PublicKey = { x: Uint8Array; y: Uint8Array };

const mod = (a: bigint, m: bigint) => ((a % m) + m) % m;

/** Whether `(x, y)` is on secp256r1. */
export function isOnP256(x: bigint, y: bigint): boolean {
  if (typeof x !== 'bigint' || typeof y !== 'bigint') return false;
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

// P-256 signatures.

export type P256Signature = { r: bigint; s: bigint };

/** Range checks, then low-s: a signature with `s > n/2` is replaced by its mirror `n - s`. */
export function normalizeP256Signature(sig: P256Signature): P256Signature {
  if (sig === null || typeof sig !== 'object') throw new TypeError('signers: expected a P-256 signature object');
  const { r, s } = sig;
  if (typeof r !== 'bigint' || typeof s !== 'bigint') throw new TypeError('signers: P-256 signature scalars must be bigints');
  if (r <= 0n || r >= P256_ORDER || s <= 0n || s >= P256_ORDER) throw new Error('signers: P-256 signature out of range');
  return { r, s: s > P256_HALF_ORDER ? P256_ORDER - s : s };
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
