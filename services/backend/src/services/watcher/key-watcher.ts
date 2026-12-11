// Kamui: the registry key watcher (plan decision D8).
//
// Whoever can write to the on-chain key registry can take over every account. This process
// checks every write: for each `KeySet` event it fetches the issuer's published keys itself,
// recomputes the modulus hash the way the contract does, and raises an alert when the hash
// differs or the issuer does not publish that kid.
//
// It is independent of the rotator on purpose. It holds no key, shares no state or cache with
// it, and never asks it anything: the point is to catch a wrong or malicious write, including
// one made with the rotator's own key. The two share only the arithmetic in jwk/modulus.ts.
// Run it somewhere else, under another identity, with another RPC provider if possible.
//
// What is checked:
// - Every currently published Google signing key is compared with registry storage, even
//   before a KeySet event exists. Missing keys or wrong moduli are availability alerts.
//   Apple's published keys are compared the same way while the registry holds an Apple key
//   (the last event for some Apple kid is a KeySet), so a registry that never had Apple keys
//   does not alert for ever. WATCHER_APPLE_KEYS=on always compares them, =off never does.
//   A published key missing from the registry is an alert only once it has been seen missing
//   for WATCHER_MISSING_KEY_GRACE_SECONDS (default 28800, 8 h): the rotator re-reads Google's
//   keys when their cache max-age (about 6.7 h) runs out, so a new key can be missing for up to
//   one cache cycle on a healthy rotator. Until then it is logged at
//   warn level (`registry_key_missing_within_grace`). When it was first seen missing is kept in
//   memory by the continuous watcher and in WATCHER_STATE_FILE by `--once`; a `--once` run
//   without a state file cannot tell how long a key has been missing and alerts at once.
//   A stored key whose modulus differs from the published one is an alert at once, always.
// - A write still in effect (the last event for its kid) is always checked. A mismatch, or a
//   kid the issuer does not publish, is an alert.
// - A write seen while watching (in a block after the watcher started) is checked the same way
//   even if it was removed again straight after: a bad key that was trusted for one block is
//   still an incident.
// - A write from before the watcher started that has since been removed or replaced cannot be
//   judged against today's keys: the issuer may have retired the kid, or changed its key. If
//   it does not match, it is reported as a warning ("unverifiable"), not an alert; otherwise
//   every normal rotation in the history would fail `--once` for ever.
// - A write whose event carries no hash (an older registry class) is checked against the key
//   read from the registry's storage, while it is in effect.
// - An event naming an issuer this code does not know is an alert.
// - If an issuer's keys cannot be fetched, nothing about that issuer is verified, and that is
//   reported as a failure (exit code 2 with --once), never as "ok".
//
// The registry's administration is watched too (governance.ts has the event layouts):
// - Every other event of the registry seen while watching is an alert: a role granted or
//   revoked, a role's admin changed, an upgrade, `Initialized`, an audience added to or removed
//   from the recovery whitelist, and any event this code does not know. These are rare and
//   deliberate, so a person confirms each one. "While watching" means the same as for keys: in
//   a block after the continuous watcher started, or after the boundary in WATCHER_STATE_FILE.
//   Events from before that (the deployment's own grants and whitelist) are logged at info
//   level (`registry_governance_history`) and are not alerts. A `--once` run without a state
//   file therefore lists governance events but never alerts on them.
// - Each pass reads the registry's class hash. It must equal <CHAIN>_REGISTRY_CLASS_HASH when
//   that is set. When it is not set, the first hash observed is remembered (in the state file,
//   or in memory by the continuous watcher) and any later change is an alert. A `--once` run
//   with neither has nothing to compare with and only logs the hash.
//
// An alert is: a log line at error level (`event: "registry_key_alert"` for keys,
// `"registry_governance_alert"` for administration), a POST of the alerts as JSON to
// WATCHER_WEBHOOK_URL when set, and with --once exit code 1.
//
// Run: bun run service:watcher (keeps watching), bun run watch:once (one pass, for cron and CI).
// Env: RPC_URL, <CHAIN>_REGISTRY_ADDRESS, <CHAIN>_REGISTRY_BLOCK, WATCHER_WEBHOOK_URL (optional),
//   WATCHER_POLL_SECONDS (60), WATCHER_STATE_FILE (optional, --once only),
//   WATCHER_MISSING_KEY_GRACE_SECONDS (28800; 0 alerts on a missing key at once),
//   <CHAIN>_REGISTRY_CLASS_HASH (optional), WATCHER_APPLE_KEYS (auto, on or off; default auto),
//   AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID and AUTHORIZED_APPLE_RECOVERY_CLIENT_ID (optional,
//   comma-separated: audiences whose hashes a whitelist alert can then name).
//
// A scheduled `--once` run without WATCHER_STATE_FILE knows nothing about earlier runs, so every
// removed or replaced write is history to it: a bad key added and removed between two runs is
// only "unverifiable". With WATCHER_STATE_FILE, `--once` reads the last block the previous
// successful run fully checked, holds every write after it to the live rule (exactly like the
// continuous watcher), and only after a run that exits 0 records the new boundary. A run that
// raised an alert or could not check something leaves the boundary where it was, so the next
// run checks the same writes again. A missing file is a first run; a malformed file, or one
// written for another chain or registry, stops the job with exit code 1.
//
// The state file also holds the registry's class hash as of the boundary (version 3 of the file;
// versions 1 and 2 are still read and are rewritten by the next successful run). Version 4 adds
// `missing_keys`, when each published key not yet in the registry was first seen missing; it is
// written only while there is such a key, otherwise the file stays version 3. Like the boundary,
// it is written only by a run that exits 0.
//
// The boundary also records the hash of its block. The next run first checks that the node still
// has that block at that height; if not, the chain was reorganized under the boundary (writes the
// previous run called history may no longer be the ones on chain) and the run exits 1 without
// checking or advancing anything, so an operator re-baselines. A configured registry start block
// after the boundary would skip unchecked blocks, and is refused the same way.
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { confirmChainWithin, env, exitOnWrongChain, makeProvider, resolveChain } from '../../env';
import { filterEligibleKeys, modulusHash, registryEvents, storedKey, type RegistryEvent } from '../../jwk/modulus';
import { ISSUERS, fetchJwks, type Jwk } from '../../jwk/verification';
import { log } from '../../log';
import { fetchWithTimeout, type Fetch } from '../../net';
import { checkClassHash, governanceAlertIdentity, governanceEvents, type ClassHashProvider, type GovernanceAlert, type KnownAudience } from './governance';

