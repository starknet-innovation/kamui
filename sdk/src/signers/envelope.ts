import { hash } from 'starknet';
import { MAX_OWNERS } from '../constants.js';
import { sameFelt, shortStringFelt, toHex } from '../utils.js';
import { webauthnPlaceholder } from './webauthn.js';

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
  EIP191_SECP256K1: shortStringFelt('EIP191_SECP256K1'),
} as const;
export type OwnerKind = (typeof OWNER_KINDS)[keyof typeof OWNER_KINDS];

/** How an approval screen should name a kind. */
export function ownerKindName(kind: string): string {
  if (sameFelt(kind, OWNER_KINDS.STARK)) return 'device key';
  if (sameFelt(kind, OWNER_KINDS.WEBAUTHN_P256)) return 'passkey';
  if (sameFelt(kind, OWNER_KINDS.STARK_SNIP12)) return 'Starknet wallet';
  if (sameFelt(kind, OWNER_KINDS.EIP191_SECP256K1)) return 'Ethereum wallet';
  return 'unknown signer';
}

/**
 * L2 gas a fee estimate adds for `__validate__` of each kind, because the estimate itself runs
 * without the signature (an estimate with the real signature would prompt the user twice). Taken
 * from devnet receipts: a passkey transaction validates in about 89M L2 gas, a Starknet wallet
 * owner in 1.5M, a device key in 1.4M, and an EIP-191 owner's whole transaction in 25.6M. The
 * devnet test checks these still cover the receipts.
 */
export const OWNER_VALIDATE_GAS: Record<OwnerKind, bigint> = {
  [OWNER_KINDS.STARK]: 2_000_000n,
  [OWNER_KINDS.WEBAUTHN_P256]: 100_000_000n,
  [OWNER_KINDS.STARK_SNIP12]: 3_000_000n,
  [OWNER_KINDS.EIP191_SECP256K1]: 60_000_000n,
};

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

/** A payload of the right shape and size for a fee estimate that skips validation. */
export function placeholderPayload(kind: string): string[] {
  if (sameFelt(kind, OWNER_KINDS.WEBAUTHN_P256)) {
    return webauthnPlaceholder();
  }
  if (sameFelt(kind, OWNER_KINDS.EIP191_SECP256K1)) return ['0x1', '0x1', '0x1', '0x1', '0x0'];
  return ['0x1', '0x1'];
}
