// Guardians: `(kind, pubkey, weight)` of any kind the account accepts, an N-of-M threshold, and a
// recovery that any owner can cancel. See contracts/src/guardians.cairo. Guardians never sign
// transactions; their approvals, whose weights reach the threshold, start a recovery onto a new
// owner, and seven days later anyone finalizes it. Changes to the set go through the same
// timelocked registry as verifier classes (48 hours to add or change the threshold, 24 to remove).
import { hash, type Call } from 'starknet';
import { ownerCommitment, type OwnerSigner } from './signers.js';
import { shortStringFelt, toHex } from './utils.js';

/** Seconds, as the contract defines them. */
export const GUARDIAN_ADD_TIMELOCK_SECONDS = 172_800;
export const GUARDIAN_REMOVE_TIMELOCK_SECONDS = 86_400;
/** From initiation to finalization. */
export const GUARDIAN_RECOVERY_DELAY_SECONDS = 604_800;
/** After the delay, how long a recovery can be finalized. */
export const GUARDIAN_FINALIZE_WINDOW_SECONDS = 604_800;
/** Between two initiations. */
export const GUARDIAN_MIN_INITIATION_INTERVAL_SECONDS = 43_200;
/** The furthest an approval's expiry may lie ahead. */
export const GUARDIAN_MAX_APPROVAL_VALIDITY_SECONDS = 86_400;
export const MAX_GUARDIANS = 8;

export type GuardianRecord = { id: number; kind: string; pubkey: string[]; weight: number };
export type PendingGuardianRecovery = { readyAt: number; newKind: string; newCommitment: string; anchorAtInitiation: string; guardiansVersionAtInitiation: number; active: boolean };
/** One guardian's approval: its id and its signature in its kind's format (the bare payload, no envelope). */
export type GuardianApproval = { guardianId: number; signature: string[] };

const span = (felts: readonly string[]) => [toHex(felts.length), ...felts.map((f) => toHex(f))];

/** `propose_add_guardian(kind, pubkey, weight)`, by the account; 48 hours. The kind must be one the account accepts. */
export function proposeAddGuardianCall(account: string, kind: string, pubkey: readonly string[], weight: number): Call {
  return { contractAddress: account, entrypoint: 'propose_add_guardian', calldata: [toHex(kind), ...span(pubkey), toHex(weight)] };
}
export function executeAddGuardianCall(account: string, opId: string, kind: string, pubkey: readonly string[], weight: number): Call {
  return { contractAddress: account, entrypoint: 'execute_add_guardian', calldata: [toHex(opId), toHex(kind), ...span(pubkey), toHex(weight)] };
}
/** `propose_remove_guardian(id)`, by the account; 24 hours, or 48 for the last guardian. */
export function proposeRemoveGuardianCall(account: string, guardianId: number): Call {
  return { contractAddress: account, entrypoint: 'propose_remove_guardian', calldata: [toHex(guardianId)] };
}
export function executeRemoveGuardianCall(account: string, opId: string, guardianId: number): Call {
  return { contractAddress: account, entrypoint: 'execute_remove_guardian', calldata: [toHex(opId), toHex(guardianId)] };
}
/** `propose_guardian_threshold(threshold)`, by the account; 48 hours. */
export function proposeGuardianThresholdCall(account: string, threshold: number): Call {
  return { contractAddress: account, entrypoint: 'propose_guardian_threshold', calldata: [toHex(threshold)] };
}
export function executeGuardianThresholdCall(account: string, opId: string, threshold: number): Call {
  return { contractAddress: account, entrypoint: 'execute_guardian_threshold', calldata: [toHex(opId), toHex(threshold)] };
}
export function cancelGuardiansOpCall(account: string, opId: string): Call {
  return { contractAddress: account, entrypoint: 'cancel_guardians_op', calldata: [toHex(opId)] };
}

/**
 * `initiate_guardian_recovery(new_kind, new_pubkey, expires_at, approvals)`: anyone may send it,
 * so it is not an outside execution by the account but a plain transaction, paid by whoever
 * sends it (the backend's recovery route, or the recovering device itself).
 */