export type AlertReason = 'MODULUS_MISMATCH' | 'KID_NOT_PUBLISHED' | 'UNKNOWN_ISSUER' | 'NO_MODULUS_HASH' | 'REGISTRY_KEY_MISSING';
export type Alert = {
  /** Event incidents and current issuer publication lag have different evidence. */
  source: 'event' | 'issuer';
  reason: AlertReason;
  iss: string;
  kid: string;
  /** Event/storage hash and current issuer hash; publication alerts need no event. */
  onChainHash?: string;
  issuerHash?: string;
  blockNumber?: number;
  transactionHash?: string;
  /** False when a later event removed or replaced this write. */
  inEffect: boolean;
  /** REGISTRY_KEY_MISSING with a grace period: when the key was first seen missing, and for how long. Not part of its identity. */
  missingSince?: string;
  missingForSeconds?: number;
};
/** A published key missing from the registry, still within the grace period: logged, not an alert. */
export type PendingMissingKey = { iss: string; kid: string; missingSince: string; missingForSeconds: number };
/** When each published key missing from the registry was first seen missing (epoch ms), by `missingKeyId`. */
export type MissingKeys = Map<string, number>;
export const missingKeyId = (iss: string, kid: string) => `${iss}\n${kid}`;
export type CheckResult = {
  alerts: Alert[]; unverifiable: RegistryEvent[]; verified: number; issuersUnavailable: string[];
  /** Set when the published-key check ran with a grace period. */
  pendingMissing?: PendingMissingKey[];
  missingKeys?: MissingKeys;
};
/** A whole pass: the key checks, plus the registry's administration (governance.ts). */
export type PassResult = CheckResult & {
  /** Governance events seen while watching, and a class hash that is not the expected one. All are alerts. */
  governance: GovernanceAlert[];
  /** Governance events from before the watcher's boundary: logged, not alerts. */
  governanceHistory: GovernanceAlert[];
  /** The registry's class hash as read in this pass. */
  classHash: string;
};

const hex = (value: bigint) => '0x' + value.toString(16);

/**
 * Checks `events` (oldest first, the registry's whole history or a tail of it) against the
 * issuers' keys. `jwks` holds each issuer's published keys, or null when the fetch failed.
 * Writes in blocks after `liveAfterBlock` are held to the strict rule; pass Infinity for a
 * one-off pass over history.
 */
export function checkEvents(events: RegistryEvent[], jwks: Map<string, Jwk[] | null>, liveAfterBlock = Infinity): CheckResult {
  const result: CheckResult = { alerts: [], unverifiable: [], verified: 0, issuersUnavailable: [] };
  const lastIndex = new Map<string, number>();
  events.forEach((event, i) => lastIndex.set(`${event.iss}\n${event.kid}`, i));

  events.forEach((event, i) => {
    if (event.kind !== 'set') return;
    const inEffect = lastIndex.get(`${event.iss}\n${event.kid}`) === i;
    const live = event.blockNumber > liveAfterBlock;
    const alert = (reason: AlertReason, extra: Partial<Alert> = {}) =>
      result.alerts.push({ source: 'event', reason, iss: event.iss, kid: event.kid, blockNumber: event.blockNumber, transactionHash: event.transactionHash, inEffect, ...extra });

    if (!ISSUERS.some((issuer) => issuer.iss === event.iss)) return alert('UNKNOWN_ISSUER');
    const keys = jwks.get(event.iss);
    if (!keys) {
      if (!result.issuersUnavailable.includes(event.iss)) result.issuersUnavailable.push(event.iss);
      return;
    }
    const onChainHash = event.modulusHash === undefined ? undefined : hex(event.modulusHash);
    let published: bigint[] | undefined;
    try {
      // The same filter the registry's keys must pass: RS256, signing, e = 65537, 2048 bits.
      published = filterEligibleKeys(keys.filter((k) => k.kid === event.kid)).get(event.kid);
    } catch {
      published = undefined;
    }
    if (!published) {
      if (inEffect || live) alert('KID_NOT_PUBLISHED', { onChainHash });
      else result.unverifiable.push(event);
      return;
    }
    const issuerHash = hex(modulusHash(published));
    if (onChainHash === undefined) {
      // Nothing to compare: the contract did not say what it stored.
      if (inEffect || live) alert('NO_MODULUS_HASH', { issuerHash });
      else result.unverifiable.push(event);
    } else if (onChainHash !== issuerHash) {
      if (inEffect || live) alert('MODULUS_MISMATCH', { onChainHash, issuerHash });
      else result.unverifiable.push(event);
    } else {
      result.verified += 1;
    }
  });
  return result;
}

export type WatcherDeps = {
  provider: Parameters<typeof registryEvents>[0] & Parameters<typeof storedKey>[0]['provider'] & ClassHashProvider & {
    getBlockNumber(): Promise<number>;
    /** Used by `--once` with a state file to pin the boundary to a block hash. */
    getBlock(blockNumber: number): Promise<{ block_hash?: string }>;
  };
  registryAddress: string;
  fromBlock: number;
  /** Independently check every currently published key, even with no KeySet history. */
  publishedIssuers?: string[];
  /** Issuers checked the same way, but only while the registry holds one of their keys in effect. */
  publishedIssuersWhenInRegistry?: string[];
  /** WATCHER_MISSING_KEY_GRACE_SECONDS: how long a published key may be missing from the registry before
   * it is an alert. Unset or 0: at once. Needs somewhere to remember first sightings (the continuous
   * watcher, or `--once` with a state file); without one a missing key is an alert at once. */
  missingKeyGraceSeconds?: number;
  /** The clock, in epoch ms (tests replace it). */
  now?: () => number;
  /** `<CHAIN>_REGISTRY_CLASS_HASH`: the class the registry must have. Unset: the first one observed is remembered. */
  expectedClassHash?: string;
  /** Audiences the operator expects, so a whitelist event's hashes can be named. */
  knownAudiences?: KnownAudience[];
  /** One issuer's published keys. Throws when they cannot be fetched. */
  fetchKeys?: (iss: string) => Promise<Jwk[]>;
  webhookUrl?: string;
  send?: Fetch;
};

