import { describe, expect, test } from 'bun:test';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hexToBytes } from '@noble/curves/utils.js';
import { EthSigner, RpcError, constants, hash, stark, transaction, type Call, type InvocationsSignerDetails } from 'starknet';
import { crc32c, gcpSecp256k1Kms, metadataTokenSource, pemToSec1, readLimitedJson, type Fetch, type Secp256k1Kms } from './gcp-kms';
import { GcpKmsEthSigner, digestBytes, ozEthPublicKeyCalldata, ozEthSignature, sec1FromOzEthPublicKey } from './gcp-kms-signer';
import { assertRelayerAccountKey, gcpKmsRelayerSigner, parseRelayerKeyVersion, parseRelayerSigner, relayerStartupEvent } from './relayer-signer';
import { DEFAULT_RELAYER_SALT, OZ_ETH_ACCOUNT_CLASS_HASH, describeRelayer, parseArgs } from '../scripts/relayer-kms';

// Synthetic test-only keys. Never used on any network.
const PRIVATE = '0x1f1e1d1c1b1a191817161514131211100f0e0d0c0b0a09080706050403020101';
const OTHER = '0x2222222222222222222222222222222222222222222222222222222222222222';
const PUB = `0x${Buffer.from(secp256k1.getPublicKey(hexToBytes(PRIVATE.slice(2)), false)).toString('hex')}`;
const OTHER_PUB = `0x${Buffer.from(secp256k1.getPublicKey(hexToBytes(OTHER.slice(2)), false)).toString('hex')}`;
const VERSION = 'projects/kamui-test/locations/europe-west1/keyRings/relayer/cryptoKeys/relayer-k1/cryptoKeyVersions/1';
const SEPOLIA = constants.StarknetChainId.SN_SEPOLIA;
const N = secp256k1.Point.Fn.ORDER;

const SPKI_PREFIX = '3056301006072a8648ce3d020106052b8104000a034200';
const pemOf = (pub: string) => `-----BEGIN PUBLIC KEY-----\n${Buffer.from(SPKI_PREFIX + pub.slice(2), 'hex').toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END PUBLIC KEY-----\n`;

/** In-process fake: signs like Cloud KMS (DER, possibly high-s) with a known key. */
function fakeKms(key = PRIVATE, opts: { highS?: boolean } = {}): Secp256k1Kms {
  const pub = `0x${Buffer.from(secp256k1.getPublicKey(hexToBytes(key.slice(2)), false)).toString('hex')}`;
  return {
    keyVersion: VERSION,
    async describe() { return { name: VERSION, algorithm: 'EC_SIGN_SECP256K1_SHA256', protectionLevel: 'HSM', state: 'ENABLED', publicKey: pub }; },
    async signDigest(digest) {
      const sig = secp256k1.Signature.fromBytes(secp256k1.sign(digest, hexToBytes(key.slice(2)), { lowS: true, prehash: false }));
      return opts.highS ? new secp256k1.Signature(sig.r, N - sig.s).toBytes('der') : sig.toBytes('der');
    },
  };
}

