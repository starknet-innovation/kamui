// Kamui: the rotator on SN_MAIN, as a KEY_WRITER_ROLE-only signer on the Foundation's JwkRegistry.
// The same key-writer mode runs on SN_SEPOLIA against the hosted Sepolia registry when
// ROTATOR_KMS_KEY_VERSION is set there (`keyWriterPins`), with its own Sepolia KMS key and pins;
// without it, Sepolia keeps the original OWNER_PRIVATE_KEY mode. The ROTATOR_MAINNET_* error codes
// are this mode's on either chain.
//
// What it may do there, and nothing else: `set_key(Google, kid, modulus)` on the pinned registry,
// for a kid Google publishes and the registry's storage lacks. Never `remove_key`, never a role or
// upgrade function, never a replacement (the registry refuses one too: KEY_EXISTS). With
// ROTATOR_APPLE_KEYS=on, also `set_key(Apple, kid, modulus)`, with ROTATOR_FACEBOOK_KEYS=on, also
// `set_key(Facebook, kid, modulus)`, with ROTATOR_TWITCH_KEYS=on, also
// `set_key(Twitch, kid, modulus)`, and with ROTATOR_DISCORD_KEYS=on, also
// `set_key_4096(Discord, kid, modulus)`, by the same rules. A kid whose
// stored material differs from the issuer's, and a kid it no longer publishes, are logged and left
// to the watcher and the REVOKER_ROLE holder.
//
// Signing reuses the relayer's Cloud KMS code (src/kms/): `gcpSecp256k1Kms` (REST client, CRC32C
// checks, HSM / ENABLED / not-imported key) and `GcpKmsEthSigner` (V3 invoke hash -> KMS ->
// low-s, verified against the pinned public key -> [r.low, r.high, s.low, s.high]). That 4-felt
// signature over the transaction hash is exactly what KmsK1Admin (contracts/src/kms_admin.cairo)
// and an OZ EthAccount verify, and both expose `get_public_key() -> (u256, u256)`, so
// `assertRelayerAccountKey` checks the account's on-chain key against KMS as it does for the relayer.
// `KeyWriterSigner` wraps it: the call guard and the fee cap are checked again on every hash it
// is asked to sign, fee estimates included.
//
// Env (all required on SN_MAIN except the last five; nothing is read from deployments.env):
//   CHAIN_ID                     SN_MAIN, explicitly (env.ts checks the node agrees before signing)
//   RPC_URL                      the mainnet node (env.ts; RPC_FALLBACK_URL optional)
//   ROTATOR_KMS_KEY_VERSION      full Cloud KMS key *version* name (EC_SIGN_SECP256K1_SHA256, HSM)
//   ROTATOR_ACCOUNT_ADDRESS      the key-writer account (KmsK1Admin or OZ EthAccount) for that key
//   ROTATOR_REGISTRY_ADDRESS     must equal the pinned mainnet registry (MAINNET_REGISTRY_PIN)
//   ROTATOR_REGISTRY_CLASS_HASH  the class the registry runs now, one of the reviewed classes (planner
//                                JWK_REGISTRY_CLASSES_NOW). Around a planned upgrade, both of them,
//                                comma separated without spaces: the registry may then run either
//   ROTATOR_REGISTRY_BLOCK       block the registry was deployed at (event scan start)
//   ROTATOR_MAX_FEE_FRI          per-transaction ceiling, default 3 STRK, at most 5 STRK
//   ROTATOR_APPLE_KEYS           `on` also writes Apple's keys. Every reviewed registry class takes them
//   ROTATOR_DISCORD_KEYS         `on` also writes Discord's keys. Only once the registry runs a class
//                                with `set_key_4096`; before that, every Discord sync fails
//   ROTATOR_FACEBOOK_KEYS        `on` also writes Facebook's keys. Only once the registry runs a class
//                                that knows the issuer; before that, every Facebook sync fails
//   ROTATOR_TWITCH_KEYS          the same for Twitch
// OWNER_PRIVATE_KEY must be unset on SN_MAIN: a raw key is refused.
import type { Call, InvocationsSignerDetails, RpcProvider, Signature, SignerInterface } from 'starknet';
import { CallData } from 'starknet';
import { DISCORD_ISS, LIMBS_4096 } from '@kamui/shared/discord';
import { FACEBOOK_ISS } from '@kamui/shared/facebook';
import { TWITCH_ISS } from '@kamui/shared/twitch';
import { ISSUERS } from '../../jwk/verification';
import { GCP_KEY_VERSION, gcpSecp256k1Kms, type Secp256k1Kms } from '../../kms/gcp-kms';
import { GcpKmsEthSigner } from '../../kms/gcp-kms-signer';
import { assertRelayerAccountKey } from '../../kms/relayer-signer';
import { log } from '../../log';
import {
  DEFAULT_ADMIN_ROLE, JWK_REGISTRY_CLASSES_NOW, JWK_REGISTRY_DEPLOYED_CLASS, KEY_WRITER_ROLE, REGISTRY_SALT, REVOKER_ROLE, SN_MAIN_CHAIN_ID, SN_SEPOLIA_CHAIN_ID, STRK_TOKEN,
  maxFeeFri, udcDeploy, type Bounds,
} from '../../scripts/mainnet-registry-plan';

