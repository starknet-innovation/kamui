import { expect, test } from 'bun:test';
import { describeRecoveryRow } from './recovery-status';

test('a recovery row is described with job bookkeeping and public chain data only', () => {
  const described = describeRecoveryRow({
    id: 'abcdef0123456789abcdef',
    account: '5a1b',
    finished_at: null,
    state: JSON.stringify({ status: 'running', phase: 'reconciling', transaction_hash: '0x7' }),
    intent: JSON.stringify({ kind: 'recover', transaction_hash: '0x7', sender_address: '0xa', nonce: '0x4', address: '0x5a1b', identity: 'secret-identity', proof: ['p'] }),
  });
  expect(described).toEqual({
    id: 'abcdef012345…',
    account: '0x5a1b',
    finished_at: null,
    state: { status: 'running', phase: 'reconciling', transaction_hash: '0x7' },
    intent: { kind: 'recover', transaction_hash: '0x7', sender_address: '0xa', nonce: '0x4' },
  });
  expect(JSON.stringify(described)).not.toContain('secret-identity');
});

test('a finished row with a result, and a row without an intent, print no result or identity', () => {
  const described = describeRecoveryRow({
    id: 'x'.repeat(64), account: '1', finished_at: 1765443077000,
    state: JSON.stringify({ status: 'succeeded', result: { address: '0x1', identity: 'secret-identity', transaction_hash: '0x9' } }),
    intent: null,
  });
  expect(described.finished_at).toBe(new Date(1765443077000).toISOString());
  expect(described.state).toEqual({ status: 'succeeded' });
  expect(described.intent).toBeNull();
  expect(JSON.stringify(described)).not.toContain('secret-identity');
});
