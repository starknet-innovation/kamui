// The backend API. The routes are in app.ts; this file reads the settings and serves them.
//
// POST /deploy/authenticated {jobId, jwt, account, newPubkey, blinding, pepper, signature, keyProof?}
//   Authenticates/pepper-confirms a first deployment. No execution or proving here.
// POST /relay {jobId, account, newPubkey, signature, proof, proofFacts, override?}
//   Accepts a browser-generated pinned V2 proof; `override: true` is refused for now. Both routes return 202 {jobId}.
// POST /recover/status {jobId} => running | succeeded (result) | failed (code, httpStatus).
//   Capability-protected durable status and receipt reconciliation, never re-proving.
// POST /recover and legacy /deploy are disabled in this process (410).
// POST /wallet/sponsor {account, calldata}: owner-authorized, self-management calls only.
// POST /wallet/upgrade/execute {account, opId, newClass, data?}: a ready account upgrade, to a class in KAMUI_UPGRADE_CLASS_HASHES.
// Kamui: POST /sponsor {account, calldata}, optional x-kamui-app-key header => { transaction_hash }. See recovery/sponsor.ts.
// Kamui: POST /registry/sessions, /registry/sessions/list, /registry/sessions/remove. See registry/registry.ts.
// GET /health/api => { ok: true, chain, deploys, pepper_service, sponsor, sponsor_without_credential, wallet, proving: "browser" }
// GET /health/rotator => { ok, chain?, issuers?, reason? }  the rotator's own /health, proxied (see rotator/jwk-rotator.ts)
// Kamui: GET /live => { ok: true }, no dependencies.
// Kamui: GET /metrics => Prometheus text, on METRICS_PORT (9464), not on the public port unless METRICS_TOKEN is set. See metrics.ts.
//
// Run: bun run service:api. Settings: .env.example.

import { Account } from 'starknet';
import { env, exitOnWrongChain, makeProvider, resolveChain, servedAccountClasses } from '../../env';
import { JwksCache } from '../../jwk/verification';
import { MemoryLimiter } from '../../limiter';
import { errorCode, log } from '../../log';
import { fetchWithTimeout } from '../../net';
import { loadRuntimeSecretFiles, secretSource } from '../../secrets';
import { pepperSettings } from '../recovery/pepper';
import { openBackendStorage, recoveryBinding } from '../../storage/backend-storage';
import { assertRestoreReady } from '../../storage/restore-fence';
import { assertRegistryAdminOffHost, governanceRefusalCode } from '../registry/governance';
import { DISCORD_ISS } from '@kamui/shared/discord';
import { FACEBOOK_ISS } from '@kamui/shared/facebook';
import { TWITCH_ISS } from '@kamui/shared/twitch';
import { sweepTokens, upgradeTargets, type AccountClasses } from '@kamui/shared/account-classes';
import { nftCollections } from '@kamui/shared/nft-collections';
import { mainnetClassRegistry, mainnetIssuerRefusal, mainnetLegacyClassRefusal, mainnetStartupRefusal } from '@kamui/shared/class-registry';
import { assertNoLegacySponsorBudgetsEnv, defaultDevFundingPolicy, loadFundingPolicy, MemoryFunding, type FundingPolicy } from '../sponsor/funding';
import { type RecoverContext } from '../recovery/recover';
import { paymasterFromEnvironment } from '../sponsor/paymaster';
import { loadSponsoredPresets, type SponsoredPresets } from '../sponsor/presets';
import { nonceFillerFrom } from '../recovery/nonce-filler';
import { walletFeeMargins } from '../recovery/fees';
import { sessionCeilings } from '../recovery/management/sessions';
import { buildApp, metricsResponse, parseLimits } from './app';
import { gcpKmsRelayerSigner, parseRelayerSigner, relayerStartupEvent } from '../../kms/relayer-signer';

