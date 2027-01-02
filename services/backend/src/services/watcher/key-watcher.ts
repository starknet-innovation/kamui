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
// - One case of that is not an alert: this watcher itself saw the issuer publish that very write
//   (same transaction, same modulus hash) on an earlier pass, and the issuer has since retired the
//   key. It is logged once (`registry_key_retired`) and its removal is due after
//   WATCHER_RETIRED_KEY_REMOVAL_SECONDS (default 604800, 7 days), or at once when the issuer
//   dropped every key it had: `registry_key_removal_due`, error level, on each pass until the key
//   is removed. Neither changes the exit code. A retired key that is written again, or one this
//   watcher never saw published, is `KID_NOT_PUBLISHED` as above.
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
//   WATCHER_RETIRED_KEY_REMOVAL_SECONDS (604800),
//   <CHAIN>_REGISTRY_CLASS_HASH (optional), <CHAIN>_CLASS_LIST_ADDRESS (optional: the list of
//   account upgrades, whose every change is then an alert like the registry's administration), WATCHER_APPLE_KEYS (auto, on or off; default auto),
//   AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID and AUTHORIZED_APPLE_RECOVERY_CLIENT_ID (optional,
//   comma-separated: audiences whose hashes a whitelist alert can then name), RELAYER_ADDRESS
//   (optional, --once only: after the pass, logs `relayer_balance` for a low-balance alert).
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
// The state file holds the class hash as of the boundary and the first sighting of
// each missing key. Versions 1 through 4 are still read. Every write uses version 5, which adds the keys
// seen published (`published_keys`),
// with an empty missing_keys list when all keys are present. A nonzero
// result can update missing keys on a v3/v4 checkpoint without advancing the boundary.
//
// The boundary also records the hash of its block. The next run first checks that the node still
// has that block at that height; if not, the chain was reorganized under the boundary (writes the
// previous run called history may no longer be the ones on chain) and the run exits 1 without
// checking or advancing anything, so an operator re-baselines. A configured registry start block
// after the boundary would skip unchecked blocks, and is refused the same way.
import { confirmChainWithin, env, exitOnWrongChain, makeProvider, resolveChain } from '../../env';
import { log } from '../../log';
import { failureCode, failureName } from './alerts';
import { ONCE_CHAIN_CONFIRM_MS, watcherConfig } from './config';
import { watchOnce, watchOnceWithState } from './once';
import { watchForever } from './poller';
import { logRelayerBalance } from './relayer-balance';
import type { WatcherDeps } from './types';

/** One `--once` pass, with the durable boundary when WATCHER_STATE_FILE is set. Returns the exit code. */
async function passOnce(deps: WatcherDeps, chain: string): Promise<number> {
  const statePath = process.env.WATCHER_STATE_FILE || undefined;
  try {
    return (statePath ? await watchOnceWithState(deps, statePath, { chain, registryAddress: deps.registryAddress }) : await watchOnce(deps)).code;
  } catch (e) {
    const message = e instanceof Error ? e.message : '';
    if (/^WATCHER_(STATE|REGISTRY)_[A-Z_]+$/.test(message)) {
      log('error', 'watcher_state_refused', { error: message });
      return 1;
    }
    log('error', 'watcher_poll_failed', { error: failureName(e), code: failureCode(e) });
    return 2;
  }
}

async function main(): Promise<void> {
  const once = process.argv.includes('--once');
  const provider = makeProvider();
  const { chain, confirmed } = await resolveChain(provider, process.env.CHAIN_ID, once ? 5_000 : undefined);
  if (once) await confirmChainOrExit(confirmed);
  else exitOnWrongChain(confirmed);
  const deps: WatcherDeps = {
    provider,
    registryAddress: env(`${chain}_REGISTRY_ADDRESS`),
    fromBlock: Number(env(`${chain}_REGISTRY_BLOCK`)),
    ...watcherConfig(chain),
    webhookUrl: process.env.WATCHER_WEBHOOK_URL || undefined,
  };
  if (once) {
    const code = await passOnce(deps, chain);
    // After the pass, whatever it found: the balance is its own alert, not part of the exit code.
    await logRelayerBalance(provider, chain, process.env.RELAYER_ADDRESS || undefined);
    process.exit(code);
  }
  await watchForever(deps, Number(process.env.WATCHER_POLL_SECONDS ?? 60) * 1000);
}

/** A one-shot job must not report success without knowing which chain it read. */
async function confirmChainOrExit(confirmed: Promise<void>): Promise<void> {
  try { await confirmChainWithin(confirmed, ONCE_CHAIN_CONFIRM_MS); }
  catch (e) {
    const unconfirmed = e instanceof Error && e.message === 'CHAIN_UNCONFIRMED';
    log('error', unconfirmed ? 'watcher_chain_unconfirmed' : 'wrong_chain', unconfirmed ? { timeout_ms: ONCE_CHAIN_CONFIRM_MS } : { detail: e instanceof Error ? e.message : 'UNKNOWN' });
    process.exit(unconfirmed ? 2 : 1);
  }
}

if (import.meta.main) void main().catch((e) => {
  const message = e instanceof Error ? e.message : '';
  // Only the watcher's own fixed codes are logged; any other message could carry a URL or a value.
  log('error', 'watcher_startup_failed', /^WATCHER_[A-Z_]+$/.test(message) ? { error: message } : {});
  process.exit(1);
});