async function issuerKeys(deps: WatcherDeps, wanted: Set<string>): Promise<Map<string, Jwk[] | null>> {
  const fetchKeys = deps.fetchKeys ?? (async (iss: string) => (await fetchJwks(iss)).keys);
  const out = new Map<string, Jwk[] | null>();
  for (const { iss } of ISSUERS) {
    if (!wanted.has(iss)) continue;
    out.set(iss, await fetchKeys(iss).catch(() => null));
  }
  return out;
}

/**
 * A registry class older than the `modulus_hash` event key (the one on Sepolia today) says a
 * key was set but not which. For such a write that is still in effect, the key is read from the
 * registry's storage and hashed here instead. A removed or replaced write stays without a hash.
 * `toBlock` is the last block the events were read up to: storage is read as of that block, so a
 * later replacement cannot stand in for the write being judged. Without it (the continuous
 * watcher, which reads events up to latest) storage is read at latest.
 */
export async function fillMissingHashes(events: RegistryEvent[], deps: Pick<WatcherDeps, 'provider' | 'registryAddress'>, toBlock?: number): Promise<void> {
  const last = new Map<string, RegistryEvent>();
  for (const event of events) last.set(`${event.iss}\n${event.kid}`, event);
  for (const event of last.values()) {
    if (event.kind !== 'set' || event.modulusHash !== undefined) continue;
    const key = await storedKey({ provider: deps.provider, registryContractAddress: deps.registryAddress }, event.iss, event.kid, toBlock);
    if (key) event.modulusHash = modulusHash(key);
  }
}

/** Current issuer publications are availability evidence, not historical transactions.
 * Reads storage directly; an UNKNOWN_KID is absence, while all other RPC failures
 * propagate so a broken check can never be reported as healthy.
 *
 * With `previousMissing` (first sightings remembered from earlier passes), a missing key is an
 * alert only once it has been missing for `deps.missingKeyGraceSeconds`; before that it is in
 * `pendingMissing`. The result's `missingKeys` is the new record: a key seen missing keeps its first
 * sighting, a key now stored or no longer published is dropped, and the entries of an issuer whose
 * keys could not be fetched are kept as they were. `previousMissing` itself is not changed.
 * Without `previousMissing`, a missing key is an alert at once. A modulus mismatch is always at once.
 */
export async function checkPublishedKeys(deps: WatcherDeps, jwks: Map<string, Jwk[] | null>, previousMissing?: ReadonlyMap<string, number>): Promise<CheckResult> {
  const result: CheckResult = { alerts: [], unverifiable: [], verified: 0, issuersUnavailable: [] };
  const now = (deps.now ?? Date.now)();
  const graceMs = Math.max(0, deps.missingKeyGraceSeconds ?? 0) * 1000;
  const missing: MissingKeys = new Map();
  const pending: PendingMissingKey[] = [];
  for (const iss of new Set(deps.publishedIssuers ?? [])) {
    if (!ISSUERS.some(issuer => issuer.iss === iss)) throw new Error('WATCHER_ISSUER_UNSUPPORTED');
    const published = jwks.get(iss);
    if (!published) { result.issuersUnavailable.push(iss); continue; }
    let keys: Map<string, bigint[]>;
    try { keys = filterEligibleKeys(published); }
    catch { result.issuersUnavailable.push(iss); continue; }
    if (!keys.size) { result.issuersUnavailable.push(iss); continue; }
    for (const [kid, limbs] of keys) {
      const issuerHash = hex(modulusHash(limbs));
      const stored = await storedKey({ provider: deps.provider, registryContractAddress: deps.registryAddress }, iss, kid);
      if (!stored && !previousMissing) {
        result.alerts.push({ source: 'issuer', reason: 'REGISTRY_KEY_MISSING', iss, kid, issuerHash, inEffect: true });
      } else if (!stored) {
        const id = missingKeyId(iss, kid);
        // A first sighting in the future (a clock that went back) counts from now.
        const since = Math.min(previousMissing!.get(id) ?? now, now);
        missing.set(id, since);
        const missingForSeconds = Math.floor((now - since) / 1000);
        const missingSince = new Date(since).toISOString();
        if (now - since >= graceMs) result.alerts.push({ source: 'issuer', reason: 'REGISTRY_KEY_MISSING', iss, kid, issuerHash, inEffect: true, missingSince, missingForSeconds });
        else pending.push({ iss, kid, missingSince, missingForSeconds });
      } else {
        const onChainHash = hex(modulusHash(stored));
        if (onChainHash !== issuerHash) result.alerts.push({ source: 'issuer', reason: 'MODULUS_MISMATCH', iss, kid, onChainHash, issuerHash, inEffect: true });
        else result.verified++;
      }
    }
  }
  if (previousMissing) {
    // An issuer that could not be checked in this pass keeps what was known about it.
    for (const [id, since] of previousMissing) {
      if (result.issuersUnavailable.some((iss) => id.startsWith(iss + '\n')) && !missing.has(id)) missing.set(id, since);
    }
    result.missingKeys = missing;
    result.pendingMissing = pending;
  }
  return result;
}

/**
 * The issuers whose published keys are compared with storage in this pass: `publishedIssuers`,
 * plus each of `publishedIssuersWhenInRegistry` for which the registry's events show a key still
 * set. A registry that never held (or no longer holds) such an issuer's keys is not checked for
 * them, otherwise every key that issuer publishes would be reported missing for ever.
 */
