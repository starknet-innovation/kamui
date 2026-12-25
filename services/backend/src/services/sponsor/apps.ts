// Apps kept in PostgreSQL instead of the policy file, so that a budget can change, a token can be
// replaced and an app can be added while the API runs. Off unless SPONSOR_APPS=true.
//
// The policy file stays the ceiling: its `global` and `operations.sponsor` bounds apply to every
// debit on top of an app's own limit, and an app key in the file wins over the same key here.
// Only SHA-256 digests of tokens are stored. A token's own text exists in one answer, to the
// server that asked for it.
import type { SQL } from 'bun';
import { randomBytes } from 'node:crypto';
import { HttpError } from '../../http';
import {
  accountingLock,
  APP_KEY,
  digest,
  failPolicy,
  type FundingLimit,
  isCredentialHash,
  parseFundingLimit,
  PRESET_NAME,
} from './accounting';

/** Additive, so the schema version stays and an older API can be put back: it ignores these tables. */
export const SPONSOR_APPS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sponsor_apps (
  app_key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  preset TEXT,
  limits TEXT NOT NULL,
  suspended BOOLEAN NOT NULL DEFAULT false,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS sponsor_app_tokens (
  hash TEXT PRIMARY KEY,
  app_key TEXT NOT NULL REFERENCES sponsor_apps(app_key),
  created_at BIGINT NOT NULL,
  expires_at BIGINT
);
CREATE INDEX IF NOT EXISTS sponsor_app_tokens_app ON sponsor_app_tokens(app_key);
`;

export type StoredApp = { appKey: string; name: string; preset?: string; limit: FundingLimit; suspended: boolean };
export type StoredToken = { createdAt: number; expiresAt: number | null };

/** How long the tokens before a rotation keep working when the caller does not say. */
export const DEFAULT_TOKEN_GRACE_SECONDS = 3_600;
export const MAX_TOKEN_GRACE_SECONDS = 86_400;

const appFrom = (row: any): StoredApp => ({
  appKey: row.app_key,
  name: row.name,
  ...(row.preset === null ? {} : { preset: row.preset }),
  limit: parseFundingLimit(JSON.parse(row.limits)),
  suspended: row.suspended,
});

const limitText = (limit: FundingLimit) =>
  JSON.stringify(limit, (_, value) => (typeof value === 'bigint' ? value.toString() : value));

export async function readStoredApp(sql: SQL, appKey: string): Promise<StoredApp | null> {
  const [row] = await sql`SELECT * FROM sponsor_apps WHERE app_key = ${appKey}`;
  return row ? appFrom(row) : null;
}

/** The app, when `credential` is one of its tokens and has not expired at `now` (milliseconds). */
export async function authorizeStoredApp(
  sql: SQL,
  appKey: string,
  credential: string,
  now: number,
): Promise<StoredApp | null> {
  const [row] = await sql`SELECT a.* FROM sponsor_apps a JOIN sponsor_app_tokens t ON t.app_key = a.app_key
    WHERE a.app_key = ${appKey} AND t.hash = ${digest(credential)} AND (t.expires_at IS NULL OR t.expires_at > ${now})`;
  return row ? appFrom(row) : null;
}

/** The tokens that work at `now`, newest first. */
export async function activeTokens(sql: SQL, appKey: string, now: number): Promise<StoredToken[]> {
  const rows = await sql`SELECT created_at, expires_at FROM sponsor_app_tokens
    WHERE app_key = ${appKey} AND (expires_at IS NULL OR expires_at > ${now}) ORDER BY created_at DESC, hash`;
  return rows.map((row: any) => ({
    createdAt: Number(row.created_at),
    expiresAt: row.expires_at === null ? null : Number(row.expires_at),
  }));
}

export function parseGraceSeconds(value: unknown): number {
  if (value === undefined) return DEFAULT_TOKEN_GRACE_SECONDS;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_TOKEN_GRACE_SECONDS) {
    throw new HttpError(400, 'BAD_GRACE_SECONDS');
  }
  return value;
}

/**
 * Makes a new token for the app that `credential` belongs to. Every other token stops working
 * after `graceSeconds`, or earlier if it already had less time left. The credential is checked
 * again under the lock, so of two rotations with one expired or replaced token only one passes.
 */
export async function rotateStoredToken(
  sql: SQL,
  appKey: string,
  credential: string,
  graceSeconds: number,
  now: number,
): Promise<{ token: string; previousExpiresAt: number }> {
  const token = `kamui_${randomBytes(32).toString('base64url')}`;
  const previousExpiresAt = now + graceSeconds * 1000;
  await sql.begin(async (tx) => {
    await accountingLock(tx);
    if (!(await authorizeStoredApp(tx, appKey, credential, now))) throw new HttpError(403, 'APP_AUTH_REQUIRED');
    await tx`DELETE FROM sponsor_app_tokens WHERE app_key = ${appKey} AND expires_at <= ${now}`;
    await tx`UPDATE sponsor_app_tokens SET expires_at = LEAST(COALESCE(expires_at, ${previousExpiresAt}), ${previousExpiresAt}) WHERE app_key = ${appKey}`;
    await tx`INSERT INTO sponsor_app_tokens (hash, app_key, created_at) VALUES (${digest(token)}, ${appKey}, ${now})`;
  });
  return { token, previousExpiresAt };
}

// --- Operator changes (scripts/sponsor-apps.ts) -------------------------------------------------

export type AppChange = { name?: string; preset?: string | null; suspended?: boolean; limit?: Record<string, unknown> };

const checkedName = (name: string): string =>
  name.length > 0 && name.length <= 60 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) ? name : failPolicy();
const checkedPreset = (preset: string | null | undefined): string | null =>
  preset === undefined || preset === null ? null : PRESET_NAME.test(preset) ? preset : failPolicy();

/** Adds an app. `credentialHash` is the digest of a token the app's owner made and kept. */
export async function createStoredApp(
  sql: SQL,
  appKey: string,
  change: AppChange,
  credentialHash: string,
  now = Date.now(),
): Promise<void> {
  if (!APP_KEY.test(appKey) || !isCredentialHash(credentialHash) || change.name === undefined) return failPolicy();
  const name = checkedName(change.name);
  const preset = checkedPreset(change.preset);
  const limits = limitText(parseFundingLimit(change.limit));
  await sql.begin(async (tx) => {
    await accountingLock(tx);
    const added = await tx`INSERT INTO sponsor_apps (app_key, name, preset, limits, suspended, created_at, updated_at)
      VALUES (${appKey}, ${name}, ${preset}, ${limits}, ${change.suspended ?? false}, ${now}, ${now})
      ON CONFLICT DO NOTHING RETURNING app_key`;
    if (added.length !== 1) throw new Error('SPONSOR_APP_EXISTS');
    await tx`INSERT INTO sponsor_app_tokens (hash, app_key, created_at) VALUES (${credentialHash}, ${appKey}, ${now})`;
  });
}

/** Changes only the fields given. The next debit reads the new values; debits already made stay counted. */
export async function updateStoredApp(sql: SQL, appKey: string, change: AppChange, now = Date.now()): Promise<void> {
  await sql.begin(async (tx) => {
    await accountingLock(tx);
    const app = await readStoredApp(tx, appKey);
    if (!app) throw new Error('SPONSOR_APP_UNKNOWN');
    const limits = limitText(parseFundingLimit({ ...JSON.parse(limitText(app.limit)), ...change.limit }));
    const name = checkedName(change.name ?? app.name);
    const preset = checkedPreset(change.preset === undefined ? app.preset : change.preset);
    await tx`UPDATE sponsor_apps SET name = ${name}, preset = ${preset}, limits = ${limits},
      suspended = ${change.suspended ?? app.suspended}, updated_at = ${now} WHERE app_key = ${appKey}`;
  });
}

/** For a lost or stolen token: every token of the app stops working now, and only the new one is left. */
export async function replaceStoredTokens(
  sql: SQL,
  appKey: string,
  credentialHash: string,
  now = Date.now(),
): Promise<void> {
  if (!isCredentialHash(credentialHash)) return failPolicy();
  await sql.begin(async (tx) => {
    await accountingLock(tx);
    if (!(await readStoredApp(tx, appKey))) throw new Error('SPONSOR_APP_UNKNOWN');
    await tx`DELETE FROM sponsor_app_tokens WHERE app_key = ${appKey}`;
    await tx`INSERT INTO sponsor_app_tokens (hash, app_key, created_at) VALUES (${credentialHash}, ${appKey}, ${now})`;
  });
}

export async function listStoredApps(sql: SQL): Promise<StoredApp[]> {
  return (await sql`SELECT * FROM sponsor_apps ORDER BY app_key`).map(appFrom);
}
