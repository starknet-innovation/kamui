// Kamui: the rotator on SN_MAIN as a KEY_WRITER_ROLE-only signer (mainnet.ts). Fakes only: no
// network, no KMS, no key. The public key below is the secp256k1 generator, a public point.
import { describe, expect, test } from 'bun:test';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { CallData, byteArray, type Call } from 'starknet';
import { DISCORD_CERTS, DISCORD_ISS, limbs4096 } from '@kamui/shared/discord';
import { JWKS_STRICT_MAX_BYTES, fetchJwksStrict } from '../../jwk/verification';
import { KEY_SET_SELECTOR, modulusHash, modulusLimbs } from '../../jwk/modulus';
import { ozEthPublicKeyCalldata } from '../../kms/gcp-kms-signer';
import type { Secp256k1Kms } from '../../kms/gcp-kms';
import { setLogSink } from '../../log';
import { DEFAULT_ADMIN_ROLE, JWK_REGISTRY_CLASSES_NOW, JWK_REGISTRY_DEPLOYED_CLASS, JWK_REGISTRY_DISCORD_CLASS, KEY_WRITER_ROLE, NEXT_JWK_REGISTRY_CLASS, REVOKER_ROLE } from '../../scripts/mainnet-registry-plan';
import { TEST_JWK } from '../../test-fixtures';
import { keyWriterIssuers, syncOnce, type Ctx } from './jwk-rotator';
import {
  DEFAULT_MAX_FEE_FRI, KeyWriterSigner, MAINNET_PINS, MAINNET_REGISTRY_ADMIN, MAINNET_REGISTRY_PIN,
  SEPOLIA_KEY_WRITER_PINS, SEPOLIA_REGISTRY_PIN,
  assertKeyWriterCalls, keyWriterPins, keyWriterSubmitter, logKeyWriterBalance, mainnetStartup, parseMainnetEnv, type MainnetRotatorConfig,
} from './mainnet';
import { SN_MAIN_CHAIN_ID, SN_SEPOLIA_CHAIN_ID } from '../../scripts/mainnet-registry-plan';

const GOOGLE = 'https://accounts.google.com';
const APPLE = 'https://appleid.apple.com';
const CERTS = 'https://www.googleapis.com/oauth2/v3/certs';
const ACCOUNT = '0x123456789abcdef';
const KEY_VERSION = 'projects/kamui-test/locations/global/keyRings/ring/cryptoKeys/key/cryptoKeyVersions/1';
const PUBLIC_KEY = '0x' + secp256k1.Point.BASE.toHex(false);
const STRK = 10n ** 18n;

const ENV = {
  CHAIN_ID: 'SN_MAIN',
  ROTATOR_KMS_KEY_VERSION: KEY_VERSION,
  ROTATOR_ACCOUNT_ADDRESS: ACCOUNT,
  ROTATOR_REGISTRY_ADDRESS: MAINNET_REGISTRY_PIN,
  ROTATOR_REGISTRY_CLASS_HASH: JWK_REGISTRY_DEPLOYED_CLASS,
  ROTATOR_REGISTRY_BLOCK: '1000',
};
const BOTH_CLASSES = `${JWK_REGISTRY_DEPLOYED_CLASS},${NEXT_JWK_REGISTRY_CLASS}`;
const CONFIG: MainnetRotatorConfig = parseMainnetEnv(ENV);

const jwk = (kid: string, n = TEST_JWK.n, extra: Record<string, string> = {}) => ({ kid, kty: 'RSA', alg: 'RS256', use: 'sig', e: 'AQAB', n, ...extra });
const withBytes = (edit: (b: Buffer) => void) => { const b = Buffer.from(TEST_JWK.n, 'base64url'); edit(b); return b.toString('base64url'); };
/** Another valid odd 2048-bit modulus. */
const OTHER_N = withBytes((b) => { b[200] ^= 0x55; });
const EVEN_N = withBytes((b) => { b[255] &= 0xfe; });
const SHORT_TOP_N = withBytes((b) => { b[0] &= 0x7f; });
const LIMBS = modulusLimbs(TEST_JWK.n);
const OTHER_LIMBS = modulusLimbs(OTHER_N);

const setKeyCall = (kid: string, limbs = LIMBS, variant = 0, registry = MAINNET_REGISTRY_PIN): Call => ({
  contractAddress: registry, entrypoint: 'set_key', calldata: CallData.compile([variant, byteArray.byteArrayFromString(kid), ...limbs]),
});

// An odd 4096-bit number stands in for a Discord modulus: nothing here verifies a signature.
const DISCORD_N = (1n << 4095n) | (BigInt('0x' + Buffer.from(TEST_JWK.n, 'base64url').toString('hex')) << 1000n) | 1n;
const n4096 = (n: bigint) => Buffer.from(n.toString(16).padStart(1024, '0'), 'hex').toString('base64url');
const DISCORD_LIMBS = limbs4096(DISCORD_N);
const DISCORD_CONFIG: MainnetRotatorConfig = parseMainnetEnv({ ...ENV, ROTATOR_DISCORD_KEYS: 'on' });
const setKey4096Call = (kid: string, limbs = DISCORD_LIMBS, variant = 2): Call => ({
  contractAddress: MAINNET_REGISTRY_PIN, entrypoint: 'set_key_4096', calldata: CallData.compile([variant, byteArray.byteArrayFromString(kid), limbs]),
});

