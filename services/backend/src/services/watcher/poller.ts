import { log } from '../../log';
import { alertIdentity, failureCode, failureName, raise, report } from './alerts';
import { governanceAlertIdentity } from './governance';
import { missingKeyId, type MissingKeys, type PublishedKeys, type WatcherDeps } from './types';
import { checkPass, IncompletePassError } from './verification';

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
  // The stored keys seen published, kept the same way. After a restart a key its issuer has already
  // retired is an alert: this process has not seen it published.
  let publishedKeys: PublishedKeys = new Map();
  const isFresh = (id: string, inEffect: boolean) => {
    const now = Date.now();
    const last = raised.get(id);
    if (last !== undefined && (!inEffect || now - last < repeatMs)) return false;
    raised.set(id, now);
    return true;
  };
  return async () => {
    try {
      const result = await checkPass(deps, startBlock, undefined, firstClassHash, missingKeys, publishedKeys);
      firstClassHash ??= result.classHash;
      missingKeys = result.missingKeys ?? missingKeys;
      publishedKeys = result.publishedKeys ?? publishedKeys;
      // A removal that is due is repeated like an alert; one that is not is logged when first seen.
      result.retired = (result.retired ?? []).filter((key) => key.isNew || (key.due && isFresh(`due:${key.transactionHash}:${key.iss}:${key.kid}`, true)));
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
