import { toHex } from '../utils.js';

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
