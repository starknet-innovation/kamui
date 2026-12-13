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
