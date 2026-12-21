import { CairoBytes31, ec, num, uint256, type BigNumberish } from 'starknet';

export const toHex = (value: BigNumberish): string => num.toHex(value);

/**
 * Text as the felt of a Cairo short string: `'STARK'` is `0x535441524b`. starknet.js 11 removed
 * `shortString.encodeShortString`; this is its replacement, `CairoBytes31.fromText`.
 */
export const shortStringFelt = (text: string): string => CairoBytes31.fromText(text).toHexString();

/**
 * The text a short-string felt spells, leading zero bytes dropped (the felt 0 is `''`). Replaces
 * starknet.js 10's `shortString.decodeShortString`. Throws for a felt wider than 31 bytes.
 */
export const shortStringText = (felt: BigNumberish): string => new CairoBytes31(toHex(felt)).decodeUtf8();

/** Whether two felts are equal, whatever their formatting. */
export const sameFelt = (a: BigNumberish, b: BigNumberish): boolean => BigInt(a) === BigInt(b);

/** A u256 as the two felts Cairo expects: low, then high. */
export function u256Calldata(value: BigNumberish): [string, string] {
  const { low, high } = uint256.bnToUint256(value);
  return [toHex(low), toHex(high)];
}

/** 31 random bytes as a felt: always below the field prime, and a valid Stark private key. */
export function randomFelt(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(31));
  return '0x' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export type KeyPair = { privateKey: string; publicKey: string };

export function keyPairFromPrivateKey(privateKey: string): KeyPair {
  return { privateKey, publicKey: ec.starkCurve.getStarkKey(privateKey) };
}

export function newKeyPair(): KeyPair {
  return keyPairFromPrivateKey(randomFelt());
}

/** A Stark-curve signature as `[r, s]`. */
export function signHash(hash: string, privateKey: string): [string, string] {
  const { r, s } = ec.starkCurve.sign(hash, privateKey);
  return [toHex(r), toHex(s)];
}

/**
 * Whether a provider error says the contract is not deployed (CONTRACT_NOT_FOUND). Providers and
 * SDKs can bundle separate starknet.js copies, so `instanceof RpcError` would miss the provider's
 * error; its typed code check still tells absence from network, auth and rate-limit failures
 * without trusting an error-message substring.
 */
export function isContractNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'isType' in error &&
    typeof error.isType === 'function' &&
    error.isType('CONTRACT_NOT_FOUND') === true
  );
}