export function baselineIssuers(deps: Pick<WatcherDeps, 'publishedIssuers' | 'publishedIssuersWhenInRegistry'>, events: RegistryEvent[]): string[] {
  const last = new Map<string, RegistryEvent>();
  for (const event of events) last.set(`${event.iss}\n${event.kid}`, event);
  const held = new Set([...last.values()].filter((event) => event.kind === 'set').map((event) => event.iss));
  return [...new Set([...(deps.publishedIssuers ?? []), ...(deps.publishedIssuersWhenInRegistry ?? []).filter((iss) => held.has(iss))])];
}

/** The log label of a failed pass: the class of what went wrong, never its message. */
const failureName = (e: unknown): string => {
  const cause = e instanceof IncompletePassError ? e.reason : e;
  return cause instanceof Error ? cause.constructor.name : 'UNKNOWN';
};

/**
 * A code for a failed pass, safe to log: one of a fixed set, or a message this file wrote itself.
 * starknet.js rethrows transport failures (an HTTP error page, a refused or reset connection) as a
 * bare `Error` holding only the message, and that message can carry the RPC URL and its API key,
 * so it is matched against known shapes here and never logged as is.
 */
export const failureCode = (e: unknown): string => {
  const cause = e instanceof IncompletePassError ? e.reason : e;
  if (!(cause instanceof Error)) return 'UNKNOWN';
  const code = (cause as { code?: unknown }).code;
  if (cause.constructor.name === 'RpcError' && typeof code === 'number') return `RPC_ERROR_${code}`;
  const message = cause.message;
  // This file's own fixed codes ('WATCHER_HEAD_INVALID'), and the JWKS fetch's 'HTTP 503'.
  if (/^WATCHER_[A-Z_]+$/.test(message)) return message;
  if (/^HTTP [0-9]{3}$/.test(message)) return message.replace(' ', '_');
  if (cause.name === 'TimeoutError' || /timed? ?out/i.test(message)) return 'TIMEOUT';
  if (cause instanceof SyntaxError || /JSON|Unexpected token|Unrecognized token|Unexpected end/i.test(message)) return 'RPC_RESPONSE_NOT_JSON';
  if (/ECONNREFUSED|ECONNRESET|ConnectionRefused|ConnectionClosed|Unable to connect|fetch failed|socket|network/i.test(message)) return 'NETWORK';
  return 'UNCLASSIFIED';
};

/**
 * A pass in which some check could not finish. It carries the alerts the checks that did finish
 * collected, key and governance alike, so the caller can raise them before reporting the failure.
 * An upgrade to a class whose `get_key` reverts breaks the key checks and is exactly the change
 * that must still be reported; a failed class-hash read must not hide a bad key write either.
 */
export class IncompletePassError extends Error {
  /** `classHash`: the registry's class hash if this pass did read it, so the caller can still remember it. */
  constructor(readonly governance: GovernanceAlert[], readonly reason: unknown, readonly alerts: Alert[] = [], readonly classHash?: string) {
    super(reason instanceof Error ? reason.message : 'WATCHER_PASS_INCOMPLETE');
  }
}

/** One fresh independent JWKS fetch per wanted issuer per pass; never use rotator state. */
async function checkKeys(deps: WatcherDeps, liveAfterBlock: number, toBlock?: number, previousMissing?: ReadonlyMap<string, number>): Promise<CheckResult> {
  const events = await history(deps, toBlock);
  const publishedIssuers = baselineIssuers(deps, events);
  const wanted = new Set([...events.map(event => event.iss), ...publishedIssuers]);
  const jwks = await issuerKeys(deps, wanted);
  const result = checkEvents(events, jwks, liveAfterBlock);
  const current = await checkPublishedKeys({ ...deps, publishedIssuers }, jwks, previousMissing);
  result.alerts.push(...current.alerts);
  result.pendingMissing = current.pendingMissing;
  result.missingKeys = current.missingKeys;
  result.verified += current.verified;
  result.issuersUnavailable = [...new Set([...result.issuersUnavailable, ...current.issuersUnavailable])];
  return result;
}

/**
 * The governance checks run first and separately from each other and from the key checks, so a
 * failure in one does not hide what another found. If anything failed, the pass throws
 * IncompletePassError with the key and governance alerts that were collected; it never returns a partial
 * result as if it were complete.
 */
async function checkPass(deps: WatcherDeps, liveAfterBlock = Infinity, toBlock?: number, rememberedClassHash?: string, previousMissing?: ReadonlyMap<string, number>): Promise<PassResult> {
  const failures: unknown[] = [];
  const attempt = async <T>(check: () => Promise<T>): Promise<T | undefined> => {
    try { return await check(); } catch (e) { failures.push(e); return undefined; }
  };
  const administration = await attempt(() => governanceEvents(deps.provider, deps.registryAddress, deps.fromBlock, toBlock ?? 'latest', deps.knownAudiences));
  const classHash = await attempt(() => checkClassHash(deps.provider, deps.registryAddress, { configured: deps.expectedClassHash, remembered: rememberedClassHash }, toBlock));
  const governance = [...(administration ?? []).filter((event) => event.blockNumber! > liveAfterBlock), ...(classHash?.alert ? [classHash.alert] : [])];
  const keys = await attempt(() => checkKeys(deps, liveAfterBlock, toBlock, previousMissing));
  if (!administration || !classHash || !keys) throw new IncompletePassError(governance, failures[0], keys?.alerts ?? [], classHash?.observed);
  return {
    ...keys,
    governance,
    governanceHistory: administration.filter((event) => !(event.blockNumber! > liveAfterBlock)),
    classHash: classHash.observed,
  };
}

/** Include source and comparison material so a changed issuer key is a new incident. */
export function alertIdentity(alert: Alert): string {
  return JSON.stringify([alert.source, alert.reason, alert.transactionHash ?? null, alert.iss, alert.kid, alert.onChainHash ?? null, alert.issuerHash ?? null]);
}

async function history(deps: WatcherDeps, toBlock?: number): Promise<RegistryEvent[]> {
  const events = await registryEvents(deps.provider, deps.registryAddress, deps.fromBlock, toBlock ?? 'latest');
  await fillMissingHashes(events, deps, toBlock);
  return events;
}

