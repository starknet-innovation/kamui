import { hash } from 'starknet';
import { CONTRACT_BOUND, bad, uint } from './shapes';

// Mirrors `is_blocked_selector` in contracts/src/session/interface.cairo.
const blockedScope = new Set([
  'upgrade', 'add_or_update_session_key', 'revoke_session_key', '__execute__', 'set_public_key',
  'setPublicKey', 'execute_from_outside_v2', 'set_spending_policy', 'remove_spending_policy',
  'add_or_update_scoped_session_key', 'revoke_all_sessions', 'add_owner', 'add_owner_of_kind', 'remove_owner',
  'propose_verifier_class', 'execute_verifier_class', 'propose_remove_verifier_class', 'execute_remove_verifier_class', 'cancel_registry_op',
  'propose_add_guardian', 'execute_add_guardian', 'propose_remove_guardian', 'execute_remove_guardian', 'propose_guardian_threshold',
  'execute_guardian_threshold', 'cancel_guardians_op', 'initiate_guardian_recovery', 'finalize_guardian_recovery', 'cancel_guardian_recovery',
  'clear_expired_guardian_recovery',
  '__validate__', '__validate_declare__', '__validate_deploy__', 'recover', 'prove_jwt',
  'finalize_override_recovery', 'cancel_override_recovery',
].map(name => BigInt(hash.getSelectorFromName(name)).toString()));

export function session(data: bigint[], account: bigint, now: number, scoped: boolean): void {
  if (data.length < 5 || !data[0] || !uint(data[1]!, 64) || data[1]! <= BigInt(now)
    || !uint(data[2]!, 32, true) || !uint(data[3]!, 128) || data[4]! > 64n) bad();

  // Scoped sessions carry (target, selector) pairs. Legacy sessions carry selectors only.
  const count = Number(data[4]);
  const stride = scoped ? 2 : 1;
  if ((scoped && count === 0) || data.length !== 5 + count * stride) bad();
  for (let i = 5; i < data.length; i += stride) {
    const entry = data[i + stride - 1]!;
    if (!entry || blockedScope.has(entry.toString())) bad();
    if (scoped) {
      const target = data[i]!;
      if (!target || target >= CONTRACT_BOUND || target === account) bad();
    }
  }
}
