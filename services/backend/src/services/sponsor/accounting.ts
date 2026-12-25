// What the funding ledger (funding.ts) and the stored apps (apps.ts) share: the shape of a limit,
// its strict parser, and the lock that every change to a budget or a debit is made under.
import type { SQL } from 'bun';
import { createHash } from 'node:crypto';

export type FundingLimit = {
  periodSeconds: number;
  txPerPeriod: number;
  perAccountPerPeriod: number;
  maxFeePerTx: bigint;
  maxFeePerPeriod: bigint;
  perAccountMaxFeePerPeriod: bigint;
};

export const FRI_MAX = 2n ** 256n - 1n;
export const failPolicy = (): never => {
  throw new Error('FUNDING_POLICY_INVALID');
};
const integer = (v: unknown, min: number): number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min ? v : failPolicy();
export const parseAmount = (v: unknown): bigint => {
  if (typeof v !== 'string' || !/^(0x[0-9a-fA-F]+|[0-9]+)$/.test(v)) return failPolicy();
  const result = BigInt(v);
  return result <= FRI_MAX ? result : failPolicy();
};

/** A limit as the policy file and the `sponsor_apps` table write it. Anything malformed throws. */
export function parseFundingLimit(v: any): FundingLimit {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return failPolicy();
  const result = {
    periodSeconds: integer(v.periodSeconds, 1),
    txPerPeriod: integer(v.txPerPeriod, 0),
    perAccountPerPeriod: integer(v.perAccountPerPeriod, 0),
    maxFeePerTx: parseAmount(v.maxFeePerTx),
    maxFeePerPeriod: parseAmount(v.maxFeePerPeriod),
    perAccountMaxFeePerPeriod: parseAmount(v.perAccountMaxFeePerPeriod),
  };
  if (!Number.isSafeInteger(result.periodSeconds * 1000)) return failPolicy();
  return result;
}

export const APP_KEY = /^[A-Za-z0-9_-]{16,64}$/;
export const PRESET_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
/** A SHA-256 hex digest of something other than the empty string. */
export const isCredentialHash = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) && value !== digest('');

/** One change to budgets or debits at a time. Held until the surrounding transaction ends. */
export const accountingLock = (sql: SQL) => sql`SELECT pg_advisory_xact_lock(1262570837, 3)`;
