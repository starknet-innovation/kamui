import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { FELT, normalizeFelt } from './config';
import { missingKeyId, type MissingKeys, type PassResult } from './types';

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

function sameMissing(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean {
  return a.size === b.size && [...a].every(([id, since]) => b.get(id) === since);
}

type Checkpoint = { block: number; blockHash: string; classHash: string; missingKeys: MissingKeys };

/** A successful pass advances the boundary. Otherwise only update first sightings on
 * an existing v3/v4 checkpoint, so an unrelated alert cannot restart the grace period. */
export function nextWatcherCheckpoint(
  previous: WatcherState | WatcherStateV2 | WatcherStateV1 | null,
  head: number,
  headHash: string,
  code: 0 | 1 | 2,
  result: Pick<PassResult, 'classHash' | 'missingKeys'>,
): Checkpoint | null {
  if (code === 0) {
    return { block: head, blockHash: headHash, classHash: result.classHash, missingKeys: result.missingKeys ?? new Map() };
  }
  if (!previous || previous.version === 1 || previous.version === 2 || !result.missingKeys) return null;
  if (sameMissing(missingKeysFromState(previous), result.missingKeys)) return null;
  return {
    block: previous.last_checked_block,
    blockHash: previous.last_checked_block_hash,
    classHash: normalizeFelt(previous.registry_class_hash),
    missingKeys: result.missingKeys,
  };
}