/** The mainnet registry, the key-writer account and an issuer, in memory. One issuer per test: kids share one map. */
function mainnet(initial: Record<string, bigint[]> = {}, opts: { fee?: bigint; config?: MainnetRotatorConfig } = {}) {
  const config = opts.config ?? CONFIG;
  const storage = new Map<string, bigint[]>(Object.entries(initial));
  const roles = new Map<string, boolean>([[KEY_WRITER_ROLE, true], [DEFAULT_ADMIN_ROLE, false], [REVOKER_ROLE, false]]);
  const chain = { classHash: JWK_REGISTRY_DEPLOYED_CLASS, publicKey: PUBLIC_KEY };
  const sent: Call[][] = [];
  const executed: { resourceBounds: unknown; tip: bigint }[] = [];
  const provider = {
    getEvents: async () => ({ events: [] }),
    getClassHashAt: async () => chain.classHash,
    callContract: async ({ entrypoint, calldata }: { contractAddress: string; entrypoint: string; calldata: string[] }) => {
      if (entrypoint === 'has_role') return [[...roles].some(([role, held]) => held && BigInt(role) === BigInt(calldata[0]!)) ? '0x1' : '0x0'];
      if (entrypoint === 'get_public_key') return ozEthPublicKeyCalldata(chain.publicKey);
      if (entrypoint === 'get_key' || entrypoint === 'get_key_hash_4096') {
        const kid = byteArray.stringFromByteArray({ data: [], pending_word: calldata[calldata.length - 2]!, pending_word_len: Number(calldata[calldata.length - 1]) });
        const key = storage.get(kid);
        if (!key) throw new Error("execution failed: 'UNKNOWN_KID'");
        return (entrypoint === 'get_key' ? key : [modulusHash(key)]).map((limb) => '0x' + limb.toString(16));
      }
      throw new Error('unexpected call ' + entrypoint);
    },
    waitForTransaction: async () => ({}),
  };
  // ~0.03 STRK by default: 1e6 l2 gas at 3e10 fri.
  const fee = opts.fee ?? 30_000_000_000_000_000n;
  const account = {
    estimateInvokeFee: async () => ({ unit: 'FRI', resourceBounds: {
      l1_gas: { max_amount: 0n, max_price_per_unit: 0n },
      l2_gas: { max_amount: 1_000_000n, max_price_per_unit: fee / 1_000_000n },
      l1_data_gas: { max_amount: 0n, max_price_per_unit: 0n },
    } }),
    execute: async (calls: Call[], details: { resourceBounds: unknown; tip: bigint }) => {
      sent.push(calls);
      executed.push(details);
      for (const call of calls) {
        const data = call.calldata as string[];
        storage.set(byteArray.stringFromByteArray({ data: [], pending_word: data[2]!, pending_word_len: Number(data[3]) }), data.slice(call.entrypoint === 'set_key_4096' ? 5 : 4).map(BigInt));
      }
      return { transaction_hash: '0xabc' };
    },
  };
  const ctx: Ctx = {
    registryContractAddress: CONFIG.registry,
    fromBlock: CONFIG.fromBlock,
    provider,
    registryOwner: keyWriterSubmitter({ account, provider: provider as never, config }),
    mainnet: { registry: config.registry, appleKeys: config.appleKeys, discordKeys: config.discordKeys, facebookKeys: config.facebookKeys, twitchKeys: config.twitchKeys },
  };
  const publish = (keys: unknown[]) => {
    ctx.fetchJwks = async (iss) => ({ iss, keys: keys as never, headers: new Headers({ 'cache-control': 'max-age=600' }) });
  };
  return { ctx, provider, account, storage, roles, chain, sent, executed, publish };
}

async function logged(work: () => Promise<unknown>): Promise<any[]> {
  const lines: any[] = [];
  const previous = setLogSink((line) => lines.push(JSON.parse(line)));
  try { await work(); } finally { setLogSink(previous); }
  return lines;
}

const fakeKms = (publicKey = PUBLIC_KEY): ((v: string) => Secp256k1Kms) => (keyVersion) => ({
  keyVersion,
  describe: async () => ({ name: keyVersion, algorithm: 'EC_SIGN_SECP256K1_SHA256', protectionLevel: 'HSM', state: 'ENABLED', publicKey }),
  signDigest: async () => { throw new Error('not in these tests'); },
});

describe('pins', () => {
  test('the pinned registry is the one the operator tooling pins (networks.ts MAINNET_PINS)', async () => {
    const source = await Bun.file(`${import.meta.dir}/../../../../../infra/registry-admin/networks.ts`).text();
    const block = source.slice(source.indexOf('export const MAINNET_PINS'), source.indexOf('export const SEPOLIA_REHEARSAL_PINS'));
    expect(BigInt(/\n  account: '(0x[0-9a-f]+)'/.exec(block)![1]!)).toBe(BigInt(MAINNET_REGISTRY_ADMIN));
    expect(BigInt(/\n  registry: '(0x[0-9a-f]+)'/.exec(block)![1]!)).toBe(BigInt(MAINNET_REGISTRY_PIN));
  });

  test('the address comes from the class at deployment; the reviewed classes now are that one and the next', () => {
    expect(MAINNET_REGISTRY_PIN).toBe('0x42af5e310e393f7e83533cea62f907b8cd08eb745fef0e0243faf0b5bc1d403');
    expect(JWK_REGISTRY_DEPLOYED_CLASS).toBe('0x265e85231091ca3f339a5b6a2257b867f145f6768739a3e2881f969b34d558');
    expect(NEXT_JWK_REGISTRY_CLASS).toMatch(/^0x[1-9a-f][0-9a-f]{0,63}$/);
    expect(NEXT_JWK_REGISTRY_CLASS).not.toBe(JWK_REGISTRY_DEPLOYED_CLASS);
    expect(MAINNET_PINS.registryClasses).toEqual([JWK_REGISTRY_DEPLOYED_CLASS, JWK_REGISTRY_DISCORD_CLASS, NEXT_JWK_REGISTRY_CLASS]);
  });
});