export const GOOGLE = ISSUERS[0];
export const APPLE = ISSUERS.find((i) => i.iss === 'https://appleid.apple.com')!;
export const DISCORD = ISSUERS.find((i) => i.iss === DISCORD_ISS)!;
export const FACEBOOK = ISSUERS.find((i) => i.iss === FACEBOOK_ISS)!;
export const TWITCH = ISSUERS.find((i) => i.iss === TWITCH_ISS)!;
const STRK = 10n ** 18n;
export const DEFAULT_MAX_FEE_FRI = 3n * STRK;
/** The operator tooling's hard ceiling (infra/registry-admin/networks.ts MAINNET_PINS.maxFeeFri). */
export const MAX_FEE_CEILING_FRI = 5n * STRK;

/**
 * The mainnet KmsK1Admin that deploys and first owns the registry: the planner's
 * udcDeploy(KMS_K1_ADMIN_CLASS, ADMIN_SALT, key) for the mainnet registry-admin key, as
 * networks.ts MAINNET_PINS.account. Public, on chain. Only an input to the registry address.
 */
export const MAINNET_REGISTRY_ADMIN = '0x47a69bea97ed0561d974cf2ce78ef38aac07394b070a7ee96cad7596185030f';
/** The Foundation registry: derived like the planner does, from the class it was deployed with. An upgrade does not move it. */
export const MAINNET_REGISTRY_PIN = udcDeploy(JWK_REGISTRY_DEPLOYED_CLASS, REGISTRY_SALT, [MAINNET_REGISTRY_ADMIN]).address;

export type KeyWriterChain = 'SN_MAIN' | 'SN_SEPOLIA';
/** `registryClasses`: the reviewed classes the configuration may name as the registry's class now. */
export type MainnetPins = { registry: string; registryClasses: readonly string[]; chain?: KeyWriterChain };
export const MAINNET_PINS: MainnetPins = { registry: MAINNET_REGISTRY_PIN, registryClasses: JWK_REGISTRY_CLASSES_NOW, chain: 'SN_MAIN' };

/**
 * The hosted Sepolia registry (infra/registry-admin/networks.ts SEPOLIA_REHEARSAL_PINS.registry,
 * deployed 11 December 2026 at block 19487744) and the reviewed classes, the same as mainnet's: both
 * networks build one JwkRegistry class. Public, on Sepolia.
 */
export const SEPOLIA_REGISTRY_PIN = '0x7cb870e570a286ecea871866723ad148693273c1227cacff1cc213415e2e8a2';
export const SEPOLIA_KEY_WRITER_PINS: MainnetPins = { registry: SEPOLIA_REGISTRY_PIN, registryClasses: JWK_REGISTRY_CLASSES_NOW, chain: 'SN_SEPOLIA' };

/**
 * Which key-writer pins apply, if any: always on SN_MAIN; on SN_SEPOLIA only when
 * ROTATOR_KMS_KEY_VERSION is set (otherwise Sepolia keeps the OWNER_PRIVATE_KEY mode); never elsewhere.
 */
export function keyWriterPins(chain: string, env: Record<string, string | undefined>): MainnetPins | undefined {
  if (chain === 'SN_MAIN') return MAINNET_PINS;
  if (chain === 'SN_SEPOLIA' && env.ROTATOR_KMS_KEY_VERSION) return SEPOLIA_KEY_WRITER_PINS;
  return undefined;
}

const CHAIN_IDS: Record<KeyWriterChain, string> = { SN_MAIN: SN_MAIN_CHAIN_ID, SN_SEPOLIA: SN_SEPOLIA_CHAIN_ID };

