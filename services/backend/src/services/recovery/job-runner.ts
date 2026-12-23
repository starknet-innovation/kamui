// One recovery state machine for SQLite and PostgreSQL. Storage failures leave admission
// locked: a failed journal write is never permission to broadcast or repeat a payment.
import { RpcError, type RpcProvider } from 'starknet';
import { metrics } from '../../metrics';
import { errorCode, log } from '../../log';
import { ConfirmedInvalidProof, ConfirmedTransactionReverted } from './transaction';
import type { RecoverResult } from './recover';
import type { RecoveryJournal, TransactionIntent } from './jobs';
import { transactionUnknown, type FillNonce } from './nonce-filler';
import { jobState, transition, type Transition, type TerminalStatus, type NoFeeStatus } from './job-state';

export type Awaitable<T> = T | Promise<T>;
/** A provider bound to one RPC endpoint, with no per-request fallback. */
export type DropCheckProvider = Pick<RpcProvider, 'getTransactionReceipt' | 'getNonceForAddress' | 'getTransactionStatus'>;
type Receipt = Awaited<ReturnType<RpcProvider['getTransactionReceipt']>>;
type DropWatch =
  | { phase: 'unknown'; hash: string; lastChecked: number }
  | { phase: 'suspected'; hash: string; firstSeen: number; lastChecked: number }
  /** Unknown to the node while its nonce is still the next one. Its own clock: never counts towards `suspected`. */
  | { phase: 'unused'; hash: string; firstSeen: number; lastChecked: number };
export type RecoveryRow = { id: string; fingerprint: string; account: string; state: string; finished_at: number | null; intent: string | null };
/** How long a transaction must keep looking dropped before its job is finished. */
export const DROP_CONFIRM_MS = 10 * 60_000;
/** Minimum time between two drop checks of the same job. */
export const DROP_CHECK_INTERVAL_MS = 60_000;

export interface RecoveryPersistence {
  row(key: string): Awaitable<RecoveryRow | null>;
  unfinished(): Awaitable<RecoveryRow[]>;
  setIntent(key: string, intent: TransactionIntent): Awaitable<void>;
  markReconciling(row: RecoveryRow, hash: string): Awaitable<boolean>;
  recordProofRejection(row: RecoveryRow, intent: string): Awaitable<boolean>;
  finishWithoutFee(row: RecoveryRow, state: NoFeeStatus, now: number): Awaitable<boolean>;
  finishExpected(row: RecoveryRow, state: TerminalStatus, now: number): Awaitable<boolean>;
}
export type RecoveryWork = (journal: RecoveryJournal) => Promise<RecoverResult>;
export type RecoveryFailure = (error: unknown) => { status: number; error: string };

export class RecoveryJobRunner {
  readonly active = new Set<string>();
  private reconciling = new Set<string>();
  private pendingAdmissions = new Map<string, number>();
  reserve(key: string): () => void {
    this.pendingAdmissions.set(key, (this.pendingAdmissions.get(key) ?? 0) + 1);
    return () => {
      const remaining = (this.pendingAdmissions.get(key) ?? 1) - 1;
      if (remaining) this.pendingAdmissions.set(key, remaining); else this.pendingAdmissions.delete(key);
    };
  }
  constructor(private store: RecoveryPersistence, private now: () => number) {}

  start(key: string, work: RecoveryWork, failure: RecoveryFailure): void {
    this.active.add(key);
    metrics.recoveryJobs.inc({ result: 'accepted' });
    const journal: RecoveryJournal = {
      beforeSend: (intent) => this.store.setIntent(key, intent),
    };
    void Promise.resolve().then(() => work(journal)).then(
      async (result) => {
        const row = await this.store.row(key);
        if (row) await this.apply(row, transition(jobState(row), { type: 'completed', result }));
      },
      async (error) => {
        const row = await this.store.row(key);
        if (!row) return;
        const state = jobState(row);
        if (state.phase === 'finished' || state.phase === 'proofRejected') return;
        if (state.phase === 'admitted') {
          const described = failure(error);
          await this.apply(row, transition(state, { type: 'failedBeforeSend', error: described.error, httpStatus: described.status }));
          return;
        }
        const { intent } = state;
        if ((error instanceof ConfirmedInvalidProof || error instanceof ConfirmedTransactionReverted)
          && BigInt(error.transactionHash) === BigInt(intent.transaction_hash)) {
          await this.apply(row, transition(state, { type: error instanceof ConfirmedInvalidProof ? 'invalidProof' : 'reverted' }));
          return;
        }
        // Missing/timeout/rejection does not prove that this hash was never accepted.
        log('warn', 'recovery_send_uncertain', { tx: intent.transaction_hash, error: errorCode(error), rpc_code: typeof (error as { code?: unknown })?.code === 'number' ? (error as { code: number }).code : undefined });
        await this.apply(row, transition(state, { type: 'uncertain' }));
      },
    ).catch(() => {
      // No payload/error text: a driver error may contain connection credentials or values.
      log('error', 'recovery_journal_write_failed');
    }).finally(() => { this.active.delete(key); });
  }

