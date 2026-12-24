import { filterEligibleKeys, modulusHash, parseRegistryEvent, storedKeyHash, type RawEvent, type RegistryEvent } from '../../jwk/modulus';
import { ISSUERS, fetchJwks, type Jwk } from '../../jwk/verification';
import { checkClassHash, parseGovernanceEvent, type GovernanceAlert } from './governance';
import { missingKeyId, type Alert, type AlertReason, type CheckResult, type MissingKeys, type PassResult, type PendingMissingKey, type WatcherDeps } from './types';

const hex = (value: bigint) => '0x' + value.toString(16);

/** The issuer's published key for `kid`, as limbs, or undefined when none passes the filter. */
function publishedModulus(keys: Jwk[], kid: string, iss: string): bigint[] | undefined {
  try {
    // The same filter the registry's keys must pass: RS256, signing, e = 65537, and the issuer's key size.
    return filterEligibleKeys(keys.filter((k) => k.kid === kid), iss).get(kid);
  } catch {
    return undefined;
  }
}

/** Why a `set` event's write does not match the issuer's published key, or null when it does. */
function compareWrite(event: RegistryEvent, published: bigint[] | undefined): { reason: AlertReason; extra: Partial<Alert> } | null {
  const onChainHash = event.modulusHash === undefined ? undefined : hex(event.modulusHash);
  if (!published) return { reason: 'KID_NOT_PUBLISHED', extra: { onChainHash } };
  const issuerHash = hex(modulusHash(published));
  // Nothing to compare: the contract did not say what it stored.
  if (onChainHash === undefined) return { reason: 'NO_MODULUS_HASH', extra: { issuerHash } };
  if (onChainHash !== issuerHash) return { reason: 'MODULUS_MISMATCH', extra: { onChainHash, issuerHash } };
  return null;
}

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
    const problem = compareWrite(event, publishedModulus(keys, event.kid, event.iss));
    if (!problem) {
      result.verified += 1;
      return;
    }
    if (inEffect || live) alert(problem.reason, problem.extra);
    else result.unverifiable.push(event);
  });
  return result;
}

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
    const stored = await storedKeyHash({ provider: deps.provider, registryContractAddress: deps.registryAddress }, event.iss, event.kid, toBlock);
    if (stored !== null) event.modulusHash = stored;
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
  const pass: PublishedKeysPass = {
    result,
    now: (deps.now ?? Date.now)(),
    graceMs: Math.max(0, deps.missingKeyGraceSeconds ?? 0) * 1000,
    missing: new Map(),
    pending: [],
    previousMissing,
  };
  for (const iss of new Set(deps.publishedIssuers ?? [])) {
    if (!ISSUERS.some(issuer => issuer.iss === iss)) throw new Error('WATCHER_ISSUER_UNSUPPORTED');
    const keys = eligiblePublishedKeys(jwks.get(iss), iss);
    if (!keys) { result.issuersUnavailable.push(iss); continue; }
    for (const [kid, limbs] of keys) await checkStoredKey(deps, pass, iss, kid, limbs);
  }
  if (previousMissing) {
    keepUncheckedMissing(previousMissing, result.issuersUnavailable, pass.missing);
    result.missingKeys = pass.missing;
    result.pendingMissing = pass.pending;
  }
  return result;
}

/** The state one checkPublishedKeys pass builds up. */
type PublishedKeysPass = {
  result: CheckResult;
  now: number;
  graceMs: number;
  missing: MissingKeys;
  pending: PendingMissingKey[];
  previousMissing?: ReadonlyMap<string, number>;
};

/** An issuer's eligible published keys, or null when there are none to check (fetch failed, filter threw, or none left). */
function eligiblePublishedKeys(published: Jwk[] | null | undefined, iss: string): Map<string, bigint[]> | null {
  if (!published) return null;
  let keys: Map<string, bigint[]>;
  try { keys = filterEligibleKeys(published, iss); }
  catch { return null; }
  return keys.size ? keys : null;
}

/** Compares one published key with registry storage. */
async function checkStoredKey(deps: WatcherDeps, pass: PublishedKeysPass, iss: string, kid: string, limbs: bigint[]): Promise<void> {
  const issuerHash = hex(modulusHash(limbs));
  const stored = await storedKeyHash({ provider: deps.provider, registryContractAddress: deps.registryAddress }, iss, kid);
  if (stored === null) return recordMissingKey(pass, iss, kid, issuerHash);
  const onChainHash = hex(stored);
  if (onChainHash !== issuerHash) pass.result.alerts.push({ source: 'issuer', reason: 'MODULUS_MISMATCH', iss, kid, onChainHash, issuerHash, inEffect: true });
  else pass.result.verified++;
}

