// How a transaction ended: quickly for the screen, or finally for anything of value.
import { TransactionFinalityStatus, type ProviderInterface, type waitForTransactionOptions } from 'starknet';

/** The transaction ran and was undone. Any other error from this file means its outcome is not known yet. */
export class TransactionReverted extends Error {}

async function result(provider: ProviderInterface, hash: string, options?: waitForTransactionOptions) {
  const receipt = await provider.waitForTransaction(hash, options);
  // waitForTransaction returns a reverted transaction like any other: ask the receipt.
  if (receipt.isReverted())
    throw new TransactionReverted(`the transaction was reverted: ${receipt.value.revert_reason}`);
  return receipt;
}

/**
 * As soon as a block being built includes it. Show it on screen, but it can still change: the
 * transaction can end differently, or not be included at all.
 */
export const preConfirmed = (provider: ProviderInterface, hash: string) =>
  result(provider, hash, {
    // The later states too: the transaction may pass PRE_CONFIRMED between two looks.
    successStates: [
      TransactionFinalityStatus.PRE_CONFIRMED,
      TransactionFinalityStatus.ACCEPTED_ON_L2,
      TransactionFinalityStatus.ACCEPTED_ON_L1,
    ],
    retryInterval: 500, // starknet.js waits 5000 ms before its first look and between looks by default
  });

/** Once the block is accepted on L2, starknet.js's default. Wait for this before anything of value. */
export const accepted = (provider: ProviderInterface, hash: string) => result(provider, hash);