  private async apply(row: RecoveryRow, step: Transition): Promise<boolean> {
    switch (step.action) {
      case 'ignore': return false;
      case 'reconcile': return this.store.markReconciling(row, step.intent.transaction_hash);
      case 'recordRefusal': {
        const intent = JSON.stringify(step.intent);
        if (!await this.store.recordProofRejection(row, intent)) return false;
        // A crash between writes resumes from the durable verdict.
        const refused = { ...row, intent };
        return this.apply(refused, transition(jobState(refused), { type: 'settleRefusal' }));
      }
      case 'finish':
      case 'releaseAndFinish': {
        const changed = step.action === 'releaseAndFinish'
          ? await this.store.finishWithoutFee(row, step.status, this.now())
          : await this.store.finishExpected(row, step.status, this.now());
        if (changed) metrics.recoveryJobs.inc({ result: step.status.status });
        return changed;
      }
    }
  }

  /**
   * Reconcile only orphaned tasks. Never broadcast, re-prove or trust an owner claim.
   *
   * A journaled transaction that the node does not know keeps the account locked, because it may
   * still land. It is finished as RECOVERY_INTERRUPTED only once it can never land: the node answers
   * TXN_HASH_NOT_FOUND and the sender's nonce, read before that answer from the same endpoint
   * (`dropCheck`), is already past the nonce the transaction was signed with, so another transaction
   * has used that nonce. One endpoint can still be a load balancer over nodes at different heights,
   * so this must hold on every check for DROP_CONFIRM_MS (checks at most every DROP_CHECK_INTERVAL_MS)
   * before the job is finished and its funding debit released. Without `dropCheck`, on any other
   * answer, or for an intent without a nonce the lock stays (resolveSuperseded is the operator path).
   *
   * With `fillNonce` (RELAYER_NONCE_FILLER), a transaction unknown to the node for DROP_CONFIRM_MS
   * while the sender's nonce still equals its own is handed to it (nonce-filler.ts). That never
   * finishes the job: once the nonce is used, the check above runs its own full window.
   */
  async reconcile(provider: Pick<RpcProvider, 'getTransactionReceipt'>, key?: string, dropCheck?: DropCheckProvider, fillNonce?: FillNonce): Promise<void> {
    const single = key === undefined ? null : await this.store.row(key);
    const rows = key === undefined ? await this.store.unfinished() : single && single.finished_at === null ? [single] : [];
    if (key === undefined) {
      const open = new Set(rows.map((row) => row.id));
      for (const id of [...this.dropWatch.keys()]) if (!open.has(id)) this.dropWatch.delete(id);
      for (const id of [...this.waitingReason.keys()]) if (!open.has(id)) this.waitingReason.delete(id);
    }
    await Promise.all(rows.map((row) => this.reconcileRow(row, provider, dropCheck, fillNonce)));
  }

  private async reconcileRow(row: RecoveryRow, provider: Pick<RpcProvider, 'getTransactionReceipt'>, dropCheck: DropCheckProvider | undefined, fillNonce: FillNonce | undefined): Promise<void> {
    if (this.active.has(row.id) || this.pendingAdmissions.has(row.id) || this.reconciling.has(row.id)) return;
    this.reconciling.add(row.id);
    try {
      await this.reconcileOrphan(row, provider, dropCheck, fillNonce);
    } finally { this.reconciling.delete(row.id); }
  }

  private async reconcileOrphan(row: RecoveryRow, provider: Pick<RpcProvider, 'getTransactionReceipt'>, dropCheck: DropCheckProvider | undefined, fillNonce: FillNonce | undefined): Promise<void> {
    const step = transition(jobState(row), { type: 'orphaned' });
    if (!await this.apply(row, step) || step.action !== 'reconcile') return;
    const { intent } = step;
    const read = await this.readReceipt(row, intent, provider, dropCheck, fillNonce);
    if (read === null) return;
    await this.settleReceipt(row, intent, read.receipt);
  }

