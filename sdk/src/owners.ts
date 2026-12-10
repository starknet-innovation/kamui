// Owner keys: one per device, at most MAX_OWNERS. See contracts/src/owners.cairo. An owner is
// `(kind, pubkey)`; the functions without a kind are the Stark-key ones the SDK always had.
import { hash, type BigNumberish, type Call } from 'starknet';
import { ownerKey, type OwnerSigner } from './signers.js';
import { shortStringFelt, shortStringText, signHash, toHex } from './utils.js';

/**
 * What a key signs to become an owner: `poseidon('StarkNet Message', 'accept_ownership',
 * account, anchor)`. The anchor is the account's `get_owners_anchor()`; it changes with every
 * change of the owner set, so the signature cannot be reused later.
 */
export function newOwnerMessageHash(account: string, anchor: BigNumberish): string {
  return hash.computePoseidonHashOnElements([
    shortStringFelt('StarkNet Message'),
    shortStringFelt('accept_ownership'),
    account,
    toHex(anchor),
  ]);
}

/** The new key's signature accepting ownership, for `add_owner` and for `recover`. */
export function signNewOwner(account: string, anchor: BigNumberish, newOwnerPrivateKey: string): [string, string] {
  return signHash(newOwnerMessageHash(account, anchor), newOwnerPrivateKey);
}

/**
 * Adds an owner key. Must be sent by the account itself, signed by an existing owner.
 * Every session is revoked when the owners change.
 */
export function addOwnerCall(account: string, newOwnerPublicKey: string, signature: [string, string]): Call {
  return {
    contractAddress: account,
    entrypoint: 'add_owner',
    calldata: [newOwnerPublicKey, '0x2', ...signature],
  };
}

/** Removes an owner key (never the last one). Every session is revoked. */
export function removeOwnerCall(account: string, ownerPublicKey: string): Call {
  return { contractAddress: account, entrypoint: 'remove_owner', calldata: [ownerPublicKey] };
}

/**
 * The new owner's acceptance for `add_owner_of_kind`, signed by the owner itself in its kind's
 * format: the bare payload (no envelope) over `newOwnerMessageHash(account, anchor)`.
 */
export function signNewOwnerWith(signer: OwnerSigner, account: string, anchor: BigNumberish): Promise<string[]> {
  return signer.sign(newOwnerMessageHash(account, anchor));
}

/**
 * Adds an owner of any kind. Must be sent by the account itself, signed by an existing owner.
 * `pubkey` is the new owner's key as felts and `acceptance` its `signNewOwnerWith` payload.
 * Every session is revoked when the owners change.
 */
export function addOwnerOfKindCall(account: string, kind: string, pubkey: readonly string[], acceptance: readonly string[]): Call {
  return {
    contractAddress: account,
    entrypoint: 'add_owner_of_kind',
    calldata: [toHex(kind), toHex(pubkey.length), ...pubkey.map((felt) => toHex(felt)), toHex(acceptance.length), ...acceptance.map((felt) => toHex(felt))],
  };
}

/** Removes an owner of any kind, by the key the account lists it under (`ownerKey`). Never the last one. */
export function removeOwnerOfKindCall(account: string, kind: string, pubkey: readonly string[]): Call {
  return removeOwnerCall(account, ownerKey(kind, pubkey));
}

//
// Verifier classes
//
// The three kinds the class ships with are seeded in the constructor. Every other kind enters an
// account through a timelocked proposal: the account proposes `(kind, class_hash)`, 48 hours
// pass, anyone executes it. The op id comes from the `OpProposed` event of the proposing
// transaction (`proposedOps`), or from `poseidon('ADD_VERIFIER', poseidon(kind, class_hash),
// proposal_count)` if the count is known.

/** Seconds between proposing a verifier class and being able to execute it. */
export const VERIFIER_TIMELOCK_SECONDS = 172_800;

/** `propose_verifier_class(kind, class_hash)`, sent by the account itself. Refused while the kind has a class. */
export function proposeVerifierClassCall(account: string, kind: string, classHash: string): Call {
  return { contractAddress: account, entrypoint: 'propose_verifier_class', calldata: [toHex(kind), toHex(classHash)] };
}

/** `execute_verifier_class(op_id, kind, class_hash)`, by the account itself once the timelock has passed: a proposed class never runs on a stranger's call. */
export function executeVerifierClassCall(account: string, opId: string, kind: string, classHash: string): Call {
  return { contractAddress: account, entrypoint: 'execute_verifier_class', calldata: [toHex(opId), toHex(kind), toHex(classHash)] };
}

/** `cancel_registry_op(op_id)`, by the account, for a proposal that should not run. */
export function cancelRegistryOpCall(account: string, opId: string): Call {
  return { contractAddress: account, entrypoint: 'cancel_registry_op', calldata: [toHex(opId)] };
}

export type ProposedOp = { opId: string; kind: string; payload: string; validAfter: number };

/** The `OpProposed` events of `account` in a receipt: op id, op kind (`ADD_VERIFIER`, ...), payload hash, the time it can run. */
export function proposedOps(account: string, receipt: { events?: { from_address: string; keys: string[]; data: string[] }[] }): ProposedOp[] {
  const selector = hash.getSelectorFromName('OpProposed');
  return (receipt.events ?? [])
    .filter((e) => BigInt(e.from_address) === BigInt(account) && e.keys.length >= 3 && BigInt(e.keys[0]!) === BigInt(selector))
    .map((e) => ({ opId: toHex(e.keys[1]!), kind: shortStringText(e.keys[2]!), payload: toHex(e.data[0] ?? '0x0'), validAfter: Number(BigInt(e.data[1] ?? '0x0')) }));
}

/**
 * The id the account gives the `count`-th proposal to add `classHash` for `kind`:
 * `poseidon('ADD_VERIFIER', poseidon(kind, class_hash), count)` (contracts/src/pending_ops.cairo).
 */
export function verifierOpId(kind: string, classHash: string, count: number): string {
  const { kind: opKind, payload } = verifierOpPayload(kind, classHash);
  return hash.computePoseidonHashOnElements([opKind, payload, toHex(count)]);
}

/** The op kind tag and payload of a proposal to add `classHash` for `kind` (`registry_payload` in owners.cairo), for `KamuiReader.liveOpFor`. */
export function verifierOpPayload(kind: string, classHash: string): { kind: string; payload: string } {
  return { kind: shortStringFelt('ADD_VERIFIER'), payload: hash.computePoseidonHashOnElements([toHex(kind), toHex(classHash)]) };
}