/** The issuers whose keys may be written next to Google's. None, unless its setting is `on`. */
export type ExtraIssuers = {
  /** ROTATOR_APPLE_KEYS=on */
  appleKeys?: boolean;
  /** ROTATOR_DISCORD_KEYS=on */
  discordKeys?: boolean;
  /** ROTATOR_FACEBOOK_KEYS=on */
  facebookKeys?: boolean;
  /** ROTATOR_TWITCH_KEYS=on */
  twitchKeys?: boolean;
};

export type MainnetRotatorConfig = {
  chain: KeyWriterChain;
  keyVersion: string;
  account: string;
  registry: string;
  /** The configured classes; the registry must run one of them. */
  registryClasses: string[];
  fromBlock: number;
  maxFeeFri: bigint;
} & Required<ExtraIssuers>;

const FIELD = (1n << 251n) + 17n * (1n << 192n) + 1n;
const ADDRESS_BOUND = 1n << 251n;
const HEX = /^0x[0-9a-fA-F]{1,64}$/;
const same = (a: string, b: string) => BigInt(a) === BigInt(b);
const hex = (n: bigint) => '0x' + n.toString(16);

/** Reads and checks the key-writer configuration for `pins.chain` (SN_MAIN by default). No defaults except the fee cap; no fallbacks. */
export function parseMainnetEnv(env: Record<string, string | undefined>, pins: MainnetPins = MAINNET_PINS): MainnetRotatorConfig {
  if (env.OWNER_PRIVATE_KEY) throw new Error('ROTATOR_MAINNET_PRIVATE_KEY_FORBIDDEN');
  const required = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`ROTATOR_MAINNET_CONFIG_MISSING: ${name}`);
    return value;
  };
  const felt = (name: string, bound: bigint, value = required(name)) => {
    if (!HEX.test(value) || BigInt(value) === 0n || BigInt(value) >= bound) throw new Error(`ROTATOR_MAINNET_CONFIG_INVALID: ${name}`);
    return hex(BigInt(value));
  };

  // The chain is named, not inferred from whatever node RPC_URL points at.
  const chain = pins.chain ?? 'SN_MAIN';
  if (required('CHAIN_ID') !== chain) throw new Error('ROTATOR_MAINNET_CONFIG_INVALID: CHAIN_ID');
  const keyVersion = required('ROTATOR_KMS_KEY_VERSION');
  if (!GCP_KEY_VERSION.test(keyVersion)) throw new Error('ROTATOR_MAINNET_CONFIG_INVALID: ROTATOR_KMS_KEY_VERSION');
  const account = felt('ROTATOR_ACCOUNT_ADDRESS', ADDRESS_BOUND);
  const registry = felt('ROTATOR_REGISTRY_ADDRESS', ADDRESS_BOUND);
  const registryClasses = required('ROTATOR_REGISTRY_CLASS_HASH').split(',').map((value) => felt('ROTATOR_REGISTRY_CLASS_HASH', FIELD, value));
  const block = required('ROTATOR_REGISTRY_BLOCK');
  if (!/^(0|[1-9][0-9]{0,11})$/.test(block)) throw new Error('ROTATOR_MAINNET_CONFIG_INVALID: ROTATOR_REGISTRY_BLOCK');

  if (!same(registry, pins.registry)) throw new Error('ROTATOR_REGISTRY_NOT_PINNED');
  if (!registryClasses.every((value) => pins.registryClasses.some((pin) => same(value, pin)))) throw new Error('ROTATOR_REGISTRY_CLASS_NOT_PINNED');
  // deployments.env or the deployment may also name this chain's registry; it must be the same one.
  const named = env[`${chain}_REGISTRY_ADDRESS`];
  if (named && (!HEX.test(named) || !same(named, registry))) throw new Error('ROTATOR_REGISTRY_CONFLICT');
  if (same(account, registry)) throw new Error('ROTATOR_MAINNET_CONFIG_INVALID: ROTATOR_ACCOUNT_ADDRESS');

  let maxFee = DEFAULT_MAX_FEE_FRI;
  if (env.ROTATOR_MAX_FEE_FRI) {
    if (!/^[1-9][0-9]{0,30}$/.test(env.ROTATOR_MAX_FEE_FRI)) throw new Error('ROTATOR_MAINNET_CONFIG_INVALID: ROTATOR_MAX_FEE_FRI');
    maxFee = BigInt(env.ROTATOR_MAX_FEE_FRI);
  }
  if (maxFee > MAX_FEE_CEILING_FRI) throw new Error('ROTATOR_MAINNET_CONFIG_INVALID: ROTATOR_MAX_FEE_FRI');

  // Anything but `on` or nothing is a mistake: it must not read as off.
  const on = (name: string) => {
    if (env[name] && env[name] !== 'on') throw new Error(`ROTATOR_MAINNET_CONFIG_INVALID: ${name}`);
    return env[name] === 'on';
  };
  const appleKeys = on('ROTATOR_APPLE_KEYS');
  const discordKeys = on('ROTATOR_DISCORD_KEYS');
  const facebookKeys = on('ROTATOR_FACEBOOK_KEYS');
  const twitchKeys = on('ROTATOR_TWITCH_KEYS');

  return { chain, keyVersion, account, registry, registryClasses, fromBlock: Number(block), maxFeeFri: maxFee, appleKeys, discordKeys, facebookKeys, twitchKeys };
}

