// Keep signed payloads in memory only. Journal their deterministic hash before broadcasting,
// so a lost response can be reconciled without persisting a proof or signing a second tx.
import { HttpError } from '../../http';
import { hash, RpcError, stark, type Account, type Call, type RpcProvider } from 'starknet';
import type { RecoveryJournal } from './jobs';
import type { RecoverResult } from './recover';
import type { FundingController, PassDebit } from '../sponsor/funding';
import { requireSignedFeeBounds } from './fees';
import { log } from '../../log';
import { shortStringText } from '../../short-string';

export class ConfirmedTransactionReverted extends HttpError {
  constructor(readonly transactionHash: string) { super(400, 'RECOVERY_REVERTED'); }
}

export class ConfirmedInvalidProof extends HttpError {
  constructor(readonly transactionHash: string) { super(400, 'RECOVERY_INVALID_PROOF'); }
}

// Starknet JSON-RPC INVALID_PROOF. Fee estimation and receipt lookup cannot supply this verdict.
const INVALID_PROOF_RPC: number = 69;

/** Acceptance and execution are separate: an accepted transaction may have reverted. */
export async function waitForAcceptedTransaction(provider: Pick<RpcProvider, 'waitForTransaction'>, transactionHash: string): Promise<void> {
  const receipt = await provider.waitForTransaction(transactionHash);
  const accepted = 'finality_status' in receipt && ['ACCEPTED_ON_L2', 'ACCEPTED_ON_L1'].includes(receipt.finality_status);
  if (accepted && 'execution_status' in receipt && receipt.execution_status === 'REVERTED') throw new ConfirmedTransactionReverted(transactionHash);
  if (!accepted || !('execution_status' in receipt) || receipt.execution_status !== 'SUCCEEDED') throw new HttpError(503, 'TRANSACTION_NOT_ACCEPTED');
}

/**
 * The relayer's next nonce while earlier sends are still in the pool. starknet.js reads an
 * account's nonce from the latest block, so two sends inside one block would carry the same
 * nonce and the gateway refuses the second. Under the relayer lock, the next nonce is the larger
 * of the chain's pre_confirmed nonce and the last one handed out plus one. A remembered nonce
 * older than RELAYER_NONCE_MEMORY_MS is dropped: by then the chain has caught up, or the
 * transaction left the pool, and a fresh read is the right answer either way.
 *
 * Every local path that signs with the relayer reserves its nonce here (sponsored calls, wallet
 * management, guardian recovery, journaled deploys and recoveries), under the same lock, so a
 * send that follows another in the same block never repeats its nonce. A reservation is taken
 * before anything is debited or journaled, and settled by the outcome of the broadcast
 * (settleRelayerNonce), never by an earlier failure.
 */
const relayerNonces = new WeakMap<object, { next: bigint; at: number }>();
export const RELAYER_NONCE_MEMORY_MS = 120_000;
export async function nextRelayerNonce(relayer: Partial<Pick<Account, 'getNonce'>>, now = Date.now()): Promise<bigint | undefined> {
  if (typeof relayer.getNonce !== 'function') return undefined;
  const chain = BigInt(await relayer.getNonce('pre_confirmed').catch(() => relayer.getNonce!()));
  const remembered = relayerNonces.get(relayer);
  const ahead = remembered !== undefined && now - remembered.at < RELAYER_NONCE_MEMORY_MS && remembered.next > chain;
  const next = ahead ? remembered.next : chain;
  // `at` is when the memory first got ahead of the chain, not the last reservation: a gap that
  // nothing fills (a reservation whose send never reached the pool) expires under steady traffic
  // too, instead of every later send waiting behind it for as long as the sends keep coming.
  relayerNonces.set(relayer, { next: next + 1n, at: ahead ? remembered.at : now });
  return next;
}

/**
 * What became of a reserved nonce:
 * - 'rejected': the gateway answered and refused the transaction, or nothing was sent at all
 *   (a debit or a check failed first). Nothing entered the pool. The reservation is handed back,
 *   and only this one: sends are serialized under the lock, so it is the last one given out, and
 *   the reservations of earlier sends still in the pool stay.
 * - 'stale': the gateway refused the nonce itself. What is remembered is wrong; it is dropped
 *   and the next reservation reads the chain again.
 * - 'unknown': no answer came, or the pool already had the transaction. It may be in the pool,
 *   so the reservation stands.
 */
