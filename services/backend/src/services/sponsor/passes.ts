// Sign-up passes: an app's server asks for one for a new player, and the player's account creation
// and first sign-in are then counted against the app's own sign-up limits instead of the budget
// that everyone shares. Kamui still pays both fees.
//
// A browser cannot prove which app it came from, so the pass says it: only a server that holds the
// app's sponsor token can make one. Only its SHA-256 digest is stored, and it is never logged.
import type { SQL } from 'bun';
import { randomBytes } from 'node:crypto';
import { digest } from './accounting';

/** Additive, like the tables of apps.ts: an older API ignores it. */
export const SIGNUP_PASSES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sponsor_signup_passes (
  hash TEXT PRIMARY KEY,
  app_key TEXT NOT NULL REFERENCES sponsor_apps(app_key),
  account TEXT,
  deployment_debit TEXT,
  recovery_debit TEXT,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS sponsor_signup_passes_expiry ON sponsor_signup_passes(expires_at);
`;

/** Long enough to sign in and prove on a slow computer, short enough that a leaked one is soon useless. */
export const SIGNUP_PASS_LIFETIME_MS = 3_600_000;
const PASS = /^kamui_pass_[A-Za-z0-9_-]{43}$/;

/** What a pass pays for, once each. */
export type SignupStep = 'deployment' | 'recovery';
export type SignupPass = { pass: string; expiresAt: number };

/** The pass in a request body, or null. A malformed one is no reason to refuse a sign-in. */
export const readPass = (value: unknown): string | null =>
  typeof value === 'string' && PASS.test(value) ? value : null;

/** The `app` value of a debit that an app's sign-up limits pay for. An app's sponsored calls carry the bare digest. */
const SIGNUP_MARK = 'signup:';
export const signupMark = (appKey: string): string => SIGNUP_MARK + digest(appKey);
export const isSignupMark = (app: string | null): boolean => app?.startsWith(SIGNUP_MARK) ?? false;

export async function createPass(sql: SQL, appKey: string, now: number): Promise<SignupPass> {
  const pass = `kamui_pass_${randomBytes(32).toString('base64url')}`;
  const expiresAt = now + SIGNUP_PASS_LIFETIME_MS;
  await sql.begin(async (tx) => {
    await tx`DELETE FROM sponsor_signup_passes WHERE expires_at <= ${now}`;
    await tx`INSERT INTO sponsor_signup_passes (hash, app_key, created_at, expires_at) VALUES (${digest(pass)}, ${appKey}, ${now}, ${expiresAt})`;
  });
  return { pass, expiresAt };
}

/**
 * The app whose pass this is, when the pass still pays for this step of this account. The step
 * counts as used while its debit exists: a released debit (a refused proof, a dropped
 * transaction) gives it back.
 */
export async function appOfPass(
  sql: SQL,
  pass: string,
  account: string,
  step: SignupStep,
  now: number,
): Promise<string | null> {
  const [row] = await sql`SELECT p.app_key FROM sponsor_signup_passes p
    WHERE p.hash = ${digest(pass)} AND p.expires_at > ${now} AND (p.account IS NULL OR p.account = ${account})
      AND NOT EXISTS (SELECT 1 FROM funding_debits d
        WHERE d.id = CASE WHEN ${step} = 'deployment' THEN p.deployment_debit ELSE p.recovery_debit END)`;
  return row?.app_key ?? null;
}

/** Ties the pass to the account and the step to its debit. In the transaction that makes the debit. */
export async function usePass(
  tx: SQL,
  pass: string,
  account: string,
  step: SignupStep,
  debitId: string,
): Promise<void> {
  const column = tx(step === 'deployment' ? 'deployment_debit' : 'recovery_debit');
  await tx`UPDATE sponsor_signup_passes SET account = ${account}, ${column} = ${debitId} WHERE hash = ${digest(pass)}`;
}