type RegistryReader = Pick<RpcProvider, 'getClassHashAt' | 'callContract'>;

/**
 * The registry runs a configured class, and the account holds KEY_WRITER_ROLE and neither
 * DEFAULT_ADMIN_ROLE nor REVOKER_ROLE. Checked at startup and again before every transaction.
 */
export async function assertRegistryState(provider: RegistryReader, config: Pick<MainnetRotatorConfig, 'registry' | 'registryClasses' | 'account'>): Promise<void> {
  let classHash: string;
  try { classHash = await provider.getClassHashAt(config.registry, 'latest'); }
  catch { throw new Error('ROTATOR_REGISTRY_UNAVAILABLE'); }
  if (typeof classHash !== 'string' || !HEX.test(classHash) || !config.registryClasses.some((allowed) => same(classHash, allowed))) throw new Error('ROTATOR_REGISTRY_CLASS_MISMATCH');

  const hasRole = async (role: string) => {
    let result: string[];
    try { result = await provider.callContract({ contractAddress: config.registry, entrypoint: 'has_role', calldata: [role, config.account] }, 'latest'); }
    catch { throw new Error('ROTATOR_REGISTRY_UNAVAILABLE'); }
    if (!Array.isArray(result) || result.length !== 1 || typeof result[0] !== 'string' || !HEX.test(result[0]) || BigInt(result[0]) > 1n)
      throw new Error('ROTATOR_ROLE_MALFORMED');
    return BigInt(result[0]) === 1n;
  };
  if (!(await hasRole(KEY_WRITER_ROLE))) throw new Error('ROTATOR_NOT_KEY_WRITER');
  if ((await hasRole(DEFAULT_ADMIN_ROLE)) || (await hasRole(REVOKER_ROLE))) throw new Error('ROTATOR_ACCOUNT_OVERPRIVILEGED');
}

function forbidden(): never { throw new Error('ROTATOR_CALL_FORBIDDEN'); }

/**
 * The last check before anything is signed or sent: every call is `set_key` on the pinned
 * registry with the Google variant, a printable-ASCII kid ByteArray and 24 u96 limbs of an odd
 * 2048-bit modulus, and nothing more. With `appleKeys`, `facebookKeys` or `twitchKeys`, that issuer's variant too.
 * With `discordKeys`, also `set_key_4096` with the Discord variant, such a kid and 43 limbs of an odd 4096-bit modulus. Anything else throws
 * ROTATOR_CALL_FORBIDDEN.
 */
export function assertKeyWriterCalls(calls: Call[], registry: string, extra: ExtraIssuers = {}): void {
  if (!Array.isArray(calls) || calls.length === 0) forbidden();
  for (const call of calls) assertKeyWriterCall(call, registry, extra);
}

/** One call of assertKeyWriterCalls: a key write on `registry`, then its calldata read to the end. */
function assertKeyWriterCall(call: Call, registry: string, extra: ExtraIssuers): void {
  if (!call || typeof call.contractAddress !== 'string' || !HEX.test(call.contractAddress) || !same(call.contractAddress, registry)) forbidden();
  const discord = !!extra.discordKeys && call.entrypoint === 'set_key_4096';
  if (!discord && call.entrypoint !== 'set_key') forbidden();
  let data: bigint[];
  try { data = CallData.toCalldata(call.calldata ?? []).map(BigInt); } catch { forbidden(); }
  let i = 0;
  const next = () => (i < data.length ? data[i++]! : forbidden());
  const with2048: number[] = [GOOGLE.variant, ...(extra.appleKeys ? [APPLE.variant] : []), ...(extra.facebookKeys ? [FACEBOOK.variant] : []), ...(extra.twitchKeys ? [TWITCH.variant] : [])];
  const variants = discord ? [DISCORD.variant] : with2048;
  const variant = next();
  if (!variants.some((allowed) => variant === BigInt(allowed))) forbidden();
  assertKidByteArray(next);
  // `set_key_4096` takes the limbs as a span, so their number comes first.
  if (discord && next() !== BigInt(LIMBS_4096)) forbidden();
  if (discord) assertModulusLimbs(next, LIMBS_4096, 4096n);
  else assertModulusLimbs(next, 24, 2048n);
  if (i !== data.length) forbidden();
}