export type RelayerNonceOutcome = 'rejected' | 'stale' | 'unknown';
export function settleRelayerNonce(relayer: object, nonce: bigint | undefined, outcome: RelayerNonceOutcome): void {
  if (nonce === undefined) return;
  if (outcome === 'stale') { relayerNonces.delete(relayer); return; }
  const remembered = relayerNonces.get(relayer);
  if (outcome === 'rejected' && remembered && remembered.next === nonce + 1n) relayerNonces.set(relayer, { next: nonce, at: remembered.at });
}

/**
 * How a failed broadcast settles its nonce. Only the gateway's definite admission refusals
 * (JSON-RPC spec, starknet_addInvokeTransaction) hand the nonce back: validation failed (55),
 * not enough resources or balance to validate (53, 54), the sender is not an account (58), an
 * unsupported version (61), a replacement or fee below the pool's minimum (64, 65). A bad nonce
 * (52) means the memory is wrong. Everything else, DUPLICATE_TX (59) and UNEXPECTED_ERROR (63)
 * included, as well as any failure that is not the gateway's answer, may come after admission and
 * keeps the reservation: the same rule as "a thrown local RPC answer can conceal acceptance".
 */
const DEFINITE_REFUSALS = ['VALIDATION_FAILURE', 'INSUFFICIENT_RESOURCES_FOR_VALIDATE', 'INSUFFICIENT_ACCOUNT_BALANCE', 'NON_ACCOUNT', 'UNSUPPORTED_TX_VERSION', 'REPLACEMENT_TRANSACTION_UNDERPRICED', 'FEE_BELOW_MINIMUM'] as const;
export function relayerSendOutcome(error: unknown): RelayerNonceOutcome {
  if (!(error instanceof RpcError)) return 'unknown';
  if (error.isType('INVALID_TRANSACTION_NONCE')) return 'stale';
  return DEFINITE_REFUSALS.some((type) => error.isType(type)) ? 'rejected' : 'unknown';
}

/** Run the steps between a reservation and its broadcast (debits, journal, checks); if one fails, nothing was sent and the nonce goes back. */
export async function beforeRelayerSend<T>(relayer: object, nonce: bigint | undefined, steps: () => Promise<T>): Promise<T> {
  try { return await steps(); } catch (error) { settleRelayerNonce(relayer, nonce, 'rejected'); throw error; }
}

/**
 * What this process broadcast with each relayer nonce. Unlike relayerNonces it does not expire: a
 * send still pending after RELAYER_NONCE_MEMORY_MS must not be taken for an unused nonce by the
 * nonce filler, its only reader. No send looks at it. A definite refusal is forgotten, since nothing
 * entered the pool. Bounded: what no longer fits is answered as an unknown send, never as none.
 */
type RelayerSend = { hash: string | undefined };
const relayerSends = new WeakMap<object, { byNonce: Map<bigint, RelayerSend[]>; evicted: bigint }>();
export const REMEMBERED_NONCES = 256;
export const REMEMBERED_SENDS_PER_NONCE = 16;

/** The hashes broadcast with this nonce since the process started; undefined stands for a send whose hash is not known. */
export function relayerSendsAt(relayer: object, nonce: bigint): (string | undefined)[] {
  const sends = relayerSends.get(relayer);
  if (!sends) return [];
  return nonce <= sends.evicted ? [undefined] : (sends.byNonce.get(nonce) ?? []).map(({ hash }) => hash);
}

/** Run a broadcast and remember it. The answer or the error passes through unchanged. */
export async function rememberedSend<T>(relayer: object, nonce: bigint | undefined, hash: string | undefined, send: () => Promise<T>): Promise<T> {
  if (nonce === undefined) return send();
  const sends = relayerSends.get(relayer) ?? { byNonce: new Map<bigint, RelayerSend[]>(), evicted: -1n };
  relayerSends.set(relayer, sends);
  const entry: RelayerSend = { hash };
  const same = sends.byNonce.get(nonce) ?? [];
  // A full list keeps its size: its last entry becomes an unknown send, which no refusal clears.
  if (same.length < REMEMBERED_SENDS_PER_NONCE) same.push(entry);
  else same[same.length - 1] = { hash: undefined };
  sends.byNonce.set(nonce, same);
  if (sends.byNonce.size > REMEMBERED_NONCES) {
    const lowest = [...sends.byNonce.keys()].reduce((a, b) => (a < b ? a : b));
    sends.byNonce.delete(lowest);
    if (lowest > sends.evicted) sends.evicted = lowest;
  }
  try { return await send(); }
  catch (error) {
    if (relayerSendOutcome(error) !== 'unknown' && same.includes(entry)) same.splice(same.indexOf(entry), 1);
    throw error;
  }
}

