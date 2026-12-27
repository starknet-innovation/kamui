import { hash } from 'starknet';
import { addGuardian, guardianThreshold, removeGuardian } from './guardians';
import { addOwner, addOwnerOfKind, loginDelay } from './owners';
import { DEFAULT_SESSION_CEILINGS, session, type SessionCeilings } from './sessions';
import { CONTRACT_BOUND, bad, empty, executionOf, singleId } from './shapes';
import { removeSpendingPolicy, setSpendingPolicy } from './spending';

function verifierClass(data: bigint[]): void {
  // Kind tag and class hash.
  if (data.length !== 2 || !data[0] || !data[1] || data[1]! >= CONTRACT_BOUND) bad();
}

type Validator = (data: bigint[], account: bigint, now: number, ceilings: SessionCeilings) => void;

// This table is the full allow-list. Each entrypoint must name its calldata validator.
const validators: Record<string, Validator> = {
  add_or_update_session_key: (data, account, now, ceilings) => session(data, account, now, false, ceilings),
  add_or_update_scoped_session_key: (data, account, now, ceilings) => session(data, account, now, true, ceilings),
  revoke_session_key: singleId,
  revoke_all_sessions: empty,
  set_spending_policy: setSpendingPolicy,
  remove_spending_policy: removeSpendingPolicy,
  add_owner: addOwner,
  add_owner_of_kind: addOwnerOfKind,
  add_owner_keep_sessions: addOwnerOfKind,
  remove_owner: singleId,
  propose_verifier_class: verifierClass,
  execute_verifier_class: executionOf(verifierClass),
  cancel_registry_op: singleId,
  propose_add_guardian: addGuardian,
  execute_add_guardian: executionOf(addGuardian),
  propose_remove_guardian: removeGuardian,
  execute_remove_guardian: executionOf(removeGuardian),
  propose_guardian_threshold: guardianThreshold,
  execute_guardian_threshold: executionOf(guardianThreshold),
  cancel_guardians_op: singleId,
  cancel_guardian_recovery: empty,
  cancel_override_recovery: empty,
  set_login_delay: loginDelay,
};

const bySelector = new Map(Object.entries(validators).map(([name, validate]) => [hash.getSelectorFromName(name), validate]));

export function validateManagementCall(account: bigint, selector: string, calldata: string[], now: number, ceilings: SessionCeilings = DEFAULT_SESSION_CEILINGS): void {
  const validate = bySelector.get('0x' + BigInt(selector).toString(16));
  if (!validate) bad();
  validate(calldata.map(BigInt), account, now, ceilings);
}

const selectors = (...names: string[]) => new Set(names.map((name) => BigInt(hash.getSelectorFromName(name))));
const REMOVAL = selectors('remove_owner');
const REVOCATION = selectors(
  'revoke_session_key',
  'revoke_all_sessions',
  'cancel_registry_op',
  'cancel_guardians_op',
  'cancel_guardian_recovery',
  'cancel_override_recovery',
  'cancel_upgrade',
);

/**
 * The separate budget of a request that only takes access away, so that earlier approvals cannot
 * leave an account unable to do it (sponsor/funding.ts). Any other call in the request, or the two
 * kinds mixed, and the `wallet` budget pays.
 */
export function protectionBudget(called: readonly string[]): 'removal' | 'revocation' | undefined {
  const only = (set: Set<bigint>) => called.length > 0 && called.every((selector) => set.has(BigInt(selector)));
  if (only(REMOVAL)) return 'removal';
  return only(REVOCATION) ? 'revocation' : undefined;
}
