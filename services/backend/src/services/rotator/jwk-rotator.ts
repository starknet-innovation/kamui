// JWK rotator service that mirrors the supported issuers' RS256 signing keys into the JwkRegistry contract
//
// How it works under the hood:
// One independent loop per issuer in `ISSUERS`:
// 1. Fetches the issuer's JWKS
// 2. Compiles the `JwkRegistry`s `KeySet` and `KeyRemoved` events for that issuer
// 3. Based on what gathered on chain, gathers a list of keys to add and keys to remove
// 4. Updates the contract
// 5. Sleeps for as long the `Cache-Control` header suggests and then repeats.
//
// GET /health on ROTATOR_PORT (3001) => { ok, chain, issuers: { [iss]: { lastSync, nextSync, error } } }
//   ok when every issuer has synced at least once and its last attempt succeeded.
// GET /live => { ok: true } whenever the process is up (Kamui).
//
// Env (every chain but SN_MAIN, e.g. Sepolia without ROTATOR_KMS_KEY_VERSION; unchanged):
// - RPC_URL,
// - OWNER_ADDRESS,
// - OWNER_PRIVATE_KEY
// - <CHAIN>_REGISTRY_ADDRESS
// - <CHAIN>_REGISTRY_BLOCK.
//
// SN_MAIN, and SN_SEPOLIA when ROTATOR_KMS_KEY_VERSION is set (mainnet.ts, pinned to that chain's
// registry): a KEY_WRITER_ROLE-only signer whose secp256k1 key is in Cloud KMS.
// - Google only, and Apple, Discord, Facebook and Twitch with ROTATOR_APPLE_KEYS, ROTATOR_DISCORD_KEYS,
//   ROTATOR_FACEBOOK_KEYS and ROTATOR_TWITCH_KEYS=on; keys
//   fetched strictly (exact URL, no redirect, size cap) and filtered as the operator tooling does (RS256, e = 65537, odd modulus of
//   2048 bits, 4096 for Discord, unique printable kid).
// - Sends only `set_key(Google, kid, modulus)`, with those settings `set_key` for Apple, Facebook and Twitch and
//   `set_key_4096(Discord, kid, modulus)`, to the pinned registry, for kids its storage lacks.
//   A kid whose stored material differs, or that its issuer retired, is logged and left alone: no
//   remove_key, no replacement (the registry refuses overwrites: KEY_EXISTS), no role or upgrade call.
// - Every call passes `assertKeyWriterCalls` before it is estimated, signed and sent.
// - Fee estimated per transaction; refused above ROTATOR_MAX_FEE_FRI (default 3 STRK, max 5 STRK);
//   the transaction carries those resource bounds, so it cannot cost more.
// - Startup refuses OWNER_PRIVATE_KEY, and needs ROTATOR_KMS_KEY_VERSION, ROTATOR_ACCOUNT_ADDRESS,
//   ROTATOR_REGISTRY_ADDRESS (= the pinned registry), ROTATOR_REGISTRY_CLASS_HASH (reviewed
//   classes, one of them the class on chain) and ROTATOR_REGISTRY_BLOCK; then checks the KMS key, the account's
//   on-chain key, and that the account has KEY_WRITER_ROLE and neither DEFAULT_ADMIN_ROLE nor
//   REVOKER_ROLE. Class and roles are checked again before every transaction.

import { Account, CallData, byteArray, type Call } from 'starknet';
import { env, exitOnWrongChain, makeProvider, resolveChain } from '../../env';
import { byteArraysFromFelts, filterEligibleKeys, modulusHash, modulusLimbs, registryEvents, storedKey, storedKeyHash, strictEligibleKeys } from '../../jwk/modulus';
import { DISCORD_ISS } from '@kamui/shared/discord';
import { FACEBOOK_ISS } from '@kamui/shared/facebook';
import { TWITCH_ISS } from '@kamui/shared/twitch';
import { ISSUERS, fetchJwks, fetchJwksStrict, type IssuerJwks } from '../../jwk/verification';
import { APPLE, FACEBOOK, GOOGLE, TWITCH, assertKeyWriterCalls, keyWriterPins, keyWriterSubmitter, logKeyWriterBalance, mainnetStartup, type ExtraIssuers } from './mainnet';
import { errorCode, log } from '../../log';
import { secretSource } from '../../secrets';
import { assertRestoreReady } from '../../storage/restore-fence';

