import { expect, test } from 'bun:test';
import { hash } from 'starknet';
import { validateManagementCall } from './index';

const now = 100;
const account = 0x123n;
const ping = BigInt(hash.getSelectorFromName('ping'));
const session = [1n, 101n, 1n, 0n];

// Exercise every selector independently of the dispatch table, including the zero-based
// guardian index and the different scope layouts used by the two session entrypoints.
const cases: [string, bigint[], bigint[]][] = [
  ['add_or_update_session_key', [...session, 0n], [...session, 1n, BigInt(hash.getSelectorFromName('upgrade'))]],
  ['add_or_update_scoped_session_key', [...session, 1n, 2n, ping], [...session, 0n]],
  ['revoke_session_key', [1n], [0n]],
  ['revoke_all_sessions', [], [1n]],
  ['set_spending_policy', [1n, 2n, 0n, 0n, 1n, 0n, 0n], [1n, 2n, 0n, 0n, 0n, 0n, 0n]],
  ['remove_spending_policy', [1n, 2n], [1n, 1n << 251n]],
  ['add_owner', [1n, 2n, 3n, 4n], [1n, 1n, 3n, 4n]],
  ['add_owner_of_kind', [1n, 1n, 2n, 2n, 3n, 4n], [1n, 1n, 2n, 1n, 3n]],
  ['remove_owner', [1n], [0n]],
  ['propose_verifier_class', [1n, 2n], [1n, 1n << 251n]],
  ['execute_verifier_class', [1n, 2n, 3n], [0n, 2n, 3n]],
  ['cancel_registry_op', [1n], [0n]],
  ['propose_add_guardian', [1n, 1n, 2n, 255n], [1n, 1n, 2n, 256n]],
  ['execute_add_guardian', [1n, 1n, 1n, 2n, 1n], [1n, 1n, 1n, 0n, 1n]],
  ['propose_remove_guardian', [0n], [1n << 32n]],
  ['execute_remove_guardian', [1n, 0n], [0n, 0n]],
  ['propose_guardian_threshold', [255n], [0n]],
  ['execute_guardian_threshold', [1n, 1n], [1n, 256n]],
  ['cancel_guardians_op', [1n], [0n]],
  ['cancel_guardian_recovery', [], [1n]],
];

for (const [name, valid, invalid] of cases) {
  test(`wallet management dispatches ${name} to its calldata validator`, () => {
    const selector = hash.getSelectorFromName(name);
    const validate = (data: bigint[]) => validateManagementCall(account, selector, data.map(String), now);
    expect(() => validate(valid)).not.toThrow();
    expect(() => validate(invalid)).toThrow('WALLET_CALL_NOT_ALLOWED');
    expect(() => validate([...valid, 0n])).toThrow('WALLET_CALL_NOT_ALLOWED');
  });
}

test('an unrelated selector cannot use session-shaped calldata', () => {
  expect(() => validateManagementCall(account, String(ping), [...session, 0n].map(String), now))
    .toThrow('WALLET_CALL_NOT_ALLOWED');
});