/** `2h 5m`, `45m`, `30s`. */
export function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60);
  return h ? `${h}h ${m}m` : m ? `${m}m` : `${seconds}s`;
}

/** Tells the outside world. The log line is the alert of record; the webhook is best effort and its failure is logged. */
export async function raise(alerts: Alert[], deps: Pick<WatcherDeps, 'webhookUrl' | 'send'>, governance: GovernanceAlert[] = []): Promise<void> {
  for (const alert of alerts) {
    log('error', 'registry_key_alert', { source: alert.source, reason: alert.reason, iss: alert.iss, kid: alert.kid, on_chain_hash: alert.onChainHash, issuer_hash: alert.issuerHash, block: alert.blockNumber, tx: alert.transactionHash, in_effect: alert.inEffect, missing_since: alert.missingSince, missing_for_seconds: alert.missingForSeconds });
  }
  for (const alert of governance) {
    log('error', 'registry_governance_alert', { ...alert.detail, source: alert.source, reason: alert.reason, block: alert.blockNumber, tx: alert.transactionHash, in_effect: alert.inEffect });
  }
  const count = alerts.length + governance.length;
  if (!count || !deps.webhookUrl) return;
  try {
    const lines = [
      ...alerts.map((a) => `${a.reason} ${a.source} ${a.iss} kid ${a.kid}${a.missingForSeconds !== undefined ? ` missing for ${formatDuration(a.missingForSeconds)} (since ${a.missingSince})` : ''}${a.transactionHash ? ` tx ${a.transactionHash}` : ''}`),
      ...governance.map((a) => `${a.reason} ${a.source} ${Object.entries(a.detail).map(([k, v]) => `${k} ${v}`).join(' ')}${a.transactionHash ? ` tx ${a.transactionHash}` : ''}`),
    ];
    const text = `Kamui key registry: ${count} alert(s). ${lines.join('; ')}`;
    const res = await fetchWithTimeout(deps.webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, alerts: [...alerts, ...governance] }) }, 10_000, deps.send);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch {
    log('error', 'watcher_webhook_failed', { alerts: count });
  }
}

/**
 * One pass over the registry's history. Returns the process exit code: 0 everything in effect
 * is verified, 1 at least one alert, 2 something could not be checked. Writes in blocks after
 * `liveAfterBlock` are held to the live rule; events are read up to `toBlock` (default latest).
 */
export async function watchOnce(deps: WatcherDeps, liveAfterBlock = Infinity, toBlock?: number, rememberedClassHash?: string, previousMissing?: ReadonlyMap<string, number>): Promise<{ code: 0 | 1 | 2; result: PassResult }> {
  let result: PassResult;
  try { result = await checkPass(deps, liveAfterBlock, toBlock, rememberedClassHash, previousMissing); }
  catch (e) {
    // The pass still fails (the caller exits 2 and no boundary is written), but what it did find is raised first.
    if (e instanceof IncompletePassError) await raise(e.alerts, deps, e.governance);
    throw e;
  }
  report(result, deps);
  await raise(result.alerts, deps, result.governance);
  return { code: result.alerts.length || result.governance.length ? 1 : result.issuersUnavailable.length ? 2 : 0, result };
}

/** What `--once` remembers between runs: the last block a successful run fully checked, its hash, and
 * the registry's class hash as of that block. Version 2 (no class hash) and version 1 (no block hash
 * either) are still read; the next successful run rewrites either as version 3. A version 1 file is
 * accepted once without a reorg check, and a file without a class hash once without a class comparison
 * (unless <CHAIN>_REGISTRY_CLASS_HASH is set). */
export type WatcherStateV3 = { version: 3; chain: string; registry_address: string; last_checked_block: number; last_checked_block_hash: string; registry_class_hash: string };
/** Version 3 plus when each published key not yet in the registry was first seen missing (ISO 8601).
 * Written only while there is such a key; otherwise the file is version 3, which older images read. */
export type WatcherStateV4 = Omit<WatcherStateV3, 'version'> & { version: 4; missing_keys: { iss: string; kid: string; first_seen: string }[] };
export type WatcherState = WatcherStateV4 | WatcherStateV3;
export type WatcherStateV2 = { version: 2; chain: string; registry_address: string; last_checked_block: number; last_checked_block_hash: string };
export type WatcherStateV1 = { version: 1; chain: string; registry_address: string; last_checked_block: number };
export type WatcherBinding = { chain: string; registryAddress: string };

const FELT = /^0x[0-9a-fA-F]{1,64}$/;
const normalizeFelt = (value: string) => '0x' + BigInt(value).toString(16);
const normalizeAddress = (address: string) => {
  if (!FELT.test(address)) throw new Error('WATCHER_REGISTRY_ADDRESS_INVALID');
  return normalizeFelt(address);
};

/** Null when the file does not exist (first run). Throws WATCHER_STATE_INVALID on anything malformed
 * and WATCHER_STATE_MISMATCH on a file written for another chain or registry. */
export async function readWatcherState(path: string, binding: WatcherBinding): Promise<WatcherState | WatcherStateV2 | WatcherStateV1 | null> {
  let text: string;
  try { text = await readFile(path, 'utf8'); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error('WATCHER_STATE_UNREADABLE');
  }
  let state: unknown;
  try { state = JSON.parse(text); } catch { throw new Error('WATCHER_STATE_INVALID'); }
  const s = state as Partial<WatcherStateV4> | Partial<WatcherStateV3> | Partial<WatcherStateV2> | Partial<WatcherStateV1> | null;
  if (!s || typeof s !== 'object' || Array.isArray(s) || typeof s.chain !== 'string' || typeof s.registry_address !== 'string'
    || !Number.isSafeInteger(s.last_checked_block) || s.last_checked_block! < 0) throw new Error('WATCHER_STATE_INVALID');
  if (s.version === 1) {
    if (Object.keys(s).length !== 4) throw new Error('WATCHER_STATE_INVALID');
  } else if (s.version === 2 || s.version === 3 || s.version === 4) {
    const hash = s.last_checked_block_hash;
    if (typeof hash !== 'string' || !FELT.test(hash) || Object.keys(s).length !== { 2: 5, 3: 6, 4: 7 }[s.version]) throw new Error('WATCHER_STATE_INVALID');
    const classHash = (s as Partial<WatcherStateV3>).registry_class_hash;
    if (s.version !== 2 && (typeof classHash !== 'string' || !FELT.test(classHash))) throw new Error('WATCHER_STATE_INVALID');
    if (s.version === 4) missingKeysFromState(s as WatcherStateV4);
  } else throw new Error('WATCHER_STATE_INVALID');
  let address: string;
  try { address = normalizeAddress(s.registry_address); } catch { throw new Error('WATCHER_STATE_INVALID'); }
  if (s.chain !== binding.chain || address !== normalizeAddress(binding.registryAddress)) throw new Error('WATCHER_STATE_MISMATCH');
  return s as WatcherState | WatcherStateV2 | WatcherStateV1;
}