describe('startup refusals on SN_MAIN', () => {
  test('each required variable is required; there is no fallback', () => {
    for (const name of Object.keys(ENV)) {
      const env: Record<string, string | undefined> = { ...ENV, [name]: undefined, SN_MAIN_REGISTRY_ADDRESS: MAINNET_REGISTRY_PIN };
      expect(() => parseMainnetEnv(env)).toThrow(`ROTATOR_MAINNET_CONFIG_MISSING: ${name}`);
    }
  });

  test('CHAIN_ID must name SN_MAIN', () => {
    expect(() => parseMainnetEnv({ ...ENV, CHAIN_ID: 'SN_SEPOLIA' })).toThrow('ROTATOR_MAINNET_CONFIG_INVALID: CHAIN_ID');
  });

  test('a raw private key is refused', () => {
    expect(() => parseMainnetEnv({ ...ENV, OWNER_PRIVATE_KEY: '0x1' })).toThrow('ROTATOR_MAINNET_PRIVATE_KEY_FORBIDDEN');
  });

  test('a registry other than the pinned one is refused, configured or in SN_MAIN_REGISTRY_ADDRESS', () => {
    expect(() => parseMainnetEnv({ ...ENV, ROTATOR_REGISTRY_ADDRESS: '0x1c3441b8c7423ac425cb59155dd4a261ddfb7cb3ad96ff2f531c3019c5f8237' })).toThrow('ROTATOR_REGISTRY_NOT_PINNED');
    expect(() => parseMainnetEnv({ ...ENV, SN_MAIN_REGISTRY_ADDRESS: '0x1234' })).toThrow('ROTATOR_REGISTRY_CONFLICT');
  });

  test('a class other than the pinned JwkRegistry class is refused', () => {
    expect(() => parseMainnetEnv({ ...ENV, ROTATOR_REGISTRY_CLASS_HASH: '0x49d0fdd509c9d813dd904b42a9225782c87e3cc2c361c8e85a14526e18d5506' })).toThrow('ROTATOR_REGISTRY_CLASS_NOT_PINNED');
  });

  test('a list of classes is accepted only when every one is reviewed', () => {
    const configured = (value: string) => parseMainnetEnv({ ...ENV, ROTATOR_REGISTRY_CLASS_HASH: value }).registryClasses;
    expect(CONFIG.registryClasses).toEqual([JWK_REGISTRY_DEPLOYED_CLASS]);
    expect(configured(NEXT_JWK_REGISTRY_CLASS)).toEqual([NEXT_JWK_REGISTRY_CLASS]);
    expect(configured(BOTH_CLASSES)).toEqual([JWK_REGISTRY_DEPLOYED_CLASS, NEXT_JWK_REGISTRY_CLASS]);
    expect(() => configured(`${BOTH_CLASSES},0xbeef`)).toThrow('ROTATOR_REGISTRY_CLASS_NOT_PINNED');
    for (const bad of [`${BOTH_CLASSES},`, `,${JWK_REGISTRY_DEPLOYED_CLASS}`, `${JWK_REGISTRY_DEPLOYED_CLASS},0x0`, ','])
      expect(() => configured(bad)).toThrow('ROTATOR_MAINNET_CONFIG_INVALID: ROTATOR_REGISTRY_CLASS_HASH');
  });

  test('the fee cap defaults to 3 STRK and cannot exceed 5 STRK', () => {
    expect(CONFIG.maxFeeFri).toBe(DEFAULT_MAX_FEE_FRI);
    expect(DEFAULT_MAX_FEE_FRI).toBe(3n * STRK);
    expect(parseMainnetEnv({ ...ENV, ROTATOR_MAX_FEE_FRI: String(2n * STRK) }).maxFeeFri).toBe(2n * STRK);
    expect(() => parseMainnetEnv({ ...ENV, ROTATOR_MAX_FEE_FRI: String(6n * STRK) })).toThrow('ROTATOR_MAINNET_CONFIG_INVALID');
    expect(() => parseMainnetEnv({ ...ENV, ROTATOR_MAX_FEE_FRI: '0' })).toThrow('ROTATOR_MAINNET_CONFIG_INVALID');
  });

  test('a key version that is not a full version name is refused', () => {
    expect(() => parseMainnetEnv({ ...ENV, ROTATOR_KMS_KEY_VERSION: KEY_VERSION.replace(/\/cryptoKeyVersions\/1$/, '') })).toThrow('ROTATOR_MAINNET_CONFIG_INVALID');
  });

  test('the class on chain must be the configured class', async () => {
    const { provider, chain } = mainnet();
    chain.classHash = '0x49d0fdd509c9d813dd904b42a9225782c87e3cc2c361c8e85a14526e18d5506';
    await expect(mainnetStartup({ env: ENV, provider: provider as never, kms: fakeKms(), retryMs: 0 })).rejects.toThrow('ROTATOR_REGISTRY_CLASS_MISMATCH');
  });

  test('with both classes configured, startup and every send work before and after the upgrade, and stop on any other class', async () => {
    const env = { ...ENV, ROTATOR_REGISTRY_CLASS_HASH: BOTH_CLASSES };
    const { provider, account, chain, sent } = mainnet();
    const start = () => mainnetStartup({ env, provider: provider as never, kms: fakeKms(), retryMs: 0 });
    const submitter = keyWriterSubmitter({ account: account as never, provider: provider as never, config: (await start()).config });
    await submitter.execute([setKeyCall('kid-before')]);
    chain.classHash = NEXT_JWK_REGISTRY_CLASS; // upgraded under the running process
    await submitter.execute([setKeyCall('kid-after')]);
    expect((await start()).config.registry).toBe(CONFIG.registry);
    expect(sent).toHaveLength(2);
    chain.classHash = '0xbeef';
    await expect(submitter.execute([setKeyCall('kid-unknown')])).rejects.toThrow('ROTATOR_REGISTRY_CLASS_MISMATCH');
    await expect(start()).rejects.toThrow('ROTATOR_REGISTRY_CLASS_MISMATCH');
    expect(sent).toHaveLength(2);
  });

  test("today's single class keeps refusing the next one on chain", async () => {
    const { provider, chain } = mainnet();
    chain.classHash = NEXT_JWK_REGISTRY_CLASS;
    await expect(mainnetStartup({ env: ENV, provider: provider as never, kms: fakeKms(), retryMs: 0 })).rejects.toThrow('ROTATOR_REGISTRY_CLASS_MISMATCH');
  });

  test('an account without KEY_WRITER_ROLE is refused', async () => {
    const { provider, roles } = mainnet();
    roles.set(KEY_WRITER_ROLE, false);
    await expect(mainnetStartup({ env: ENV, provider: provider as never, kms: fakeKms(), retryMs: 0 })).rejects.toThrow('ROTATOR_NOT_KEY_WRITER');
  });

  test('an account that also holds DEFAULT_ADMIN_ROLE or REVOKER_ROLE is refused', async () => {
    for (const role of [DEFAULT_ADMIN_ROLE, REVOKER_ROLE]) {
      const { provider, roles } = mainnet();
      roles.set(role, true);
      await expect(mainnetStartup({ env: ENV, provider: provider as never, kms: fakeKms(), retryMs: 0 })).rejects.toThrow('ROTATOR_ACCOUNT_OVERPRIVILEGED');
    }
  });

  test('an account whose on-chain key is not the KMS key is refused', async () => {
    const { provider, chain } = mainnet();
    chain.publicKey = '0x' + secp256k1.Point.BASE.double().toHex(false);
    await expect(mainnetStartup({ env: ENV, provider: provider as never, kms: fakeKms(), retryMs: 0 })).rejects.toThrow('RELAYER_PUBLIC_KEY_MISMATCH');
  });

  test('a key-writer-only account on the pinned registry starts', async () => {
    const { provider } = mainnet();
    const { config, signer } = await mainnetStartup({ env: ENV, provider: provider as never, kms: fakeKms(), retryMs: 0 });
    expect(config.registry).toBe(CONFIG.registry);
    expect(signer).toBeInstanceOf(KeyWriterSigner);
  });
});

