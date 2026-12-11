// One recovery state machine for SQLite and PostgreSQL. Storage failures leave admission
// locked: a failed journal write is never permission to broadcast or repeat a payment.
import { RpcError, type RpcProvider } from 'starknet';
import { metrics } from '../../metrics';
import { errorCode, log } from '../../log';
import { ConfirmedInvalidProof, ConfirmedTransactionReverted } from './transaction';
import type { RecoverResult } from './recover';
import type { RecoveryJournal, RecoveryStatus, TransactionIntent } from './jobs';

export type Awaitable<T> = T | Promise<T>;
/** A provider bound to one RPC endpoint, with no per-request fallback. */
export type DropCheckProvider = Pick<RpcProvider, 'getTransactionReceipt' | 'getNonceForAddress'>;
export type RecoveryRow = { id: string; fingerprint: string; account: string; state: string; finished_at: number | null; intent: string | null };
/** A transaction that provably paid no fee: its recovery funding debit is released with the job. */
type NoFeeStatus =
  | { status: 'failed'; error: 'RECOVERY_INVALID_PROOF'; httpStatus: 400; transaction_hash: string }
  | { status: 'failed'; error: 'RECOVERY_INTERRUPTED'; httpStatus: 409; transaction_hash: string };
/** How long a transaction must keep looking dropped before its job is finished. */
export const DROP_CONFIRM_MS = 10 * 60_000;
/** Minimum time between two drop checks of the same job. */
export const DROP_CHECK_INTERVAL_MS = 60_000;