/** Fake Cloud KMS REST endpoint over `fetch`, with overridable fields per response. */
function fakeRest(overrides: { version?: Record<string, unknown>; publicKey?: Record<string, unknown>; sign?: Record<string, unknown>; highS?: boolean } = {}): { fetch: Fetch; calls: string[] } {
  const calls: string[] = [];
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const pem = pemOf(PUB);
  return {
    calls,
    fetch: async (url, init) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      expect(String((init?.headers as Record<string, string>).authorization)).toBe('Bearer test-token');
      const path = url.replace('https://cloudkms.googleapis.com/v1/', '');
      if (path === VERSION) return json({ name: VERSION, algorithm: 'EC_SIGN_SECP256K1_SHA256', protectionLevel: 'HSM', state: 'ENABLED', ...overrides.version });
      if (path === `${VERSION}/publicKey`) return json({ name: VERSION, algorithm: 'EC_SIGN_SECP256K1_SHA256', protectionLevel: 'HSM', pem, pemCrc32c: String(crc32c(new TextEncoder().encode(pem))), ...overrides.publicKey });
      if (path === `${VERSION}:asymmetricSign`) {
        const body = JSON.parse(String(init?.body));
        const digest = Buffer.from(body.digest.sha256, 'base64');
        expect(body.digestCrc32c).toBe(String(crc32c(digest)));
        const sig = secp256k1.Signature.fromBytes(secp256k1.sign(digest, hexToBytes(PRIVATE.slice(2)), { lowS: true, prehash: false }));
        const der = (overrides.highS ? new secp256k1.Signature(sig.r, N - sig.s) : sig).toBytes('der');
        return json({ name: VERSION, verifiedDigestCrc32c: true, protectionLevel: 'HSM', signature: Buffer.from(der).toString('base64'), signatureCrc32c: String(crc32c(der)), ...overrides.sign });
      }
      return new Response('not found', { status: 404 });
    },
  };
}
const restKms = (o: Parameters<typeof fakeRest>[0] = {}) => gcpSecp256k1Kms(VERSION, { fetch: fakeRest(o).fetch, token: async () => 'test-token' });

const ACCOUNT = hash.calculateContractAddressFromHash(DEFAULT_RELAYER_SALT, OZ_ETH_ACCOUNT_CLASS_HASH, ozEthPublicKeyCalldata(PUB), 0);
const CALLS: Call[] = [{ contractAddress: '0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d', entrypoint: 'transfer', calldata: ['0x123', '0x10', '0x0'] }];
const details = (over: Partial<InvocationsSignerDetails> = {}): InvocationsSignerDetails => ({
  walletAddress: ACCOUNT, chainId: SEPOLIA, cairoVersion: '1', version: '0x3', nonce: 7, tip: 0n,
  resourceBounds: { l1_gas: { max_amount: 0x100n, max_price_per_unit: 0x200n }, l2_gas: { max_amount: 0x30000n, max_price_per_unit: 0x400n }, l1_data_gas: { max_amount: 0x80n, max_price_per_unit: 0x90n } },
  paymasterData: [], accountDeploymentData: [], nonceDataAvailabilityMode: 'L1', feeDataAvailabilityMode: 'L1',
  ...over,
} as InvocationsSignerDetails);
const signer = (kms: Pick<Secp256k1Kms, 'signDigest'> = fakeKms(), extra: Partial<ConstructorParameters<typeof GcpKmsEthSigner>[1]> = {}) =>
  new GcpKmsEthSigner(kms, { publicKey: PUB, accountAddress: ACCOUNT, chainId: SEPOLIA, ...extra });

/** OZ is_valid_eth_signature: Serde (r: u256, s: u256) from 4 felts, secp256k1 verify over hash as u256. */
function ozVerifies(txHash: string, sig: string[], pub = PUB): boolean {
  if (sig.length < 4) return false;
  const [rl, rh, sl, sh] = sig.map(BigInt) as [bigint, bigint, bigint, bigint];
  if ([rl, rh, sl, sh].some((v) => v >= 1n << 128n)) return false;
  const r = rl + (rh << 128n), s = sl + (sh << 128n);
  return secp256k1.verify(new secp256k1.Signature(r, s).toBytes('compact'), digestBytes(txHash), hexToBytes(pub.slice(2)), { lowS: false, prehash: false });
}
const invokeHash = (calls: Call[], d: InvocationsSignerDetails) => hash.calculateInvokeTransactionHash({
  ...d, senderAddress: d.walletAddress, compiledCalldata: transaction.getExecuteCalldata(calls, '1'), version: d.version,
  nonceDataAvailabilityMode: stark.intDAM(d.nonceDataAvailabilityMode), feeDataAvailabilityMode: stark.intDAM(d.feeDataAvailabilityMode),
});