/** Broadcast with a reserved nonce and settle the reservation by what the gateway answered. Call under the relayer lock. */
export async function sendWithRelayerNonce<T>(relayer: object, nonce: bigint | undefined, send: () => Promise<T>): Promise<T> {
  // execute() signs and sends in one step, so the hash is not known before the broadcast.
  try { return await rememberedSend(relayer, nonce, undefined, send); } catch (error) { settleRelayerNonce(relayer, nonce, relayerSendOutcome(error)); throw error; }
}

/** How often and how long the chain is asked about a transaction whose broadcast answer settled nothing. */
export type PoolProbe = { attempts: number; intervalMs: number; sleep?: (ms: number) => Promise<void> };
export const DEFAULT_POOL_PROBE: PoolProbe = { attempts: 4, intervalMs: 2000 };

/**
 * Settle a reservation whose broadcast answer was `unknown` by asking the chain for the
 * transaction, whose hash is known before the broadcast. A gateway does not always answer a
 * refusal with one of the spec's refusal codes: Starkscan's write gateway wraps the upstream's
 * refusal in UNEXPECTED_ERROR (63). On 14 December 2026 that kept a nonce reserved for a
 * transaction that never entered the pool, and the next send sat behind the gap for four
 * minutes (issue #143). TXN_HASH_NOT_FOUND through every attempt means nothing entered the
 * pool and the nonce goes back; any status keeps the reservation, and so does an answer that is
 * not the chain's (the pool may hold the transaction after all). Call under the relayer lock,
 * so that no later reservation is made while the question is open: every other relayer send
 * waits for at most attempts x intervalMs (about 6s by default). That cost is paid only after a
 * gateway's UNEXPECTED_ERROR (settleFailedBroadcast), never after a timeout or a dropped
 * connection, where the reservation simply stands.
 */
export async function settleUnknownSend(
  relayer: object, nonce: bigint | undefined, provider: Pick<RpcProvider, 'getTransactionStatus'>, transactionHash: string, probe: PoolProbe = DEFAULT_POOL_PROBE,
): Promise<'pooled' | 'absent' | 'unsure'> {
  if (nonce === undefined) return 'unsure';
  const sleep = probe.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; attempt < probe.attempts; attempt++) {
    if (attempt) await sleep(probe.intervalMs);
    try { await provider.getTransactionStatus(transactionHash); return 'pooled'; }
    catch (error) { if (!(error instanceof RpcError && error.isType('TXN_HASH_NOT_FOUND'))) return 'unsure'; }
  }
  settleRelayerNonce(relayer, nonce, 'rejected');
  return 'absent';
}

/** The node's `data` on an RPC error, as a string the logger can cut; never the request. */
export function rpcData(e: RpcError): string | undefined {
  const data = (e.baseError as { data?: unknown } | undefined)?.data;
  return data === undefined ? undefined : typeof data === 'string' ? data : JSON.stringify(data);
}

/** The relayer's nonce was out of step and nothing was sent: the caller may send the same request again at once. */
export class RelayerBusy extends HttpError {
  constructor(readonly cause: unknown) { super(503, 'RELAYER_BUSY', 1); }
}

/**
 * A broadcast the gateway did not acknowledge and the chain does not know: nothing was sent, the
 * nonce is back, and the caller may retry at once. Answered like a refused relayer nonce.
 */
export class RelayerSendAbsent extends RelayerBusy {}

type SigningRelayer = Pick<Account, 'execute'> & Partial<Pick<Account, 'getSignedTransaction'>>;
type BroadcastProvider = Partial<Pick<RpcProvider, 'invokeSignedTx' | 'getTransactionStatus'>>;
/**
 * Broadcast a relayer call with a reserved nonce. When the relayer signs apart from sending and
 * the provider broadcasts, the transaction is signed first so that its hash is known, and a
 * broadcast answer that is neither acceptance nor a definite refusal is settled by
 * settleUnknownSend. A relayer without a separate signing step (an external service, a test
 * double) goes through execute(), where such an answer keeps the reservation as before. Call
 * under the relayer lock.
 */