/** kid: ByteArray [full words, ...words, pending word, pending length], printable ASCII, no spaces. */
function assertKidByteArray(next: () => bigint): void {
  const words = next();
  if (words > 16n) forbidden();
  const bytes: number[] = [];
  const push = (word: bigint, size: number) => {
    if (word >> BigInt(8 * size) !== 0n) forbidden();
    for (let b = size - 1; b >= 0; b--) bytes.push(Number((word >> BigInt(8 * b)) & 0xffn));
  };
  for (let w = 0n; w < words; w++) push(next(), 31);
  const pending = next(), size = next();
  if (size >= 31n) forbidden();
  push(pending, Number(size));
  if (bytes.length === 0 || bytes.some((byte) => byte < 0x21 || byte > 0x7e)) forbidden();
}

/** `limbs` u96 limbs, low to high, of an odd modulus of exactly `bits` bits. */
function assertModulusLimbs(next: () => bigint, limbs: number, bits: bigint): void {
  let n = 0n;
  for (let limb = 0; limb < limbs; limb++) {
    const value = next();
    if (value < 0n || value >> 96n !== 0n) forbidden();
    n |= value << (96n * BigInt(limb));
  }
  if (n >> (bits - 1n) !== 1n || (n & 1n) !== 1n) forbidden();
}

type BoundsLike = Record<'l1_gas' | 'l2_gas' | 'l1_data_gas', { max_amount: unknown; max_price_per_unit: unknown }>;

/** Bounds as bigints, or ROTATOR_FEE_INVALID for anything missing or not an integer. */
export function boundsOf(raw: unknown): Bounds {
  const out = {} as Bounds;
  const r = raw as Partial<BoundsLike> | undefined;
  for (const name of ['l1_gas', 'l2_gas', 'l1_data_gas'] as const) {
    const bound = r?.[name];
    try {
      const amount = BigInt(bound!.max_amount as bigint), price = BigInt(bound!.max_price_per_unit as bigint);
      if (amount < 0n || price < 0n) throw new Error();
      out[name] = { max_amount: amount, max_price_per_unit: price };
    } catch { throw new Error('ROTATOR_FEE_INVALID'); }
  }
  return out;
}

/** The most `bounds` and `tip` can cost (planner `maxFeeFri`); throws ROTATOR_FEE_ABOVE_CAP above `cap`. */
export function assertFeeWithinCap(bounds: unknown, tip: unknown, cap: bigint): bigint {
  let t: bigint;
  try { t = BigInt((tip ?? 0) as bigint); } catch { throw new Error('ROTATOR_FEE_INVALID'); }
  if (t < 0n) throw new Error('ROTATOR_FEE_INVALID');
  const most = maxFeeFri(boundsOf(bounds), t);
  if (most > cap) throw new Error('ROTATOR_FEE_ABOVE_CAP');
  return most;
}

/**
 * The KMS signer behind the call guard and the fee cap. Invokes only: no typed messages, no
 * declare, no account deployment.
 */
export class KeyWriterSigner implements SignerInterface {
  constructor(private readonly inner: SignerInterface, private readonly registry: string, private readonly cap: bigint, private readonly extra: ExtraIssuers = {}) {}

  getPubKey(): Promise<string> { return this.inner.getPubKey(); }

  async signTransaction(calls: Call[], details: InvocationsSignerDetails): Promise<Signature> {
    assertKeyWriterCalls(calls, this.registry, this.extra);
    assertFeeWithinCap(details.resourceBounds, details.tip, this.cap);
    return this.inner.signTransaction(calls, details);
  }