describe('GcpKmsEthSigner', () => {
  test('known answer: an invoke signed through fake KMS matches starknet.js EthSigner and verifies under OZ rules', async () => {
    const d = details();
    const sig = (await signer().signTransaction(CALLS, d)) as string[];
    expect(sig).toHaveLength(4);
    const reference = (await new EthSigner(PRIVATE).signTransaction(CALLS, d)) as string[];
    expect(sig).toEqual(reference.slice(0, 4)); // EthSigner appends a recovery bit the OZ account ignores.
    expect(ozVerifies(invokeHash(CALLS, d), sig)).toBe(true);
    expect(BigInt(sig[2]!) + (BigInt(sig[3]!) << 128n) <= N / 2n).toBe(true);
    expect(ozVerifies(invokeHash(CALLS, details({ nonce: 8 })), sig)).toBe(false);
    expect(ozVerifies(invokeHash(CALLS, d), sig, OTHER_PUB)).toBe(false);
  });

  test('also covers fee-estimation query versions and SNIP-36 proof facts, like EthSigner', async () => {
    for (const d of [details({ version: '0x100000000000000000000000000000003' }), details({ proofFacts: ['0x1', '0x2'] } as Partial<InvocationsSignerDetails>)]) {
      const sig = (await signer().signTransaction(CALLS, d)) as string[];
      expect(sig).toEqual(((await new EthSigner(PRIVATE).signTransaction(CALLS, d)) as string[]).slice(0, 4));
    }
    const withFacts = (await signer().signTransaction(CALLS, details({ proofFacts: ['0x1'] } as Partial<InvocationsSignerDetails>))) as string[];
    expect(withFacts).not.toEqual(await signer().signTransaction(CALLS, details()));
  });

  test('normalizes a high-s KMS signature to low-s', async () => {
    const d = details();
    const sig = (await signer(fakeKms(PRIVATE, { highS: true })).signTransaction(CALLS, d)) as string[];
    expect(sig).toEqual((await signer().signTransaction(CALLS, d)) as string[]);
    expect(BigInt(sig[2]!) + (BigInt(sig[3]!) << 128n) <= N / 2n).toBe(true);
    expect(ozVerifies(invokeHash(CALLS, d), sig)).toBe(true);
  });

  test('refuses a signature from a different key than the pinned one', async () => {
    await expect(signer(fakeKms(OTHER)).signTransaction(CALLS, details())).rejects.toThrow('KMS_SIGNATURE_MISMATCH');
    expect(() => ozEthSignature(Uint8Array.from([0x30, 0x00]), digestBytes('0x1'), PUB)).toThrow('KMS_SIGNATURE_INVALID');
  });

  test('refuses another sender, chain or transaction version; messages and declares are disabled', async () => {
    await expect(signer().signTransaction(CALLS, details({ walletAddress: '0x1234' }))).rejects.toThrow('KMS_ACCOUNT_MISMATCH');
    await expect(signer().signTransaction(CALLS, details({ chainId: constants.StarknetChainId.SN_MAIN }))).rejects.toThrow('KMS_TRANSACTION_DOMAIN_INVALID');
    await expect(signer().signTransaction(CALLS, details({ version: '0x1' as InvocationsSignerDetails['version'] }))).rejects.toThrow('KMS_TRANSACTION_DOMAIN_INVALID');
    await expect(signer().signMessage({} as never, ACCOUNT)).rejects.toThrow('KMS_MESSAGE_SIGNING_DISABLED');
    await expect(signer().signDeclareTransaction({} as never)).rejects.toThrow('KMS_DECLARE_SIGNING_DISABLED');
    expect(await signer().getPubKey()).toBe(`0x${PUB.slice(4)}`);
  });

  test('DEPLOY_ACCOUNT only when enabled, only for its own OZ account', async () => {
    const deploy = {
      ...details(), classHash: OZ_ETH_ACCOUNT_CLASS_HASH, contractAddress: ACCOUNT, addressSalt: DEFAULT_RELAYER_SALT,
      constructorCalldata: ozEthPublicKeyCalldata(PUB), nonce: 0,
    };
    await expect(signer().signDeployAccountTransaction(deploy as never)).rejects.toThrow('KMS_DEPLOY_ACCOUNT_DISABLED');
    const enabled = signer(fakeKms(), { deployAccount: { classHash: OZ_ETH_ACCOUNT_CLASS_HASH } });
    const sig = (await enabled.signDeployAccountTransaction(deploy as never)) as string[];
    expect(sig).toEqual(((await new EthSigner(PRIVATE).signDeployAccountTransaction(deploy as never)) as string[]).slice(0, 4));
    await expect(enabled.signDeployAccountTransaction({ ...deploy, constructorCalldata: ozEthPublicKeyCalldata(OTHER_PUB) } as never)).rejects.toThrow('KMS_DEPLOYMENT_MISMATCH');
    await expect(enabled.signDeployAccountTransaction({ ...deploy, addressSalt: '0x1' } as never)).rejects.toThrow('KMS_DEPLOYMENT_MISMATCH');
  });
});

