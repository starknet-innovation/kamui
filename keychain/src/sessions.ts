// Sessions: the registry, and what the account says.
import {
  KamuiReader,
  SPENDING_ENTRYPOINTS,
  type RegistryEntry,
  type RegistrySession,
  type ScopedCall,
} from '../../sdk/src';
import { pendingUploads, queueSession, transitionUpload, type SessionUpload, type AccountRecord } from './vault';
import type { Signing } from './owner';
import { loadCommitted, saveCommitted, type Committed } from './request';
import type { Limit } from './tokens';
import { sameFelt } from './ui';

/** How long after its window a signed call is still taken as able to land, in seconds (approval.ts). */
const WINDOW_MARGIN_SECONDS = 60;

/**
 * Settles what this keychain sent for sites earlier and may never have answered (`Committed`,
 * request.ts) against the account. A call whose nonce the account has used landed: a session
 * that landed is written to this device's records, so the account page lists it and sends it to
 * the registry, and a transaction is just reported. A call whose window closed with its nonce
 * unused never will land, and is dropped. One still in flight is kept for a later visit. Returns
 * what landed for `origin`, each once. Never throws.
 */
export async function settleCommitted(reader: KamuiReader, origin: string): Promise<Committed[]> {
  try {
    const all = loadCommitted();
    if (all.length === 0) return [];
    const now = Math.floor(Date.now() / 1000);
    const used = await Promise.all(all.map(async (record) => !(await reader.isOutsideNonceAvailable(record.nonce))));
    const landed = all.filter((_, index) => used[index]);
    const inFlight = all.filter((record, index) => !used[index] && now <= record.executeBefore + WINDOW_MARGIN_SECONDS);
    const sessions = landed.flatMap((record) => (record.kind === 'connect' ? [record.session] : []));
    // Queued for the registry: the account page lists it and sends it on its next visit.
    for (const session of sessions) await queueSession(session);
    // What landed for another site is kept until that site asks again, so it is told too, or
    // until the session it is about has expired.
    saveCommitted([...inFlight, ...landed.filter((record) => record.origin !== origin && !(record.kind === 'connect' && record.session.validUntil < now))]);
    return landed.filter((record) => record.origin === origin);
  } catch {
    return [];
  }
}

export const registryFor = (signing: Signing, _record: AccountRecord) => signing.registry();

// Without Web Locks we can exclude duplicate uploads within the current tab only.
const localUploads = new Set<bigint>();
async function tryUpload(key: bigint, send: () => Promise<void>): Promise<void> {
  if (navigator.locks) {
    await navigator.locks.request(`kamui:upload:${key}`, { ifAvailable: true }, (lock) => lock ? send() : undefined);
    return;
  }
  if (localUploads.has(key)) return;
  localUploads.add(key);
  try { await send(); } finally { localUploads.delete(key); }
}

// Allow only one send per key across tabs. A renewal can still be queued while a
// previous approval waits for a signature. Leave it for the next visit in that case.
async function upload(registry: ReturnType<typeof registryFor>, { session, revision }: SessionUpload, onFull?: () => void) {
  await tryUpload(BigInt(session.publicKey), async () => {
    if (!await transitionUpload(revision, 'start')) return;
    try {
      await registry.put(session);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const current = await transitionUpload(revision, message.includes('SESSION_EXPIRED') ? 'expired' : 'failed');
      if (current && message.includes('REGISTRY_FULL')) onFull?.();
      return;
    }
    await transitionUpload(revision, 'registered');
  });
}

/**
 * Records an approved session in the registry, so it can be listed and revoked later. It never
 * throws, and once the request is signed it waits at most `REGISTRY_TIMEOUT_MS` (see
 * `registryFetch`): the session exists on chain either way, and the user is on the way back to
 * the app. The session is written to this device's storage first and taken out
 * once the registry has it, so a registry that is down loses nothing: the account page shows
 * the session from here and sends it again.
 */
export async function recordSession(signing: Signing, record: AccountRecord, session: RegistrySession): Promise<void> {
  try {
    const entry = await queueSession(session);
    await upload(registryFor(signing, record), entry);
  } catch {
    // Still in this device's storage, unless storing it is what failed.
  }
}

/**
 * The site a session key was recorded for, from this device's storage or the registry. Null when
 * neither has a record of it, or when the registry cannot be reached. Never throws.
 */
export async function recordedOrigin(signing: Signing, record: AccountRecord, publicKey: string): Promise<string | null> {
  try {
    const waiting = (await pendingUploads()).find(({ session }) => sameFelt(session.publicKey, publicKey));
    if (waiting) return waiting.session.origin;
    const listed = await registryFor(signing, record).list();
    return listed.find((entry) => sameFelt(entry.publicKey, publicKey))?.origin ?? null;
  } catch {
    return null;
  }
}

/** A live session recorded for a site, as the approval page names it. `calls` is what the record claims. */
export type RecordedLiveSession = { publicKey: string; validUntil: number; calls: ScopedCall[] };

/**
 * The live sessions recorded for `origin` on this account, other than the key `except`: this
 * device's own records and, when this owner is a device key, the registry's. A passkey owner
 * would have to sign the registry request, and a passkey prompt before the request is even shown
 * is not worth a line of text, so for one only this device's records are read. Each record is
 * checked against the account. Never throws; a registry that cannot be reached adds nothing.
 */
