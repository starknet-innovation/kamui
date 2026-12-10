// The guardian recovery calls anyone may send, built here rather than imported from the SDK: the
// API image is built from services/backend alone (services/api/Dockerfile copies only this
// package), so a path into ../sdk would not exist at run time. guardian-recovery.test.ts checks
// that these match the SDK's builders (sdk/src/guardians.ts) call for call.
import { num, type BigNumberish, type Call } from 'starknet';

export type GuardianApproval = { guardianId: number; signature: string[] };

const toHex = (value: BigNumberish): string => num.toHex(value);
const span = (felts: readonly string[]) => [toHex(felts.length), ...felts.map((f) => toHex(f))];

/** `initiate_guardian_recovery(new_kind, new_pubkey, expires_at, approvals)`. */
export function initiateGuardianRecoveryCall(account: string, newKind: string, newPubkey: readonly string[], expiresAt: number, approvals: readonly GuardianApproval[]): Call {
  return {
    contractAddress: account,
    entrypoint: 'initiate_guardian_recovery',
    calldata: [toHex(newKind), ...span(newPubkey), toHex(expiresAt), toHex(approvals.length), ...approvals.flatMap((a) => [toHex(a.guardianId), ...span(a.signature)])],
  };
}

/** `finalize_guardian_recovery(new_kind, new_pubkey)`, once the delay has passed. */
export function finalizeGuardianRecoveryCall(account: string, newKind: string, newPubkey: readonly string[]): Call {
  return { contractAddress: account, entrypoint: 'finalize_guardian_recovery', calldata: [toHex(newKind), ...span(newPubkey)] };
}

/** `clear_expired_guardian_recovery()`, once the finalization window has closed. */
export function clearExpiredGuardianRecoveryCall(account: string): Call {
  return { contractAddress: account, entrypoint: 'clear_expired_guardian_recovery', calldata: [] };
}
