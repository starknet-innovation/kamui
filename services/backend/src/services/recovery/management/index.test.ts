import { expect, test } from 'bun:test';
import { hash } from 'starknet';
import { validateManagementCall } from './index';
import { DEFAULT_SESSION_CEILINGS, sessionCeilings } from './sessions';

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
  ['cancel_override_recovery', [], [1n]],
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
  expect(() => validateManagementCall(account, String(ping), [...session, 0n].map(String), now)).toThrow(
    'WALLET_CALL_NOT_ALLOWED',
  );
});

test('session grants are bounded by the operator ceilings: lifetime, calls and fee', () => {
  const grant = (validUntil: bigint, maxCalls: bigint, maxFee: bigint) =>
    [1n, validUntil, maxCalls, maxFee, 0n].map(String);
  const selector = hash.getSelectorFromName('add_or_update_session_key');
  const validate = (data: string[], ceilings = DEFAULT_SESSION_CEILINGS) =>
    validateManagementCall(account, selector, data, now, ceilings);
  const lifetime = BigInt(DEFAULT_SESSION_CEILINGS.maxLifetimeSeconds);
  const calls = BigInt(DEFAULT_SESSION_CEILINGS.maxCalls);
  const fee = DEFAULT_SESSION_CEILINGS.maxFeeFri;
  // At the ceilings: allowed. A zero fee (paymaster only) always is.
  expect(() => validate(grant(BigInt(now) + lifetime, calls, fee))).not.toThrow();
  expect(() => validate(grant(BigInt(now) + lifetime, calls, 0n))).not.toThrow();
  expect(() => validate(grant(BigInt(now) + lifetime + 1n, 1n, 0n))).toThrow('WALLET_SESSION_TOO_LONG');
  expect(() => validate(grant(101n, calls + 1n, 0n))).toThrow('WALLET_SESSION_TOO_MANY_CALLS');
  expect(() => validate(grant(101n, 1n, fee + 1n))).toThrow('WALLET_SESSION_FEE_TOO_HIGH');
  // Shape refusals keep their code: zero calls and a fee past u128 are not ceilings.
  expect(() => validate(grant(101n, 0n, 0n))).toThrow('WALLET_CALL_NOT_ALLOWED');
  expect(() => validate(grant(101n, 1n, 1n << 128n))).toThrow('WALLET_CALL_NOT_ALLOWED');
  // Operator ceilings replace the defaults, on the scoped entrypoint too.
  const tight = { maxLifetimeSeconds: 10, maxFeeFri: 7n, maxCalls: 3 };
  expect(() => validate(grant(110n, 3n, 7n), tight)).not.toThrow();
  expect(() => validate(grant(111n, 3n, 7n), tight)).toThrow('WALLET_SESSION_TOO_LONG');
  expect(() => validate(grant(110n, 4n, 7n), tight)).toThrow('WALLET_SESSION_TOO_MANY_CALLS');
  expect(() => validate(grant(110n, 3n, 8n), tight)).toThrow('WALLET_SESSION_FEE_TOO_HIGH');
  const scoped = hash.getSelectorFromName('add_or_update_scoped_session_key');
  const scopedGrant = [1n, 111n, 1n, 0n, 1n, 2n, ping].map(String);
  expect(() => validateManagementCall(account, scoped, scopedGrant, now, tight)).toThrow('WALLET_SESSION_TOO_LONG');
  // Shape before magnitude: a blocked selector in an over-long grant is still WALLET_CALL_NOT_ALLOWED.
  const blocked = [1n, 111n, 1n, 0n, 1n, BigInt(hash.getSelectorFromName('upgrade'))].map(String);
  expect(() => validate(blocked, tight)).toThrow('WALLET_CALL_NOT_ALLOWED');
});

test('session ceilings come from the environment, with defaults and startup refusals', () => {
  expect(DEFAULT_SESSION_CEILINGS).toEqual({
    maxLifetimeSeconds: 2_592_000,
    maxFeeFri: 5_000_000_000_000_000_000n,
    maxCalls: 10_000,
  });
  expect(sessionCeilings({})).toEqual(DEFAULT_SESSION_CEILINGS);
  const empty = {
    WALLET_SESSION_MAX_LIFETIME_SECONDS: '',
    WALLET_SESSION_MAX_FEE_FRI: '',
    WALLET_SESSION_MAX_CALLS: '',
  };
  expect(sessionCeilings(empty)).toEqual(DEFAULT_SESSION_CEILINGS);
  const set = {
    WALLET_SESSION_MAX_LIFETIME_SECONDS: '86400',
    WALLET_SESSION_MAX_FEE_FRI: '0x1',
    WALLET_SESSION_MAX_CALLS: '500',
  };
  expect(sessionCeilings(set)).toEqual({ maxLifetimeSeconds: 86_400, maxFeeFri: 1n, maxCalls: 500 });
  expect(sessionCeilings({ WALLET_SESSION_MAX_FEE_FRI: '0' }).maxFeeFri).toBe(0n);
  expect(sessionCeilings({ WALLET_SESSION_MAX_FEE_FRI: `0x${'f'.repeat(32)}` }).maxFeeFri).toBe((1n << 128n) - 1n);
  const bad = [
    { WALLET_SESSION_MAX_LIFETIME_SECONDS: '0' },
    { WALLET_SESSION_MAX_LIFETIME_SECONDS: '-1' },
    { WALLET_SESSION_MAX_LIFETIME_SECONDS: '1.5' },
    { WALLET_SESSION_MAX_CALLS: '0' },
    { WALLET_SESSION_MAX_CALLS: String(1n << 32n) },
    { WALLET_SESSION_MAX_FEE_FRI: 'five' },
    { WALLET_SESSION_MAX_FEE_FRI: `0x${'f'.repeat(33)}` },
  ];
  for (const vars of bad) expect(() => sessionCeilings(vars)).toThrow(/^WALLET_SESSION_/);
});

test('a session grant for any entry point the contract blocks is refused, whatever the list says here', async () => {
  const source = await Bun.file(`${import.meta.dir}/../../../../../../contracts/src/session/interface.cairo`).text();
  const body = source.slice(source.indexOf('pub fn is_blocked_selector'));
  const blocked = [...body.matchAll(/selector!\("([^"]+)"\)/g)].map((match) => match[1]!);
  expect(blocked).toContain('propose_upgrade');
  const grant = hash.getSelectorFromName('add_or_update_session_key');
  for (const name of blocked) {
    const data = [1n, 101n, 1n, 0n, 1n, BigInt(hash.getSelectorFromName(name))].map(String);
    expect(() => validateManagementCall(account, grant, data, now, DEFAULT_SESSION_CEILINGS)).toThrow(
      'WALLET_CALL_NOT_ALLOWED',
    );
  }
});

test('the version 2 calls: a key added with the sessions kept, and a waiting period in range', () => {
  const allowed = (name: string, data: bigint[]) => () =>
    validateManagementCall(account, hash.getSelectorFromName(name), data.map(String), now);
  expect(allowed('add_owner_keep_sessions', [1n, 1n, 5n, 2n, 6n, 7n])).not.toThrow();
  expect(allowed('add_owner_keep_sessions', [1n, 1n, 5n, 2n, 6n])).toThrow('WALLET_CALL_NOT_ALLOWED');
  for (const delay of [0n, 86_400n, 604_800n]) expect(allowed('set_login_delay', [delay])).not.toThrow();
  for (const data of [[], [1n], [86_399n], [604_801n], [0n, 0n]])
    expect(allowed('set_login_delay', data)).toThrow('WALLET_CALL_NOT_ALLOWED');
});
