// Unified paid-attempt accounting: FundingPolicy + FundingController, with durable PostgreSQL
// (PostgresFunding) and in-memory dev/test (MemoryFunding) implementations.
// An ambiguous send never releases a debit.
import type { SQL, TransactionSQL } from 'bun';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { HttpError } from '../../http';
import { log } from '../../log';
import { accountingLock, APP_KEY, digest, failPolicy, FRI_MAX, type FundingLimit, isCredentialHash, parseFundingLimit as limit, PRESET_NAME } from './accounting';
import { activeTokens, assertGrantAllows, authorizeStoredApp, readStoredApp, registerOwnedApp, resetOwnedToken, rotateStoredToken, spentByApp, type StoredApp, type StoredToken } from './apps';
import { appOfPass, createPass, isSignupMark, type SignupPass, signupMark, type SignupStep, usePass } from './passes';

export { APP_KEY, type FundingLimit } from './accounting';

export const APP_KEY_HEADER = 'x-kamui-app-key';
export const SPONSOR_TOKEN_HEADER = 'x-kamui-sponsor-token';
/** 1 STRK in fri. Default per-transaction ceiling in dev policies when none is configured. */
export const DEFAULT_MAX_FEE_PER_TX = 10n ** 18n;

export type FundingKind = 'sponsor' | 'deployment' | 'recovery' | 'wallet';
/**
 * What `/wallet/sponsor` pays for from a budget of its own instead of the `global` and `wallet`
 * ones: an NFT transfer, the removal of owners, and the revocations and cancellations.
 */
export const WALLET_BUDGETS = ['nft', 'removal', 'revocation'] as const;
export type WalletBudget = (typeof WALLET_BUDGETS)[number];
/** `preset`: the reviewed preset whose sponsored methods are all this app's budget pays for (presets/README.md). */
export type FundingApp = FundingLimit & { credentialHash: string; preset?: string; name?: string };
export type FundingAnonymous = FundingLimit & { preset?: string };
export type FundingPolicy = {
  global: FundingLimit;
  /** The budgets of WalletBudget are separate from `wallet`; DEFAULT_WALLET_BUDGETS holds for an absent one. */
  operations: Record<Exclude<FundingKind, 'wallet'>, FundingLimit> & { wallet?: FundingLimit } & Partial<Record<WalletBudget, FundingLimit>> & {
    /** All sign-ups paid from the apps' own sign-up limits together (passes.ts). Absent: no app has any. */
    signup?: FundingLimit;
  };
  apps: Record<string, FundingApp>;
  /** Optional anonymous sponsor budget for local development/tests only; never accepted in FUNDING_POLICY_FILE. */
  anonymous?: FundingAnonymous;
  /** External fees are not bounded by our signed resource bounds. Requires separate review. */
  allowExternalPaymaster: boolean;
};
export type SponsorRule = {
  /** Shown in metrics and logs. Never the raw app key. */
  name: string;
  limit: FundingLimit;
  preset?: string;
  /** The app registered itself (signup.ts): on mainnet it is paid for nothing until it has a preset. */
  selfRegistered?: boolean;
};
/**
 * What the relayer pays for NFT transfers when the policy does not say: 3 a day for one account
 * and 10 in all, 1 STRK each at most. Used only while the global and wallet bounds are open.
 */
export const DEFAULT_NFT_LIMIT: FundingLimit = {
  periodSeconds: 86_400,
  txPerPeriod: 10,
  perAccountPerPeriod: 3,
  maxFeePerTx: DEFAULT_MAX_FEE_PER_TX,
  maxFeePerPeriod: 10n * DEFAULT_MAX_FEE_PER_TX,
  perAccountMaxFeePerPeriod: 3n * DEFAULT_MAX_FEE_PER_TX,
};
/**
 * What the relayer pays for removing owners, and apart from that for revoking sessions and
 * cancelling what is pending, when the policy does not say: 10 a day for one account and 80 in
 * all, 5 STRK each at most. Two budgets, because sessions can be revoked again and again while an
 * owner is removed once, so revocations must not use up the removals.
 */
export const DEFAULT_PROTECTION_LIMIT: FundingLimit = {
  periodSeconds: 86_400,
  txPerPeriod: 80,
  perAccountPerPeriod: 10,
  maxFeePerTx: 5n * DEFAULT_MAX_FEE_PER_TX,
  maxFeePerPeriod: 40n * DEFAULT_MAX_FEE_PER_TX,
  perAccountMaxFeePerPeriod: 10n * DEFAULT_MAX_FEE_PER_TX,
};
const DEFAULT_WALLET_BUDGETS: Record<WalletBudget, FundingLimit> = {
  nft: DEFAULT_NFT_LIMIT,
  removal: DEFAULT_PROTECTION_LIMIT,
  revocation: DEFAULT_PROTECTION_LIMIT,
};
/**
 * A `wallet` debit paid from a budget of its own carries that budget's name as its `app` value; an
 * app's own value is a 64-digit hash. Marked here and not as a kind of its own, so the schema
 * version stays and an older API can still be put back. Such a debit counts against its own bound
 * and no other.
 */
const isWalletBudget = (app: string | null): app is WalletBudget => (WALLET_BUDGETS as readonly (string | null)[]).includes(app);
export type FundingDebit = {
  kind: FundingKind;
  /**
   * For a `wallet` debit with a budget of its own, or a deployment or recovery an app's pass pays
   * for: counted there and in no other.
   */
  budget?: WalletBudget | 'signup';
  account: string;
  maxFee: bigint;
  /** Deterministic signed hash where available; duplicate debits refuse another send. */
  id?: string;
  appKey?: string | null;
  credential?: string | null;
  /** The preset the calls were checked against, or null for none; a stored app must still have it. */
  preset?: string | null;
  external?: boolean;
};
export type PassDebit = { kind: SignupStep; account: string; maxFee: bigint; id: string };
/**
 * One paid guardian recovery relay. `base` names the step (account, action, recovery nonce);
 * attempts of one step are numbered from 0 and each is its own debit. The signed transaction's
 * hash is recorded with the debit, before the broadcast, so a later attempt can be allowed only
 * once this one is shown on chain to have failed. `expiresAt` is the approvals' expiry of an
 * initiation (unix seconds), null for the other actions.
 */
export type GuardianRelayAttempt = { base: string; attempt: number; transactionHash: string; expiresAt: number | null };
/** The nonce a filler is for (recovery/nonce-filler.ts): one attempt ever per chain, relayer and nonce. */
export type NonceFillerKey = { chainId: string; relayer: string; nonce: bigint };
/** One recorded filler: its own hash and the hash of the dropped transaction whose nonce it uses. */
export type NonceFillerAttempt = NonceFillerKey & { transactionHash: string; droppedHash: string };
/** Fillers recorded per rolling hour, over all nonces: a run of dropped transactions cannot spend the budget. */
export const NONCE_FILLERS_PER_HOUR = 3;
/**
 * An app's limits and what is counted against them. Fees are in fri and are the signed maximum of
 * each transaction, which is what the limits count, not the fee paid. Times are in milliseconds.
 */