const number = (name: string, fallback: number) => {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a number`);
  return value;
};

/**
 * The reviewed presets (presets/README.md) from PRESETS_DIR, by default the repository's
 * presets/ folder. A funding policy entry that names a preset the folder does not hold, or that
 * has no sponsored method on this chain, stops the api: it would refuse every call, silently.
 */
function loadPresetsFor(policy: FundingPolicy, chain: string): SponsoredPresets {
  const dir = process.env.PRESETS_DIR ?? new URL('../../../../../presets', import.meta.url).pathname;
  const presets = loadSponsoredPresets(dir);
  const entries: { name: string; preset?: string }[] = [
    ...(policy.anonymous ? [{ name: 'anonymous', preset: policy.anonymous.preset }] : []),
    ...Object.entries(policy.apps).map(([key, app]) => ({ name: app.name ?? key, preset: app.preset })),
  ];
  for (const entry of entries) {
    if (!entry.preset) continue;
    const sponsored = presets[entry.preset]?.sponsored[chain];
    if (!sponsored) throw new Error(`PRESET_MISSING ${entry.preset} for ${entry.name} on ${chain} (PRESETS_DIR=${dir})`);
    if (sponsored.size === 0) throw new Error(`PRESET_SPONSORS_NOTHING ${entry.preset} on ${chain}`);
  }
  return presets;
}


/**
 * On mainnet the class decides the registry (class-registry.ts): a registry setting that names
 * another one would have the gate and the watcher check a registry the accounts do not trust, a
 * class the table does not know cannot be checked, and an issuer whose keys the registry does not
 * hold would accept sign-ins that never prove. Each exits.
 */
function exitOnMainnetClassRefusal(chain: string, classes: AccountClasses) {
  const settings = {
    SN_MAIN_REGISTRY_ADDRESS: process.env.SN_MAIN_REGISTRY_ADDRESS,
    SN_MAIN_PINNED_REGISTRY_ADDRESS: process.env.SN_MAIN_PINNED_REGISTRY_ADDRESS,
  };
  const refusals: [string, 'current' | 'legacy', ReturnType<typeof mainnetStartupRefusal>][] = [
    // The registry settings describe the current class's registry: they must agree with it.
    [classes.current, 'current', mainnetStartupRefusal(classes.current, settings)],
    // A legacy class proves against the registry its own entry pins, not the configured one; it
    // only has to be in the table. The proof class 0x10af trusts the test registry, and listing
    // it as legacy must not stop a deployment whose current class trusts the Foundation's.
    ...classes.legacy.map((classHash): [string, 'legacy', ReturnType<typeof mainnetStartupRefusal>] => [classHash, 'legacy', mainnetLegacyClassRefusal(classHash)]),
  ];
  for (const [classHash, role, refusal] of refusals) {
    if (refusal) {
      log('error', refusal.event, { ...('setting' in refusal ? { setting: refusal.setting } : {}), chain, class: classHash, role });
      process.exit(1);
    }
  }
  // An issuer whose keys the current class's registry does not hold (class-registry.ts
  // `issuers`) would accept sign-ins that fail to prove, possibly after a paid deploy.
  const issuerSetting = mainnetIssuerRefusal(classes.current, {
    AUTHORIZED_APPLE_RECOVERY_CLIENT_ID: process.env.AUTHORIZED_APPLE_RECOVERY_CLIENT_ID,
    AUTHORIZED_DISCORD_RECOVERY_CLIENT_ID: process.env.AUTHORIZED_DISCORD_RECOVERY_CLIENT_ID,
    AUTHORIZED_FACEBOOK_RECOVERY_CLIENT_ID: process.env.AUTHORIZED_FACEBOOK_RECOVERY_CLIENT_ID,
    AUTHORIZED_TWITCH_RECOVERY_CLIENT_ID: process.env.AUTHORIZED_TWITCH_RECOVERY_CLIENT_ID,
  });
  if (issuerSetting) { log('error', 'class_issuer_unavailable', { setting: issuerSetting, chain }); process.exit(1); }
}

/** The classes configured for the chain, or exit: unset current class, or a malformed legacy list. */
function servedClassesOrExit(chain: string): AccountClasses {
  try { return servedAccountClasses(chain); }
  catch (error) {
    const message = error instanceof Error ? error.message : '';
    log('error', /not set/.test(message) ? 'account_class_unset' : 'account_class_list_invalid', { chain });
    process.exit(1);
  }
}

/** The classes the relayer pays to upgrade to, or exit: a malformed list, or a class this API does not serve. */
function upgradeTargetsOrExit(chain: string, classes: AccountClasses): string[] {
  try { return upgradeTargets(chain, process.env, classes); }
  catch (error) { log('error', 'upgrade_classes_invalid', { chain, code: errorCode(error) }); process.exit(1); }
}

/** The client id a login token must be for, by issuer. Google's is required. */
function audiences(): Record<string, string> {
  const appleClient = process.env.AUTHORIZED_APPLE_RECOVERY_CLIENT_ID;
  const discordClient = process.env.AUTHORIZED_DISCORD_RECOVERY_CLIENT_ID;
  const facebookClient = process.env.AUTHORIZED_FACEBOOK_RECOVERY_CLIENT_ID;
  const twitchClient = process.env.AUTHORIZED_TWITCH_RECOVERY_CLIENT_ID;
  return {
    'https://accounts.google.com': env('AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID'),
    ...(appleClient ? { 'https://appleid.apple.com': appleClient } : {}),
    ...(discordClient ? { [DISCORD_ISS]: discordClient } : {}),
    ...(facebookClient ? { [FACEBOOK_ISS]: facebookClient } : {}),
    ...(twitchClient ? { [TWITCH_ISS]: twitchClient } : {}),
  };
}

/**
 * The registry asked before an account is deployed. With Discord, Facebook or Twitch on it is always asked:
 * one that does not hold the token's key means no account is deployed that could never sign in.
 */
function registryToAsk(chain: string, classes: AccountClasses): string | undefined {
  if (chain === 'SN_MAIN') return mainnetClassRegistry(classes.current)?.registry;
  const { AUTHORIZED_DISCORD_RECOVERY_CLIENT_ID: discord, AUTHORIZED_FACEBOOK_RECOVERY_CLIENT_ID: facebook, AUTHORIZED_TWITCH_RECOVERY_CLIENT_ID: twitch } = process.env;
  return discord || facebook || twitch ? env(`${chain}_REGISTRY_ADDRESS`) : undefined;
}

async function main(): Promise<void> {
  try { assertNoLegacySponsorBudgetsEnv(process.env); } catch { log('error', 'sponsor_budgets_file_removed', { replacement: 'FUNDING_POLICY_FILE' }); process.exit(1); }
  try { await assertRestoreReady(process.env); } catch { log('error', 'restore_reconciliation_required'); process.exit(1); }
  await loadRuntimeSecretFiles().catch(() => { log('error', 'runtime_secret_configuration_failed'); process.exit(1); });
  // A definite admission refusal can release a debit only after a single broadcast attempt.
  const provider = makeProvider({ singleAttemptInvoke: true });
  // Kamui: with CHAIN_ID set the api starts without the RPC and checks the chain in the background.
  const { chain, chainId, confirmed } = await resolveChain(provider);
  exitOnWrongChain(confirmed);
  const classes = servedClassesOrExit(chain);
  if (chain === 'SN_MAIN') exitOnMainnetClassRefusal(chain, classes);
  const upgradeClasses = upgradeTargetsOrExit(chain, classes);
  const governanceFlag = process.env.REQUIRE_OFFLINE_REGISTRY_ADMIN;
  if (governanceFlag && !['true', 'false'].includes(governanceFlag)) throw new Error('REGISTRY_GOVERNANCE_CONFIG_INVALID');
  if (governanceFlag === 'true') {
    try {
      await assertRegistryAdminOffHost({
        provider, chainId, registryAddress: env(`${chain}_REGISTRY_ADDRESS`), relayerAddress: env('RELAYER_ADDRESS'),
        configuredPin: process.env[`${chain}_PINNED_REGISTRY_ADDRESS`],
      });
    } catch (error) {
      log('error', 'registry_governance_refused', { code: governanceRefusalCode(error), chain });
      process.exit(1);
    }
  }
  // Kamui: signing keys come from the secret source (secrets.ts), not straight from the environment.
  // RELAYER_SIGNER=gcp-kms signs in a Cloud KMS HSM instead and reads no relayer key (kms/relayer-signer.ts).
  let relayerMode: ReturnType<typeof parseRelayerSigner>;
  try { relayerMode = parseRelayerSigner(process.env.RELAYER_SIGNER); }
  catch { log('error', 'relayer_signer_config_invalid'); process.exit(1); }
  const secrets = secretSource();
  const relayerSigner = relayerMode === 'gcp-kms'
    ? await gcpKmsRelayerSigner({ env: process.env, provider, chainId }).catch((e) => { log('error', relayerStartupEvent(e)); process.exit(1); })
    : await secrets.get('RELAYER_PRIVATE_KEY');
  if (relayerMode === 'gcp-kms') log('info', 'relayer_signer_ready', { signer: 'gcp-kms' });
  // Kamui: in process. Replace with a shared implementation when the api is replicated.
  const limiter = new MemoryLimiter();

  const ctx: RecoverContext = {
    provider,
    // A definitive proof rejection only settles the intent when no other endpoint got the send.
    proofBroadcast: makeProvider({ singleAttempt: true }),
    assertPaidAvailable: () => assertRestoreReady(process.env),
    chain,
    relayer: new Account({ provider, address: env('RELAYER_ADDRESS'), signer: relayerSigner, ...(relayerMode === 'gcp-kms' ? { cairoVersion: '1' as const } : {}) }),
    classHash: classes.current,
    knownClassHashes: classes.known,
    audiences: audiences(),
    registryAddress: registryToAsk(chain, classes),
    deploysPerHour: number('DEPLOYS_PER_HOUR', 30),
    pepper: pepperSettings(chain, process.env.PEPPER_SERVICE_URL),
    jwks: new JwksCache(),
    limiter,
  };
  const rotatorUrl = process.env.ROTATOR_URL ?? 'http://localhost:3001';
  const storage = await openBackendStorage(process.env, recoveryBinding(chainId, classes), () => {
    log('error', 'postgres_writer_lease_lost');
    process.exit(1);
  }).catch((e) => {
    // Only fixed codes: driver errors can carry the URL. TLS refusals carry a TLS code, no secrets.
    const message = e instanceof Error ? e.message : '';
    const code = e && typeof e === 'object' && 'code' in e && typeof e.code === 'string' && /^[A-Z_]{3,60}$/.test(e.code) ? e.code : undefined;
    log('error', 'storage_startup_failed', { error: /^(POSTGRES_[A-Z_]+|DATABASE_[A-Z_]+|SPONSOR_APPS_INVALID|SQLITE_JOURNAL_MODE_BUSY|SQLITE_JOURNAL_MODE_UNCHANGED)$/.test(message) ? message : code });
    process.exit(1);
  });
  const { store, recoveryJobs } = storage;
  ctx.funding = storage.funding;

  /** The rotator's own answer, or why it could not be asked. */
  async function rotatorHealth(): Promise<unknown> {
    if (!rotatorUrl) return { ok: false, reason: 'manual registry administration; rotator not configured' };
    try {
      const res = await fetchWithTimeout(`${rotatorUrl}/health`, {}, 3_000);
      return await res.json();
    } catch (e) {
      return { ok: false, reason: (e as Error).message };
    }
  }

  // Only orphaned metadata is reconciled. No JWT, pepper or proof is resumed from disk.
  // Deciding that a journaled transaction was dropped reads the nonce and the receipt from one
  // endpoint: the fallback provider could answer them from nodes at different heights.
  const dropCheck = makeProvider({ singleAttempt: true });
  // RELAYER_NONCE_FILLER=true: one do-nothing transaction may use the nonce of a dropped one. Off by default.
  const fillNonce = nonceFillerFrom(process.env, () => ({ relayer: ctx.relayer, provider, check: dropCheck, chainId, funding: storage.funding, assertPaidAvailable: ctx.assertPaidAvailable }));
  void recoveryJobs.reconcile(provider, undefined, dropCheck, fillNonce).catch(() => log('error', 'recovery_reconciliation_failed'));
  setInterval(() => { void recoveryJobs.reconcile(provider, undefined, dropCheck, fillNonce).catch(() => log('error', 'recovery_reconciliation_failed')); }, 15_000).unref();

  const fundingPolicy = storage.fundingPolicy
    ?? (process.env.FUNDING_POLICY_FILE ? loadFundingPolicy(process.env.FUNDING_POLICY_FILE) : defaultDevFundingPolicy(chain, process.env.SPONSORED_PER_HOUR));
  // Keep ctx.funding restricted to durable PostgreSQL funding so SQLite mode never unlocks
  // durable-only routes or debits deploys/recoveries against the in-memory dev sponsor policy.
  const sponsorFunding = storage.funding ?? new MemoryFunding(fundingPolicy, { requireCredentials: Boolean(process.env.FUNDING_POLICY_FILE) });
  const presets = loadPresetsFor(fundingPolicy, chain);
  const app = buildApp({
    recoveryJobs,
    admissionGuard: () => assertRestoreReady(process.env),
    chain,
    ctx,
    // /wallet/sponsor: the session grant ceilings and fee margins (WALLET_SESSION_*, WALLET_FEE_MARGIN_*) are read once here; a bad value stops startup.
    sponsor: { ...ctx, funding: sponsorFunding, paymaster: paymasterFromEnvironment(chainId), presets, chainId, sessionCeilings: sessionCeilings(process.env), feeMargins: walletFeeMargins(process.env), sweepTokens: sweepTokens(chain, process.env), nftCollections: nftCollections(chain, process.env), upgradeTargets: upgradeClasses },
    appSignup: storage.appSignup,
    registry: { provider, classHash: ctx.classHash, knownClassHashes: ctx.knownClassHashes, chainId, store },
    limiter,
    limits: parseLimits(process.env.RATE_LIMITS),
    // TRUST_PROXY=true is the pepper service's spelling of one trusted proxy.
    trustedProxyHops: process.env.TRUSTED_PROXY_HOPS ? number('TRUSTED_PROXY_HOPS', 0) : process.env.TRUST_PROXY === 'true' ? 1 : 0,
    metricsToken: process.env.METRICS_TOKEN || undefined,
    health: { rotator: rotatorHealth },
  });

  // Expired registry entries are also dropped whenever their account is read or written.
  await Promise.resolve(store.dropExpired(Math.floor(Date.now() / 1000))).catch(() => { log('error', 'registry_prune_failed'); process.exit(1); });
  setInterval(() => { void Promise.resolve(store.dropExpired(Math.floor(Date.now() / 1000))).catch(() => log('error', 'registry_prune_failed')); }, 3_600_000).unref();

  const server = Bun.serve({
    port: number('PORT', 3000),
    hostname: process.env.HOST ?? '127.0.0.1',
    // A relayed proof is up to 480,000 bytes, 640 KB as base64.
    maxRequestBodySize: 1_000_000,
    // Recovery proofs run as jobs; this timeout no longer bounds their lifetime.
    idleTimeout: 255,
    fetch: (req, srv) => app.handle(req, srv.requestIP(req)?.address),
  });
  // Kamui: metrics are served on their own port, which is not the public one. Do not publish it;
  // let the scraper reach it inside the network. METRICS_PORT=0 turns the listener off.
  const metricsPort = number('METRICS_PORT', 9464);
  if (metricsPort > 0) {
    Bun.serve({
      port: metricsPort,
      hostname: process.env.METRICS_HOST ?? '0.0.0.0',
      fetch: (req) => (new URL(req.url).pathname === '/metrics' && req.method === 'GET' ? metricsResponse() : new Response('not found\n', { status: 404 })),
    });
  }
  log('info', 'api_started', { port: server.port ?? 0, metrics_port: metricsPort, storage: storage.backend, journal_mode: store.journalMode, chain, confirmation_service: Boolean(ctx.pepper.serviceUrl) });

  // Stopping releases the writer lease only as the process exits. In-flight jobs remain
  // interrupted/reconcilable metadata; no saved proof or automatic rebroadcast.
  let stopping = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    server.stop(true);
    void storage.close().finally(() => process.exit(0));
  });
}

void main().catch(() => { log('error', 'api_startup_failed'); process.exit(1); });