describe('Google keys on mainnet', () => {
  test('a new Google kid produces exactly one set_key call, on the pinned registry, with bounded fees', async () => {
    const { ctx, sent, executed, storage, publish } = mainnet({ 'kid-1': LIMBS });
    publish([jwk('kid-1'), jwk('kid-2', OTHER_N)]);
    const lines = await logged(() => syncOnce(ctx, GOOGLE));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual([setKeyCall('kid-2', OTHER_LIMBS)]);
    expect(storage.get('kid-2')).toEqual(OTHER_LIMBS);
    expect(executed[0]!.tip).toBe(0n);
    expect(executed[0]!.resourceBounds).toMatchObject({ l2_gas: { max_amount: 1_000_000n } });
    expect(lines.find((l) => l.event === 'registry_updated')).toMatchObject({ added: 1, replaced: 0, removed: 0 });
  });

  test('another issuer is refused before anything is read, Discord too while it is off', async () => {
    const { ctx, sent, publish } = mainnet();
    publish([jwk('kid-1')]);
    let reads = 0;
    ctx.provider.getEvents = async () => { reads += 1; return { events: [] }; };
    await expect(syncOnce(ctx, APPLE)).rejects.toThrow('ROTATOR_ISSUER_FORBIDDEN');
    await expect(syncOnce(ctx, DISCORD_ISS)).rejects.toThrow('ROTATOR_ISSUER_FORBIDDEN');
    expect(reads).toBe(0);
    expect(sent).toHaveLength(0);
  });

  test('ineligible keys are never written: wrong alg, use, exponent, size, even or short modulus, bad kid, duplicate kid', async () => {
    const { ctx, sent, publish } = mainnet();
    publish([
      jwk('alg', TEST_JWK.n, { alg: 'RS512' }),
      jwk('use', TEST_JWK.n, { use: 'enc' }),
      jwk('exp', TEST_JWK.n, { e: 'AQAC' }),
      jwk('size', Buffer.from(TEST_JWK.n, 'base64url').subarray(0, 255).toString('base64url')),
      jwk('even', EVEN_N),
      jwk('top-bit', SHORT_TOP_N),
      jwk('padded', TEST_JWK.n + '='),
      jwk('has space'),
      jwk('dup'), jwk('dup', OTHER_N),
    ]);
    const lines = await logged(() => syncOnce(ctx, GOOGLE));
    expect(sent).toHaveLength(0);
    const reasons = Object.fromEntries(lines.filter((l) => l.event === 'issuer_key_ineligible').map((l) => [l.kid, l.reason]));
    expect(reasons).toEqual({ alg: 'not_rs256_sig', use: 'not_rs256_sig', exp: 'exponent', size: 'modulus', even: 'modulus', 'top-bit': 'modulus', padded: 'modulus', 'has space': 'kid', dup: 'duplicate_kid' });
  });

  test('a kid the registry holds with different material is not overwritten; it is logged at error level', async () => {
    const { ctx, sent, storage, publish } = mainnet({ 'kid-1': LIMBS });
    publish([jwk('kid-1', OTHER_N)]);
    const lines = await logged(() => syncOnce(ctx, GOOGLE));
    expect(sent).toHaveLength(0);
    expect(storage.get('kid-1')).toEqual(LIMBS);
    expect(lines.find((l) => l.event === 'key_material_changed_not_replaced')).toMatchObject({ level: 'error', kid: 'kid-1' });
  });

  test('a kid Google retired is not removed', async () => {
    const { ctx, sent, storage, publish } = mainnet({ 'kid-1': LIMBS, 'kid-old': OTHER_LIMBS });
    // The retired kid is only known from the registry's events.
    ctx.provider.getEvents = async () => ({ events: [{ keys: [KEY_SET_SELECTOR], data: CallData.compile([byteArray.byteArrayFromString(GOOGLE), byteArray.byteArrayFromString('kid-old')]) as string[] }] });
    publish([jwk('kid-1')]);
    const lines = await logged(() => syncOnce(ctx, GOOGLE));
    expect(sent).toHaveLength(0);
    expect(storage.get('kid-old')).toEqual(OTHER_LIMBS);
    expect(lines.find((l) => l.event === 'retired_key_not_removed')).toMatchObject({ level: 'warn', kid: 'kid-old' });
  });

  test('a kid already stored without a KeySet event in the scanned range is skipped; new kids still go, one per transaction', async () => {
    // kid-1 was written before ROTATOR_REGISTRY_BLOCK (or by the manual key writer, or the node's
    // getEvents missed it): no event, but storage holds it. getEvents returns nothing here.
    const { ctx, sent, publish } = mainnet({ 'kid-1': LIMBS });
    publish([jwk('kid-1'), jwk('kid-2'), jwk('kid-3')]);
    await syncOnce(ctx, GOOGLE);
    expect(sent).toEqual([[setKeyCall('kid-2')], [setKeyCall('kid-3')]]);
  });

  test('one kid failing (a KEY_EXISTS race) does not stop the others, and the sync still fails', async () => {
    const { ctx, sent, publish, account } = mainnet();
    publish([jwk('kid-1'), jwk('kid-2')]);
    const estimate = account.estimateInvokeFee;
    (account as { estimateInvokeFee: (calls: Call[]) => ReturnType<typeof estimate> }).estimateInvokeFee = async (calls: Call[]) => {
      if (BigInt((calls[0]!.calldata as string[])[2]!) === BigInt(byteArray.byteArrayFromString('kid-1').pending_word)) throw new Error("execution failed: 'KEY_EXISTS'");
      return estimate();
    };
    const lines = await logged(async () => { await expect(syncOnce(ctx, GOOGLE)).rejects.toThrow('KEY_EXISTS'); });
    expect(sent).toEqual([[setKeyCall('kid-2')]]);
    expect(lines.some((l) => l.event === 'registry_set_key_failed' && l.kid === 'kid-1')).toBe(true);
  });

  test('a fee estimate above the cap is refused and nothing is sent', async () => {
    const { ctx, sent, publish } = mainnet({}, { fee: 4n * STRK });
    publish([jwk('kid-1')]);
    const lines = await logged(async () => { await expect(syncOnce(ctx, GOOGLE)).rejects.toThrow('ROTATOR_FEE_ABOVE_CAP'); });
    expect(sent).toHaveLength(0);
    expect(lines.some((l) => l.event === 'rotator_fee_above_cap' && l.level === 'error')).toBe(true);
  });

  test('roles and class are checked again before each transaction', async () => {
    const { ctx, sent, roles, publish } = mainnet();
    publish([jwk('kid-1')]);
    roles.set(DEFAULT_ADMIN_ROLE, true);
    await expect(syncOnce(ctx, GOOGLE)).rejects.toThrow('ROTATOR_ACCOUNT_OVERPRIVILEGED');
    expect(sent).toHaveLength(0);
  });

  test('a context whose registry is not the pinned one is refused', async () => {
    const { ctx, sent, publish } = mainnet();
    publish([jwk('kid-1')]);
    ctx.registryContractAddress = '0x1234';
    await expect(syncOnce(ctx, GOOGLE)).rejects.toThrow('ROTATOR_REGISTRY_NOT_PINNED');
    expect(sent).toHaveLength(0);
  });
});