describe('Cloud KMS REST client', () => {
  test('describes and signs through the REST API with CRC32C checks', async () => {
    const rest = fakeRest();
    const kms = gcpSecp256k1Kms(VERSION, { fetch: rest.fetch, token: async () => 'test-token' });
    expect((await kms.describe()).publicKey).toBe(PUB);
    const d = details();
    const sig = (await signer(kms).signTransaction(CALLS, d)) as string[];
    expect(ozVerifies(invokeHash(CALLS, d), sig)).toBe(true);
    expect(rest.calls.at(-1)).toBe(`POST https://cloudkms.googleapis.com/v1/${VERSION}:asymmetricSign`);
  });

  test('high-s from the REST API is normalized', async () => {
    const d = details();
    expect(await signer(restKms({ highS: true })).signTransaction(CALLS, d)).toEqual(await signer().signTransaction(CALLS, d));
  });

  test('CRC32C failures are refused', async () => {
    await expect(restKms({ publicKey: { pemCrc32c: '1' } }).describe()).rejects.toThrow('KMS_INTEGRITY_INVALID');
    await expect(signer(restKms({ sign: { signatureCrc32c: '1' } })).signTransaction(CALLS, details())).rejects.toThrow('KMS_INTEGRITY_INVALID');
    await expect(signer(restKms({ sign: { verifiedDigestCrc32c: false } })).signTransaction(CALLS, details())).rejects.toThrow('KMS_INTEGRITY_INVALID');
    await expect(signer(restKms({ sign: { name: `${VERSION.slice(0, -1)}2` } })).signTransaction(CALLS, details())).rejects.toThrow('KMS_INTEGRITY_INVALID');
  });

  test('wrong algorithm, protection level, state or imported material are refused', async () => {
    await expect(restKms({ version: { algorithm: 'EC_SIGN_P256_SHA256' } }).describe()).rejects.toThrow('KMS_KEY_ALGORITHM_INVALID');
    await expect(restKms({ publicKey: { algorithm: 'EC_SIGN_P256_SHA256' } }).describe()).rejects.toThrow('KMS_KEY_ALGORITHM_INVALID');
    await expect(restKms({ version: { protectionLevel: 'SOFTWARE' } }).describe()).rejects.toThrow('KMS_KEY_PROTECTION_INVALID');
    await expect(restKms({ version: { state: 'DISABLED' } }).describe()).rejects.toThrow('KMS_KEY_NOT_ENABLED');
    await expect(restKms({ version: { importTime: '2026-01-01T00:00:00Z' } }).describe()).rejects.toThrow('KMS_KEY_IMPORTED');
  });

  test('only full key version names; strict SPKI parsing', () => {
    for (const bad of [VERSION.replace(/\/cryptoKeyVersions\/1$/, ''), VERSION.replace(/1$/, '-/latest'), VERSION.replace(/1$/, '0'), `${VERSION}/x`, ''])
      expect(() => gcpSecp256k1Kms(bad)).toThrow('KMS_CONFIG_INVALID');
    expect(pemToSec1(pemOf(PUB))).toBe(PUB);
    expect(() => pemToSec1(pemOf(PUB).replace('MFYw', 'MFkw'))).toThrow('KMS_PUBLIC_KEY_INVALID');
  });

  test('metadata token is cached and shared', async () => {
    let n = 0;
    const source = metadataTokenSource(async (url, init) => {
      expect(url).toContain('metadata.google.internal');
      expect((init?.headers as Record<string, string>)['Metadata-Flavor']).toBe('Google');
      n++;
      return new Response(JSON.stringify({ access_token: `t${n}`, expires_in: 3600 }));
    }, () => 0);
    expect(await Promise.all([source(), source()])).toEqual(['t1', 't1']);
    expect(n).toBe(1);
  });
});