// Kamui: the limb and hash arithmetic moved to jwk/modulus.ts, shared with the watcher.
export { byteArraysFromFelts, filterEligibleKeys, modulusLimbs, storedKey };

// Minimum retry time
const RETRY_MS = 5 * 60_000;

export function extractRefreshDelay(headers: Headers): number {
  const maxAgeHeader = headers.get('cache-control') ?? '';
  const maxAgeString = /max-age=(\d+)/.exec(maxAgeHeader)?.[1] ?? 3600;
  const maxAgeMS = Number(maxAgeString) * 1000;
  return Math.min(Math.max(maxAgeMS, RETRY_MS), 24 * 3_600_000); // delay in 5m..24h
}

/** What the rotator needs from the chain and the issuer; tests pass fakes. */
export type Ctx = {
  assertPaidAvailable?: () => void | Promise<void>;
  registryOwner: { execute(calls: Call[]): Promise<{ transaction_hash: string }> };
  provider: {
    getEvents: Parameters<typeof registryEvents>[0]['getEvents'];
    callContract(call: { contractAddress: string; entrypoint: string; calldata: string[] }): Promise<string[]>;
    waitForTransaction(hash: string): Promise<unknown>;
  };
  registryContractAddress: string;
  fromBlock: number;
  fetchJwks?: (iss: string) => Promise<IssuerJwks>;
  /**
   * Mainnet key-writer mode (mainnet.ts): Google, and each other issuer whose setting is on; strict fetch and
   * filter, additions only, every call guarded. `registry` is the pinned registry and must be
   * `registryContractAddress`.
   */
  mainnet?: { registry: string } & ExtraIssuers;
  /** Kamui: called before each sync cycle (key-writer mode logs the account's STRK balance). Never throws. */
  beforeSync?: () => Promise<void>;
};

export type SyncPlan = { add: string[]; replace: string[]; remove: string[] };

/**
 * Kamui (audit finding #2): what to write, from key material and not from key ids.
 * `issuer` is the issuer's current keys, as limbs; `stored` is the hash of what the registry holds
 * for each kid of interest (null: nothing). A kid is replaced only when the key really differs.
 */
export function planSync(issuer: Map<string, bigint[]>, stored: Map<string, bigint | null>): SyncPlan {
  const plan: SyncPlan = { add: [], replace: [], remove: [] };
  for (const [kid, limbs] of issuer) {
    const onChain = stored.get(kid) ?? null;
    if (onChain === null) plan.add.push(kid);
    else if (onChain !== modulusHash(limbs)) plan.replace.push(kid);
  }
  for (const [kid, onChain] of stored) {
    if (onChain !== null && !issuer.has(kid)) plan.remove.push(kid);
  }
  return plan;
}

// ponytail: one owner account, one nonce. Issuer loops run concurrently, so submissions are serialized.
let txLock: Promise<unknown> = Promise.resolve();
function submitKeyUpdates({ registryOwner, provider, assertPaidAvailable }: Ctx, calls: Call[]): Promise<string> {
  const run = txLock.then(async () => {
    await assertPaidAvailable?.();
    const { transaction_hash } = await registryOwner.execute(calls);
    await provider.waitForTransaction(transaction_hash);
    return transaction_hash;
  });
  txLock = run.catch(() => { });
  return run;
}

const hex = (value: bigint) => '0x' + value.toString(16);

/**
 * Mirrors one issuer's JWKS into the registry. Returns the delay until the next sync.
 *
 * Kamui (audit finding #2): upstream compared key ids only, so a different modulus published
 * under an existing kid was never installed and the old key stayed trusted. Now:
 * - the event history only says which kids to look at (it is the only way to list them);
 * - what the registry holds for each kid is read from storage and compared by hash;
 * - a kid whose material changed is removed and set again in one transaction. That counts as a
 *   revocation: it cancels every recovery proof in flight and every pending override, for all
 *   users. It happens only when the stored key differs, and it is logged at error level.
 */