/** A published key absent from storage: an alert at once without `previousMissing`, otherwise once past the grace period. */
function recordMissingKey(pass: PublishedKeysPass, iss: string, kid: string, issuerHash: string): void {
  const { result, now, previousMissing } = pass;
  if (!previousMissing) {
    result.alerts.push({ source: 'issuer', reason: 'REGISTRY_KEY_MISSING', iss, kid, issuerHash, inEffect: true });
    return;
  }
  const id = missingKeyId(iss, kid);
  // A first sighting in the future (a clock that went back) counts from now.
  const since = Math.min(previousMissing.get(id) ?? now, now);
  pass.missing.set(id, since);
  const missingForSeconds = Math.floor((now - since) / 1000);
  const missingSince = new Date(since).toISOString();
  if (now - since >= pass.graceMs) result.alerts.push({ source: 'issuer', reason: 'REGISTRY_KEY_MISSING', iss, kid, issuerHash, inEffect: true, missingSince, missingForSeconds });
  else pass.pending.push({ iss, kid, missingSince, missingForSeconds });
}

/** An issuer that could not be checked in this pass keeps what was known about it. */
function keepUncheckedMissing(previousMissing: ReadonlyMap<string, number>, issuersUnavailable: string[], missing: MissingKeys): void {
  for (const [id, since] of previousMissing) {
    if (issuersUnavailable.some((iss) => id.startsWith(iss + '\n')) && !missing.has(id)) missing.set(id, since);
  }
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
async function checkKeys(deps: WatcherDeps, raw: RawEvent[], liveAfterBlock: number, toBlock?: number, previousMissing?: ReadonlyMap<string, number>): Promise<CheckResult> {
  const events = raw.map(parseRegistryEvent).filter(event => event !== null);
  await fillMissingHashes(events, deps, toBlock);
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

/** Fetch one unfiltered history for both decoders. Never use a partial page sequence. */
async function fetchEvents(deps: WatcherDeps, address: string, toBlock?: number): Promise<RawEvent[]> {
  const events: RawEvent[] = [];
  let continuation_token: string | undefined;
  do {
    const page = await deps.provider.getEvents({
      address,
      from_block: { block_number: deps.fromBlock },
      to_block: toBlock === undefined ? 'latest' : { block_number: toBlock },
      keys: [],
      chunk_size: 1000,
      continuation_token,
    });
    events.push(...page.events);
    continuation_token = page.continuation_token;
  } while (continuation_token);
  return events;
}

/** The account upgrade list's events. An address with no contract is a failure: it has no events either. */
async function fetchClassListEvents(deps: WatcherDeps, toBlock?: number): Promise<RawEvent[]> {
  const address = deps.classListAddress;
  if (address === undefined) return [];
  await (toBlock === undefined ? deps.provider.getClassHashAt(address) : deps.provider.getClassHashAt(address, toBlock));
  return fetchEvents(deps, address, toBlock);
}

/**
 * Decode governance and keys independently from the same history. A failed scan still
 * allows a class-hash check. An incomplete pass raises the alerts from completed checks
 * without ever returning a partial result as if it were complete.
 */
export async function checkPass(deps: WatcherDeps, liveAfterBlock = Infinity, toBlock?: number, rememberedClassHash?: string, previousMissing?: ReadonlyMap<string, number>): Promise<PassResult> {
  const failures: unknown[] = [];
  const attempt = async <T>(check: () => T | Promise<T>): Promise<T | undefined> => {
    try { return await check(); } catch (e) { failures.push(e); return undefined; }
  };
  const raw = await attempt(() => fetchEvents(deps, deps.registryAddress, toBlock));
  const moves = await attempt(() => fetchClassListEvents(deps, toBlock));
  const administration = await attempt(() =>
    [...(raw ?? []), ...(moves ?? [])].map(event => parseGovernanceEvent(event, deps.knownAudiences)).filter(event => event !== null));
  const classHash = await attempt(() => checkClassHash(deps.provider, deps.registryAddress, { configured: deps.expectedClassHashes, remembered: rememberedClassHash }, toBlock));
  const governance = [...(administration ?? []).filter((event) => event.blockNumber! > liveAfterBlock), ...(classHash?.alert ? [classHash.alert] : [])];
  const keys = raw && await attempt(() => checkKeys(deps, raw, liveAfterBlock, toBlock, previousMissing));
  if (!raw || !moves || !administration || !classHash || !keys) throw new IncompletePassError(governance, failures[0], keys?.alerts ?? [], classHash?.observed);
  return {
    ...keys,
    governance,
    governanceHistory: administration.filter((event) => !(event.blockNumber! > liveAfterBlock)),
    classHash: classHash.observed,
  };
}