describe('readLimitedJson', () => {
  test('cancels an oversized stream at the cap instead of buffering it', async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({ pull(c) { pulled++; c.enqueue(new Uint8Array(16 * 1024).fill(32)); } });
    await expect(readLimitedJson(new Response(endless))).rejects.toThrow();
    expect(pulled).toBeLessThan(10);
    await expect(readLimitedJson(new Response('{}', { headers: { 'content-length': String(1 << 20) } }))).rejects.toThrow();
    expect(await readLimitedJson(new Response('{"a":1}'))).toEqual({ a: 1 });
  });
});

describe('relayer signer selection and startup checks', () => {
  test('RELAYER_SIGNER parsing', () => {
    expect(parseRelayerSigner(undefined)).toBe('key');
    expect(parseRelayerSigner('')).toBe('key');
    expect(parseRelayerSigner('key')).toBe('key');
    expect(parseRelayerSigner('gcp-kms')).toBe('gcp-kms');
    for (const bad of ['kms', 'GCP-KMS', 'aws-kms', 'gcp-kms ']) expect(() => parseRelayerSigner(bad)).toThrow('RELAYER_SIGNER_INVALID');
    expect(parseRelayerKeyVersion(VERSION)).toBe(VERSION);
    expect(() => parseRelayerKeyVersion(undefined)).toThrow('RELAYER_KMS_KEY_VERSION_INVALID');
    expect(() => parseRelayerKeyVersion(VERSION.replace(/\/cryptoKeyVersions\/1$/, ''))).toThrow('RELAYER_KMS_KEY_VERSION_INVALID');
  });

  const chain = (pub: string | null, opts: { unavailable?: boolean; notEthAccount?: boolean } = {}) => ({
    async getClassHashAt() {
      if (opts.unavailable) throw new Error('fetch failed');
      if (pub === null) throw new RpcError({ code: 20, message: 'Contract not found' } as never, 'starknet_getClassHashAt', {});
      return OZ_ETH_ACCOUNT_CLASS_HASH;
    },
    async callContract() {
      if (opts.notEthAccount) throw new RpcError({ code: 40, message: 'Contract error' } as never, 'starknet_call', {});
      return ozEthPublicKeyCalldata(pub!);
    },
  });

  test('on-chain public key must match the KMS key', async () => {
    await assertRelayerAccountKey(chain(PUB), ACCOUNT, PUB);
    await expect(assertRelayerAccountKey(chain(OTHER_PUB), ACCOUNT, PUB)).rejects.toThrow('RELAYER_PUBLIC_KEY_MISMATCH');
    await expect(assertRelayerAccountKey(chain(null), ACCOUNT, PUB)).rejects.toThrow('RELAYER_ACCOUNT_NOT_DEPLOYED');
    await expect(assertRelayerAccountKey(chain(PUB, { notEthAccount: true }), ACCOUNT, PUB)).rejects.toThrow('RELAYER_ACCOUNT_KEY_MALFORMED');
    await expect(assertRelayerAccountKey(chain(PUB, { unavailable: true }), ACCOUNT, PUB, 2, 0)).rejects.toThrow('RELAYER_ACCOUNT_UNAVAILABLE');
    expect(sec1FromOzEthPublicKey(ozEthPublicKeyCalldata(PUB))).toBe(PUB);
    expect(() => sec1FromOzEthPublicKey(['0x1', '0x2', '0x3'])).toThrow('RELAYER_ACCOUNT_KEY_MALFORMED');
  });

  test('gcp-kms startup: refuses mismatch / undeployed with a log code; never reads a private key', async () => {
    const env = { RELAYER_SIGNER: 'gcp-kms', RELAYER_KMS_KEY_VERSION: VERSION, RELAYER_ADDRESS: ACCOUNT };
    const ok = await gcpKmsRelayerSigner({ env, provider: chain(PUB), chainId: SEPOLIA, kms: () => fakeKms(), retryMs: 0 });
    expect(await ok.getPubKey()).toBe(`0x${PUB.slice(4)}`);
    const refused = async (e: Promise<unknown>) => relayerStartupEvent(await e.then(() => null, (x) => x));
    expect(await refused(gcpKmsRelayerSigner({ env, provider: chain(OTHER_PUB), chainId: SEPOLIA, kms: () => fakeKms() }))).toBe('relayer_kms_public_key_mismatch');
    expect(await refused(gcpKmsRelayerSigner({ env, provider: chain(null), chainId: SEPOLIA, kms: () => fakeKms() }))).toBe('relayer_kms_account_not_deployed');
    expect(await refused(gcpKmsRelayerSigner({ env: { ...env, RELAYER_KMS_KEY_VERSION: 'projects/x/locations/y/keyRings/z/cryptoKeys/k' }, provider: chain(PUB), chainId: SEPOLIA, kms: () => fakeKms() }))).toBe('relayer_signer_config_invalid');
    expect(await refused(gcpKmsRelayerSigner({ env, provider: chain(PUB), chainId: SEPOLIA, kms: () => restKms({ version: { protectionLevel: 'SOFTWARE' } }) }))).toBe('relayer_kms_key_invalid');
    expect(await refused(gcpKmsRelayerSigner({ env, provider: chain(PUB), chainId: SEPOLIA, kms: () => restKms({ version: { algorithm: 'EC_SIGN_P256_SHA256' } }) }))).toBe('relayer_kms_key_invalid');
  });
});