/** The first sightings a version 4 file holds (empty for older versions). Throws WATCHER_STATE_INVALID on a malformed list. */
export function missingKeysFromState(state: WatcherState | WatcherStateV2 | WatcherStateV1 | null): MissingKeys {
  const out: MissingKeys = new Map();
  if (!state || state.version !== 4) return out;
  if (!Array.isArray(state.missing_keys)) throw new Error('WATCHER_STATE_INVALID');
  for (const entry of state.missing_keys as unknown[]) {
    const e = entry as { iss?: unknown; kid?: unknown; first_seen?: unknown } | null;
    if (!e || typeof e !== 'object' || Array.isArray(e) || Object.keys(e).length !== 3 || typeof e.iss !== 'string' || !e.iss
      || typeof e.kid !== 'string' || !e.kid || typeof e.first_seen !== 'string') throw new Error('WATCHER_STATE_INVALID');
    const since = Date.parse(e.first_seen);
    const id = missingKeyId(e.iss, e.kid);
    if (!Number.isFinite(since) || out.has(id)) throw new Error('WATCHER_STATE_INVALID');
    out.set(id, since);
  }
  return out;
}

/** Write to a temporary file unique to this write (`<path>.<pid>.<uuid>.tmp`, same directory),
 * fsync, then rename over `path`: a reader sees the old file or the new one, never a partial one,
 * and two overlapping runs never write into the same temporary file. The temporary file is removed
 * if anything fails before the rename. On Cloud Storage FUSE the temporary object is uploaded on
 * close and the rename replaces the target object, which is likewise all-or-nothing. */