export async function sendRelayerCall(
  relayer: SigningRelayer, provider: BroadcastProvider, chainId: string | undefined, nonce: bigint | undefined, call: Call, details: InvokeDetails, probe?: PoolProbe,
): Promise<{ transaction_hash: string }> {
  const separately = typeof relayer.getSignedTransaction === 'function' && typeof provider.invokeSignedTx === 'function' && typeof provider.getTransactionStatus === 'function';
  if (separately && nonce !== undefined && !chainId) log('warn', 'relayer_send_without_chain_id', {});
  if (!separately || !chainId || nonce === undefined) return sendWithRelayerNonce(relayer, nonce, () => relayer.execute(call, details));
  const signed = await beforeRelayerSend(relayer, nonce, () => relayer.getSignedTransaction!(call, details));
  const transactionHash = signedTransactionHash(signed, chainId);
  try { return await rememberedSend(relayer, nonce, transactionHash, () => provider.invokeSignedTx!(signed)); }
  catch (error) { throw await settleFailedBroadcast(relayer, nonce, provider, transactionHash, error, probe); }
}

/**
 * Settle the reservation of a signed relayer transaction whose broadcast failed, and return what
 * to throw. A definite refusal settles as relayerSendOutcome says. Only the gateway's own
 * UNEXPECTED_ERROR (63), the answer Starkscan wraps an upstream refusal in (issue #143), sends
 * the question to the chain: a timeout or a dropped connection may still be forwarded after any
 * probe window, so its reservation stands. Every unsettled answer is logged for the operator.
 */
export async function settleFailedBroadcast(
  relayer: object, nonce: bigint | undefined, provider: Partial<Pick<RpcProvider, 'getTransactionStatus'>>, transactionHash: string, error: unknown, probe?: PoolProbe,
): Promise<unknown> {
  const outcome = relayerSendOutcome(error);
  if (outcome !== 'unknown') { settleRelayerNonce(relayer, nonce, outcome); return error; }
  const askChain = error instanceof RpcError && error.isType('UNEXPECTED_ERROR') && typeof provider.getTransactionStatus === 'function';
  const settled = askChain ? await settleUnknownSend(relayer, nonce, provider as Pick<RpcProvider, 'getTransactionStatus'>, transactionHash, probe) : 'kept';
  // What the gateway answered, for the operator: the code alone said nothing on 14 December 2026 (issue #143).
  log('warn', 'relayer_send_unsettled', error instanceof RpcError
    ? { settled, rpc_code: error.code, rpc_message: error.baseError?.message, rpc_data: rpcData(error) }
    : { settled, error: error instanceof Error ? error.message : String(error) });
  return settled === 'absent' ? new RelayerSendAbsent(error) : error;
}

/** Tests only: drop what is remembered for a relayer. */
export function forgetRelayerNonce(relayer: object): void { relayerNonces.delete(relayer); }

const relayerLocks = new WeakMap<Account, Promise<void>>();
export async function withRelayerLock<T>(relayer: Account, work: () => Promise<T>): Promise<T> {
  const previous = relayerLocks.get(relayer) ?? Promise.resolve();
  let release!: () => void;
  const tail = new Promise<void>((resolve) => { release = resolve; });
  relayerLocks.set(relayer, tail);
  await previous;
  try { return await work(); } finally { release(); if (relayerLocks.get(relayer) === tail) relayerLocks.delete(relayer); }
}

type Signed = Awaited<ReturnType<Account['getSignedTransaction']>>;
export function signedTransactionHash(tx: Signed, chainId: string): string {
  return hash.calculateInvokeTransactionHash({
    senderAddress: tx.sender_address, version: tx.version,
    compiledCalldata: tx.calldata, chainId: chainId as Parameters<typeof hash.calculateInvokeTransactionHash>[0]['chainId'], nonce: tx.nonce,
    accountDeploymentData: tx.account_deployment_data,
    nonceDataAvailabilityMode: stark.intDAM(tx.nonce_data_availability_mode),
    feeDataAvailabilityMode: stark.intDAM(tx.fee_data_availability_mode),
    resourceBounds: Object.fromEntries(Object.entries(tx.resource_bounds).map(([key, bound]) => [key, { max_amount: BigInt(bound.max_amount), max_price_per_unit: BigInt(bound.max_price_per_unit) }])) as Parameters<typeof hash.calculateInvokeTransactionHash>[0]['resourceBounds'], tip: tx.tip, paymasterData: tx.paymaster_data,
    proofFacts: 'proof_facts' in tx ? tx.proof_facts as string[] : undefined,
  });
}