export type AppUsage = {
  name: string;
  preset: string | null;
  suspended: boolean;
  periodSeconds: number;
  calls: { used: number; limit: number };
  maxFees: { used: string; limit: string };
  perAccount: { calls: number; maxFees: string };
  maxFeePerCall: string;
  /** When the oldest call still counted leaves the period; null when none is. */
  oldestLeavesAt: number | null;
  last30Days: { calls: number; maxFees: string };
  /** What the app may spend in all, and until when; null for an app without either. */
  grant: { used: string; total: string | null; endsAt: number | null } | null;
  /** The app's sign-up limits and what is counted against them; null for an app without any. */
  signups: { periodSeconds: number; used: number; limit: number; perAccount: number; maxFees: { used: string; limit: string }; oldestLeavesAt: number | null } | null;
  /** The tokens that work now, newest first. Empty for an app of the policy file. */
  tokens: StoredToken[];
};
const USAGE_HISTORY_MS = 30 * 86_400_000;

export interface FundingController {
  /** True for durable controllers (PostgreSQL) that require complete signed V3 resource bounds. */
  readonly durable?: boolean;
  /** Refuses with APP_AUTH_REQUIRED. A promise only for an app that is looked up in the database. */
  authorizeApp(appKey: string | null | undefined, credential: string | null | undefined): void | Promise<void>;
  /** Resolves the sponsor rule (metrics name, limits, optional preset) for an authorized request. */
  sponsorRule?(appKey: string | null | undefined): SponsorRule | null | Promise<SponsorRule | null>;
  /** What an app may spend and has spent (`/apps/usage`). Only with stored apps on (apps.ts). */
  appUsage?(appKey: string | null, credential: string | null): Promise<AppUsage>;
  /** A new sponsor token for a stored app (`/apps/token/rotate`). */
  rotateAppToken?(appKey: string | null, credential: string | null, graceSeconds: number): Promise<{ token: string; previousExpiresAt: number }>;
  /** Adds an app without a budget for an owner whose signature was checked (`/apps/signup`, signup.ts). */
  registerApp?(owner: string, name: string): Promise<{ appKey: string; token: string }>;
  /** A new token for the owner's app; every earlier one stops now (`/apps/token/reset`). */
  resetAppToken?(owner: string, appKey: string): Promise<{ token: string }>;
  /** Whether any sponsor budget (anonymous or app) is configured with a non-zero limit. */
  hasSponsorEnabled?(): boolean;
  /** Whether `/sponsor` pays for a request that carries no app credential: only a development budget does. */
  sponsorsWithoutCredential?(): boolean;
  /** Whether the policy pays for owner management calls (`/wallet/sponsor`): global and wallet bounds all non-zero. Ignores a pause. */
  hasWalletEnabled?(): boolean;
  debit(request: FundingDebit): Promise<void>;
  /** A one-time sign-up pass for a new player of a stored app (`/apps/pass`, passes.ts). */
  createSignupPass?(appKey: string | null, credential: string | null): Promise<SignupPass>;
  /** Whether the pass could pay for this step of this account now. The fee is not known yet, so the debit may still not fit. */
  passCovers?(pass: string, account: string, step: SignupStep): Promise<boolean>;
  /**
   * Debits a deployment or recovery from the sign-up limits of the pass's app. False, with nothing
   * debited, when the pass does not pay for it: the caller then uses the budget everyone shares.
   */
  debitPass?(request: PassDebit, pass: string): Promise<boolean>;
  /**
   * Forgets the debit of an attempt whose transaction the gateway refused at admission (the
   * relayer's nonce was not the next one), so nothing of it entered the pool and the attempt
   * cost nothing. Only for that refusal: never after a timeout, a lost answer, a duplicate or
   * any answer that may conceal an accepted transaction. Needs the `id` the debit was made with.
   */
  release?(request: Pick<FundingDebit, 'kind' | 'id'>): Promise<void>;
  /** The latest recorded attempt of a guardian relay step, or null. */
  lastGuardianRelayAttempt?(base: string): Promise<GuardianRelayAttempt | null>;
  /** Debits `request` and records `attempt` in one transaction; refuses an attempt that is not the next one of its step. */
  debitGuardianRelayAttempt?(request: FundingDebit, attempt: GuardianRelayAttempt): Promise<void>;
  /**
   * Forgets the latest attempt of a guardian relay step, and its debit, when the gateway refused
   * its transaction at admission (relayerSendOutcome is not 'unknown'), so nothing entered the
   * pool and the step can be tried again. Only that attempt, and only while it is the latest.
   */
  forgetGuardianRelayAttempt?(attempt: GuardianRelayAttempt, debitId: string): Promise<void>;
  /** The filler recorded for a nonce, or null. */
  nonceFiller?(key: NonceFillerKey): Promise<{ transactionHash: string } | null>;
  /**
   * Debits `request` and records the only filler attempt of its nonce in one transaction, before
   * the broadcast. A pause, a spent budget, the hourly cap or an earlier attempt records nothing.
   * Never released: a recorded attempt stays spent whatever became of the transaction.
   */
  debitNonceFiller?(request: Pick<FundingDebit, 'kind' | 'account' | 'maxFee'>, attempt: NonceFillerAttempt): Promise<void>;
}
export const FUNDING_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS funding_control (
  key TEXT PRIMARY KEY,
  paused BOOLEAN NOT NULL
);
INSERT INTO funding_control (key, paused) VALUES ('global', true) ON CONFLICT (key) DO NOTHING;
CREATE TABLE IF NOT EXISTS funding_debits (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('sponsor','deployment','recovery','wallet')),
  account TEXT NOT NULL,
  app TEXT,
  fee NUMERIC(80,0) NOT NULL CHECK (fee >= 0),
  created_at BIGINT NOT NULL,
  external BOOLEAN NOT NULL
);
CREATE INDEX IF NOT EXISTS funding_debits_time ON funding_debits(created_at);
CREATE INDEX IF NOT EXISTS funding_debits_account ON funding_debits(account, created_at);
CREATE INDEX IF NOT EXISTS funding_debits_app ON funding_debits(app, created_at);
CREATE TABLE IF NOT EXISTS guardian_relay_attempts (
  base TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt >= 0),
  debit_id TEXT NOT NULL UNIQUE,
  transaction_hash TEXT NOT NULL,
  expires_at BIGINT,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (base, attempt)
);
CREATE TABLE IF NOT EXISTS relayer_nonce_fillers (
  chain_id TEXT NOT NULL,
  relayer TEXT NOT NULL,
  nonce TEXT NOT NULL,
  transaction_hash TEXT NOT NULL,
  dropped_hash TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (chain_id, relayer, nonce)
);
`;
/** Run inside the shared versioned schema transaction for pre-wallet databases. */
export const FUNDING_V3_MIGRATION_SQL = `
ALTER TABLE funding_debits DROP CONSTRAINT IF EXISTS funding_debits_kind_check;
ALTER TABLE funding_debits ADD CONSTRAINT funding_debits_kind_check CHECK (kind IN ('sponsor','deployment','recovery','wallet'));
`;
export function disabledFundingPolicy(): FundingPolicy {
  const off = (): FundingLimit => ({ periodSeconds: 3600, txPerPeriod: 0, perAccountPerPeriod: 0, maxFeePerTx: 0n, maxFeePerPeriod: 0n, perAccountMaxFeePerPeriod: 0n });
  return { global: off(), operations: { sponsor: off(), deployment: off(), recovery: off(), wallet: off() }, apps: {}, allowExternalPaymaster: false };
}
export function parseFundingPolicy(v: any): FundingPolicy {
  if (!v || typeof v !== 'object' || Array.isArray(v) || !v.operations || !v.apps || Array.isArray(v.apps) || typeof v.apps !== 'object' || typeof v.allowExternalPaymaster !== 'boolean') return failPolicy();
  const apps: Record<string, FundingApp> = Object.create(null);
  for (const [key, entry] of Object.entries(v.apps) as [string, any][]) {
    if (!APP_KEY.test(key) || !isCredentialHash(entry?.credentialHash)) return failPolicy();
    if (entry.preset !== undefined && (typeof entry.preset !== 'string' || !PRESET_NAME.test(entry.preset))) return failPolicy();
    apps[key] = { ...limit(entry), credentialHash: entry.credentialHash, ...(entry.preset !== undefined ? { preset: entry.preset } : {}) };
  }
  return { global: limit(v.global), operations: { sponsor: limit(v.operations.sponsor), deployment: limit(v.operations.deployment), recovery: limit(v.operations.recovery), wallet: v.operations.wallet === undefined ? disabledFundingPolicy().operations.wallet! : limit(v.operations.wallet), ...Object.fromEntries(WALLET_BUDGETS.filter(name => v.operations[name] !== undefined).map(name => [name, limit(v.operations[name])])), ...(v.operations.signup === undefined ? {} : { signup: limit(v.operations.signup) }) }, apps, allowExternalPaymaster: v.allowExternalPaymaster };
}
export function loadFundingPolicy(path?: string): FundingPolicy {
  if (!path) return disabledFundingPolicy();
  try { return parseFundingPolicy(JSON.parse(readFileSync(path, 'utf8'))); }
  catch { throw new Error('FUNDING_POLICY_INVALID'); }
}

/** Fail fast if an operator still sets the removed SPONSOR_BUDGETS_FILE variable. */
export function assertNoLegacySponsorBudgetsEnv(env: Record<string, string | undefined>): void {
  if (env.SPONSOR_BUDGETS_FILE) {
    throw new Error('SPONSOR_BUDGETS_FILE_REMOVED: use FUNDING_POLICY_FILE instead');
  }
}

/**
 * Default in-memory funding policy for local development (SQLite mode without FUNDING_POLICY_FILE):
 * SPONSORED_PER_HOUR, or 120/hour on testnets and off on mainnet.
 */
export function defaultDevFundingPolicy(chain: string, sponsoredPerHour: string | undefined): FundingPolicy {
  let txPerPeriod = chain === 'SN_MAIN' ? 0 : 120;
  if (sponsoredPerHour !== undefined && sponsoredPerHour !== '') {
    txPerPeriod = Number(sponsoredPerHour);
    if (!Number.isInteger(txPerPeriod) || txPerPeriod < 0) throw new Error('SPONSORED_PER_HOUR must be a whole number');
  }
  const perAccountPerPeriod = Math.min(txPerPeriod, 30);
  const maxFeePerTx = DEFAULT_MAX_FEE_PER_TX;
  const maxFeePerPeriod = maxFeePerTx * BigInt(Math.max(txPerPeriod, 1));
  const sponsorLimit: FundingLimit = {
    periodSeconds: 3600,
    txPerPeriod,
    perAccountPerPeriod,
    maxFeePerTx,
    maxFeePerPeriod,
    perAccountMaxFeePerPeriod: maxFeePerPeriod,
  };
  return {
    global: { ...sponsorLimit },
    operations: {
      sponsor: { ...sponsorLimit },
      deployment: { ...sponsorLimit },
      recovery: { ...sponsorLimit },
      wallet: { ...sponsorLimit },
    },
    apps: {},
    anonymous: { ...sponsorLimit },
    allowExternalPaymaster: true,
  };
}

const hex = (value: string | bigint) => '0x' + BigInt(value).toString(16);
const relayBase = (base: string): string => {
  if (typeof base !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(base)) throw new Error('FUNDING_DEBIT_INVALID');
  return 'guardian:' + BigInt(base).toString(16);
};

/** The ledger row of a debit made with an id: a wallet nonce, a sponsor attempt, or a transaction hash. */
const storedDebitId = (kind: FundingKind, id: string): string => (kind === 'wallet' ? 'wallet:' : kind === 'sponsor' ? 'attempt:' : 'tx:') + BigInt(id).toString(16);
const releasable = (request: Pick<FundingDebit, 'kind' | 'id'>): string => {
  if (request.kind !== 'sponsor' && request.kind !== 'wallet') throw new Error('FUNDING_RELEASE_INVALID');
  if (!request.id || !/^0x[0-9a-fA-F]{1,64}$/.test(request.id)) throw new Error('FUNDING_DEBIT_ID_INVALID');
  return storedDebitId(request.kind, request.id);
};

function assertWithinFeeCeiling(kind: FundingKind, scope: FundingScope, maxFee: bigint, maxFeePerTx: bigint): void {
  if (maxFee > maxFeePerTx) {
    // Fee figures and the limit's scope only (no account, app key or request), so a policy can be sized.
    log('warn', 'funding_fee_ceiling', { kind, scope, max_fee_fri: maxFee.toString(), max_fee_per_tx_fri: maxFeePerTx.toString() });
    throw new HttpError(402, 'FUNDING_FEE_CEILING');
  }
}

/** The same test `debit` makes before it counts anything: a zero in any field refuses with FUNDING_DISABLED. */
const boundOpen = (bound: FundingLimit | undefined): boolean =>
  !!bound && !!bound.txPerPeriod && !!bound.perAccountPerPeriod && !!bound.maxFeePerTx && !!bound.maxFeePerPeriod && !!bound.perAccountMaxFeePerPeriod;

type FundingScope = 'global' | 'operation' | 'app' | 'signup' | WalletBudget;
/** A bound that must be open and whose fee ceiling holds; `counted` when the debit also uses it up. */
type FundingCheck = { bound: FundingLimit; scope: FundingScope; counted: boolean };

/** The bounds of a debit, in the order they are checked. A debit with a budget of its own uses up that one only. */
function fundingChecks(policy: FundingPolicy, request: FundingDebit, appBound: FundingLimit | undefined): FundingCheck[] {
  const own = request.budget;
  const signup = own === 'signup';
  if (own && (signup ? request.kind !== 'deployment' && request.kind !== 'recovery' : request.kind !== 'wallet')) throw new Error('FUNDING_DEBIT_INVALID');
  const counted = !own;
  return [
    { bound: policy.global, scope: 'global', counted },
    { bound: policy.operations[request.kind] ?? disabledFundingPolicy().operations.wallet!, scope: 'operation', counted },
    ...(own ? [{ bound: policy.operations[own] ?? (signup ? disabledFundingPolicy().global : DEFAULT_WALLET_BUDGETS[own]), scope: own, counted: true }] : []),
    ...(request.kind === 'sponsor' || signup ? [{ bound: appBound!, scope: 'app' as const, counted: true }] : []),
  ];
}

function assertBoundAllows(request: FundingDebit, { bound, scope }: FundingCheck): void {
  if (!boundOpen(bound)) throw new HttpError(403, 'FUNDING_DISABLED');
  assertWithinFeeCeiling(request.kind, scope, request.maxFee, bound.maxFeePerTx);
}

/** Refuses a debit that no longer fits in what the bound allows for the period, in all or for the account. */
function assertBoundHasRoom(request: FundingDebit, { bound, scope }: FundingCheck, usage: WindowUsage, now: number): void {
  const nft = scope === 'nft';
  if (usage.n >= bound.txPerPeriod || usage.fee + request.maxFee > bound.maxFeePerPeriod) {
    const wait = capRetryAfterSeconds(usage.oldest, bound.periodSeconds, now);
    throw nft ? new HttpError(429, 'NFT_FUNDING_CAP', wait) : new HttpError(429, 'FUNDING_CAP', wait);
  }
  if (usage.accountN >= bound.perAccountPerPeriod || usage.accountFee + request.maxFee > bound.perAccountMaxFeePerPeriod) {
    const wait = capRetryAfterSeconds(usage.accountOldest, bound.periodSeconds, now);
    throw nft ? new HttpError(429, 'ACCOUNT_NFT_FUNDING_CAP', wait) : new HttpError(429, 'ACCOUNT_FUNDING_CAP', wait);
  }
}

function walletEnabled(policy: FundingPolicy): boolean {
  return boundOpen(policy.global) && boundOpen(policy.operations.wallet);
}

/** Says why a pass did not pay. Never the pass, the account or the app. */
function passUnused(step: SignupStep, reason: string): false {
  log('info', 'signup_pass_unused', { step, reason });
  return false;
}

const validCredential = (credential: string | null | undefined): credential is string =>
  typeof credential === 'string' && credential.length > 0 && credential.length <= 4096;

function verifyAppCredential(policy: FundingPolicy, appKey: string | null | undefined, credential: string | null | undefined): void {
  const app = appKey && APP_KEY.test(appKey) ? policy.apps[appKey] : undefined;
  // Hash before comparison; never retain or log the bearer. The app key is only an ID.
  const valid = validCredential(credential);
  const provided = digest(valid ? credential : '');
  const expected = app?.credentialHash ?? '0'.repeat(64);
  const matches = timingSafeEqual(Buffer.from(provided, 'hex'), Buffer.from(expected, 'hex'));
  if (!app || !valid || !matches) throw new HttpError(403, 'APP_AUTH_REQUIRED');
}

function resolveAppRule(policy: FundingPolicy, appKey: string | null | undefined, allowAnonymous: boolean): SponsorRule | null {
  if (appKey === null || appKey === undefined || appKey === '') {
    if (!allowAnonymous || !policy.anonymous) return null;
    return { name: 'anonymous', limit: policy.anonymous, preset: policy.anonymous.preset };
  }
  if (!APP_KEY.test(appKey)) return null;
  const app = policy.apps[appKey];
  if (!app) return null;
  return { name: app.name ?? budgetLabel(appKey), limit: app, preset: app.preset };
}

const budgetLabel = (appKey: string) => 'app_' + digest(appKey).slice(0, 20);
/** A suspended app keeps its limits on record and is paid for nothing. */
const storedLimit = (app: StoredApp, limit = app.limit): FundingLimit => (app.suspended ? { ...limit, txPerPeriod: 0 } : limit);
/** The app's sign-up limits as they hold now, or null when nothing of its sign-ups can be paid. */
const openSignups = (app: StoredApp | null): FundingLimit | null => {
  const limit = app?.signupLimit ? storedLimit(app, app.signupLimit) : null;
  return boundOpen(limit ?? undefined) ? limit : null;
};

/**
 * Release the debit of a recovery or deployment in the same SQL transaction that settles its job:
 * a recorded refusal of the proof, or a transaction confirmed dropped. Guardian debits stay.
 */
export async function releaseRejectedRecoveryDebit(tx: TransactionSQL, account: string, transactionHash: string): Promise<void> {
  const normalized = '0x' + BigInt(account).toString(16);
  const id = 'tx:' + BigInt(transactionHash).toString(16);
  await accountingLock(tx);
  await tx`DELETE FROM funding_debits WHERE id = ${id} AND account = ${normalized}
    AND kind IN ('recovery', 'deployment') AND external = false
    AND NOT EXISTS (SELECT 1 FROM guardian_relay_attempts WHERE debit_id = ${id})`;
}

export class PostgresFunding implements FundingController {
  readonly durable = true;
  constructor(private readonly sql: SQL, private readonly policy: FundingPolicy, private readonly now = Date.now, private readonly options: { storedApps?: boolean } = {}) {}

  /** Whether the key is to be looked up in the database: stored apps are on and the file does not name it. */
  private isStoredKey(appKey: string | null | undefined): appKey is string {
    return Boolean(this.options.storedApps) && typeof appKey === 'string' && APP_KEY.test(appKey) && !this.policy.apps[appKey];
  }

  authorizeApp(appKey: string | null | undefined, credential: string | null | undefined): void | Promise<void> {
    if (!this.isStoredKey(appKey) || !validCredential(credential)) return verifyAppCredential(this.policy, appKey, credential);
    return this.storedAppFor(this.sql, appKey, credential).then(() => {});
  }

  private async storedAppFor(sql: SQL, appKey: string, credential: string | null | undefined): Promise<StoredApp> {
    const app = validCredential(credential) ? await authorizeStoredApp(sql, appKey, credential, this.now()) : null;
    if (!app) throw new HttpError(403, 'APP_AUTH_REQUIRED');
    return app;
  }

  sponsorRule(appKey: string | null | undefined): SponsorRule | null | Promise<SponsorRule | null> {
    if (!this.isStoredKey(appKey)) return resolveAppRule(this.policy, appKey, false);
    return readStoredApp(this.sql, appKey).then(app => app && { name: budgetLabel(appKey), limit: storedLimit(app), preset: app.preset, selfRegistered: app.owner !== null });
  }

  sponsorsWithoutCredential(): boolean {
    return false;
  }

  hasSponsorEnabled(): boolean {
    // Closed global or sponsor bounds refuse every app, whatever its own limits say.
    return boundOpen(this.policy.global) && boundOpen(this.policy.operations.sponsor)
      && (Boolean(this.options.storedApps) || Object.values(this.policy.apps).some(app => app.txPerPeriod > 0));
  }

  async appUsage(appKey: string | null, credential: string | null): Promise<AppUsage> {
    if (!this.options.storedApps) throw new HttpError(404, 'APPS_NOT_AVAILABLE');
    await this.authorizeApp(appKey, credential);
    const stored = this.isStoredKey(appKey) ? await this.storedAppFor(this.sql, appKey, credential) : null;
    const file = this.policy.apps[appKey!];
    const limit = stored?.limit ?? file!;
    const now = this.now();
    const cutoff = now - limit.periodSeconds * 1000;
    const month = now - USAGE_HISTORY_MS;
    const [row] = await this.sql`SELECT COUNT(*) FILTER (WHERE created_at > ${cutoff}) AS n, COALESCE(SUM(fee) FILTER (WHERE created_at > ${cutoff}), 0)::text AS fee,
      (MIN(created_at) FILTER (WHERE created_at > ${cutoff}))::text AS oldest, COUNT(*) FILTER (WHERE created_at > ${month}) AS month_n, COALESCE(SUM(fee) FILTER (WHERE created_at > ${month}), 0)::text AS month_fee
      FROM funding_debits WHERE app = ${digest(appKey!)} AND created_at > ${Math.min(cutoff, month)}`;
    return {
      name: stored?.name ?? file?.name ?? budgetLabel(appKey!),
      preset: (stored ? stored.preset : file?.preset) ?? null,
      suspended: stored?.suspended ?? false,
      periodSeconds: limit.periodSeconds,
      calls: { used: Number(row.n), limit: limit.txPerPeriod },
      maxFees: { used: row.fee, limit: limit.maxFeePerPeriod.toString() },
      perAccount: { calls: limit.perAccountPerPeriod, maxFees: limit.perAccountMaxFeePerPeriod.toString() },
      maxFeePerCall: limit.maxFeePerTx.toString(),
      oldestLeavesAt: row.oldest === null ? null : Number(row.oldest) + limit.periodSeconds * 1000,
      last30Days: { calls: Number(row.month_n), maxFees: row.month_fee },
      grant: await this.grantUsage(stored),
      signups: await this.signupUsage(stored, now),
      tokens: stored ? await activeTokens(this.sql, stored.appKey, now) : [],
    };
  }

  private async signupUsage(app: StoredApp | null, now: number): Promise<AppUsage['signups']> {
    const limit = app?.signupLimit;
    if (!limit) return null;
    const usage = await this.usage(this.sql, { bound: limit, scope: 'app', counted: true }, 'recovery', '', signupMark(app.appKey), now);
    return {
      periodSeconds: limit.periodSeconds,
      used: usage.n,
      limit: limit.txPerPeriod,
      perAccount: limit.perAccountPerPeriod,
      maxFees: { used: usage.fee.toString(), limit: limit.maxFeePerPeriod.toString() },
      oldestLeavesAt: usage.oldest === null ? null : usage.oldest + limit.periodSeconds * 1000,
    };
  }

  private async grantUsage(app: StoredApp | null): Promise<AppUsage['grant']> {
    if (!app || (app.grant.totalMaxFee === null && app.grant.endsAt === null)) return null;
    return { used: (await spentByApp(this.sql, app.appKey)).toString(), total: app.grant.totalMaxFee?.toString() ?? null, endsAt: app.grant.endsAt };
  }

  async rotateAppToken(appKey: string | null, credential: string | null, graceSeconds: number): Promise<{ token: string; previousExpiresAt: number }> {
    if (!this.options.storedApps) throw new HttpError(404, 'APPS_NOT_AVAILABLE');
    await this.authorizeApp(appKey, credential);
    if (!this.isStoredKey(appKey)) throw new HttpError(409, 'APP_MANAGED_BY_OPERATOR');
    return rotateStoredToken(this.sql, appKey, credential!, graceSeconds, this.now);
  }

  async registerApp(owner: string, name: string): Promise<{ appKey: string; token: string }> {
    if (!this.options.storedApps) throw new HttpError(404, 'APPS_NOT_AVAILABLE');
    return registerOwnedApp(this.sql, owner, name, this.now());
  }

  async resetAppToken(owner: string, appKey: string): Promise<{ token: string }> {
    if (!this.options.storedApps) throw new HttpError(404, 'APPS_NOT_AVAILABLE');
    return resetOwnedToken(this.sql, owner, appKey, this.now());
  }

  async createSignupPass(appKey: string | null, credential: string | null): Promise<SignupPass> {
    if (!this.options.storedApps) throw new HttpError(404, 'APPS_NOT_AVAILABLE');
    await this.authorizeApp(appKey, credential);
    if (!this.isStoredKey(appKey)) throw new HttpError(409, 'APP_MANAGED_BY_OPERATOR');
    const app = await this.storedAppFor(this.sql, appKey, credential);
    if (!openSignups(app) || !boundOpen(this.policy.operations.signup)) throw new HttpError(403, 'APP_SIGNUPS_DISABLED');
    return createPass(this.sql, appKey, this.now());
  }

  async passCovers(pass: string, account: string, step: SignupStep): Promise<boolean> {
    if (!this.options.storedApps || !boundOpen(this.policy.operations.signup)) return false;
    const now = this.now();
    const appKey = await appOfPass(this.sql, pass, hex(account), step, now);
    if (!appKey || !this.isStoredKey(appKey)) return false;
    try {
      await this.passApp(this.sql, { kind: step, account, maxFee: 0n }, appKey, now);
      return true;
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return false;
    }
  }

  async debitPass(request: PassDebit, pass: string): Promise<boolean> {
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(request.account) || request.maxFee < 0n || request.maxFee > FRI_MAX) throw new Error('FUNDING_DEBIT_INVALID');
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(request.id)) throw new Error('FUNDING_DEBIT_ID_INVALID');
    if (!this.options.storedApps) return false;
    const account = hex(request.account);
    const id = storedDebitId(request.kind, request.id);
    return this.sql.begin(async tx => {
      await accountingLock(tx);
      const now = this.now();
      const appKey = await appOfPass(tx, pass, account, request.kind, now);
      if (!appKey || !this.isStoredKey(appKey)) return passUnused(request.kind, 'SIGNUP_PASS_INVALID');
      try {
        await this.passApp(tx, request, appKey, now);
      } catch (error) {
        // Nothing is written yet. A spent, closed or suspended allowance is no reason to refuse a sign-in.
        if (!(error instanceof HttpError)) throw error;
        return passUnused(request.kind, error.message);
      }
      await this.refuseUnpayable(tx, id);
      await this.insertDebit(tx, { ...request, budget: 'signup' }, id, account, signupMark(appKey), now);
      await usePass(tx, pass, account, request.kind, id);
      return true;
    });
  }

  /** Refuses a debit that the sign-up limits of the app, of all apps together, or the app's grant do not allow. */
  private async passApp(sql: SQL, request: Omit<PassDebit, 'id'>, appKey: string, now: number): Promise<void> {
    const app = await readStoredApp(sql, appKey);
    const limit = openSignups(app);
    if (!app || !limit) throw new HttpError(403, 'APP_SIGNUPS_DISABLED');
    await this.assertChecks(sql, { ...request, budget: 'signup' }, limit, hex(request.account), signupMark(appKey), now);
    await assertGrantAllows(sql, app, request.maxFee, now);
  }

  hasWalletEnabled(): boolean {
    return walletEnabled(this.policy);
  }

  async debit(request: FundingDebit): Promise<void> {
    if (!['sponsor', 'deployment', 'recovery', 'wallet'].includes(request.kind)) throw new Error('FUNDING_KIND_INVALID');
    if (request.budget === 'signup') throw new Error('FUNDING_DEBIT_INVALID');
    if (typeof request.account !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(request.account) || typeof request.maxFee !== 'bigint' || request.maxFee < 0n || request.maxFee > FRI_MAX) throw new Error('FUNDING_DEBIT_INVALID');
    if (request.kind === 'sponsor') await this.authorizeApp(request.appKey, request.credential);
    if (request.external && !this.policy.allowExternalPaymaster) throw new HttpError(403, 'EXTERNAL_SPENDING_CONTROLS_REQUIRED');
    const account = '0x' + BigInt(request.account).toString(16);
    const app = request.kind === 'sponsor' ? digest(request.appKey!) : request.budget ?? null;
    if (request.id && !/^0x[0-9a-fA-F]{1,64}$/.test(request.id)) throw new Error('FUNDING_DEBIT_ID_INVALID');
    const id = request.id ? storedDebitId(request.kind, request.id) : 'attempt:' + randomUUID();
    await this.sql.begin(async tx => {
      await accountingLock(tx);
      // Read under the lock: a grant or a token may end while the request waits for it.
      const now = this.now();
      if (!Number.isSafeInteger(now) || now < 0) throw new Error('FUNDING_CLOCK_INVALID');
      await this.debitWithin(tx, request, id, account, app, now);
    });
  }

  async release(request: Pick<FundingDebit, 'kind' | 'id'>): Promise<void> {
    const id = releasable(request);
    await this.sql.begin(async tx => {
      await accountingLock(tx);
      await tx`DELETE FROM funding_debits WHERE id = ${id} AND kind = ${request.kind} AND external = false
        AND NOT EXISTS (SELECT 1 FROM guardian_relay_attempts WHERE debit_id = ${id})`;
    });
  }

  async lastGuardianRelayAttempt(base: string): Promise<GuardianRelayAttempt | null> {
    const key = relayBase(base);
    const [row] = await this.sql`SELECT attempt, transaction_hash, expires_at FROM guardian_relay_attempts WHERE base = ${key} ORDER BY attempt DESC LIMIT 1`;
    if (!row) return null;
    return { base, attempt: Number(row.attempt), transactionHash: row.transaction_hash, expiresAt: row.expires_at === null ? null : Number(row.expires_at) };
  }

  async debitGuardianRelayAttempt(request: FundingDebit, attempt: GuardianRelayAttempt): Promise<void> {
    if (request.kind !== 'recovery' || request.external || !request.id || !/^0x[0-9a-fA-F]{1,64}$/.test(request.id)) throw new Error('FUNDING_DEBIT_INVALID');
    if (!Number.isSafeInteger(attempt.attempt) || attempt.attempt < 0 || attempt.attempt > 2 ** 31 - 1) throw new Error('FUNDING_DEBIT_INVALID');
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(attempt.transactionHash) || (attempt.expiresAt !== null && (!Number.isSafeInteger(attempt.expiresAt) || attempt.expiresAt < 0))) throw new Error('FUNDING_DEBIT_INVALID');
    const key = relayBase(attempt.base);
    if (typeof request.account !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(request.account) || typeof request.maxFee !== 'bigint' || request.maxFee < 0n || request.maxFee > FRI_MAX) throw new Error('FUNDING_DEBIT_INVALID');
    const account = '0x' + BigInt(request.account).toString(16);
    const id = 'tx:' + BigInt(request.id).toString(16);
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('FUNDING_CLOCK_INVALID');
    await this.sql.begin(async tx => {
      await accountingLock(tx);
      // Attempts of a step are taken one at a time, in order: a second request that resolved
      // the same earlier attempt loses here, before it is debited.
      const [last] = await tx`SELECT MAX(attempt) AS attempt FROM guardian_relay_attempts WHERE base = ${key}`;
      const expected = last?.attempt === null || last?.attempt === undefined ? 0 : Number(last.attempt) + 1;
      if (attempt.attempt !== expected) throw new HttpError(409, 'FUNDING_ALREADY_DEBITED');
      await this.debitWithin(tx, request, id, account, null, now);
      await tx`INSERT INTO guardian_relay_attempts (base, attempt, debit_id, transaction_hash, expires_at, created_at) VALUES (${key}, ${attempt.attempt}, ${id}, ${'0x' + BigInt(attempt.transactionHash).toString(16)}, ${attempt.expiresAt}, ${now})`;
    });
  }

  async forgetGuardianRelayAttempt(attempt: GuardianRelayAttempt, debitId: string): Promise<void> {
    const key = relayBase(attempt.base);
    const hash = '0x' + BigInt(attempt.transactionHash).toString(16);
    await this.sql.begin(async tx => {
      await accountingLock(tx);
      const [row] = await tx`DELETE FROM guardian_relay_attempts WHERE base = ${key} AND attempt = ${attempt.attempt} AND transaction_hash = ${hash}
        AND attempt = (SELECT MAX(attempt) FROM guardian_relay_attempts WHERE base = ${key}) RETURNING debit_id`;
      if (row && row.debit_id === 'tx:' + BigInt(debitId).toString(16)) await tx`DELETE FROM funding_debits WHERE id = ${row.debit_id} AND kind = 'recovery'`;
    });
  }

  async nonceFiller(key: NonceFillerKey): Promise<{ transactionHash: string } | null> {
    const [row] = await this.sql`SELECT transaction_hash FROM relayer_nonce_fillers
      WHERE chain_id = ${hex(key.chainId)} AND relayer = ${hex(key.relayer)} AND nonce = ${hex(key.nonce)}`;
    return row ? { transactionHash: row.transaction_hash } : null;
  }

  async debitNonceFiller(request: Pick<FundingDebit, 'kind' | 'account' | 'maxFee'>, attempt: NonceFillerAttempt): Promise<void> {
    if (request.kind !== 'recovery' && request.kind !== 'deployment') throw new Error('FUNDING_KIND_INVALID');
    if (request.maxFee < 0n || request.maxFee > FRI_MAX) throw new Error('FUNDING_DEBIT_INVALID');
    const account = hex(request.account);
    const transactionHash = hex(attempt.transactionHash);
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('FUNDING_CLOCK_INVALID');
    await this.sql.begin(async tx => {
      await accountingLock(tx);
      const recorded = await tx`INSERT INTO relayer_nonce_fillers (chain_id, relayer, nonce, transaction_hash, dropped_hash, created_at)
        VALUES (${hex(attempt.chainId)}, ${hex(attempt.relayer)}, ${hex(attempt.nonce)}, ${transactionHash}, ${hex(attempt.droppedHash)}, ${now})
        ON CONFLICT DO NOTHING RETURNING nonce`;
      if (recorded.length !== 1) throw new Error('FILLER_ALREADY_ATTEMPTED');
      // This attempt is counted too; a throw below rolls it back.
      const [recent] = await tx`SELECT COUNT(*) AS n FROM relayer_nonce_fillers WHERE created_at > ${now - 3_600_000}`;
      if (Number(recent.n) > NONCE_FILLERS_PER_HOUR) throw new Error('FILLER_HOURLY_CAP');
      await this.debitWithin(tx, request, 'tx:' + BigInt(transactionHash).toString(16), account, null, now);
    });
  }

  /** Refuses while spending is paused, and a debit that was made already. */
  private async refuseUnpayable(tx: SQL, id: string): Promise<void> {
    const [control] = await tx`SELECT paused FROM funding_control WHERE key = 'global'`;
    if (!control || control.paused) throw new HttpError(503, 'SPENDING_PAUSED');
    if ((await tx`SELECT 1 FROM funding_debits WHERE id = ${id}`).length) throw new HttpError(409, 'FUNDING_ALREADY_DEBITED');
  }

  private async assertChecks(sql: SQL, request: FundingDebit, appBound: FundingLimit | undefined, account: string, app: string | null, now: number): Promise<void> {
    for (const check of fundingChecks(this.policy, request, appBound)) {
      assertBoundAllows(request, check);
      if (check.counted) assertBoundHasRoom(request, check, await this.usage(sql, check, request.kind, account, app, now), now);
    }
  }

  private insertDebit(tx: SQL, request: FundingDebit, id: string, account: string, app: string | null, now: number) {
    return tx`INSERT INTO funding_debits (id, kind, account, app, fee, created_at, external) VALUES (${id}, ${request.kind}, ${account}, ${app}, ${request.maxFee.toString()}, ${now}, ${request.external ?? false})`;
  }

  private async debitWithin(tx: SQL, request: FundingDebit, id: string, account: string, app: string | null, now: number): Promise<void> {
    await this.refuseUnpayable(tx, id);
    // A stored app is read again here, under the lock: a budget cut or a token replaced since the
    // request came in already holds for this debit.
    const stored = request.kind === 'sponsor' && this.isStoredKey(request.appKey) ? await this.storedAppFor(tx, request.appKey, request.credential) : null;
    // The calls were checked against another preset: nothing is sent, and a retry is checked again.
    if (stored && request.preset !== undefined && (stored.preset ?? null) !== request.preset) throw new HttpError(503, 'RELAYER_BUSY', 1);
    const appBound = stored ? storedLimit(stored) : this.policy.apps[request.appKey ?? ''];
    await this.assertChecks(tx, request, appBound, account, app, now);
    if (stored) await assertGrantAllows(tx, stored, request.maxFee, now);
    await this.insertDebit(tx, request, id, account, app, now);
  }

  /** Count, fees and oldest debit counted against a bound, in all and for one account. */
  private async usage(tx: SQL, { bound, scope }: FundingCheck, kind: FundingKind, account: string, app: string | null, now: number): Promise<WindowUsage> {
    const cutoff = now - bound.periodSeconds * 1000;
    const shared = tx`(app IS NULL OR (app NOT IN ${tx([...WALLET_BUDGETS])} AND app NOT LIKE 'signup:%'))`;
    const counted = scope === 'global' ? shared
      : scope === 'operation' ? tx`kind = ${kind} AND ${shared}`
      : scope === 'signup' ? tx`app LIKE 'signup:%'`
      : tx`app = ${app}`;
    const [row] = await tx`SELECT COUNT(*) AS n, COALESCE(SUM(fee), 0)::text AS fee, COUNT(*) FILTER (WHERE account = ${account}) AS account_n, COALESCE(SUM(fee) FILTER (WHERE account = ${account}), 0)::text AS account_fee, MIN(created_at)::text AS oldest, (MIN(created_at) FILTER (WHERE account = ${account}))::text AS account_oldest FROM funding_debits WHERE created_at > ${cutoff} AND ${counted}`;
    const oldest = (value: string | null) => (value === null ? null : Number(value));
    return { n: Number(row.n), fee: BigInt(row.fee), oldest: oldest(row.oldest), accountN: Number(row.account_n), accountFee: BigInt(row.account_fee), accountOldest: oldest(row.account_oldest) };
  }

  async setPaused(paused: boolean): Promise<void> {
    await this.sql.begin(async tx => {
      await accountingLock(tx);
      await tx`INSERT INTO funding_control (key, paused) VALUES ('global', ${paused}) ON CONFLICT (key) DO UPDATE SET paused = EXCLUDED.paused`;
    });
  }
  async isPaused(): Promise<boolean> {
    const [row] = await this.sql`SELECT paused FROM funding_control WHERE key = 'global'`;
    return !row || row.paused;
  }
}

export interface MemoryFundingOptions {
  now?: () => number;
  /** Require app key + credential hash on sponsor requests. Default true; false for local dev/anonymous mode. */
  requireCredentials?: boolean;
  /** Start paused. Default false for in-memory dev/test. */
  paused?: boolean;
}

type MemoryDebitRecord = {
  id: string;
  kind: FundingKind;
  account: string;
  app: string | null;
  fee: bigint;
  createdAt: number;
  external: boolean;
};

type WindowUsage = { n: number; fee: bigint; oldest: number | null; accountN: number; accountFee: bigint; accountOldest: number | null };

/** Whether a debit is inside the window and counts against a bound of this scope. */
function countsInScope(d: MemoryDebitRecord, cutoff: number, scope: FundingScope, kind: FundingKind, app: string | null): boolean {
  if (d.createdAt <= cutoff) return false;
  const shared = !isWalletBudget(d.app) && !isSignupMark(d.app);
  if (scope === 'global') return shared;
  if (scope === 'operation') return shared && d.kind === kind;
  if (scope === 'signup') return isSignupMark(d.app);
  return d.app === app;
}

/** Count, fees and oldest debit counted against a bound of this scope, in all and for one account. */
function windowUsage(debits: readonly MemoryDebitRecord[], cutoff: number, scope: FundingScope, kind: FundingKind, app: string | null, account: string): WindowUsage {
  const usage: WindowUsage = { n: 0, fee: 0n, oldest: null, accountN: 0, accountFee: 0n, accountOldest: null };
  for (const d of debits) {
    if (!countsInScope(d, cutoff, scope, kind, app)) continue;
    usage.n += 1;
    usage.fee += d.fee;
    if (usage.oldest === null || d.createdAt < usage.oldest) usage.oldest = d.createdAt;
    if (d.account === account) {
      usage.accountN += 1;
      usage.accountFee += d.fee;
      if (usage.accountOldest === null || d.createdAt < usage.accountOldest) usage.accountOldest = d.createdAt;
    }
  }
  return usage;
}

/**
 * The `retry-after` for a spent cap, in seconds. The window slides, so the soonest a retry can pass
 * is when the oldest debit counted against the cap leaves it; a fee cap may need more than one to
 * leave, so this is a lower bound, never past the period. With nothing counted (one call larger
 * than the whole cap) waiting a period changes nothing, and the period is sent.
 */
export function capRetryAfterSeconds(oldest: number | null, periodSeconds: number, now: number): number {
  if (oldest === null) return periodSeconds;
  return Math.min(periodSeconds, Math.max(1, Math.ceil((oldest + periodSeconds * 1000 - now) / 1000)));
}

/**
 * In-memory FundingController for local development and tests. Enforces the same FundingPolicy
 * rules as PostgresFunding without PostgreSQL. Lost on restart, not shared between replicas.
 */
export class MemoryFunding implements FundingController {
  readonly durable = false;
  private readonly now: () => number;
  private readonly requireCredentials: boolean;
  private paused: boolean;
  private readonly debits: MemoryDebitRecord[] = [];
  private readonly debitIds = new Set<string>();
  private readonly guardianAttempts = new Map<string, GuardianRelayAttempt[]>();

  constructor(private readonly policy: FundingPolicy, options: MemoryFundingOptions = {}) {
    this.now = options.now ?? Date.now;
    this.requireCredentials = options.requireCredentials ?? true;
    this.paused = options.paused ?? false;
  }

  authorizeApp(appKey: string | null | undefined, credential: string | null | undefined): void {
    if (this.requireCredentials) {
      verifyAppCredential(this.policy, appKey, credential);
      return;
    }
    if (appKey === null || appKey === undefined || appKey === '') {
      if (!this.policy.anonymous) throw new HttpError(403, 'APP_AUTH_REQUIRED');
      return;
    }
    if (!APP_KEY.test(appKey) || !this.policy.apps[appKey]) throw new HttpError(403, 'UNKNOWN_APP_KEY');
  }

  sponsorRule(appKey: string | null | undefined): SponsorRule | null {
    return resolveAppRule(this.policy, appKey, !this.requireCredentials);
  }

  sponsorsWithoutCredential(): boolean {
    return !this.requireCredentials && (this.policy.anonymous?.txPerPeriod ?? 0) > 0;
  }

  hasSponsorEnabled(): boolean {
    return this.sponsorsWithoutCredential()
      || Object.values(this.policy.apps).some(app => app.txPerPeriod > 0);
  }

  hasWalletEnabled(): boolean {
    return walletEnabled(this.policy);
  }

  async debit(request: FundingDebit): Promise<void> {
    if (!['sponsor', 'deployment', 'recovery', 'wallet'].includes(request.kind)) throw new Error('FUNDING_KIND_INVALID');
    if (typeof request.account !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(request.account) || typeof request.maxFee !== 'bigint' || request.maxFee < 0n || request.maxFee > FRI_MAX) throw new Error('FUNDING_DEBIT_INVALID');
    if (request.kind === 'sponsor') this.authorizeApp(request.appKey, request.credential);
    if (request.external && !this.policy.allowExternalPaymaster) throw new HttpError(403, 'EXTERNAL_SPENDING_CONTROLS_REQUIRED');
    const account = '0x' + BigInt(request.account).toString(16);
    const app = request.kind === 'sponsor' ? (request.appKey ? digest(request.appKey) : 'anonymous') : request.budget ?? null;
    if (request.id && !/^0x[0-9a-fA-F]{1,64}$/.test(request.id)) throw new Error('FUNDING_DEBIT_ID_INVALID');
    const id = request.id ? storedDebitId(request.kind, request.id) : 'attempt:' + randomUUID();
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('FUNDING_CLOCK_INVALID');
    this.debitSync(request, id, account, app, now);
  }

  async release(request: Pick<FundingDebit, 'kind' | 'id'>): Promise<void> {
    const id = releasable(request);
    const index = this.debits.findIndex(d => d.id === id && d.kind === request.kind && !d.external);
    if (index < 0) return;
    this.debits.splice(index, 1);
    this.debitIds.delete(id);
  }

  async lastGuardianRelayAttempt(base: string): Promise<GuardianRelayAttempt | null> {
    const key = relayBase(base);
    const list = this.guardianAttempts.get(key);
    return list?.length ? { ...list[list.length - 1]!, base } : null;
  }

  async debitGuardianRelayAttempt(request: FundingDebit, attempt: GuardianRelayAttempt): Promise<void> {
    if (request.kind !== 'recovery' || request.external || !request.id || !/^0x[0-9a-fA-F]{1,64}$/.test(request.id)) throw new Error('FUNDING_DEBIT_INVALID');
    if (!Number.isSafeInteger(attempt.attempt) || attempt.attempt < 0 || attempt.attempt > 2 ** 31 - 1) throw new Error('FUNDING_DEBIT_INVALID');
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(attempt.transactionHash) || (attempt.expiresAt !== null && (!Number.isSafeInteger(attempt.expiresAt) || attempt.expiresAt < 0))) throw new Error('FUNDING_DEBIT_INVALID');
    const key = relayBase(attempt.base);
    if (typeof request.account !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(request.account) || typeof request.maxFee !== 'bigint' || request.maxFee < 0n || request.maxFee > FRI_MAX) throw new Error('FUNDING_DEBIT_INVALID');
    const account = '0x' + BigInt(request.account).toString(16);
    const id = 'tx:' + BigInt(request.id).toString(16);
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('FUNDING_CLOCK_INVALID');
    const list = this.guardianAttempts.get(key) ?? [];
    const expected = list.length ? list[list.length - 1]!.attempt + 1 : 0;
    if (attempt.attempt !== expected) throw new HttpError(409, 'FUNDING_ALREADY_DEBITED');
    this.debitSync(request, id, account, null, now);
    list.push({ base: attempt.base, attempt: attempt.attempt, transactionHash: '0x' + BigInt(attempt.transactionHash).toString(16), expiresAt: attempt.expiresAt });
    this.guardianAttempts.set(key, list);
  }

  async forgetGuardianRelayAttempt(attempt: GuardianRelayAttempt, debitId: string): Promise<void> {
    const list = this.guardianAttempts.get(relayBase(attempt.base));
    const last = list?.[list.length - 1];
    if (!last || last.attempt !== attempt.attempt || BigInt(last.transactionHash) !== BigInt(attempt.transactionHash)) return;
    const id = 'tx:' + BigInt(debitId).toString(16);
    const index = this.debits.findIndex(d => d.id === id && d.kind === 'recovery');
    list!.pop();
    if (index >= 0) this.debits.splice(index, 1);
    this.debitIds.delete(id);
  }

  private debitSync(request: FundingDebit, id: string, account: string, app: string | null, now: number): void {
    if (this.paused) throw new HttpError(503, 'SPENDING_PAUSED');
    if (this.debitIds.has(id)) throw new HttpError(409, 'FUNDING_ALREADY_DEBITED');
    for (const check of fundingChecks(this.policy, request, request.appKey ? this.policy.apps[request.appKey] : this.policy.anonymous)) {
      assertBoundAllows(request, check);
      const cutoff = now - check.bound.periodSeconds * 1000;
      if (check.counted) assertBoundHasRoom(request, check, windowUsage(this.debits, cutoff, check.scope, request.kind, app, account), now);
    }
    this.debitIds.add(id);
    this.debits.push({ id, kind: request.kind, account, app, fee: request.maxFee, createdAt: now, external: request.external ?? false });
  }

  /** Committed debits in the current window (for tests and diagnostics). */
  used(kind: FundingKind, periodMs: number, appKey?: string | null): number {
    const cutoff = this.now() - periodMs;
    const app = appKey === undefined ? undefined : appKey ? digest(appKey) : 'anonymous';
    return this.debits.filter(d => d.createdAt > cutoff && d.kind === kind && (app === undefined || d.app === app)).length;
  }

  async setPaused(paused: boolean): Promise<void> { this.paused = paused; }
  async isPaused(): Promise<boolean> { return this.paused; }
}