describe("Apple's keys, with ROTATOR_APPLE_KEYS=on", () => {
  const APPLE_CONFIG = parseMainnetEnv({ ...ENV, ROTATOR_APPLE_KEYS: 'on' });
  const R = MAINNET_REGISTRY_PIN;

  test('off unless the setting is exactly `on`; any other value is refused', () => {
    expect(CONFIG.appleKeys).toBe(false);
    expect(parseMainnetEnv({ ...ENV, ROTATOR_APPLE_KEYS: '' }).appleKeys).toBe(false);
    expect(APPLE_CONFIG).toMatchObject({ appleKeys: true, discordKeys: false });
    for (const value of ['ON', 'true', 'off', ' on']) expect(() => parseMainnetEnv({ ...ENV, ROTATOR_APPLE_KEYS: value })).toThrow('ROTATOR_MAINNET_CONFIG_INVALID: ROTATOR_APPLE_KEYS');
  });

  test('the loops started are Google and what is on', () => {
    expect(keyWriterIssuers(CONFIG)).toEqual([GOOGLE]);
    expect(keyWriterIssuers(APPLE_CONFIG)).toEqual([GOOGLE, APPLE]);
    expect(keyWriterIssuers(DISCORD_CONFIG)).toEqual([GOOGLE, DISCORD_ISS]);
  });

  test('a new kid is written under Apple, once; Google still goes, Discord stays refused', async () => {
    const { ctx, sent, publish } = mainnet({}, { config: APPLE_CONFIG });
    publish([jwk('kid-1')]);
    await syncOnce(ctx, APPLE);
    await syncOnce(ctx, APPLE);
    expect(sent).toEqual([[setKeyCall('kid-1', LIMBS, 1)]]);
    publish([jwk('kid-2')]);
    await syncOnce(ctx, GOOGLE);
    expect(sent[1]).toEqual([setKeyCall('kid-2')]);
    await expect(syncOnce(ctx, DISCORD_ISS)).rejects.toThrow('ROTATOR_ISSUER_FORBIDDEN');
  });

  test('a kid held with different material is not overwritten', async () => {
    const { ctx, sent, publish } = mainnet({ 'kid-1': OTHER_LIMBS }, { config: APPLE_CONFIG });
    publish([jwk('kid-1')]);
    const lines = await logged(() => syncOnce(ctx, APPLE));
    expect(sent).toHaveLength(0);
    expect(lines.find((l) => l.event === 'key_material_changed_not_replaced')).toMatchObject({ level: 'error', iss: APPLE, kid: 'kid-1' });
  });

  test('the guard takes the Apple variant only when it is on, and nothing else with it', () => {
    expect(() => assertKeyWriterCalls([setKeyCall('kid-1', LIMBS, 1), setKeyCall('kid-2')], R, { appleKeys: true })).not.toThrow();
    const refused: Call[] = [setKeyCall('kid-1', LIMBS, 2), setKey4096Call('kid-1'), setKey4096Call('kid-1', DISCORD_LIMBS, 1), setKeyCall('kid-1', modulusLimbs(EVEN_N), 1)];
    for (const call of refused) expect(() => assertKeyWriterCalls([call], R, { appleKeys: true })).toThrow('ROTATOR_CALL_FORBIDDEN');
    expect(() => assertKeyWriterCalls([setKeyCall('kid-1', LIMBS, 1)], R, { discordKeys: true })).toThrow('ROTATOR_CALL_FORBIDDEN');
  });
});

describe.each([
  { name: 'Facebook', setting: 'ROTATOR_FACEBOOK_KEYS', flag: 'facebookKeys', iss: 'https://www.facebook.com', variant: 3, others: [1, 2, 4] },
  { name: 'Twitch', setting: 'ROTATOR_TWITCH_KEYS', flag: 'twitchKeys', iss: 'https://id.twitch.tv/oauth2', variant: 4, others: [1, 2, 3] },
] as const)("$name's keys, with $setting=on", ({ setting, flag, iss, variant, others }) => {
  const config = parseMainnetEnv({ ...ENV, [setting]: 'on' });

  test('off unless the setting is exactly `on`, and then one more loop', () => {
    expect(CONFIG[flag]).toBe(false);
    expect(() => parseMainnetEnv({ ...ENV, [setting]: 'true' })).toThrow(`ROTATOR_MAINNET_CONFIG_INVALID: ${setting}`);
    expect(keyWriterIssuers(config)).toEqual([GOOGLE, iss]);
  });

  test('a new kid is written under the issuer, once; Apple stays refused', async () => {
    const { ctx, sent, publish } = mainnet({}, { config });
    publish([jwk('1')]);
    await syncOnce(ctx, iss);
    await syncOnce(ctx, iss);
    expect(sent).toEqual([[setKeyCall('1', LIMBS, variant)]]);
    await expect(syncOnce(ctx, APPLE)).rejects.toThrow('ROTATOR_ISSUER_FORBIDDEN');
  });

  test('the guard takes the variant only when it is on, and nothing else with it', () => {
    const R = MAINNET_REGISTRY_PIN;
    expect(() => assertKeyWriterCalls([setKeyCall('kid-1', LIMBS, variant)], R, { [flag]: true })).not.toThrow();
    for (const call of [...others.map((v) => setKeyCall('kid-1', LIMBS, v)), setKeyCall('kid-1', LIMBS, 5), setKey4096Call('kid-1', DISCORD_LIMBS, variant)])
      expect(() => assertKeyWriterCalls([call], R, { [flag]: true })).toThrow('ROTATOR_CALL_FORBIDDEN');
    const rest = { appleKeys: true, discordKeys: true, facebookKeys: true, twitchKeys: true, [flag]: false };
    expect(() => assertKeyWriterCalls([setKeyCall('kid-1', LIMBS, variant)], R, rest)).toThrow('ROTATOR_CALL_FORBIDDEN');
  });
});