  /** The journaled transaction's receipt, or null when this pass decides nothing more. */
  private async readReceipt(row: RecoveryRow, intent: TransactionIntent, provider: Pick<RpcProvider, 'getTransactionReceipt'>, dropCheck: DropCheckProvider | undefined, fillNonce: FillNonce | undefined): Promise<{ receipt: Receipt } | null> {
    try {
      const receipt = await provider.getTransactionReceipt(intent.transaction_hash);
      // The transaction is visible again (even pre-confirmed): any drop window starts over.
      this.dropWatch.delete(row.id);
      return { receipt };
    }
    catch (error) {
      return this.receiptMissing(row, intent, error, dropCheck, fillNonce);
    }
  }

  private async receiptMissing(row: RecoveryRow, intent: TransactionIntent, error: unknown, dropCheck: DropCheckProvider | undefined, fillNonce: FillNonce | undefined): Promise<{ receipt: Receipt } | null> {
    const notFound = error instanceof RpcError && error.isType('TXN_HASH_NOT_FOUND');
    // Status polls pass no dropCheck: they must not reset or advance the drop window.
    if (!notFound || !dropCheck) {
      if (!notFound) this.dropWatch.delete(row.id);
      this.noteWaiting(row.id, intent, undefined, errorCode(error));
      return null;
    }
    const now = this.now();
    const previous = this.dropWatch.get(row.id);
    const watch = previous?.hash === intent.transaction_hash ? previous : undefined;
    if (watch && now - watch.lastChecked < DROP_CHECK_INTERVAL_MS) return null;
    const dropped = await this.checkDropped(intent, dropCheck, fillNonce !== undefined);
    if (dropped.state === 'found') {
      this.dropWatch.delete(row.id);
      return { receipt: dropped.receipt };
    }
    if (dropped.state === 'dropped') {
      await this.droppedSeen(row, intent, watch, now, dropped.senderNonce);
      return null;
    }
    if (dropped.state === 'unused' && fillNonce) {
      await this.unusedSeen(row, intent, watch, now, dropped.senderNonce, errorCode(error), fillNonce);
      return null;
    }
    this.dropWatch.set(row.id, { phase: 'unknown', hash: intent.transaction_hash, lastChecked: now });
    this.noteWaiting(row.id, intent, dropped.senderNonce, errorCode(error));
    return null;
  }

  private async droppedSeen(row: RecoveryRow, intent: TransactionIntent, watch: DropWatch | undefined, now: number, senderNonce: bigint): Promise<void> {
    const firstSeen = watch?.phase === 'suspected' ? watch.firstSeen : now;
    if (now - firstSeen < DROP_CONFIRM_MS) {
      this.dropWatch.set(row.id, { phase: 'suspected', hash: intent.transaction_hash, firstSeen, lastChecked: now });
      this.noteWaiting(row.id, intent, senderNonce, 'DROP_SUSPECTED');
      return;
    }
    this.dropWatch.delete(row.id);
    log('warn', 'recovery_transaction_dropped', { tx: intent.transaction_hash });
    await this.apply(row, transition({ phase: 'reconciling', intent } as const, { type: 'dropConfirmed' }));
  }

  /** The nonce is still free: after a full window, one filler attempt. The window then restarts, which also paces repeats. */
  private async unusedSeen(row: RecoveryRow, intent: TransactionIntent, watch: DropWatch | undefined, now: number, senderNonce: bigint, reason: string, fillNonce: FillNonce): Promise<void> {
    const firstSeen = watch?.phase === 'unused' ? watch.firstSeen : now;
    const due = now - firstSeen >= DROP_CONFIRM_MS;
    this.dropWatch.set(row.id, { phase: 'unused', hash: intent.transaction_hash, firstSeen: due ? now : firstSeen, lastChecked: now });
    this.noteWaiting(row.id, intent, senderNonce, reason);
    if (!due) return;
    // One failing filler must not stop the other rows of this pass.
    try { await fillNonce(intent); } catch (error) { log('error', 'relayer_filler_failed', { tx: intent.transaction_hash, error: errorCode(error) }); }
  }

  private async settleReceipt(row: RecoveryRow, intent: TransactionIntent, receipt: Receipt): Promise<void> {
    if (!('finality_status' in receipt) || !['ACCEPTED_ON_L2', 'ACCEPTED_ON_L1'].includes(receipt.finality_status)) {
      this.noteWaiting(row.id, intent, undefined, 'finality_status' in receipt ? String(receipt.finality_status) : 'NO_FINALITY');
      return;
    }
    const state = { phase: 'reconciling', intent } as const;
    if ('execution_status' in receipt && receipt.execution_status === 'SUCCEEDED') {
      await this.apply(row, transition(state, { type: 'accepted' }));
    } else if ('execution_status' in receipt && receipt.execution_status === 'REVERTED') {
      await this.apply(row, transition(state, { type: 'reverted' }));
    }
  }

