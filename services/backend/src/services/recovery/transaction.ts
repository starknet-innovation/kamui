// Keep signed payloads in memory only. Journal their deterministic hash before broadcasting,
// so a lost response can be reconciled without persisting a proof or signing a second tx.
import { HttpError } from '../../http';
import { hash, RpcError, stark, type Account, type Call, type RpcProvider } from 'starknet';
import type { RecoveryJournal } from './jobs';
import type { RecoverResult } from './recover';
import type { FundingController } from '../sponsor/funding';
import { requireSignedFeeBounds } from './sponsor';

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

/**
 * Resource bounds for a relayer transaction, estimated WITH validation. starknet.js estimates
 * with skipValidate by default, and the relayer's secp256k1 `__validate__` is most of the gas:
 * bounds from a skip-validate estimate make the node refuse the transaction ("Out of gas").
 * Callers that already pass bounds keep them.
 */
export async function validatedRelayerDetails<D extends InvokeDetails>(
  relayer: Pick<Account, 'estimateInvokeFee'>, call: Call, details: D,
): Promise<D & { resourceBounds: NonNullable<InvokeDetails['resourceBounds']>; tip: bigint }> {
  if (details.resourceBounds) return { ...details, resourceBounds: details.resourceBounds, tip: BigInt(details.tip ?? 0) };
  const estimate = await relayer.estimateInvokeFee(call, { ...details, skipValidate: false, tip: 0n });
  requireSignedFeeBounds(estimate);
  return { ...details, resourceBounds: estimate.resourceBounds, tip: 0n };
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
  kind: 'deploy' | 'recover' | 'prepare',
  result: Omit<RecoverResult, 'transaction_hash'>,
): Promise<string> {
  return withRelayerLock(ctx.relayer, async () => {
    await ctx.assertPaidAvailable?.();
    const signed = await ctx.relayer.getSignedTransaction(call, await validatedRelayerDetails(ctx.relayer, call, details ?? {}));
    const transaction_hash = signedTransactionHash(signed, await ctx.provider.getChainId());
    await ctx.assertPaidAvailable?.();
    if (ctx.funding) await ctx.funding.debit({ kind: kind === 'recover' ? 'recovery' : 'deployment', account: result.address, maxFee: signedMaxFee(signed), id: transaction_hash });
    await journal.beforeSend({ kind, ...result, transaction_hash, sender_address: signed.sender_address, nonce: signed.nonce });
    await ctx.assertPaidAvailable?.();
    const proofBroadcast = kind === 'recover' && details?.proof ? ctx.proofBroadcast : undefined;
    const response = await (proofBroadcast ?? ctx.provider).invokeSignedTx(signed).catch(async (error: unknown) => {
      if (proofBroadcast && error instanceof RpcError && error.code === INVALID_PROOF_RPC
        && error.request.method === 'starknet_addInvokeTransaction') {
        // The only endpoint rejected this proof during admission. This hash never entered the pool.
        await ctx.funding?.releaseRejectedRecovery?.(result.address, transaction_hash);
        throw new ConfirmedInvalidProof(transaction_hash);
      }
      throw error;
    });
    if (!('transaction_hash' in response) || BigInt(response.transaction_hash) !== BigInt(transaction_hash)) throw new Error('TRANSACTION_HASH_MISMATCH');
    return transaction_hash;
  });
}