describe("Discord's keys, with ROTATOR_DISCORD_KEYS=on", () => {
  const discord = (initial: Record<string, bigint[]> = {}, fee?: bigint) => mainnet(initial, { fee, config: DISCORD_CONFIG });

  test('off unless the setting is exactly `on`; any other value is refused', () => {
    expect(CONFIG.discordKeys).toBe(false);
    expect(parseMainnetEnv({ ...ENV, ROTATOR_DISCORD_KEYS: '' }).discordKeys).toBe(false);
    expect(DISCORD_CONFIG.discordKeys).toBe(true);
    for (const value of ['ON', 'true', 'off', ' on']) expect(() => parseMainnetEnv({ ...ENV, ROTATOR_DISCORD_KEYS: value })).toThrow('ROTATOR_MAINNET_CONFIG_INVALID: ROTATOR_DISCORD_KEYS');
  });

  test('a new kid produces exactly one set_key_4096 call, and the next sync sends nothing', async () => {
    const { ctx, sent, publish } = discord();
    publish([jwk('kid-1', n4096(DISCORD_N))]);
    await syncOnce(ctx, DISCORD_ISS);
    await syncOnce(ctx, DISCORD_ISS);
    expect(sent).toEqual([[setKey4096Call('kid-1')]]);
  });

  test('Google still goes through set_key, and Apple stays refused', async () => {
    const { ctx, sent, publish } = discord();
    publish([jwk('kid-1')]);
    await syncOnce(ctx, GOOGLE);
    expect(sent).toEqual([[setKeyCall('kid-1')]]);
    await expect(syncOnce(ctx, APPLE)).rejects.toThrow('ROTATOR_ISSUER_FORBIDDEN');
  });

  test('a key the contract cannot use is logged and left out; the good one still goes', async () => {
    const { ctx, sent, publish } = discord();
    const n = n4096(DISCORD_N);
    publish([
      jwk('rsa-2048'), jwk('even', n4096(DISCORD_N - 1n)), jwk('top-bit', n4096(DISCORD_N ^ (1n << 4095n))), jwk('padded', n + '='),
      jwk('alg', n, { alg: 'RS512' }), jwk('exp', n, { e: 'AQAC' }), jwk('has space', n), jwk('dup', n), jwk('dup', n), jwk('good', n),
    ]);
    const lines = await logged(() => syncOnce(ctx, DISCORD_ISS));
    expect(sent).toEqual([[setKey4096Call('good')]]);
    const reasons = Object.fromEntries(lines.filter((l) => l.event === 'issuer_key_ineligible').map((l) => [l.kid, l.reason]));
    expect(reasons).toEqual({ 'rsa-2048': 'modulus', even: 'modulus', 'top-bit': 'modulus', padded: 'modulus', alg: 'not_rs256_sig', exp: 'exponent', 'has space': 'kid', dup: 'duplicate_kid' });
  });

  test('a kid held with different material is not overwritten', async () => {
    const { ctx, sent, publish } = discord({ 'kid-1': limbs4096(DISCORD_N - 2n) });
    publish([jwk('kid-1', n4096(DISCORD_N))]);
    const lines = await logged(() => syncOnce(ctx, DISCORD_ISS));
    expect(sent).toHaveLength(0);
    expect(lines.find((l) => l.event === 'key_material_changed_not_replaced')).toMatchObject({ level: 'error', iss: DISCORD_ISS, kid: 'kid-1' });
  });

  test('a registry class without the 4096-bit store fails the sync and nothing is sent', async () => {
    const { ctx, sent, publish, provider } = discord();
    provider.callContract = async () => { throw new Error('Requested entry point does not exist in the contract'); };
    publish([jwk('kid-1', n4096(DISCORD_N))]);
    await expect(syncOnce(ctx, DISCORD_ISS)).rejects.toThrow();
    expect(sent).toHaveLength(0);
  });

  test('the fee cap holds', async () => {
    const { ctx, sent, publish } = discord({}, 4n * STRK);
    publish([jwk('kid-1', n4096(DISCORD_N))]);
    await logged(async () => { await expect(syncOnce(ctx, DISCORD_ISS)).rejects.toThrow('ROTATOR_FEE_ABOVE_CAP'); });
    expect(sent).toHaveLength(0);
  });

  test('the guard takes set_key_4096 for Discord only, and only when it is on', () => {
    const R = MAINNET_REGISTRY_PIN, good = setKey4096Call('kid-1');
    expect(() => assertKeyWriterCalls([good, setKeyCall('kid-2')], R, { discordKeys: true })).not.toThrow();
    const data = good.calldata as string[];
    const refused: Call[] = [
      setKey4096Call('kid-1', DISCORD_LIMBS, 0), // Google under the Discord entrypoint
      setKey4096Call('kid-1', DISCORD_LIMBS, 1),
      { ...good, entrypoint: 'set_key' },
      setKeyCall('kid-1', LIMBS, 2), // Discord under Google's entrypoint
      setKey4096Call('kid-1', LIMBS), // 24 limbs
      setKey4096Call('kid-1', [...DISCORD_LIMBS, 0n]),
      setKey4096Call('kid-1', limbs4096(DISCORD_N - 1n)), // even
      setKey4096Call('kid-1', limbs4096(DISCORD_N ^ (1n << 4095n))), // 4095 bits
      { ...good, calldata: data.slice(0, -1) },
      { ...good, calldata: [...data, '0x0'] },
      { ...good, contractAddress: '0x1234' },
      { contractAddress: R, entrypoint: 'remove_key', calldata: CallData.compile([2, byteArray.byteArrayFromString('kid-1')]) },
    ];
    for (const call of refused) expect(() => assertKeyWriterCalls([call], R, { discordKeys: true })).toThrow('ROTATOR_CALL_FORBIDDEN');
    expect(() => assertKeyWriterCalls([good], R)).toThrow('ROTATOR_CALL_FORBIDDEN');
  });

  test('the signer from startup signs a Discord key only when it is on', async () => {
    const { provider } = mainnet();
    const bounds = { l1_gas: { max_amount: 0n, max_price_per_unit: 0n }, l2_gas: { max_amount: 1_000_000n, max_price_per_unit: 1n }, l1_data_gas: { max_amount: 0n, max_price_per_unit: 0n } };
    const details = { resourceBounds: bounds, tip: 0n, chainId: SN_MAIN_CHAIN_ID, version: '0x3', nonce: 0, walletAddress: ACCOUNT, cairoVersion: '1', paymasterData: [], accountDeploymentData: [], nonceDataAvailabilityMode: 'L1', feeDataAvailabilityMode: 'L1' } as never;
    const start = (env: Record<string, string>) => mainnetStartup({ env, provider: provider as never, kms: fakeKms(), retryMs: 0 });
    // The fake KMS refuses to sign, so reaching it means the guard let the call through.
    await expect((await start({ ...ENV, ROTATOR_DISCORD_KEYS: 'on' })).signer.signTransaction([setKey4096Call('kid-1')], details)).rejects.toThrow('not in these tests');
    await expect((await start(ENV)).signer.signTransaction([setKey4096Call('kid-1')], details)).rejects.toThrow('ROTATOR_CALL_FORBIDDEN');
  });
});