/** Conservative maximum signed resource charge, including a nonzero L2 tip. */
export function signedMaxFee(tx: Pick<Signed, 'resource_bounds' | 'tip'>): bigint {
  const bounds = Object.values(tx.resource_bounds);
  const resourceFee = bounds.reduce((sum, bound) => sum + BigInt(bound.max_amount) * BigInt(bound.max_price_per_unit), 0n);
  return resourceFee + BigInt(tx.tip) * BigInt(tx.resource_bounds.l2_gas.max_amount);
}

type InvokeDetails = NonNullable<Parameters<Account['execute']>[1]>;

type EstimatingRelayer = Pick<Account, 'estimateInvokeFee'> & Partial<Pick<Account, 'getNonce' | 'address'>>;
const INVALID_NONCE = /^Invalid transaction nonce of contract at address (0x[0-9a-f]{1,64})\. Account nonce: 0x[0-9a-f]{1,64}; got: (0x[0-9a-f]{1,64})\.$/;

/**
 * Whether a fee estimate failed on the relayer's own nonce. The spec has a code for it (52), but
 * nodes answer TRANSACTION_EXECUTION_ERROR (41), as they do for a revert. The two differ in
 * `data.execution_error`: a failure inside a call is an object naming each contract on the way
 * (or, on older nodes, a longer trace), while a nonce refused before any contract ran is one bare
 * sentence. Only that whole sentence counts, and blockifier's (Pathfinder, Juno) must also name
 * the relayer and the nonce it was given. A contract's panic text is never the whole value, so an
 * app cannot pass its own refusal off as the relayer's.
 */
export function isRelayerNonceError(error: unknown, relayer: { address?: string }, nonce: bigint | undefined): boolean {
  if (!(error instanceof RpcError)) return false;
  if (error.isType('INVALID_TRANSACTION_NONCE')) return true;
  if (!error.isType('TRANSACTION_EXECUTION_ERROR')) return false;
  const reason = (error.baseError as { data?: { execution_error?: unknown } }).data?.execution_error;
  if (typeof reason !== 'string') return false;
  if (reason === 'Account transaction nonce is invalid.') return true; // starknet-devnet
  const named = INVALID_NONCE.exec(reason);
  return named !== null && relayer.address !== undefined && nonce !== undefined && BigInt(named[1]!) === BigInt(relayer.address) && BigInt(named[2]!) === nonce;
}

/** How often one request estimates before it answers RELAYER_BUSY. */
export const RELAYER_ESTIMATE_ATTEMPTS = 3;

/**
 * Every relayer fee estimate, with validation. It reserves no nonce and sends nothing.
 *
 * The nonce here is the one in the latest block, not the one the transaction will be sent with:
 * a validating estimate on Pathfinder and Juno wants exactly the nonce of the block it runs on,
 * and the reserved nonce is ahead of it whenever an earlier send is still in the pool. The nonce
 * read and the estimate are two requests, so a block sealed between them with a relayer
 * transaction in it makes the nonce stale. That failure alone is tried again, with a new read.
 * Naming one block in both requests would not do instead: a node that has not seen the block, or
 * keeps no state for it once the next one is sealed, refuses the estimate.
 */
export async function estimateRelayerFee(relayer: EstimatingRelayer, call: Call | Call[], details: InvokeDetails = {}): ReturnType<Account['estimateInvokeFee']> {
  for (let attempt = 1; ; attempt++) {
    // Read here: starknet.js would read the same nonce, but takes 0 when the read fails.
    const nonce = typeof relayer.getNonce === 'function' ? BigInt(await relayer.getNonce()) : undefined;
    try { return await relayer.estimateInvokeFee(call, { ...details, skipValidate: false, tip: 0n, ...(nonce === undefined ? {} : { nonce }) }); }
    catch (error) {
      if (!isRelayerNonceError(error, relayer, nonce)) throw error;
      if (nonce === undefined || attempt >= RELAYER_ESTIMATE_ATTEMPTS) throw new RelayerBusy(error);
    }
  }
}

/**
 * Resource bounds for a relayer transaction, estimated WITH validation. starknet.js estimates
 * with skipValidate by default, and the relayer's secp256k1 `__validate__` is most of the gas:
 * bounds from a skip-validate estimate make the node refuse the transaction ("Out of gas").
 * Callers that already pass bounds keep them.
 */