  /**
   * Whether a journaled transaction provably can never land. Both reads go to `dropCheck`, a provider
   * bound to one endpoint (no fallback): with a per-request fallback the nonce could come from an
   * up-to-date node and the "not found" from a lagging one. The nonce is read first, so on one node a
   * transaction that lands in between shows up in the receipt read. Without `dropCheck`, or on any
   * other answer, nothing is decided.
   */
  private async checkDropped(intent: TransactionIntent, dropCheck: DropCheckProvider | undefined, watchUnused: boolean):
    Promise<{ state: 'dropped' | 'unused'; senderNonce: bigint } | { state: 'found'; receipt: Receipt } | { state: 'unknown'; senderNonce?: bigint }> {
    if (!dropCheck || !intent.sender_address || intent.nonce === undefined) return { state: 'unknown' };
    let senderNonce: bigint;
    try { senderNonce = BigInt(await dropCheck.getNonceForAddress(intent.sender_address, 'latest')); } catch { return { state: 'unknown' }; }
    try { return { state: 'found', receipt: await dropCheck.getTransactionReceipt(intent.transaction_hash) }; }
    catch (error) {
      const notFound = error instanceof RpcError && error.isType('TXN_HASH_NOT_FOUND');
      if (notFound && senderNonce > BigInt(intent.nonce)) return { state: 'dropped', senderNonce };
      // A transaction still in the pool has a status but no receipt: only an unknown status counts.
      if (notFound && watchUnused && senderNonce === BigInt(intent.nonce)
        && await transactionUnknown(dropCheck, intent.transaction_hash).catch(() => false)) return { state: 'unused', senderNonce };
      return { state: 'unknown', senderNonce };
    }
  }

  /** Unfinished jobs whose transaction looked dropped (firstSeen) and when each was last checked. */
  private readonly dropWatch = new Map<string, DropWatch>();
  private readonly waitingReason = new Map<string, string>();

  /**
   * Which transaction keeps an account locked, and why: logged when the reason changes. Public chain
   * data only (hash, sender, nonces); never the request, the proof or the identity.
   */
  private noteWaiting(id: string, intent: TransactionIntent, senderNonce: bigint | undefined, reason: string): void {
    if (this.waitingReason.get(id) === reason) return;
    this.waitingReason.set(id, reason);
    log('warn', 'recovery_reconcile_waiting', { tx: intent.transaction_hash, kind: intent.kind, sender: intent.sender_address,
      intent_nonce: intent.nonce, sender_nonce: senderNonce === undefined ? undefined : `0x${senderNonce.toString(16)}`, reason });
  }

  /** API must be stopped before operator resolution. Compare-and-swap still protects stale snapshots. */
  async resolveSuperseded(originalHash: string, replacementHash: string, provider: Pick<RpcProvider, 'getTransactionReceipt' | 'getTransactionByHash'>): Promise<void> {
    if (BigInt(originalHash) === BigInt(replacementHash)) throw new Error('REPLACEMENT_MUST_DIFFER');
    const row = (await this.store.unfinished()).find((row) => row.intent && BigInt((JSON.parse(row.intent) as TransactionIntent).transaction_hash) === BigInt(originalHash));
    if (!row) throw new Error('RECOVERY_INTENT_NOT_FOUND');
    if (this.active.has(row.id)) throw new Error('RECOVERY_STILL_ACTIVE');
    const state = jobState(row);
    if (state.phase === 'proofRejected') throw new Error('RECOVERY_REFUSAL_PENDING_SETTLEMENT');
    if (!('intent' in state)) throw new Error('RECOVERY_INTENT_NOT_FOUND');
    const { intent } = state;
    if (!intent.sender_address || intent.nonce === undefined) throw new Error('RECOVERY_INTENT_MISSING_NONCE');
    const [receipt, transaction] = await Promise.all([provider.getTransactionReceipt(replacementHash), provider.getTransactionByHash(replacementHash)]);
    if (!('finality_status' in receipt) || receipt.finality_status !== 'ACCEPTED_ON_L1') throw new Error('REPLACEMENT_NOT_FINAL');
    if (!('sender_address' in transaction) || !('nonce' in transaction) || BigInt(transaction.sender_address) !== BigInt(intent.sender_address) || BigInt(transaction.nonce) !== BigInt(intent.nonce)) throw new Error('REPLACEMENT_NONCE_MISMATCH');
    if (!await this.apply(row, transition(state, { type: 'superseded' }))) throw new Error('RECOVERY_INTENT_CHANGED');
  }
}
