import { log } from '../../log';
import { raise, report } from './alerts';
import { FELT, normalizeFelt } from './config';
import { missingKeysFromState, publishedKeysFromState, nextWatcherCheckpoint, readWatcherState, writeWatcherState, type WatcherBinding } from './state';
import type { PassResult, PublishedKeys, WatcherDeps } from './types';
import { checkPass, IncompletePassError } from './verification';

/**
 * One pass over the registry's history. Returns the process exit code: 0 everything in effect
 * is verified, 1 at least one alert, 2 something could not be checked. Writes in blocks after
 * `liveAfterBlock` are held to the live rule; events are read up to `toBlock` (default latest).
 */
export async function watchOnce(deps: WatcherDeps, liveAfterBlock = Infinity, toBlock?: number, rememberedClassHash?: string, previousMissing?: ReadonlyMap<string, number>, previousPublished?: PublishedKeys): Promise<{ code: 0 | 1 | 2; result: PassResult }> {
  let result: PassResult;
  try { result = await checkPass(deps, liveAfterBlock, toBlock, rememberedClassHash, previousMissing, previousPublished); }
  catch (e) {
    // The pass still fails (the caller exits 2 and no boundary is written), but what it did find is raised first.
    if (e instanceof IncompletePassError) await raise(e.alerts, deps, e.governance);
    throw e;
  }
  report(result, deps);
  await raise(result.alerts, deps, result.governance);
  return { code: result.alerts.length || result.governance.length ? 1 : result.issuersUnavailable.length ? 2 : 0, result };
}

/** Attempts at reading a block hash; the request may reach a node that does not have the block yet. */
const BLOCK_HASH_ATTEMPTS = 3;
const BLOCK_HASH_RETRY_MS = 500;

/** The hash of block `blockNumber`, or null when the node cannot return one after a few attempts. */
async function blockHash(deps: WatcherDeps, blockNumber: number): Promise<string | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      const hash = (await deps.provider.getBlock(blockNumber)).block_hash;
      if (typeof hash === 'string' && FELT.test(hash)) return normalizeFelt(hash);
    } catch { /* retried below */ }
    if (attempt >= BLOCK_HASH_ATTEMPTS) return null;
    await new Promise((resolve) => setTimeout(resolve, BLOCK_HASH_RETRY_MS));
  }
}

/**
 * `--once` with a durable boundary. Reads events (and, for hashless events, storage) up to a block
 * fixed before the pass (the head less WATCHER_HEAD_LAG_BLOCKS), so the boundary written afterwards
 * is exactly what was checked.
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
  // Check up to a block every node behind the RPC URL already has, but never before the boundary or the start block.
  const target = Math.max(head - (deps.headLagBlocks ?? 0), previous ? previous.last_checked_block : 0, Math.min(deps.fromBlock, head));
  const targetHash = await blockHash(deps, target);
  if (!targetHash) throw new Error('WATCHER_HEAD_INVALID');
  const liveAfterBlock = previous ? previous.last_checked_block : Infinity;
  log('info', 'watcher_once_started', { from_block: deps.fromBlock, live_after_block: previous ? previous.last_checked_block : null, to_block: target, head });
  // The class hash an earlier run recorded is what this run's reading is compared with, unless one is configured.
  // First sightings of missing keys come from the last checkpoint; a first run (or an older file) starts the clock now.
  const previousMissing = missingKeysFromState(previous);
  const remembered = previous && previous.version >= 3 && 'registry_class_hash' in previous ? normalizeFelt(previous.registry_class_hash) : undefined;
  const { code, result } = await watchOnce(deps, liveAfterBlock, target, remembered, previousMissing, publishedKeysFromState(previous));
  const next = nextWatcherCheckpoint(previous, target, targetHash, code, result);
  if (next) {
    writeWatcherState(statePath, binding, next.block, next.blockHash, next.classHash, next.missingKeys, next.publishedKeys);
    if (code !== 0) log('info', 'watcher_missing_keys_written', { last_checked_block: next.block, missing_keys: next.missingKeys.size, published_keys: next.publishedKeys.size });
  }
  if (code !== 0) return { code, result };
  log('info', 'watcher_state_written', { last_checked_block: target, last_checked_block_hash: targetHash, registry_class_hash: result.classHash, missing_keys: result.missingKeys?.size ?? 0 });
  return { code, result, boundary: target };
}