export async function recordedSessionsFor(signing: Signing, record: AccountRecord, reader: KamuiReader, origin: string, except: string): Promise<RecordedLiveSession[]> {
  try {
    const waiting = (await pendingUploads()).map(({ session }) => session);
    const listed: RegistrySession[] = signing.owner.kind === 'STARK' ? await registryFor(signing, record).list().catch(() => []) : [];
    const seen = new Set<string>();
    const claimed = [...waiting, ...listed].filter((session) => {
      const key = BigInt(session.publicKey).toString();
      if (session.origin !== origin || sameFelt(session.publicKey, except) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const data = await Promise.all(claimed.map((session) => reader.session(session.publicKey)));
    const now = Math.floor(Date.now() / 1000);
    return claimed.flatMap((session, index) => {
      const live = data[index]!;
      return live.exists && live.validUntil >= now ? [{ publicKey: session.publicKey, validUntil: live.validUntil, calls: session.calls }] : [];
    });
  } catch {
    return [];
  }
}

/** A session as the account page shows it. Everything but the site's names is read from the account. */
export type LiveSession = {
  publicKey: string;
  /** From the registry or this device's storage. The account does not know them. */
  origin: string;
  appName?: string;
  validUntil: number;
  maxCalls: number;
  maxFeePerTx: bigint;
  /** The calls the registry lists that the account confirms. */
  calls: ScopedCall[];
  /** How many permissions the account holds for the session. */
  scopeEntries: number;
  limits: Limit[];
  /** Tokens the session may spend with no limit. */
  unlimited: string[];
};

/** Reads from the account what a recorded session may really do. Null if it is dead. */
async function readLiveSession(reader: KamuiReader, claimed: RegistrySession): Promise<LiveSession | null> {
  const data = await reader.session(claimed.publicKey);
  if (!data.exists || data.validUntil < Math.floor(Date.now() / 1000)) return null;

  const allowed = await Promise.all(claimed.calls.map((call) => reader.isSessionCallAllowed(claimed.publicKey, call.to, call.entrypoint)));
  const calls = claimed.calls.filter((_, index) => allowed[index]);

  // Spending limits for every token the record names, and every token the session may spend.
  const spendable = calls.filter((call) => (SPENDING_ENTRYPOINTS as readonly string[]).includes(call.entrypoint)).map((call) => call.to);
  const tokens = [...new Set([...claimed.limits.map((limit) => limit.token), ...spendable].map((token) => BigInt(token)))].map((token) => `0x${token.toString(16)}`);
  const policies = await Promise.all(tokens.map((token) => reader.spendingPolicy(claimed.publicKey, token)));
  const limits: Limit[] = [];
  const unlimited: string[] = [];
  tokens.forEach((token, index) => {
    const policy = policies[index]!;
    if (policy.exists) limits.push({ token, maxPerCall: policy.maxPerCall, maxPerWindow: policy.maxPerWindow, windowSeconds: policy.windowSeconds });
    else if (spendable.some((other) => sameFelt(other, token))) unlimited.push(token);
  });

  return {
    publicKey: claimed.publicKey,
    origin: claimed.origin,
    appName: claimed.appName,
    validUntil: data.validUntil,
    maxCalls: data.maxCalls,
    maxFeePerTx: data.maxFeePerTx,
    calls,
    scopeEntries: data.scopeEntries,
    limits,
    unlimited,
  };
}

/**
 * The account's live sessions, as far as they can be found: those the registry lists and those
 * waiting in this device's storage, each checked against the account. Records of sessions that
 * no longer exist are removed, and waiting ones are sent to the registry again; `onFull` is
 * called, possibly after this returns, if the registry has no room for one.
 */
export async function loadSessions(signing: Signing, record: AccountRecord, reader: KamuiReader, onFull: () => void): Promise<{ sessions: LiveSession[]; registryReachable: boolean }> {
  const registry = registryFor(signing, record);
  const waiting = await pendingUploads();
  let listed: RegistryEntry[] = [];
  let registryReachable = true;
  try {
    listed = await registry.list();
  } catch {
    registryReachable = false;
  }

  // This device's own record of a session wins over the registry's.
  const isWaiting = (publicKey: string) => waiting.some(({ session }) => sameFelt(session.publicKey, publicKey));
  const claimed: RegistrySession[] = [...waiting.map((entry) => entry.session), ...listed.filter((entry) => !isWaiting(entry.publicKey))];
  const read = await Promise.all(claimed.map((session) => readLiveSession(reader, session)));
  const sessions = read.filter((session): session is LiveSession => session !== null);
  const isLive = (publicKey: string) => sessions.some((session) => sameFelt(session.publicKey, publicKey));

  const stillWaiting: SessionUpload[] = [];
  for (const entry of waiting) {
    if (isLive(entry.session.publicKey)) stillWaiting.push(entry);
    else await transitionUpload(entry.revision, 'revoked');
  }

  if (registryReachable) {
    // Tidy the registry without holding the page up. Whatever fails is tried on the next visit.
    void (async () => {
      for (const entry of listed) {
        if (!isLive(entry.publicKey)) await registry.remove(entry.publicKey).catch(() => {});
      }
      for (const entry of stillWaiting) await upload(registry, entry, onFull).catch(() => {});
    })();
  }
  return { sessions, registryReachable };
}