describe('the call guard', () => {
  const R = MAINNET_REGISTRY_PIN;
  test('accepts set_key(Google, kid, odd 2048-bit modulus) on the pinned registry', () => {
    expect(() => assertKeyWriterCalls([setKeyCall('kid-1'), setKeyCall('kid-2', OTHER_LIMBS)], R)).not.toThrow();
  });

  test('refuses every other call', () => {
    const refused: Call[][] = [
      [],
      [{ contractAddress: R, entrypoint: 'remove_key', calldata: CallData.compile([0, byteArray.byteArrayFromString('kid-1')]) }],
      [{ contractAddress: R, entrypoint: 'grant_role', calldata: [KEY_WRITER_ROLE, ACCOUNT] }],
      [{ contractAddress: R, entrypoint: 'upgrade', calldata: ['0x1'] }],
      [setKeyCall('kid-1', LIMBS, 1)], // Apple
      [setKeyCall('kid-1', LIMBS, 0, '0x1234')], // another contract
      [setKeyCall('kid-1', modulusLimbs(EVEN_N))],
      [{ ...setKeyCall('kid-1'), calldata: [...(setKeyCall('kid-1').calldata as string[]), '0x0'] }], // trailing felt
      [setKeyCall('kid-1'), { contractAddress: R, entrypoint: 'remove_key', calldata: [] }],
    ];
    for (const calls of refused) expect(() => assertKeyWriterCalls(calls, R)).toThrow('ROTATOR_CALL_FORBIDDEN');
  });

  test('the submitter refuses a non-set_key call before estimating or sending', async () => {
    const { account, provider, sent } = mainnet();
    let estimates = 0;
    const counting = { ...account, estimateInvokeFee: async (...a: Parameters<typeof account.estimateInvokeFee>) => { estimates += 1; return account.estimateInvokeFee(...a); } };
    const submitter = keyWriterSubmitter({ account: counting, provider: provider as never, config: CONFIG });
    await expect(submitter.execute([{ contractAddress: R, entrypoint: 'remove_key', calldata: CallData.compile([0, byteArray.byteArrayFromString('kid-1')]) }])).rejects.toThrow('ROTATOR_CALL_FORBIDDEN');
    expect(estimates).toBe(0);
    expect(sent).toHaveLength(0);
  });

  test('the signer refuses a non-set_key call or bounds above the cap before KMS is asked', async () => {
    let signed = 0;
    const inner = { getPubKey: async () => '0x0', signTransaction: async () => { signed += 1; return ['0x1']; } } as never;
    const signer = new KeyWriterSigner(inner, R, 1n * STRK);
    const bounds = (price: bigint) => ({ l1_gas: { max_amount: 0n, max_price_per_unit: 0n }, l2_gas: { max_amount: 1_000_000n, max_price_per_unit: price }, l1_data_gas: { max_amount: 0n, max_price_per_unit: 0n } });
    const details = (price: bigint) => ({ resourceBounds: bounds(price), tip: 0n }) as never;
    await expect(signer.signTransaction([{ contractAddress: R, entrypoint: 'renounce_role', calldata: [] }], details(1n))).rejects.toThrow('ROTATOR_CALL_FORBIDDEN');
    await expect(signer.signTransaction([setKeyCall('kid-1')], details(2n * STRK / 1_000_000n))).rejects.toThrow('ROTATOR_FEE_ABOVE_CAP');
    // A tip counts against the cap too.
    await expect(signer.signTransaction([setKeyCall('kid-1')], { resourceBounds: bounds(STRK / 1_000_000n), tip: 1n } as never)).rejects.toThrow('ROTATOR_FEE_ABOVE_CAP');
    await expect(signer.signMessage()).rejects.toThrow('ROTATOR_SIGNING_FORBIDDEN');
    expect(signed).toBe(0);
    await signer.signTransaction([setKeyCall('kid-1')], details(1n));
    expect(signed).toBe(1);
  });
});

describe('the strict JWKS fetch', () => {
  const body = JSON.stringify({ keys: [jwk('kid-1')] });

  test('fetches exactly Google certs with redirect: error', async () => {
    const seen: { url: string; redirect?: string }[] = [];
    const send = async (url: string, init?: RequestInit) => { seen.push({ url, redirect: init?.redirect }); return new Response(body, { headers: { 'cache-control': 'max-age=60' } }); };
    const { keys } = await fetchJwksStrict(GOOGLE, send);
    expect(keys.map((k) => k.kid)).toEqual(['kid-1']);
    expect(seen).toEqual([{ url: CERTS, redirect: 'error' }]);
  });

  test('fetches Discord from exactly its own URL', async () => {
    const seen: string[] = [];
    await fetchJwksStrict(DISCORD_ISS, async (url: string) => { seen.push(url); return new Response(body); });
    expect(seen).toEqual([DISCORD_CERTS]);
  });

  test('fetches Apple from exactly the URL Apple documents, the one the operator tooling checks', async () => {
    const seen: string[] = [];
    await fetchJwksStrict(APPLE, async (url: string) => { seen.push(url); return new Response(body); });
    expect(seen).toEqual(['https://appleid.apple.com/auth/keys']);
    expect(await Bun.file(`${import.meta.dir}/../../../../../infra/registry-admin/operator.ts`).text()).toContain(`Apple: '${seen[0]}'`);
  });

  test('no other issuer', async () => {
    await expect(fetchJwksStrict('https://issuer.example', async () => new Response(body))).rejects.toThrow('WRONG_ISSUER');
  });

  test('a redirect is refused, whether fetch throws on it or returns it', async () => {
    await expect(fetchJwksStrict(GOOGLE, async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/certs' } }))).rejects.toThrow('JWKS_REDIRECT_REFUSED');
    await expect(fetchJwksStrict(GOOGLE, async () => { throw new TypeError('redirect mode is set to error'); })).rejects.toThrow('JWKS_FETCH_FAILED');
  });

  test('an oversized response is refused, declared or streamed', async () => {
    const big = JSON.stringify({ keys: [jwk('kid-1')], pad: 'x'.repeat(JWKS_STRICT_MAX_BYTES) });
    await expect(fetchJwksStrict(GOOGLE, async () => new Response(big, { headers: { 'content-length': String(big.length) } }))).rejects.toThrow('JWKS_RESPONSE_REFUSED');
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(big)); c.close(); } });
    await expect(fetchJwksStrict(GOOGLE, async () => new Response(stream))).rejects.toThrow('JWKS_RESPONSE_REFUSED');
  });

  test('a body that stalls after the headers is cut off by the same deadline', async () => {
    // Headers arrive, then one byte, then nothing: the stream never closes and ignores the signal.
    const stalled = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{')); } });
    const started = Date.now();
    await expect(fetchJwksStrict(GOOGLE, async () => new Response(stalled), { timeoutMs: 50 })).rejects.toThrow('JWKS_TIMEOUT');
    expect(Date.now() - started).toBeLessThan(2_000);
    // A request that never answers at all hits it too.
    await expect(fetchJwksStrict(GOOGLE, () => new Promise<Response>(() => {}), { timeoutMs: 50 })).rejects.toThrow('JWKS_TIMEOUT');
  });

  test('a body that is not a key set is refused', async () => {
    await expect(fetchJwksStrict(GOOGLE, async () => new Response('{"keys":"no"}'))).rejects.toThrow('JWKS_RESPONSE_REFUSED');
  });
});

