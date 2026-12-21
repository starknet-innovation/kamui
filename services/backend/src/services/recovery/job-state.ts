// The journal is authoritative. The public "running" status alone cannot distinguish
// work that never sent, a signed transaction, and a refusal awaiting debit settlement.
import type { RecoveryStatus, TransactionIntent } from './jobs';
import type { RecoveryRow } from './job-runner';
import type { RecoverResult } from './recover';

export type JobState =
  | { phase: 'finished' }
  | { phase: 'admitted' }
  | { phase: 'journaled' | 'reconciling'; intent: TransactionIntent }
  | { phase: 'proofRejected'; intent: TransactionIntent };

export function jobState(row: RecoveryRow): JobState {
  if (row.finished_at !== null) return { phase: 'finished' };
  const status: RecoveryStatus = JSON.parse(row.state);
  if (status.status !== 'running') throw new Error('RECOVERY_STATE_INCONSISTENT');
  if (row.intent === null) {
    if (status.phase) throw new Error('RECOVERY_STATE_INCONSISTENT');
    return { phase: 'admitted' };
  }
  const intent: TransactionIntent = JSON.parse(row.intent);
  if (intent.kind === 'recover' && intent.verdict === 'invalid_proof') return { phase: 'proofRejected', intent };
  return { phase: status.phase === 'reconciling' ? 'reconciling' : 'journaled', intent };
}

export type TerminalStatus = Exclude<RecoveryStatus, { status: 'running' }>;
export type NoFeeStatus =
  | { status: 'failed'; error: 'RECOVERY_INVALID_PROOF'; httpStatus: 400; transaction_hash: string }
  | { status: 'failed'; error: 'RECOVERY_INTERRUPTED'; httpStatus: 409; transaction_hash: string };

type Event =
  | { type: 'completed'; result: RecoverResult }
  | { type: 'failedBeforeSend'; error: string; httpStatus: number }
  | { type: 'orphaned' | 'uncertain' | 'invalidProof' | 'settleRefusal' | 'accepted' | 'reverted' | 'dropConfirmed' | 'superseded' };

export type Transition =
  | { action: 'finish'; status: TerminalStatus }
  | { action: 'releaseAndFinish'; status: NoFeeStatus }
  | { action: 'reconcile'; intent: TransactionIntent }
  | { action: 'recordRefusal'; intent: TransactionIntent }
  | { action: 'ignore' };

// Only a durable refusal or a confirmed drop can release a debit. An unknown
// outcome keeps the job open. Every write is conditional on the original row.
export function transition(state: JobState, event: Event): Transition {
  if (state.phase === 'finished') return { action: 'ignore' };
  if (state.phase === 'proofRejected') {
    if (event.type !== 'settleRefusal' && event.type !== 'orphaned') return { action: 'ignore' };
    return { action: 'releaseAndFinish', status: { status: 'failed', error: 'RECOVERY_INVALID_PROOF', httpStatus: 400, transaction_hash: state.intent.transaction_hash } };
  }
  if (state.phase === 'admitted') {
    switch (event.type) {
      case 'completed': return { action: 'finish', status: { status: 'succeeded', result: event.result } };
      case 'failedBeforeSend': return { action: 'finish', status: { status: 'failed', error: event.error, httpStatus: event.httpStatus } };
      case 'orphaned': return { action: 'finish', status: { status: 'failed', error: 'RECOVERY_INTERRUPTED', httpStatus: 409 } };
      default: return { action: 'ignore' };
    }
  }
  const { intent } = state;
  const { address, identity, transaction_hash } = intent;
  switch (event.type) {
    case 'completed':
      if (BigInt(event.result.transaction_hash) !== BigInt(transaction_hash)) return { action: 'reconcile', intent };
      return { action: 'finish', status: { status: 'succeeded', result: event.result } };
    case 'orphaned':
    case 'uncertain': return { action: 'reconcile', intent };
    case 'invalidProof': return intent.kind === 'recover'
      ? { action: 'recordRefusal', intent: { ...intent, verdict: 'invalid_proof' } }
      : { action: 'reconcile', intent };
    case 'accepted':
      // A legacy deployment alone did not complete recovery.
      return intent.kind === 'recover' || intent.kind === 'prepare'
        ? { action: 'finish', status: { status: 'succeeded', result: { address, identity, transaction_hash } } }
        : { action: 'finish', status: { status: 'failed', error: 'RECOVERY_INTERRUPTED', httpStatus: 409, transaction_hash } };
    case 'reverted': return { action: 'finish', status: { status: 'failed', error: 'RECOVERY_REVERTED', httpStatus: 400, transaction_hash } };
    case 'superseded': return { action: 'finish', status: { status: 'failed', error: 'RECOVERY_SUPERSEDED', httpStatus: 409, transaction_hash } };
    case 'dropConfirmed': return { action: 'releaseAndFinish', status: { status: 'failed', error: 'RECOVERY_INTERRUPTED', httpStatus: 409, transaction_hash } };
    case 'failedBeforeSend':
    case 'settleRefusal': return { action: 'ignore' };
  }
}
