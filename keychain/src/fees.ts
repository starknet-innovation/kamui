// The arithmetic behind "at most": plain functions, so the unit tests run them without a page.
import { type Call, type ResourceBoundsBN, config as starknetConfig } from 'starknet';

/** The most a transaction signed with these bounds and no tip can cost, in fri. */
export const feeCeiling = (bounds: ResourceBoundsBN): bigint =>
  [bounds.l1_gas, bounds.l2_gas, bounds.l1_data_gas].reduce(
    (sum, { max_amount, max_price_per_unit }) => sum + max_amount * max_price_per_unit,
    0n,
  );

/**
 * What a transaction with these bounds should cost, in fri. starknet.js raises the amount and the
 * price of each gas over the node's estimate, in case the price moves before the transaction runs;
 * this takes both off again. `validateGas` is what the SDK added after that for checking the
 * signature (`OwnerAccount.validateGas`).
 */
export function likelyFee(bounds: ResourceBoundsBN, validateGas = 0n): bigint {
  const margins = starknetConfig.get('resourceBoundsOverhead');
  const without = (value: bigint, percent: number) => (value * 100n) / BigInt(100 + percent);
  return (['l1_gas', 'l2_gas', 'l1_data_gas'] as const).reduce((sum, gas) => {
    const { max_amount, max_price_per_unit } = bounds[gas];
    const added = gas === 'l2_gas' ? validateGas : 0n;
    const amount = without(max_amount - added, margins[gas].max_amount) + added;
    return sum + amount * without(max_price_per_unit, margins[gas].max_price_per_unit);
  }, 0n);
}

/** Rounded up to a thousandth of a STRK, so an amount shown is never below the one signed. */
export function roundedUp(fri: bigint): bigint {
  const unit = 10n ** 15n;
  return ((fri + unit - 1n) / unit) * unit;
}

/** How long before a signed call's end it is still sent: a transaction takes some seconds to run. */
const MARGIN_SECONDS = 60;

/** Whether an `execute_from_outside_v2` call can still run: its fourth value is when it ends. */
export const windowOpen = (call: Call, now = Date.now() / 1000): boolean =>
  now + MARGIN_SECONDS < Number(BigInt((call.calldata as string[])[3]!));
