import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { FELT, normalizeFelt } from './config';
import { missingKeyId, type MissingKeys, type PassResult, type PublishedKey, type PublishedKeys } from './types';

/** What `--once` remembers between runs: the last block a successful run fully checked, its hash, and
 * the registry's class hash as of that block. Version 2 (no class hash) and version 1 (no block hash
 * either) are still read; the next successful run rewrites them as version 5. A version 1 file is
 * accepted once without a reorg check, and a file without a class hash once without a class comparison
 * (unless <CHAIN>_REGISTRY_CLASS_HASH is set). */
export type WatcherStateV3 = { version: 3; chain: string; registry_address: string; last_checked_block: number; last_checked_block_hash: string; registry_class_hash: string };
/** Version 3 plus when each published key not yet in the registry was first seen missing (ISO 8601).
 * Still read. */
export type WatcherStateV4 = Omit<WatcherStateV3, 'version'> & { version: 4; missing_keys: { iss: string; kid: string; first_seen: string }[] };
/** Version 4 plus the stored keys this watcher has itself seen their issuer publish (`PublishedKey`), and since when
 * an issuer no longer does (ISO 8601, null while it does). All new checkpoints use this format. */
export type WatcherStateV5 = Omit<WatcherStateV4, 'version'> & { version: 5; published_keys: { iss: string; kid: string; modulus_hash: string; tx: string; retired_since: string | null; all_retired: boolean }[] };
export type WatcherState = WatcherStateV5 | WatcherStateV4 | WatcherStateV3;
export type WatcherStateV2 = { version: 2; chain: string; registry_address: string; last_checked_block: number; last_checked_block_hash: string };
export type WatcherStateV1 = { version: 1; chain: string; registry_address: string; last_checked_block: number };
export type WatcherBinding = { chain: string; registryAddress: string };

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
  const s = state as Partial<WatcherStateV5> | Partial<WatcherStateV4> | Partial<WatcherStateV3> | Partial<WatcherStateV2> | Partial<WatcherStateV1> | null;
  if (!s || typeof s !== 'object' || Array.isArray(s) || typeof s.chain !== 'string' || typeof s.registry_address !== 'string'
    || !Number.isSafeInteger(s.last_checked_block) || s.last_checked_block! < 0) throw new Error('WATCHER_STATE_INVALID');
  checkVersionFields(s);
  let address: string;
  try { address = normalizeAddress(s.registry_address); } catch { throw new Error('WATCHER_STATE_INVALID'); }
  if (s.chain !== binding.chain || address !== normalizeAddress(binding.registryAddress)) throw new Error('WATCHER_STATE_MISMATCH');
  return s as WatcherState | WatcherStateV2 | WatcherStateV1;
}

/** The fields each version must have. Throws WATCHER_STATE_INVALID. */
function checkVersionFields(s: Partial<WatcherStateV5> | Partial<WatcherStateV4> | Partial<WatcherStateV3> | Partial<WatcherStateV2> | Partial<WatcherStateV1>): void {
  if (s.version === 1) {
    if (Object.keys(s).length !== 4) throw new Error('WATCHER_STATE_INVALID');
  } else if (s.version === 2 || s.version === 3 || s.version === 4 || s.version === 5) {
    const hash = s.last_checked_block_hash;
    if (typeof hash !== 'string' || !FELT.test(hash) || Object.keys(s).length !== { 2: 5, 3: 6, 4: 7, 5: 8 }[s.version]) throw new Error('WATCHER_STATE_INVALID');
    const classHash = (s as Partial<WatcherStateV3>).registry_class_hash;
    if (s.version !== 2 && (typeof classHash !== 'string' || !FELT.test(classHash))) throw new Error('WATCHER_STATE_INVALID');
    if (s.version === 4 || s.version === 5) missingKeysFromState(s as WatcherStateV4);
    if (s.version === 5) publishedKeysFromState(s as WatcherStateV5);
  } else throw new Error('WATCHER_STATE_INVALID');
}