export function initiateGuardianRecoveryCall(account: string, newKind: string, newPubkey: readonly string[], expiresAt: number, approvals: readonly GuardianApproval[]): Call {
  return {
    contractAddress: account,
    entrypoint: 'initiate_guardian_recovery',
    calldata: [toHex(newKind), ...span(newPubkey), toHex(expiresAt), toHex(approvals.length), ...approvals.flatMap((a) => [toHex(a.guardianId), ...span(a.signature)])],
  };
}
/** `finalize_guardian_recovery(new_kind, new_pubkey)`: anyone, once the delay has passed and before the window closes. */
export function finalizeGuardianRecoveryCall(account: string, newKind: string, newPubkey: readonly string[]): Call {
  return { contractAddress: account, entrypoint: 'finalize_guardian_recovery', calldata: [toHex(newKind), ...span(newPubkey)] };
}
/** The owner's veto, by the account. */
export function cancelGuardianRecoveryCall(account: string): Call {
  return { contractAddress: account, entrypoint: 'cancel_guardian_recovery', calldata: [] };
}
export function clearExpiredGuardianRecoveryCall(account: string): Call {
  return { contractAddress: account, entrypoint: 'clear_expired_guardian_recovery', calldata: [] };
}

/**
 * Whether a recovery in flight can no longer be finalized: `finalize_guardian_recovery` refuses
 * after `ready_at + FINALIZE_WINDOW`, and from then on only `clear_expired_guardian_recovery`
 * moves it (contracts/src/guardians.cairo).
 */
export function guardianRecoveryExpired(recovery: PendingGuardianRecovery, now = Math.floor(Date.now() / 1000)): boolean {
  return recovery.active && now > recovery.readyAt + GUARDIAN_FINALIZE_WINDOW_SECONDS;
}

/**
 * The op kind tag and payload hash of a guardian change, from the payload recipes in
 * `guardians.cairo`: add is `poseidon('add', commitment, weight)`, remove
 * `poseidon('remove', id, commitment)`, threshold `poseidon('threshold', threshold)`.
 */
export function guardianOpPayload(op: GuardianOpArgs): { kind: string; payload: string } {
  const tag = (t: string) => shortStringFelt(t);
  if ('add' in op) return { kind: tag('ADD_GUARDIAN'), payload: hash.computePoseidonHashOnElements([tag('add'), ownerCommitment(op.add.kind, op.add.pubkey), toHex(op.add.weight)]) };
  if ('remove' in op) return { kind: tag('REMOVE_GUARDIAN'), payload: hash.computePoseidonHashOnElements([tag('remove'), toHex(op.remove.guardianId), ownerCommitment(op.remove.kind, op.remove.pubkey)]) };
  return { kind: tag('GUARDIAN_THRESHOLD'), payload: hash.computePoseidonHashOnElements([tag('threshold'), toHex(op.threshold)]) };
}

export type GuardianOpArgs = { add: { kind: string; pubkey: readonly string[]; weight: number } } | { remove: { guardianId: number; kind: string; pubkey: readonly string[] } } | { threshold: number };

/** The id the account gives the `count`-th guardian proposal (`pending_ops.cairo`): `poseidon(kind, payload, count)`. */
export function guardianOpId(op: GuardianOpArgs, count: number): string {
  const { kind, payload } = guardianOpPayload(op);
  return hash.computePoseidonHashOnElements([kind, payload, toHex(count)]);
}

/**
 * A guardian approves a recovery by signing `KamuiReader.guardianRecoveryHash(newKind, newPubkey,
 * expiresAt)` in its kind's format: a Stark key or a passkey signs the hash itself, a Starknet
 * wallet signs it wrapped in Kamui's `Approval` typed data, which is what `walletOwnerSigner`
 * does. The result is the approval's `signature`, without an envelope.
 */
export async function signGuardianApprovalWith(signer: OwnerSigner, recoveryHash: string): Promise<string[]> {
  return signer.sign(recoveryHash);
}
