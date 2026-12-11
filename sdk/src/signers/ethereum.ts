import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { toHex } from '../utils.js';
import { OWNER_KINDS, type OwnerSigner } from './envelope.js';
import { bytesToBigInt, be32, u256Felts, concatBytes, hexToBytes } from './encoding.js';

//
// Ethereum wallets as owners
//
// An EVM wallet (MetaMask, Rabby, Coinbase Wallet, a Ledger through them) owns a Kamui account
// under the EIP191_SECP256K1 kind (`personal_sign`: keccak("\x19Ethereum Signed Message:\n32" || hash)).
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

/** `[r_low, r_high, s_low, s_high, y_parity]`, what the EIP-191 verifier reads. */
export function evmSignatureFelts(sig: EvmSignature): string[] {
  return [...u256Felts(sig.r), ...u256Felts(sig.s), toHex(sig.yParity)];
}

/** What `personal_sign` hashes when given our 32-byte hash: the EIP-191 prefix, then the hash. */
export function eip191Digest(messageHash: string): Uint8Array {
  const prefix = new TextEncoder().encode('\x19Ethereum Signed Message:\n32');
  return be32(keccak(concatBytes(prefix, be32(BigInt(messageHash)))));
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
 * An Ethereum wallet as an owner, signing through `personal_sign` under `EIP191_SECP256K1`. The
 * signer checks that the wallet signed with `address`, folds the signature to low form and, when
 * the key is not known yet, learns it from that first signature: sign the ownership acceptance
 * with `signNewOwnerWith`, then read `pubkey` for `addOwnerOfKindCall`. A wallet with another
 * account selected, or a signature that recovers to another key, is refused.
 */
export function evmOwnerSigner(args: {
  provider: Eip1193Provider;
  address: string;
  publicKey?: EvmPublicKey;
}): OwnerSigner & { publicKey(): EvmPublicKey | undefined } {
  const kind = OWNER_KINDS.EIP191_SECP256K1;
  const address = args.address.toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(address)) throw new Error('signers: not an Ethereum address');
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
      const raw = await args.provider.request({ method: 'personal_sign', params: [hash32, address] });
      if (typeof raw !== 'string') throw new Error('signers: the wallet returned no signature');
      const sig = parseEvmSignature(raw);
      const digest = eip191Digest(messageHash);
      const recovered = recoverEvmPublicKey(digest, sig);
      if (!recovered || evmAddressOf(recovered) !== address) throw new Error('signers: the signature is not from the wallet address given');
      if (known && (known.x !== recovered.x || known.y !== recovered.y)) throw new Error('signers: the signature is from another key');
      known = recovered;
      return evmSignatureFelts(sig);
    },
  };
}
