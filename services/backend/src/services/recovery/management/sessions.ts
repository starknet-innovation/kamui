import { hash } from 'starknet';
import { HttpError } from '../../../http';
import { CONTRACT_BOUND, bad, uint } from './shapes';

// Mirrors `is_blocked_selector` in contracts/src/session/interface.cairo.
const blockedScope = new Set(
  [
    'upgrade',
    'add_or_update_session_key',
    'revoke_session_key',
    '__execute__',
    'set_public_key',
    'setPublicKey',
    'execute_from_outside_v2',
    'set_spending_policy',
    'remove_spending_policy',
    'add_or_update_scoped_session_key',
    'revoke_all_sessions',
    'add_owner',
    'add_owner_of_kind',
    'add_owner_keep_sessions',
    'remove_owner',
    'propose_verifier_class',
    'execute_verifier_class',
    'propose_remove_verifier_class',
    'execute_remove_verifier_class',
    'cancel_registry_op',
    'propose_add_guardian',
    'execute_add_guardian',
    'propose_remove_guardian',
    'execute_remove_guardian',
    'propose_guardian_threshold',
    'execute_guardian_threshold',
    'cancel_guardians_op',
    'initiate_guardian_recovery',
    'finalize_guardian_recovery',
    'cancel_guardian_recovery',
    'clear_expired_guardian_recovery',
    'propose_upgrade',
    'cancel_upgrade',
    'execute_upgrade',
    'upgrade_and_call',
    'migrate_account',
    '__validate__',
    '__validate_declare__',
    '__validate_deploy__',
    'recover',
    'prove_jwt',
    'finalize_override_recovery',
    'cancel_override_recovery',
    'set_login_delay',
  ].map((name) => BigInt(hash.getSelectorFromName(name)).toString()),
);

/**
 * Operator ceilings on the session grants the relayer pays to register. The contract accepts any
 * u64 `valid_until`, u32 `max_calls` and u128 `max_fee_per_tx` (contracts/src/session/component.cairo),
 * so without these a site could have the user approve a session that never expires with no fee cap.
 * The owner still signs every grant; this bounds what the paid route relays.
 */
export type SessionCeilings = {
  /** `valid_until` may be at most this far after now. */
  maxLifetimeSeconds: number;
  /** `max_fee_per_tx` in fri; 0 (paymaster only, interface.cairo) is always allowed. */
  maxFeeFri: bigint;
  /** `max_calls`; 0 is already refused as a shape error, the contract lets such a session do nothing. */
  maxCalls: number;
};
export const DEFAULT_SESSION_CEILINGS: SessionCeilings = {
  maxLifetimeSeconds: 30 * 24 * 3600,
  maxFeeFri: 5n * 10n ** 18n,
  maxCalls: 10_000,
};

/** WALLET_SESSION_MAX_LIFETIME_SECONDS, WALLET_SESSION_MAX_FEE_FRI (decimal or 0x hex) and WALLET_SESSION_MAX_CALLS; empty means the default. */
export function sessionCeilings(vars: Record<string, string | undefined> = process.env): SessionCeilings {
  const read = (name: string, pattern: RegExp, fallback: bigint, min: bigint, max: bigint): bigint => {
    const value = vars[name];
    if (value === undefined || value === '') return fallback;
    if (!pattern.test(value)) throw new Error(`${name} must be a whole number`);
    const parsed = BigInt(value);
    if (parsed < min || parsed > max) throw new Error(`${name} must be from ${min} to ${max}`);
    return parsed;
  };
  const whole = /^[0-9]{1,15}$/,
    fri = /^(0x[0-9a-fA-F]{1,32}|[0-9]{1,39})$/;
  return {
    maxLifetimeSeconds: Number(
      read(
        'WALLET_SESSION_MAX_LIFETIME_SECONDS',
        whole,
        BigInt(DEFAULT_SESSION_CEILINGS.maxLifetimeSeconds),
        1n,
        BigInt(Number.MAX_SAFE_INTEGER),
      ),
    ),
    maxFeeFri: read('WALLET_SESSION_MAX_FEE_FRI', fri, DEFAULT_SESSION_CEILINGS.maxFeeFri, 0n, (1n << 128n) - 1n),
    maxCalls: Number(
      read('WALLET_SESSION_MAX_CALLS', whole, BigInt(DEFAULT_SESSION_CEILINGS.maxCalls), 1n, (1n << 32n) - 1n),
    ),
  };
}

export function session(
  data: bigint[],
  account: bigint,
  now: number,
  scoped: boolean,
  ceilings: SessionCeilings = DEFAULT_SESSION_CEILINGS,
): void {
  if (
    data.length < 5 ||
    !data[0] ||
    !uint(data[1]!, 64) ||
    data[1]! <= BigInt(now) ||
    !uint(data[2]!, 32, true) ||
    !uint(data[3]!, 128) ||
    data[4]! > 64n
  )
    bad();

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

  // The shape is right; the magnitudes next: (session_key, valid_until, max_calls, max_fee_per_tx, ...).
  if (data[1]! > BigInt(now) + BigInt(ceilings.maxLifetimeSeconds)) throw new HttpError(400, 'WALLET_SESSION_TOO_LONG');
  if (data[2]! > BigInt(ceilings.maxCalls)) throw new HttpError(400, 'WALLET_SESSION_TOO_MANY_CALLS');
  if (data[3]! !== 0n && data[3]! > ceilings.maxFeeFri) throw new HttpError(400, 'WALLET_SESSION_FEE_TOO_HIGH');
}