export function writeWatcherState(path: string, binding: WatcherBinding, lastCheckedBlock: number, lastCheckedBlockHash: string, registryClassHash: string, missingKeys: ReadonlyMap<string, number> = new Map()): void {
  if (!FELT.test(lastCheckedBlockHash) || !FELT.test(registryClassHash)) throw new Error('WATCHER_STATE_HASH_INVALID');
  const v3: WatcherStateV3 = {
    version: 3, chain: binding.chain, registry_address: normalizeAddress(binding.registryAddress),
    last_checked_block: lastCheckedBlock, last_checked_block_hash: normalizeFelt(lastCheckedBlockHash),
    registry_class_hash: normalizeFelt(registryClassHash),
  };
  const missing_keys = [...missingKeys].map(([id, since]) => {
    const [iss, kid] = id.split('\n') as [string, string];
    return { iss, kid, first_seen: new Date(since).toISOString() };
  });
  const state: WatcherState = missing_keys.length ? { ...v3, version: 4, missing_keys } : v3;
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      writeSync(fd, JSON.stringify(state) + '\n');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** The hash of block `blockNumber`, or null when the node cannot return one. */
async function blockHash(deps: WatcherDeps, blockNumber: number): Promise<string | null> {
  try {
    const hash = (await deps.provider.getBlock(blockNumber)).block_hash;
    return typeof hash === 'string' && FELT.test(hash) ? normalizeFelt(hash) : null;
  } catch { return null; }
}

/**
 * `--once` with a durable boundary. Reads events (and, for hashless events, storage) up to the
 * head captured before the pass, so the boundary written afterwards is exactly what was checked.
 * Writes the new boundary and its block hash only when the pass exits 0. Before the pass:
 * a configured start block after the boundary exits 1; a node behind the stored boundary exits 2;
 * a stored boundary whose block hash is no longer the node's (reorg) or cannot be read exits 1.
 */
export async function watchOnceWithState(deps: WatcherDeps, statePath: string, binding: WatcherBinding): Promise<{ code: 0 | 1 | 2; result?: PassResult; boundary?: number }> {
  const previous = await readWatcherState(statePath, binding);
  if (previous && deps.fromBlock > previous.last_checked_block + 1) {
    // Blocks between the boundary and the start block would be skipped, yet the boundary would advance past them.
    log('error', 'watcher_from_block_after_boundary', { from_block: deps.fromBlock, last_checked_block: previous.last_checked_block });
    return { code: 1 };
  }
  const head = await deps.provider.getBlockNumber();
  if (!Number.isSafeInteger(head) || head < 0) throw new Error('WATCHER_HEAD_INVALID');
  if (previous && head < previous.last_checked_block) {
    log('error', 'watcher_node_behind_state', { head, last_checked_block: previous.last_checked_block });
    return { code: 2 };
  }
  if (previous && previous.version !== 1) {
    const current = await blockHash(deps, previous.last_checked_block);
    const expected = normalizeFelt(previous.last_checked_block_hash);
    if (current !== expected) {
      log('error', 'watcher_boundary_reorged', { last_checked_block: previous.last_checked_block, expected_hash: expected, node_hash: current });
      return { code: 1 };
    }
  } else if (previous) {
    log('warn', 'watcher_boundary_unverified', { last_checked_block: previous.last_checked_block, reason: 'state file version 1 has no block hash' });
  }
  const headHash = await blockHash(deps, head);
  if (!headHash) throw new Error('WATCHER_HEAD_INVALID');
  const liveAfterBlock = previous ? previous.last_checked_block : Infinity;
  log('info', 'watcher_once_started', { from_block: deps.fromBlock, live_after_block: previous ? previous.last_checked_block : null, to_block: head });
  // The class hash an earlier run recorded is what this run's reading is compared with, unless one is configured.
  // First sightings of missing keys come from the previous successful run; a first run (or an older file) starts the clock now.
  const previousMissing = missingKeysFromState(previous);
  const remembered = previous?.version === 3 || previous?.version === 4 ? normalizeFelt(previous.registry_class_hash) : undefined;
  const { code, result } = await watchOnce(deps, liveAfterBlock, head, remembered, previousMissing);
  if (code !== 0) {
    // The boundary does not move, but the first sightings of missing keys must still be kept:
    // otherwise an unrelated alert that stays open (a retired kid awaiting the revoker, say) would
    // restart every missing key's grace period on each run, and REGISTRY_KEY_MISSING would never
    // fire. The previous boundary, block hash and class hash are written back unchanged. A first
    // run, or a version 1 file, has no verified boundary to keep, so nothing is written.
    if (result?.missingKeys && previous && previous.version !== 1 && remembered && !sameMissing(previousMissing, result.missingKeys)) {
      writeWatcherState(statePath, binding, previous.last_checked_block, previous.last_checked_block_hash, remembered, result.missingKeys);
      log('info', 'watcher_missing_keys_written', { last_checked_block: previous.last_checked_block, missing_keys: result.missingKeys.size });
    }
    return { code, result };
  }
  writeWatcherState(statePath, binding, head, headHash, result.classHash, result.missingKeys);
  log('info', 'watcher_state_written', { last_checked_block: head, last_checked_block_hash: headHash, registry_class_hash: result.classHash, missing_keys: result.missingKeys?.size ?? 0 });
  return { code, result, boundary: head };
}

function sameMissing(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean {
  return a.size === b.size && [...a].every(([id, since]) => b.get(id) === since);
}

function report(result: PassResult, deps: Pick<WatcherDeps, 'missingKeyGraceSeconds'>): void {
  for (const key of result.pendingMissing ?? []) log('warn', 'registry_key_missing_within_grace', { iss: key.iss, kid: key.kid, missing_since: key.missingSince, missing_for_seconds: key.missingForSeconds, grace_seconds: deps.missingKeyGraceSeconds ?? 0 });
  for (const event of result.unverifiable) log('warn', 'registry_key_unverifiable', { iss: event.iss, kid: event.kid, block: event.blockNumber, tx: event.transactionHash });
  for (const event of result.governanceHistory) log('info', 'registry_governance_history', { ...event.detail, reason: event.reason, block: event.blockNumber, tx: event.transactionHash });
  for (const iss of result.issuersUnavailable) log('error', 'watcher_issuer_unavailable', { iss });
  log(result.alerts.length || result.governance.length || result.issuersUnavailable.length ? 'error' : 'info', 'registry_keys_checked', { verified: result.verified, alerts: result.alerts.length, governance_alerts: result.governance.length, unverifiable: result.unverifiable.length, issuers_unavailable: result.issuersUnavailable.length, class_hash: result.classHash });
}

/**
 * Keeps watching. Each poll re-reads the whole history (it is small: a few events per key
 * rotation) so "in effect" is always judged on the full picture, and raises each alert once.
 * An alert about a write still in effect is raised again every `repeatMs` until it is fixed.
 */
export async function watchForever(deps: WatcherDeps, pollMs: number, repeatMs = 3_600_000): Promise<never> {
  const startBlock = await deps.provider.getBlockNumber();
  log('info', 'watcher_started', { from_block: deps.fromBlock, live_after_block: startBlock });
  const poll = poller(deps, startBlock, repeatMs);
  while (true) {
    await poll();
    await Bun.sleep(pollMs);
  }
}

/** One poll of the continuous watcher, with what it remembers between polls. Never throws. */
export function poller(deps: WatcherDeps, startBlock: number, repeatMs = 3_600_000): () => Promise<void> {
  const raised = new Map<string, number>();
  const reported = new Set<string>();
  // The first sighting of each missing key already logged within its grace period, by key. Pruned
  // to the keys still missing after every complete pass, so it does not grow without bound.
  const reportedMissing = new Map<string, string>();
  // Without a configured class hash, the first one read is what later polls are compared with.
  // It is remembered from the first pass that reads it, even one that then fails on another
  // check: otherwise a class that changed before the first complete pass would become the reference.
  let firstClassHash: string | undefined;
  // When each published key missing from the registry was first seen missing. Replaced after each
  // complete pass; a failed pass leaves it as it was. Lost on restart, which restarts the grace period.
  let missingKeys: MissingKeys = new Map();
  const isFresh = (id: string, inEffect: boolean) => {
    const now = Date.now();
    const last = raised.get(id);
    if (last !== undefined && (!inEffect || now - last < repeatMs)) return false;
    raised.set(id, now);
    return true;
  };
  return async () => {
    try {
      const result = await checkPass(deps, startBlock, undefined, firstClassHash, missingKeys);
      firstClassHash ??= result.classHash;
      missingKeys = result.missingKeys ?? missingKeys;
      for (const id of reportedMissing.keys()) if (!missingKeys.has(id)) reportedMissing.delete(id);
      // A key within its grace period is logged once per first sighting, not on every poll.
      result.pendingMissing = (result.pendingMissing ?? []).filter((key) => {
        const id = missingKeyId(key.iss, key.kid);
        if (reportedMissing.get(id) === key.missingSince) return false;
        reportedMissing.set(id, key.missingSince);
        return true;
      });
      const fresh = result.alerts.filter((alert) => isFresh(alertIdentity(alert), alert.inEffect));
      const freshGovernance = result.governance.filter((alert) => isFresh(governanceAlertIdentity(alert), alert.inEffect));
      result.unverifiable = result.unverifiable.filter((event) => {
        const id = `${event.transactionHash}:${event.iss}:${event.kid}`;
        return !reported.has(id) && Boolean(reported.add(id));
      });
      result.governanceHistory = result.governanceHistory.filter((event) => {
        const id = governanceAlertIdentity(event);
        return !reported.has(id) && Boolean(reported.add(id));
      });
      report({ ...result, alerts: fresh, governance: freshGovernance }, deps);
      await raise(fresh, deps, freshGovernance);
    } catch (e) {
      if (e instanceof IncompletePassError) {
        firstClassHash ??= e.classHash;
        await raise(e.alerts.filter((alert) => isFresh(alertIdentity(alert), alert.inEffect)), deps, e.governance.filter((alert) => isFresh(governanceAlertIdentity(alert), alert.inEffect)));
      }
      log('error', 'watcher_poll_failed', { error: failureName(e), code: failureCode(e) });
    }
  };
}

/** How long `--once` waits for the node to confirm CHAIN_ID before giving up. */
export const ONCE_CHAIN_CONFIRM_MS = 30_000;

/**
 * WATCHER_MISSING_KEY_GRACE_SECONDS default: 8 hours. The rotator re-reads Google's JWKS only when
 * its Cache-Control max-age runs out (up to about 6.7 hours), so a healthy rotator can take up to
 * one cache cycle to write a new kid; 8 hours adds headroom for retries and a slow chain. A stalled
 * rotator is therefore reported after one cache cycle, not inside it. Google normally publishes a
 * kid well before signing with it, but that lead is not guaranteed: lower this if it shrinks.
 */
export const DEFAULT_MISSING_KEY_GRACE_SECONDS = 28800;

const GOOGLE_ISS = 'https://accounts.google.com';
const APPLE_ISS = 'https://appleid.apple.com';

/**
 * The watcher's optional settings, read from `vars`. Throws WATCHER_CONFIG_INVALID on a value it
 * cannot use. On SN_MAIN the class hash is not optional (WATCHER_CLASS_HASH_REQUIRED): a class
 * remembered from the first read would make a planned, confirmed upgrade an alert until the next
 * restart, and would accept whatever class the registry had when the watcher first started.
 */
export function watcherConfig(chain: string, vars: Record<string, string | undefined> = process.env): Pick<WatcherDeps, 'publishedIssuers' | 'publishedIssuersWhenInRegistry' | 'expectedClassHash' | 'knownAudiences' | 'missingKeyGraceSeconds'> {
  const apple = vars.WATCHER_APPLE_KEYS || 'auto';
  if (!['auto', 'on', 'off'].includes(apple)) throw new Error('WATCHER_CONFIG_INVALID');
  const classHash = vars[`${chain}_REGISTRY_CLASS_HASH`] || undefined;
  if (classHash !== undefined && !FELT.test(classHash)) throw new Error('WATCHER_CONFIG_INVALID');
  if (classHash === undefined && chain === 'SN_MAIN') throw new Error('WATCHER_CLASS_HASH_REQUIRED');
  const grace = vars.WATCHER_MISSING_KEY_GRACE_SECONDS || String(DEFAULT_MISSING_KEY_GRACE_SECONDS);
  if (!/^\d+$/.test(grace) || !Number.isSafeInteger(Number(grace))) throw new Error('WATCHER_CONFIG_INVALID');
  const audiences = (iss: string, value: string | undefined) => (value ?? '').split(',').map((aud) => aud.trim()).filter(Boolean).map((aud) => ({ iss, aud }));
  return {
    // Google is always checked, on every chain (mainnet included).
    publishedIssuers: apple === 'on' ? [GOOGLE_ISS, APPLE_ISS] : [GOOGLE_ISS],
    publishedIssuersWhenInRegistry: apple === 'auto' ? [APPLE_ISS] : [],
    expectedClassHash: classHash === undefined ? undefined : normalizeFelt(classHash),
    knownAudiences: [...audiences(GOOGLE_ISS, vars.AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID), ...audiences(APPLE_ISS, vars.AUTHORIZED_APPLE_RECOVERY_CLIENT_ID)],
    missingKeyGraceSeconds: Number(grace),
  };
}

async function main(): Promise<void> {
  const once = process.argv.includes('--once');
  const provider = makeProvider();
  const { chain, confirmed } = await resolveChain(provider, process.env.CHAIN_ID, once ? 5_000 : undefined);
  if (once) {
    // A one-shot job must not report success without knowing which chain it read.
    try { await confirmChainWithin(confirmed, ONCE_CHAIN_CONFIRM_MS); }
    catch (e) {
      const unconfirmed = e instanceof Error && e.message === 'CHAIN_UNCONFIRMED';
      log('error', unconfirmed ? 'watcher_chain_unconfirmed' : 'wrong_chain', unconfirmed ? { timeout_ms: ONCE_CHAIN_CONFIRM_MS } : { detail: e instanceof Error ? e.message : 'UNKNOWN' });
      process.exit(unconfirmed ? 2 : 1);
    }
  } else exitOnWrongChain(confirmed);
  const deps: WatcherDeps = {
    provider,
    registryAddress: env(`${chain}_REGISTRY_ADDRESS`),
    fromBlock: Number(env(`${chain}_REGISTRY_BLOCK`)),
    ...watcherConfig(chain),
    webhookUrl: process.env.WATCHER_WEBHOOK_URL || undefined,
  };
  if (once) {
    const statePath = process.env.WATCHER_STATE_FILE || undefined;
    let code = 2;
    try {
      ({ code } = statePath ? await watchOnceWithState(deps, statePath, { chain, registryAddress: deps.registryAddress }) : await watchOnce(deps));
    } catch (e) {
      const message = e instanceof Error ? e.message : '';
      if (/^WATCHER_(STATE|REGISTRY)_[A-Z_]+$/.test(message)) {
        log('error', 'watcher_state_refused', { error: message });
        code = 1;
      } else log('error', 'watcher_poll_failed', { error: failureName(e), code: failureCode(e) });
    }
    process.exit(code);
  }
  await watchForever(deps, Number(process.env.WATCHER_POLL_SECONDS ?? 60) * 1000);
}

if (import.meta.main) void main().catch((e) => {
  const message = e instanceof Error ? e.message : '';
  // Only the watcher's own fixed codes are logged; any other message could carry a URL or a value.
  log('error', 'watcher_startup_failed', /^WATCHER_[A-Z_]+$/.test(message) ? { error: message } : {});
  process.exit(1);
});