export async function syncOnce(ctx: Ctx, iss: string) {
  const mainnet = ctx.mainnet;
  if (mainnet) assertMainnetPins(ctx, mainnet, iss);
  const { keys, headers } = await (ctx.fetchJwks ?? (mainnet ? (i: string) => fetchJwksStrict(i) : fetchJwks))(iss);
  const upToDateKeys = mainnet ? strictUpToDateKeys(iss, keys) : filterEligibleKeys(keys, iss);
  const issuer = ISSUERS.find((i) => i.iss === iss)!.variant;

  const history = await latestHistory(ctx, iss);
  const stored = await readStored(ctx, iss, new Set([...upToDateKeys.keys(), ...history.keys()]), history);

  const plan = planSync(upToDateKeys, stored);
  const kidCalldata = (kid: string) => byteArray.byteArrayFromString(kid);
  const setKey = (kid: string): Call => ({
    contractAddress: ctx.registryContractAddress,
    entrypoint: iss === DISCORD_ISS ? 'set_key_4096' : 'set_key',
    calldata: setKeyCalldata(iss, issuer, kid, upToDateKeys.get(kid)!),
  });
  const removeKey = (kid: string): Call => ({
    contractAddress: ctx.registryContractAddress,
    entrypoint: 'remove_key',
    calldata: CallData.compile([issuer, kidCalldata(kid)]),
  });

  if (mainnet) return mainnetSync(ctx, iss, plan, setKey, stored, upToDateKeys, headers);

  for (const kid of plan.replace) {
    log('error', 'key_material_changed', {
      iss,
      kid,
      old_hash: hex(stored.get(kid)!),
      new_hash: hex(modulusHash(upToDateKeys.get(kid)!)),
      note: 'the issuer published different key material under an existing kid; replacing it revokes in-flight recovery proofs and pending overrides for every user',
    });
  }
  // remove_key then set_key: exactly one revocation, on the deployed registry class and on the newer one.
  const calls: Call[] = [...plan.add.map(setKey), ...plan.replace.flatMap((kid) => [removeKey(kid), setKey(kid)]), ...plan.remove.map(removeKey)];

  if (calls.length === 0) {
    log('info', 'registry_in_sync', { iss, keys: upToDateKeys.size });
  } else {
    const tx = await submitKeyUpdates(ctx, calls);
    log(plan.replace.length ? 'error' : 'info', 'registry_updated', { iss, added: plan.add.length, replaced: plan.replace.length, removed: plan.remove.length, tx });
  }
  return extractRefreshDelay(headers);
}

/** `set_key` takes the 24 limbs as a struct; `set_key_4096` takes the 43 as a span, so a length comes first. */
function setKeyCalldata(iss: string, issuer: number, kid: string, limbs: bigint[]): string[] {
  const args = [issuer, byteArray.byteArrayFromString(kid)];
  return CallData.compile(iss === DISCORD_ISS ? [...args, limbs] : [...args, ...limbs]);
}

/** The issuers the key writer syncs: Google always, the others when they are on. */
export const keyWriterIssuers = ({ appleKeys, discordKeys, facebookKeys, twitchKeys }: ExtraIssuers): string[] =>
  [GOOGLE.iss, ...(appleKeys ? [APPLE.iss] : []), ...(discordKeys ? [DISCORD_ISS] : []), ...(facebookKeys ? [FACEBOOK.iss] : []), ...(twitchKeys ? [TWITCH.iss] : [])];

/** Mainnet: only those issuers, and only the pinned registry. */
function assertMainnetPins(ctx: Ctx, mainnet: NonNullable<Ctx['mainnet']>, iss: string): void {
  if (!keyWriterIssuers(mainnet).includes(iss)) throw new Error('ROTATOR_ISSUER_FORBIDDEN');
  if (BigInt(ctx.registryContractAddress) !== BigInt(mainnet.registry)) throw new Error('ROTATOR_REGISTRY_NOT_PINNED');
}

/** Mainnet: the strict filter; each key it rejects is logged. */
function strictUpToDateKeys(iss: string, keys: IssuerJwks['keys']): Map<string, bigint[]> {
  const { eligible, ineligible } = strictEligibleKeys(keys, iss);
  for (const { kid, reason } of ineligible) log('warn', 'issuer_key_ineligible', { iss, kid, reason });
  return eligible;
}

