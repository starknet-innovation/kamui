import { expect, test } from 'bun:test';
import { GUARDIAN_FINALIZE_WINDOW_SECONDS, OWNER_KINDS, ownerCommitment } from '../sdk/src';
import { recoveryStatus, restoreRecovery, storedRecovery } from './src/guardian-recovery-state';

const device = { account: '0x1', chainId: '0x2', classHash: '0x3', device: { publicKey: '0x4', privateKey: '0x5' } };
const approval = { expiresAt: 100, recoveryNonce: 7 };
const submitted = { ...device, ...approval, phase: 'submitted' as const, transactionHash: '0x6' };
const pending = {
  active: true, readyAt: 200, newKind: OWNER_KINDS.STARK, newCommitment: ownerCommitment(OWNER_KINDS.STARK, [device.device.publicKey]),
  anchorAtInitiation: '0x0', guardiansVersionAtInitiation: 1,
};
const inactive = { ...pending, active: false };

test('older vault records retain their key and only the evidence they actually have', () => {
  const legacy = restoreRecovery({ ...device, readyAt: 0 });
  expect(legacy).toEqual({ ...device, phase: 'legacy' });
  expect(recoveryStatus(legacy, inactive, false, 500)).toEqual({ phase: 'uncertain' });
  const observed = restoreRecovery({ ...device, readyAt: 200 });
  expect(recoveryStatus(observed, inactive, false, 500)).toEqual({ phase: 'ended' });
  expect(restoreRecovery({ ...device, ...approval, readyAt: 0 })).toEqual({ ...device, ...approval, phase: 'initiating' });
  expect(restoreRecovery({ ...device, ...approval, readyAt: 0, transactionHash: '0x6' })).toEqual(submitted);
  expect(restoreRecovery(submitted)).toEqual(submitted);
});

test('only a matching recovery opens the finalization window, with both endpoints inclusive', () => {
  const end = pending.readyAt + GUARDIAN_FINALIZE_WINDOW_SECONDS;
  expect(recoveryStatus(submitted, pending, false, 199)).toEqual({ phase: 'waiting', readyAt: 200 });
  for (const now of [200, end]) expect(recoveryStatus(submitted, pending, false, now).phase).toBe('finalizable');
  expect(recoveryStatus(submitted, pending, false, end + 1).phase).toBe('expired');
  expect(recoveryStatus(submitted, { ...pending, newCommitment: '0xa' }, false, 200).phase).toBe('uncertain');
  expect(recoveryStatus(submitted, pending, true, end + 1).phase).toBe('completed');
});

test('local time alone never settles an initiation, and a confirmed owner takes precedence', () => {
  const check = (nonce: number, timestamp: number, acceptedRevert = false, owner = false) =>
    recoveryStatus(submitted, inactive, owner, 500, { nonce, timestamp, acceptedRevert }).phase;
  expect(check(7, 99)).toBe('uncertain');
  expect(check(7, 100)).toBe('ended');
  expect(check(8, 99)).toBe('ended');
  expect(check(7, 99, true)).toBe('ended');
  expect(check(8, 100, false, true)).toBe('completed');
});

test('older builds can read the approval, transaction and observation after a rollback', () => {
  const initiating = { ...device, ...approval, phase: 'initiating' as const };
  const observed = { ...submitted, phase: 'observed' as const, readyAt: 200 };
  for (const record of [initiating, submitted, observed]) {
    const stored = storedRecovery(record);
    expect(stored.readyAt).toBe(record.phase === 'observed' ? 200 : 0);
    expect(stored).toMatchObject(approval);
    if (record.phase !== 'initiating') expect(stored.transactionHash).toBe('0x6');
    expect(restoreRecovery(stored)).toEqual(record);
  }
});

test('a request to guardians elsewhere keeps its approvals, and is told from one that was sent', () => {
  const asked = { recoveryHash: '0x9', approvals: [{ guardianId: 1, signature: ['0x1', '0x2'] }] };
  for (const phase of ['asking', 'initiating'] as const) {
    const record = { ...device, ...approval, phase, asked };
    const stored = storedRecovery(record);
    expect(restoreRecovery(stored)).toEqual(record);
    // An older page has no idea of `asked`: it sees an initiation that may still arrive, and keeps the key.
    expect(stored).toMatchObject({ ...device, ...approval, readyAt: 0 });
    expect(stored).not.toHaveProperty('phase');
    // Only the chain ends either of them.
    expect(recoveryStatus(record, inactive, false, 500)).toEqual({ phase: 'uncertain', expiresAt: 100 });
    expect(recoveryStatus(record, inactive, false, 500, { nonce: 8, timestamp: 50 }).phase).toBe('ended');
  }
});