/** The first sightings a version 4 or 5 file holds (empty for older versions). Throws WATCHER_STATE_INVALID on a malformed list. */
export function missingKeysFromState(state: WatcherState | WatcherStateV2 | WatcherStateV1 | null): MissingKeys {
  const out: MissingKeys = new Map();
  if (!state || (state.version !== 4 && state.version !== 5)) return out;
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

/** The published keys a version 5 file holds (empty for older versions). Throws WATCHER_STATE_INVALID on a malformed list. */
export function publishedKeysFromState(state: WatcherState | WatcherStateV2 | WatcherStateV1 | null): PublishedKeys {
  const out: PublishedKeys = new Map();
  if (!state || state.version !== 5) return out;
  if (!Array.isArray(state.published_keys)) throw new Error('WATCHER_STATE_INVALID');
  for (const entry of state.published_keys as unknown[]) {
    const [id, key] = publishedKeyEntry(entry);
    if (out.has(id)) throw new Error('WATCHER_STATE_INVALID');
    out.set(id, key);
  }
  return out;
}

function publishedKeyEntry(entry: unknown): [string, PublishedKey] {
  const e = entry as Record<string, unknown> | null;
  const felt = (value: unknown): value is string => typeof value === 'string' && FELT.test(value);
  if (!e || typeof e !== 'object' || Array.isArray(e) || Object.keys(e).length !== 6 || typeof e.iss !== 'string' || !e.iss
    || typeof e.kid !== 'string' || !e.kid || !felt(e.modulus_hash) || !felt(e.tx) || typeof e.all_retired !== 'boolean') throw new Error('WATCHER_STATE_INVALID');
  const since = e.retired_since === null ? undefined : typeof e.retired_since === 'string' ? Date.parse(e.retired_since) : NaN;
  // `all_retired` says how a key was retired, so it cannot stand without a date.
  if ((since !== undefined && !Number.isFinite(since)) || (e.all_retired && since === undefined)) throw new Error('WATCHER_STATE_INVALID');
  return [missingKeyId(e.iss, e.kid), { modulusHash: e.modulus_hash, transactionHash: e.tx, ...(since === undefined ? {} : { retiredSince: since }), ...(e.all_retired ? { allRetired: true } : {}) }];
}

/** Write to a temporary file unique to this write (`<path>.<pid>.<uuid>.tmp`, same directory),
 * fsync, then rename over `path`: a reader sees the old file or the new one, never a partial one,
 * and two overlapping runs never write into the same temporary file. The temporary file is removed
 * if anything fails before the rename. On Cloud Storage FUSE the temporary object is uploaded on
 * close and the rename replaces the target object, which is likewise all-or-nothing. */
export function writeWatcherState(path: string, binding: WatcherBinding, lastCheckedBlock: number, lastCheckedBlockHash: string, registryClassHash: string, missingKeys: ReadonlyMap<string, number> = new Map(), publishedKeys: PublishedKeys = new Map()): void {
  if (!FELT.test(lastCheckedBlockHash) || !FELT.test(registryClassHash)) throw new Error('WATCHER_STATE_HASH_INVALID');
  const missing_keys = [...missingKeys].map(([id, since]) => {
    const [iss, kid] = id.split('\n') as [string, string];
    return { iss, kid, first_seen: new Date(since).toISOString() };
  });
  const published_keys = [...publishedKeys].map(([id, key]) => {
    const [iss, kid] = id.split('\n') as [string, string];
    return { iss, kid, modulus_hash: key.modulusHash, tx: key.transactionHash, retired_since: key.retiredSince === undefined ? null : new Date(key.retiredSince).toISOString(), all_retired: key.allRetired ?? false };
  });
  const state: WatcherStateV5 = {
    version: 5, chain: binding.chain, registry_address: normalizeAddress(binding.registryAddress),
    last_checked_block: lastCheckedBlock, last_checked_block_hash: normalizeFelt(lastCheckedBlockHash),
    registry_class_hash: normalizeFelt(registryClassHash), missing_keys, published_keys,
  };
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

function sameMissing(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean {
  return a.size === b.size && [...a].every(([id, since]) => b.get(id) === since);
}

function samePublished(a: PublishedKeys, b: PublishedKeys): boolean {
  return a.size === b.size && [...a].every(([id, key]) => {
    const other = b.get(id);
    return other !== undefined && other.modulusHash === key.modulusHash && other.transactionHash === key.transactionHash
      && other.retiredSince === key.retiredSince && Boolean(other.allRetired) === Boolean(key.allRetired);
  });
}

type Checkpoint = { block: number; blockHash: string; classHash: string; missingKeys: MissingKeys; publishedKeys: PublishedKeys };

/** A successful pass advances the boundary. Otherwise only update first sightings and published
 * keys on an existing checkpoint (version 3 or later), so an unrelated alert cannot restart a
 * grace period or lose evidence. */
export function nextWatcherCheckpoint(
  previous: WatcherState | WatcherStateV2 | WatcherStateV1 | null,
  head: number,
  headHash: string,
  code: 0 | 1 | 2,
  result: Pick<PassResult, 'classHash' | 'missingKeys' | 'publishedKeys'>,
): Checkpoint | null {
  if (code === 0) {
    return { block: head, blockHash: headHash, classHash: result.classHash, missingKeys: result.missingKeys ?? new Map(), publishedKeys: result.publishedKeys ?? new Map() };
  }
  if (!previous || previous.version === 1 || previous.version === 2 || !result.missingKeys) return null;
  const knownPublished = publishedKeysFromState(previous);
  const publishedKeys = result.publishedKeys ?? knownPublished;
  if (sameMissing(missingKeysFromState(previous), result.missingKeys) && samePublished(knownPublished, publishedKeys)) return null;
  return {
    block: previous.last_checked_block,
    blockHash: previous.last_checked_block_hash,
    classHash: normalizeFelt(previous.registry_class_hash),
    missingKeys: result.missingKeys,
    publishedKeys,
  };
}