/** The latest event per kid: the hash of the last key set, or null after a removal. */
async function latestHistory(ctx: Ctx, iss: string): Promise<Map<string, bigint | null | undefined>> {
  const history = new Map<string, bigint | null | undefined>();
  for (const event of await registryEvents(ctx.provider, ctx.registryContractAddress, ctx.fromBlock)) {
    if (event.iss === iss) history.set(event.kid, event.kind === 'set' ? event.modulusHash : null);
  }
  return history;
}

/** What storage holds for each of `kids`; a disagreement with the event history is logged. */
async function readStored(ctx: Ctx, iss: string, kids: Set<string>, history: Map<string, bigint | null | undefined>): Promise<Map<string, bigint | null>> {
  const stored = new Map<string, bigint | null>();
  for (const kid of kids) {
    const fromStorage = await storedKeyHash(ctx, iss, kid);
    stored.set(kid, fromStorage);
    // Storage is what the accounts read, so storage wins; a disagreement still deserves a look.
    const fromEvents = history.has(kid) ? history.get(kid) : null;
    // undefined: the contract emitted no hash for that write, so there is nothing to compare.
    if (fromEvents !== undefined && fromEvents !== fromStorage) {
      log('error', 'registry_history_mismatch', { iss, kid, events_hash: fromEvents === null ? 'none' : hex(fromEvents), storage_hash: fromStorage === null ? 'none' : hex(fromStorage) });
    }
  }
  return stored;
}

/** Mainnet: additions only. Replacements and removals are reported, never sent. */
async function mainnetSync(ctx: Ctx, iss: string, plan: SyncPlan, setKey: (kid: string) => Call, stored: Map<string, bigint | null>, upToDateKeys: Map<string, bigint[]>, headers: Headers) {
  for (const kid of plan.replace) {
    log('error', 'key_material_changed_not_replaced', {
      iss,
      kid,
      old_hash: hex(stored.get(kid)!),
      new_hash: hex(modulusHash(upToDateKeys.get(kid)!)),
      note: 'the issuer publishes different key material under a kid the registry holds; the mainnet rotator never overwrites: the REVOKER_ROLE holder must remove_key, then the rotator sets the new key',
    });
  }
  for (const kid of plan.remove) {
    log('warn', 'retired_key_not_removed', { iss, kid, note: 'the issuer no longer publishes this kid; the mainnet rotator never removes keys' });
  }
  if (plan.add.length === 0) {
    log('info', 'registry_in_sync', { iss, keys: upToDateKeys.size, not_replaced: plan.replace.length, not_removed: plan.remove.length });
    return extractRefreshDelay(headers);
  }
  // `plan.add` holds only kids whose storage read (above, at the latest block) found no key, so a
  // kid written outside the scanned event range, or by the manual key writer, is not sent. One
  // set_key per transaction: if one kid still races (the backup key writer lands it between the
  // read and the estimate, so it fails with KEY_EXISTS), the others are written anyway; the next
  // sync reads storage again. A failure is rethrown after the others, so /health shows it.
  let failure: unknown;
  for (const kid of plan.add) {
    const calls = [setKey(kid)];
    assertKeyWriterCalls(calls, ctx.mainnet!.registry, ctx.mainnet!);
    try {
      const tx = await submitKeyUpdates(ctx, calls);
      log('info', 'registry_updated', { iss, kid, added: 1, replaced: 0, removed: 0, tx });
    } catch (e) {
      failure ??= e;
      log('error', 'registry_set_key_failed', { iss, kid, error: errorCode(e) });
    }
  }
  if (failure !== undefined) throw failure;
  return extractRefreshDelay(headers);
}

type IssuerState = { lastSync: string | null; nextSync: string | null; error: string | null };
/** What /health reports, one entry per issuer loop. */
const state: Record<string, IssuerState> = {};