describe('relayer-kms script', () => {
  test('describe: OZ EthAccount calldata and counterfactual address with the default salt', async () => {
    const d = await describeRelayer(fakeKms());
    expect(d.constructorCalldata).toEqual(ozEthPublicKeyCalldata(PUB));
    expect(d.salt).toBe('0x6b616d75692d72656c61796572'); // "kamui-relayer"
    expect(d.address).toBe(ACCOUNT);
    expect((await describeRelayer(fakeKms(), OZ_ETH_ACCOUNT_CLASS_HASH, '0x1')).address).not.toBe(ACCOUNT);
  });

  test('argument parsing: --yes and --allow-mainnet are explicit and deploy-only', () => {
    const env = { RELAYER_KMS_KEY_VERSION: VERSION };
    expect(parseArgs(['deploy'], env)).toMatchObject({ yes: false, allowMainnet: false, classHash: OZ_ETH_ACCOUNT_CLASS_HASH, salt: DEFAULT_RELAYER_SALT });
    expect(parseArgs(['deploy', '--yes', '--allow-mainnet'], env)).toMatchObject({ yes: true, allowMainnet: true });
    expect(() => parseArgs(['describe', '--yes'], env)).toThrow('OPERATOR_USAGE');
    expect(() => parseArgs(['send'], env)).toThrow('OPERATOR_USAGE');
    expect(() => parseArgs(['describe'], {})).toThrow('RELAYER_KMS_KEY_VERSION_INVALID');
  });
});