export interface RecoveryPersistence {
  row(key: string): Awaitable<RecoveryRow | null>;
  unfinished(): Awaitable<RecoveryRow[]>;
  finish(key: string, state: RecoveryStatus, now: number): Awaitable<boolean>;
  setIntent(key: string, intent: TransactionIntent): Awaitable<void>;
  clearIntent(key: string): Awaitable<void>;
  markReconciling(row: RecoveryRow, hash: string): Awaitable<boolean>;
  recordProofRejection(row: RecoveryRow, intent: string): Awaitable<boolean>;
  finishWithoutFee(row: RecoveryRow, state: NoFeeStatus, now: number): Awaitable<boolean>;
  finishExpected(row: RecoveryRow, state: RecoveryStatus, now: number): Awaitable<boolean>;
}
export type RecoveryWork = (journal?: RecoveryJournal) => Promise<RecoverResult>;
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
  constructor(private store: RecoveryPersistence, private durable: boolean, private now: () => number) {}

  start(key: string, work: RecoveryWork, failure: RecoveryFailure): void {
    this.active.add(key);
    metrics.recoveryJobs.inc({ result: 'accepted' });
    const journal: RecoveryJournal = {
      beforeSend: (intent) => this.store.setIntent(key, intent),
      deploymentConfirmed: () => this.store.clearIntent(key),
    };
    void Promise.resolve().then(() => work(this.durable ? journal : undefined)).then(
      async (result) => {
        if (await this.store.finish(key, { status: 'succeeded', result }, this.now())) metrics.recoveryJobs.inc({ result: 'succeeded' });
      },
      async (error) => {
        const row = await this.store.row(key);
        if (!row || row.finished_at !== null) return;
        const intent: TransactionIntent | undefined = row.intent ? JSON.parse(row.intent) : undefined;
        if (intent && error instanceof ConfirmedInvalidProof && intent.kind === 'recover'
          && BigInt(error.transactionHash) === BigInt(intent.transaction_hash)) {
          const refused = JSON.stringify({ ...intent, verdict: 'invalid_proof' });
          if (await this.store.recordProofRejection(row, refused)) {
            await this.settleInvalidProof({ ...row, intent: refused }, intent.transaction_hash);
          }
        } else if (intent && error instanceof ConfirmedTransactionReverted
          && BigInt(error.transactionHash) === BigInt(intent.transaction_hash)) {
          if (await this.store.finishExpected(row, { status: 'failed', error: 'RECOVERY_REVERTED', httpStatus: 400, transaction_hash: intent.transaction_hash }, this.now())) metrics.recoveryJobs.inc({ result: 'failed' });
        } else if (intent) {
          // Missing/timeout/rejection does not prove that this hash was never accepted. Log why the
          // send failed (code only, never upstream text), or a rejected send is invisible.
          log('warn', 'recovery_send_uncertain', { tx: intent.transaction_hash, error: errorCode(error), rpc_code: typeof (error as { code?: unknown })?.code === 'number' ? (error as { code: number }).code : undefined });
          await this.store.markReconciling(row, intent.transaction_hash);
        } else {
          const described = failure(error);
          if (await this.store.finish(key, { status: 'failed', error: described.error, httpStatus: described.status }, this.now())) metrics.recoveryJobs.inc({ result: 'failed' });
        }
      },
    ).catch(() => {
      // No payload/error text: a driver error may contain connection credentials or values.
      log('error', 'recovery_journal_write_failed');
    }).finally(() => { this.active.delete(key); });
  }

  private async settleInvalidProof(row: RecoveryRow, transactionHash: string): Promise<void> {
    const status: NoFeeStatus = {
      status: 'failed', error: 'RECOVERY_INVALID_PROOF', httpStatus: 400, transaction_hash: transactionHash,
    };
    if (await this.store.finishWithoutFee(row, status, this.now())) metrics.recoveryJobs.inc({ result: 'failed' });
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
   */
  async reconcile(provider: Pick<RpcProvider, 'getTransactionReceipt'>, key?: string, dropCheck?: DropCheckProvider): Promise<void> {
    const single = key === undefined ? null : await this.store.row(key);
    const rows = key === undefined ? await this.store.unfinished() : single && single.finished_at === null ? [single] : [];
    if (key === undefined) {
      const open = new Set(rows.map((row) => row.id));
      for (const id of [...this.dropWatch.keys()]) if (!open.has(id)) this.dropWatch.delete(id);
      for (const id of [...this.waitingReason.keys()]) if (!open.has(id)) this.waitingReason.delete(id);
    }
    await Promise.all(rows.map(async (row) => {
      if (this.active.has(row.id) || this.pendingAdmissions.has(row.id) || this.reconciling.has(row.id)) return;
      this.reconciling.add(row.id);
      try {
        if (!row.intent) {
          await this.store.finishExpected(row, { status: 'failed', error: 'RECOVERY_INTERRUPTED', httpStatus: 409 }, this.now());
          return;
        }
        const intent = JSON.parse(row.intent) as TransactionIntent;
        if (intent.kind === 'recover' && intent.verdict === 'invalid_proof') {
          await this.settleInvalidProof(row, intent.transaction_hash);
          return;
        }
        if (!await this.store.markReconciling(row, intent.transaction_hash)) return;
        let receipt;
        try {
          receipt = await provider.getTransactionReceipt(intent.transaction_hash);
          // The transaction is visible again (even pre-confirmed): any drop window starts over.
          this.dropWatch.delete(row.id);
        }
        catch (error) {
          const notFound = error instanceof RpcError && error.isType('TXN_HASH_NOT_FOUND');
          // Status polls pass no dropCheck: they must not reset or advance the drop window.
          if (!notFound || !dropCheck) {
            if (!notFound) this.dropWatch.delete(row.id);
            this.noteWaiting(row.id, intent, undefined, errorCode(error));
            return;
          }
          const now = this.now();
          const watch = this.dropWatch.get(row.id);
          if (watch && now - watch.lastChecked < DROP_CHECK_INTERVAL_MS) return;
          const dropped = await this.checkDropped(intent, dropCheck);
          if (dropped.state === 'found') {
            this.dropWatch.delete(row.id);
            receipt = dropped.receipt;
          } else if (dropped.state === 'dropped') {
            const firstSeen = watch?.firstSeen ?? now;
            if (now - firstSeen < DROP_CONFIRM_MS) {
              this.dropWatch.set(row.id, { firstSeen, lastChecked: now });
              this.noteWaiting(row.id, intent, dropped.senderNonce, 'DROP_SUSPECTED');
              return;
            }
            this.dropWatch.delete(row.id);
            log('warn', 'recovery_transaction_dropped', { tx: intent.transaction_hash });
            if (await this.store.finishWithoutFee(row, { status: 'failed', error: 'RECOVERY_INTERRUPTED', httpStatus: 409, transaction_hash: intent.transaction_hash }, now)) metrics.recoveryJobs.inc({ result: 'failed' });
            return;
          } else {
            this.dropWatch.set(row.id, { lastChecked: now });
            this.noteWaiting(row.id, intent, dropped.senderNonce, errorCode(error));
            return;
          }
        }
        if (!('finality_status' in receipt) || !['ACCEPTED_ON_L2', 'ACCEPTED_ON_L1'].includes(receipt.finality_status)) {
          this.noteWaiting(row.id, intent, undefined, 'finality_status' in receipt ? String(receipt.finality_status) : 'NO_FINALITY');
          return;
        }
        if ('execution_status' in receipt && receipt.execution_status === 'SUCCEEDED') {
          if (intent.kind === 'recover' || intent.kind === 'prepare') {
            const result = { address: intent.address, identity: intent.identity, transaction_hash: intent.transaction_hash };
            await this.store.finishExpected(row, { status: 'succeeded', result }, this.now());
          } else {
            await this.store.finishExpected(row, { status: 'failed', error: 'RECOVERY_INTERRUPTED', httpStatus: 409, transaction_hash: intent.transaction_hash }, this.now());
          }
        } else if ('execution_status' in receipt && receipt.execution_status === 'REVERTED') {
          await this.store.finishExpected(row, { status: 'failed', error: 'RECOVERY_REVERTED', httpStatus: 400, transaction_hash: intent.transaction_hash }, this.now());
        }
      } finally { this.reconciling.delete(row.id); }
    }));
  }

  /**
   * Whether a journaled transaction provably can never land. Both reads go to `dropCheck`, a provider
   * bound to one endpoint (no fallback): with a per-request fallback the nonce could come from an
   * up-to-date node and the "not found" from a lagging one. The nonce is read first, so on one node a
   * transaction that lands in between shows up in the receipt read. Without `dropCheck`, or on any
   * other answer, nothing is decided.
   */
  private async checkDropped(intent: TransactionIntent, dropCheck: DropCheckProvider | undefined):
    Promise<{ state: 'dropped'; senderNonce: bigint } | { state: 'found'; receipt: Awaited<ReturnType<RpcProvider['getTransactionReceipt']>> } | { state: 'unknown'; senderNonce?: bigint }> {
    if (!dropCheck || !intent.sender_address || intent.nonce === undefined) return { state: 'unknown' };
    let senderNonce: bigint;
    try { senderNonce = BigInt(await dropCheck.getNonceForAddress(intent.sender_address, 'latest')); } catch { return { state: 'unknown' }; }
    try { return { state: 'found', receipt: await dropCheck.getTransactionReceipt(intent.transaction_hash) }; }
    catch (error) {
      if (senderNonce > BigInt(intent.nonce) && error instanceof RpcError && error.isType('TXN_HASH_NOT_FOUND')) return { state: 'dropped', senderNonce };
      return { state: 'unknown', senderNonce };
    }
  }

  /** Unfinished jobs whose transaction looked dropped (firstSeen) and when each was last checked. */
  private readonly dropWatch = new Map<string, { firstSeen?: number; lastChecked: number }>();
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
    const intent = JSON.parse(row.intent!) as TransactionIntent;
    if (intent.verdict === 'invalid_proof') throw new Error('RECOVERY_REFUSAL_PENDING_SETTLEMENT');
    if (!intent.sender_address || intent.nonce === undefined) throw new Error('RECOVERY_INTENT_MISSING_NONCE');
    const [receipt, transaction] = await Promise.all([provider.getTransactionReceipt(replacementHash), provider.getTransactionByHash(replacementHash)]);
    if (!('finality_status' in receipt) || receipt.finality_status !== 'ACCEPTED_ON_L1') throw new Error('REPLACEMENT_NOT_FINAL');
    if (!('sender_address' in transaction) || !('nonce' in transaction) || BigInt(transaction.sender_address) !== BigInt(intent.sender_address) || BigInt(transaction.nonce) !== BigInt(intent.nonce)) throw new Error('REPLACEMENT_NONCE_MISMATCH');
    if (!await this.store.finishExpected(row, { status: 'failed', error: 'RECOVERY_SUPERSEDED', httpStatus: 409, transaction_hash: originalHash }, this.now())) throw new Error('RECOVERY_INTENT_CHANGED');
  }
}