/** Syncs `iss` on its own cache cadence. Resolves only with `once`. */
async function syncForever(ctx: Ctx, iss: string, once: boolean) {
  const s: IssuerState = (state[iss] = { lastSync: null, nextSync: null, error: null });
  while (true) {
    let delay = RETRY_MS;
    await ctx.beforeSync?.().catch(() => undefined);
    try {
      delay = await syncOnce(ctx, iss);
      s.lastSync = new Date().toISOString();
      s.error = null;
    } catch (e) {
      // Kamui: a code or the error's class, in the log and in /health (which the api serves to
      // anyone). The message itself can quote the RPC URL or the request.
      s.error = errorCode(e);
      log('error', 'registry_sync_failed', { iss, error: s.error });
    }
    if (once) break;

    s.nextSync = new Date(Date.now() + delay).toISOString();
    await Bun.sleep(delay);
  }
}

// MAIN SCRIPT
async function main(): Promise<void> {
  try { await assertRestoreReady(process.env); } catch { log('error', 'restore_reconciliation_required'); process.exit(1); }
  const provider = makeProvider();
  const { chain, confirmed } = await resolveChain(provider);
  exitOnWrongChain(confirmed);
  let ctx: Ctx;
  // Discord, Facebook and Twitch need a registry class that knows them: off unless asked for.
  const off = new Set<string>([
    ...(process.env.ROTATOR_DISCORD_KEYS === 'on' ? [] : [DISCORD_ISS]),
    ...(process.env.ROTATOR_FACEBOOK_KEYS === 'on' ? [] : [FACEBOOK_ISS]),
    ...(process.env.ROTATOR_TWITCH_KEYS === 'on' ? [] : [TWITCH_ISS]),
  ]);
  let issuers: readonly string[] = ISSUERS.map((i) => i.iss).filter((iss) => !off.has(iss));
  const pins = keyWriterPins(chain, process.env);
  if (pins) {
    // Nothing is signed before the node is known to be on the configured chain.
    await confirmed;
    const { config, signer } = await mainnetStartup({ env: process.env, provider, pins });
    const account = new Account({ provider, address: config.account, signer, cairoVersion: '1' });
    ctx = {
      assertPaidAvailable: () => assertRestoreReady(process.env),
      provider,
      registryOwner: keyWriterSubmitter({ account, provider, config }),
      registryContractAddress: config.registry,
      fromBlock: config.fromBlock,
      mainnet: { registry: config.registry, appleKeys: config.appleKeys, discordKeys: config.discordKeys, facebookKeys: config.facebookKeys, twitchKeys: config.twitchKeys },
      beforeSync: () => logKeyWriterBalance(provider, config),
    };
    issuers = keyWriterIssuers(config);
    log('info', 'rotator_mainnet_key_writer', { chain: config.chain, account: config.account, registry: config.registry, max_fee_fri: config.maxFeeFri.toString(), apple_keys: config.appleKeys, discord_keys: config.discordKeys, facebook_keys: config.facebookKeys, twitch_keys: config.twitchKeys });
  } else {
    ctx = {
      assertPaidAvailable: () => assertRestoreReady(process.env),
      provider,
      registryOwner: new Account({
        provider,
        address: env('OWNER_ADDRESS'),
        // Kamui: through the secret source (secrets.ts).
        signer: await secretSource().get('OWNER_PRIVATE_KEY'),
      }),
      registryContractAddress: env(`${chain}_REGISTRY_ADDRESS`),
      fromBlock: Number(env(`${chain}_REGISTRY_BLOCK`)),
    };
  }
  const once = process.argv.includes('--once');

  if (!once) {
    const server = Bun.serve({
      port: Number(process.env.ROTATOR_PORT ?? 3001),
      routes: {
        // Kamui: for a platform's liveness check. 200 whenever the process serves; /health says whether the syncs work.
        '/live': () => Response.json({ ok: true }),
        '/health': () =>
          Response.json({ ok: Object.values(state).every((s) => s.lastSync && !s.error), chain, issuers: state }),
      },
    });
    log('info', 'rotator_started', { port: server.port ?? 0, chain });
  }

  await Promise.all(issuers.map((iss) => syncForever(ctx, iss, once)));
  // Kamui: `--once` as a scheduled job fails the execution when any issuer's sync failed, so the
  // job-failure alert sees it.
  if (once && Object.values(state).some((s) => s.error)) process.exitCode = 1;
}

if (import.meta.main) void main().catch((e) => { log('error', 'rotator_startup_failed', { error: errorCode(e) }); process.exit(1); });
