import { expect, test } from 'bun:test';
import { jobState, transition } from './job-state';
import { temporaryJobs } from './test-jobs';

const result = { address: '0x1', identity: '0x7', transaction_hash: '0x8' };
const intent = { ...result, kind: 'recover' } as const;
const row = { id: 'key', fingerprint: 'fp', account: '1', state: '{"status":"running"}', finished_at: null, intent: JSON.stringify(intent) };

test('orphan handling is determined by the durable journal, even before a public phase change', () => {
  const admitted = jobState({ ...row, intent: null });
  expect(transition(admitted, { type: 'orphaned' })).toMatchObject({ action: 'finish', status: { error: 'RECOVERY_INTERRUPTED' } });
  expect(transition(admitted, { type: 'dropConfirmed' }).action).toBe('ignore');
  expect(transition(jobState(row), { type: 'orphaned' })).toEqual({ action: 'reconcile', intent });
  const finished = jobState({ ...row, finished_at: 1, intent: null });
  expect(transition(finished, { type: 'completed', result }).action).toBe('ignore');
  expect(transition(finished, { type: 'orphaned' }).action).toBe('ignore');
});

test('a refusal survives restart and cannot be displaced by late results', () => {
  const step = transition(jobState(row), { type: 'invalidProof' });
  if (step.action !== 'recordRefusal') throw Error('expected journal write');
  const restarted = jobState({ ...row, intent: JSON.stringify(step.intent) });
  expect(restarted.phase).toBe('proofRejected');
  expect(transition(restarted, { type: 'completed', result }).action).toBe('ignore');
  expect(transition(restarted, { type: 'superseded' }).action).toBe('ignore');
  expect(transition(restarted, { type: 'orphaned' })).toEqual(transition(restarted, { type: 'settleRefusal' }));
  expect(transition(restarted, { type: 'orphaned' })).toMatchObject({
    action: 'releaseAndFinish', status: { error: 'RECOVERY_INVALID_PROOF', transaction_hash: '0x8' },
  });
});

test('a different worker result leaves the journaled hash for reconciliation', async () => {
  const jobs = temporaryJobs();
  const id = '0x' + '1'.repeat(62);
  jobs.submit(id, { account: '0x1', operation: 'relay', payload: [] }, async journal => {
    await journal.beforeSend(intent);
    return { ...result, transaction_hash: '0x9' };
  }, () => ({ status: 502, error: 'UPSTREAM_UNAVAILABLE' }));
  await Bun.sleep(0);
  expect(jobs.status(id)).toEqual({ status: 'running', phase: 'reconciling', transaction_hash: '0x8' });
  await jobs.reconcile({ getTransactionReceipt: async () => ({ execution_status: 'SUCCEEDED', finality_status: 'ACCEPTED_ON_L2' }) } as any);
  expect(jobs.status(id)).toEqual({ status: 'succeeded', result });
});