describe('key-writer mode on SN_SEPOLIA', () => {
  const SEPOLIA_ENV = { ...ENV, CHAIN_ID: 'SN_SEPOLIA', ROTATOR_REGISTRY_ADDRESS: SEPOLIA_REGISTRY_PIN };

  test('the Sepolia pin is the hosted Sepolia registry the operator tooling pins (networks.ts SEPOLIA_REHEARSAL_PINS)', async () => {
    const source = await Bun.file(`${import.meta.dir}/../../../../../infra/registry-admin/networks.ts`).text();
    const block = source.slice(source.indexOf('export const SEPOLIA_REHEARSAL_PINS'));
    expect(BigInt(/\n  registry: '(0x[0-9a-f]+)'/.exec(block)![1]!)).toBe(BigInt(SEPOLIA_REGISTRY_PIN));
    expect(SEPOLIA_KEY_WRITER_PINS).toEqual({ registry: SEPOLIA_REGISTRY_PIN, registryClasses: JWK_REGISTRY_CLASSES_NOW, chain: 'SN_SEPOLIA' });
  });

  test('chosen on SN_SEPOLIA only when ROTATOR_KMS_KEY_VERSION is set; always on SN_MAIN; never elsewhere', () => {
    expect(keyWriterPins('SN_MAIN', {})).toBe(MAINNET_PINS);
    expect(keyWriterPins('SN_SEPOLIA', {})).toBeUndefined();
    expect(keyWriterPins('SN_SEPOLIA', { ROTATOR_KMS_KEY_VERSION: '' })).toBeUndefined();
    expect(keyWriterPins('SN_SEPOLIA', { ROTATOR_KMS_KEY_VERSION: KEY_VERSION })).toBe(SEPOLIA_KEY_WRITER_PINS);
    expect(keyWriterPins('SN_DEVNET', { ROTATOR_KMS_KEY_VERSION: KEY_VERSION })).toBeUndefined();
  });

  test('the configuration is pinned to Sepolia: chain, registry, no raw key, no conflicting registry', () => {
    expect(parseMainnetEnv(SEPOLIA_ENV, SEPOLIA_KEY_WRITER_PINS)).toMatchObject({ chain: 'SN_SEPOLIA', registry: SEPOLIA_REGISTRY_PIN, registryClasses: [JWK_REGISTRY_DEPLOYED_CLASS] });
    expect(() => parseMainnetEnv({ ...SEPOLIA_ENV, CHAIN_ID: 'SN_MAIN' }, SEPOLIA_KEY_WRITER_PINS)).toThrow('ROTATOR_MAINNET_CONFIG_INVALID: CHAIN_ID');
    expect(() => parseMainnetEnv({ ...SEPOLIA_ENV, ROTATOR_REGISTRY_ADDRESS: MAINNET_REGISTRY_PIN }, SEPOLIA_KEY_WRITER_PINS)).toThrow('ROTATOR_REGISTRY_NOT_PINNED');
    expect(() => parseMainnetEnv({ ...SEPOLIA_ENV, OWNER_PRIVATE_KEY: '0x1' }, SEPOLIA_KEY_WRITER_PINS)).toThrow('ROTATOR_MAINNET_PRIVATE_KEY_FORBIDDEN');
    expect(() => parseMainnetEnv({ ...SEPOLIA_ENV, SN_SEPOLIA_REGISTRY_ADDRESS: '0x4bc2b2af' }, SEPOLIA_KEY_WRITER_PINS)).toThrow('ROTATOR_REGISTRY_CONFLICT');
    expect(parseMainnetEnv({ ...SEPOLIA_ENV, SN_SEPOLIA_REGISTRY_ADDRESS: SEPOLIA_REGISTRY_PIN }, SEPOLIA_KEY_WRITER_PINS).registry).toBe(SEPOLIA_REGISTRY_PIN);
    // The Sepolia registry is not accepted on mainnet either.
    expect(() => parseMainnetEnv({ ...ENV, ROTATOR_REGISTRY_ADDRESS: SEPOLIA_REGISTRY_PIN })).toThrow('ROTATOR_REGISTRY_NOT_PINNED');
  });

  test('startup checks roles and the KMS key as on mainnet, and the signer only signs for Sepolia', async () => {
    const { provider, roles } = mainnet();
    const { config, signer } = await mainnetStartup({ env: SEPOLIA_ENV, provider: provider as never, kms: fakeKms(), retryMs: 0, pins: SEPOLIA_KEY_WRITER_PINS });
    expect(config.chain).toBe('SN_SEPOLIA');
    const bounds = { l1_gas: { max_amount: 0n, max_price_per_unit: 0n }, l2_gas: { max_amount: 1_000_000n, max_price_per_unit: 1n }, l1_data_gas: { max_amount: 0n, max_price_per_unit: 0n } };
    const details = (chainId: string) => ({ resourceBounds: bounds, tip: 0n, chainId, version: '0x3', nonce: 0, walletAddress: ACCOUNT, cairoVersion: '1', paymasterData: [], accountDeploymentData: [], nonceDataAvailabilityMode: 'L1', feeDataAvailabilityMode: 'L1' }) as never;
    const call = setKeyCall('kid-1', LIMBS, 0, SEPOLIA_REGISTRY_PIN);
    await expect(signer.signTransaction([call], details(SN_MAIN_CHAIN_ID))).rejects.toThrow('KMS_TRANSACTION_DOMAIN_INVALID');
    // The Sepolia domain gets as far as KMS (the fake refuses to sign).
    await expect(signer.signTransaction([call], details(SN_SEPOLIA_CHAIN_ID))).rejects.toThrow('not in these tests');
    // A call to the mainnet registry is refused before KMS.
    await expect(signer.signTransaction([setKeyCall('kid-1')], details(SN_SEPOLIA_CHAIN_ID))).rejects.toThrow('ROTATOR_CALL_FORBIDDEN');
    roles.set(DEFAULT_ADMIN_ROLE, true);
    await expect(mainnetStartup({ env: SEPOLIA_ENV, provider: provider as never, kms: fakeKms(), retryMs: 0, pins: SEPOLIA_KEY_WRITER_PINS })).rejects.toThrow('ROTATOR_ACCOUNT_OVERPRIVILEGED');
  });
});

describe('the key-writer balance line', () => {
  const STRK_TOKEN = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
  const reader = (answer: () => unknown) => ({ callContract: async (call: any) => {
    expect(BigInt(call.contractAddress)).toBe(BigInt(STRK_TOKEN));
    expect(call.entrypoint).toBe('balance_of');
    expect(call.calldata).toEqual([CONFIG.account]);
    return answer();
  } }) as never;

  test('logs rotator_balance with chain, account and the balance in fri (u256 low and high)', async () => {
    const lines = await logged(() => logKeyWriterBalance(reader(() => ['0x1bc16d674ec80000', '0x1']), CONFIG));
    expect(lines).toEqual([expect.objectContaining({ level: 'info', event: 'rotator_balance', chain: 'SN_MAIN', account: CONFIG.account, balance_fri: ((1n << 128n) + 2n * STRK).toString() })]);
  });

  test('a failed or malformed read logs rotator_balance_unavailable and does not throw', async () => {
    for (const answer of [() => { throw new Error('rpc down'); }, () => ['0x1'], () => ['0x1', 'nope'], () => ['0x' + (1n << 128n).toString(16), '0x0']]) {
      const lines = await logged(() => logKeyWriterBalance(reader(answer), CONFIG));
      expect(lines).toEqual([expect.objectContaining({ level: 'warn', event: 'rotator_balance_unavailable', chain: 'SN_MAIN', account: CONFIG.account })]);
    }
  });
});