  async signMessage(): Promise<Signature> { throw new Error('ROTATOR_SIGNING_FORBIDDEN'); }
  async signDeployAccountTransaction(): Promise<Signature> { throw new Error('ROTATOR_SIGNING_FORBIDDEN'); }
  async signDeclareTransaction(): Promise<Signature> { throw new Error('ROTATOR_SIGNING_FORBIDDEN'); }
}

/** What the submitter needs from a starknet.js Account. */
export type KeyWriterAccount = {
  estimateInvokeFee(calls: Call[], details: { skipValidate?: boolean; tip?: bigint }): Promise<{ resourceBounds: unknown; unit?: string }>;
  execute(calls: Call[], details: { resourceBounds: Bounds; tip: bigint }): Promise<{ transaction_hash: string }>;
};

/**
 * `registryOwner.execute` on mainnet: guard, registry state again, fee estimate (with
 * `__validate__`, so the KMS signature's cost is in it), refusal above the cap, then the
 * transaction with exactly those resource bounds and no tip, so it cannot cost more than the cap.
 */
export function keyWriterSubmitter(deps: { account: KeyWriterAccount; provider: RegistryReader; config: MainnetRotatorConfig }) {
  const { account, provider, config } = deps;
  return {
    async execute(calls: Call[]): Promise<{ transaction_hash: string }> {
      assertKeyWriterCalls(calls, config.registry, config);
      await assertRegistryState(provider, config);
      const estimate = await account.estimateInvokeFee(calls, { skipValidate: false, tip: 0n });
      if (estimate.unit !== undefined && estimate.unit !== 'FRI') throw new Error('ROTATOR_FEE_INVALID');
      const resourceBounds = boundsOf(estimate.resourceBounds);
      try { assertFeeWithinCap(resourceBounds, 0n, config.maxFeeFri); }
      catch (e) {
        log('error', 'rotator_fee_above_cap', { max_fee_fri: maxFeeFri(resourceBounds).toString(), cap_fri: config.maxFeeFri.toString() });
        throw e;
      }
      return account.execute(calls, { resourceBounds, tip: 0n });
    },
  };
}

/**
 * Key-writer startup (SN_MAIN, or SN_SEPOLIA with the Sepolia pins): configuration, then the KMS key (HSM, enabled, generated in KMS), the
 * account's on-chain key, the registry's class and the account's roles. Fails closed; reads no
 * private key. Returns the guarded signer for `new Account(...)`.
 */
export async function mainnetStartup(deps: {
  env: Record<string, string | undefined>;
  provider: RegistryReader;
  kms?: (keyVersion: string) => Secp256k1Kms;
  pins?: MainnetPins;
  retryMs?: number;
}): Promise<{ config: MainnetRotatorConfig; signer: KeyWriterSigner }> {
  const config = parseMainnetEnv(deps.env, deps.pins);
  const kms = (deps.kms ?? ((name: string) => gcpSecp256k1Kms(name)))(config.keyVersion);
  const { publicKey } = await kms.describe();
  const inner = new GcpKmsEthSigner(kms, { publicKey, accountAddress: config.account, chainId: CHAIN_IDS[config.chain] });
  await assertRelayerAccountKey(deps.provider, config.account, publicKey, 3, deps.retryMs ?? 2_000);
  await assertRegistryState(deps.provider, config);
  return { config, signer: new KeyWriterSigner(inner, config.registry, config.maxFeeFri, config) };
}

/**
 * Logs the key-writer account's STRK balance, in fri, as `rotator_balance {chain, account, balance_fri}`
 * (info), for a log-based low-balance alert. A balance that cannot be read logs
 * `rotator_balance_unavailable` (warn) and never fails the sync: the fee estimate does that.
 */
export async function logKeyWriterBalance(provider: Pick<RpcProvider, 'callContract'>, config: Pick<MainnetRotatorConfig, 'chain' | 'account'>): Promise<void> {
  try {
    const result = await provider.callContract({ contractAddress: STRK_TOKEN, entrypoint: 'balance_of', calldata: [config.account] }, 'latest');
    if (!Array.isArray(result) || result.length !== 2 || !result.every((v) => typeof v === 'string' && HEX.test(v))) throw new Error();
    const [low, high] = result.map(BigInt) as [bigint, bigint];
    if (low >> 128n !== 0n || high >> 128n !== 0n) throw new Error();
    log('info', 'rotator_balance', { chain: config.chain, account: config.account, balance_fri: ((high << 128n) | low).toString() });
  } catch {
    log('warn', 'rotator_balance_unavailable', { chain: config.chain, account: config.account });
  }
}
