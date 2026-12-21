import { config, type ResourceBoundsOverhead } from 'starknet';
import { HttpError } from '../../http';

type Bound = { max_amount: bigint | string | number; max_price_per_unit: bigint | string | number };
/** The most a transaction with these bounds can cost: what the relayer signs for. */
export function maxFee(estimate: { overall_fee: bigint | string | number; resourceBounds?: Record<string, Bound | undefined> }): bigint {
  const bounds = Object.values(estimate.resourceBounds ?? {}).filter((b): b is Bound => b !== undefined);
  const worst = bounds.reduce((sum, b) => sum + BigInt(b.max_amount) * BigInt(b.max_price_per_unit), 0n);
  const estimated = BigInt(estimate.overall_fee);
  return worst > estimated ? worst : estimated;
}

/** Require every signed V3 resource bound before durable local paid work.
 * Malformed RPC output is a fixed refusal, never a partial bound that the signer
 * could complete later outside our fee accounting.
 */
export function requireSignedFeeBounds(estimate: { overall_fee: bigint | string | number; resourceBounds?: Record<string, Bound | undefined> }): void {
  const bounds = estimate.resourceBounds;
  const expected = ['l1_gas', 'l2_gas', 'l1_data_gas'];
  const unsigned = (value: unknown, bits: number): boolean => {
    if (typeof value !== 'string' && typeof value !== 'bigint' && typeof value !== 'number') return false;
    if (typeof value === 'number' && !Number.isSafeInteger(value)) return false;
    if (typeof value === 'string' && !/^(0x[0-9a-fA-F]+|[0-9]+)$/.test(value)) return false;
    try { const n = BigInt(value); return n >= 0n && n < (1n << BigInt(bits)); } catch { return false; }
  };
  if (!bounds || Array.isArray(bounds) || expected.some(key => !(key in bounds)) || Object.keys(bounds).some(key => !expected.includes(key))
    || !Object.values(bounds).every(bound => bound && unsigned(bound.max_amount, 64) && unsigned(bound.max_price_per_unit, 128))
    || !unsigned(estimate.overall_fee, 256)) throw new HttpError(503, 'SIGNED_FEE_BOUNDS_REQUIRED');
}

/** Whole percents added to the node's consumed amounts and to its unit prices. */
export type FeeMargins = { amountPercent: number; pricePercent: number };

/**
 * What the wallet route signs over the node's estimate. starknet.js adds its own
 * `resourceBoundsOverhead` to every estimate it parses, 50 percent on each amount and each price
 * (2.25 times the estimated fee), which on mainnet had the relayer sign about 2.5 times what it
 * paid. contracts/scripts/declare-sepolia.ts and scripts/declare-account.ts set 10 and 10 for a one-off
 * declaration; a live route keeps more room for the price to move: 15 on amounts, 25 on prices
 * (1.44 times).
 */
export const DEFAULT_WALLET_FEE_MARGINS: FeeMargins = { amountPercent: 15, pricePercent: 25 };

/** WALLET_FEE_MARGIN_AMOUNT_PERCENT and WALLET_FEE_MARGIN_PRICE_PERCENT: whole percents, 0 to 1000; empty means the default. */
export function walletFeeMargins(vars: Record<string, string | undefined> = process.env): FeeMargins {
  const percent = (name: string, fallback: number): number => {
    const value = vars[name];
    if (value === undefined || value === '') return fallback;
    if (!/^[0-9]{1,4}$/.test(value) || Number(value) > 1000) throw new Error(`${name} must be a whole percent from 0 to 1000`);
    return Number(value);
  };
  return {
    amountPercent: percent('WALLET_FEE_MARGIN_AMOUNT_PERCENT', DEFAULT_WALLET_FEE_MARGINS.amountPercent),
    pricePercent: percent('WALLET_FEE_MARGIN_PRICE_PERCENT', DEFAULT_WALLET_FEE_MARGINS.pricePercent),
  };
}

/** The margins an estimate from the shared provider already carries: starknet.js applies
 * `config.get('resourceBoundsOverhead')` when the provider is built without its own, as makeProvider is. */
export type AppliedOverhead = { [K in keyof ResourceBoundsOverhead]?: ResourceBoundsOverhead[K] } | false;
export function starknetEstimateOverhead(): AppliedOverhead {
  return config.get('resourceBoundsOverhead');
}

const ceilDiv = (n: bigint, d: bigint): bigint => (n + d - 1n) / d;
const rescale = (value: Bound['max_amount'], appliedPercent: number, targetPercent: number): bigint =>
  ceilDiv(BigInt(value) * BigInt(100 + targetPercent), BigInt(100 + appliedPercent));

type MarginedBounds<B> = { [K in keyof B]: { max_amount: bigint; max_price_per_unit: bigint } };
/**
 * Re-margins resource bounds without touching the shared provider: each amount and unit price is
 * divided by the margin the estimate already carries (`applied`, per resource; `false` for none)
 * and multiplied by the target one, rounding up so the result is never below the exact value.
 * Pure. With the library default applied, an amount of 150 (100 consumed) becomes 115 at 15 percent.
 */
export function applyMargins<B extends Record<string, Bound | undefined>>(bounds: B, margins: FeeMargins, applied: AppliedOverhead = starknetEstimateOverhead()): MarginedBounds<B> {
  const entries = Object.entries(bounds).filter((entry): entry is [string, Bound] => entry[1] !== undefined).map(([key, bound]) => {
    const was = applied === false ? undefined : applied[key as keyof ResourceBoundsOverhead];
    return [key, {
      max_amount: rescale(bound.max_amount, was?.max_amount ?? 0, margins.amountPercent),
      max_price_per_unit: rescale(bound.max_price_per_unit, was?.max_price_per_unit ?? 0, margins.pricePercent),
    }];
  });
  return Object.fromEntries(entries) as MarginedBounds<B>;
}

/**
 * The estimate the wallet route signs, checks against the fee ceiling and debits: re-margined
 * bounds, and their worst case as `overall_fee`, so `maxFee` and the signed transaction agree.
 * Call `requireSignedFeeBounds` on the node's estimate first.
 */
export function withFeeMargins<E extends { overall_fee: bigint | string | number; resourceBounds: Record<string, Bound | undefined> }>(estimate: E, margins: FeeMargins, applied: AppliedOverhead = starknetEstimateOverhead()): E {
  const resourceBounds = applyMargins(estimate.resourceBounds, margins, applied);
  const overall_fee = Object.values(resourceBounds).reduce((sum, bound) => sum + bound.max_amount * bound.max_price_per_unit, 0n);
  return { ...estimate, resourceBounds, overall_fee };
}