export async function validatedRelayerDetails<D extends InvokeDetails>(
  relayer: EstimatingRelayer, call: Call | Call[], details: D,
): Promise<D & { resourceBounds: NonNullable<InvokeDetails['resourceBounds']>; tip: bigint }> {
  if (details.resourceBounds) return { ...details, resourceBounds: details.resourceBounds, tip: BigInt(details.tip ?? 0) };
  const estimate = await estimateRelayerFee(relayer, call, details);
  requireSignedFeeBounds(estimate);
  return { ...details, resourceBounds: estimate.resourceBounds, tip: 0n };
}

/**
 * A sign-up pass that came with the request (sponsor/passes.ts). `beforeShared` runs when the pass
 * turns out not to pay, before the shared budget is asked: what a request without a pass is
 * limited by, it still has to get through.
 */
export type PassPayment = { pass: string; beforeShared?: () => Promise<void> };

/** Debits from the allowance of the pass's app, or from the budget everyone shares. */
async function debitSignIn(funding: FundingController, request: PassDebit, payment: PassPayment | undefined): Promise<void> {
  if (payment && (await funding.debitPass?.(request, payment.pass))) return;
  await payment?.beforeShared?.();
  await funding.debit(request);
}

export async function journaledTransaction(
  ctx: {
    relayer: Account; provider: RpcProvider; funding?: FundingController;
    proofBroadcast?: Pick<RpcProvider, 'invokeSignedTx'>;
    assertPaidAvailable?: () => void | Promise<void>;
  },
  call: Call,
  details: Parameters<Account['getSignedTransaction']>[1],
  journal: RecoveryJournal,
  kind: 'recover' | 'prepare',
  result: Omit<RecoverResult, 'transaction_hash'>,
  payment?: PassPayment,
): Promise<string> {
  return withRelayerLock(ctx.relayer, async () => {
    await ctx.assertPaidAvailable?.();
    const validated = await validatedRelayerDetails(ctx.relayer, call, details ?? {});
    // Every read that can fail runs before the reservation or inside beforeRelayerSend, so a
    // failure that sends nothing never leaves a reserved nonce behind.
    const chainId = await ctx.provider.getChainId();
    // Decoded here, before anything is sent: a throw beside the refusal below would hide its verdict.
    const network = shortStringText(chainId);
    // Reserved before the debit and the journal entry, so a failed read leaves nothing paid.
    const nonce = await nextRelayerNonce(ctx.relayer);
    const signed = await beforeRelayerSend(ctx.relayer, nonce, () => ctx.relayer.getSignedTransaction(call, { ...validated, ...(nonce === undefined ? {} : { nonce }) }));
    const transaction_hash = signedTransactionHash(signed, chainId);
    await beforeRelayerSend(ctx.relayer, nonce, async () => {
      await ctx.assertPaidAvailable?.();
      if (ctx.funding && ctx.funding.durable !== false) await debitSignIn(ctx.funding, { kind: kind === 'recover' ? 'recovery' : 'deployment', account: result.address, maxFee: signedMaxFee(signed), id: transaction_hash }, payment);
      await journal.beforeSend({ kind, ...result, transaction_hash, sender_address: signed.sender_address, nonce: signed.nonce });
      await ctx.assertPaidAvailable?.();
    });
    const proofBroadcast = kind === 'recover' && details?.proof ? ctx.proofBroadcast : undefined;
    const response = await rememberedSend(ctx.relayer, nonce, transaction_hash, () => (proofBroadcast ?? ctx.provider).invokeSignedTx(signed)).catch(async (error: unknown) => {
      if (proofBroadcast && error instanceof RpcError && error.code === INVALID_PROOF_RPC
        && error.request.method === 'starknet_addInvokeTransaction') {
        settleRelayerNonce(ctx.relayer, nonce, relayerSendOutcome(error));
        // The only endpoint rejected this proof during admission. This hash never entered the pool.
        // Alerted on: when the network moves to another proof circuit, every sign-in fails here.
        log('error', 'recovery_proof_rejected', { network, rpc_code: error.code });
        throw new ConfirmedInvalidProof(transaction_hash);
      }
      // A broadcast the chain does not know hands its nonce back; the journal and the debit stay,
      // and the job is reconciled by this hash's receipt as before.
      const settled = await settleFailedBroadcast(ctx.relayer, nonce, ctx.provider, transaction_hash, error);
      throw settled instanceof RelayerSendAbsent ? error : settled;
    });
    if (!('transaction_hash' in response) || BigInt(response.transaction_hash) !== BigInt(transaction_hash)) throw new Error('TRANSACTION_HASH_MISMATCH');
    return transaction_hash;
  });
}
