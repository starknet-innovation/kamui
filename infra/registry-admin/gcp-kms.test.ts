import { describe, expect, test } from 'bun:test';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hexToBytes } from '@noble/curves/utils.js';
import { constants, hash, stark, transaction, type InvocationsSignerDetails } from 'starknet';
import { KmsK1Signer, digestBytes, recoveryParity, type Config } from './signer';
import { GCP_KEY_VERSION, crc32c, gcpKmsProvider, tokenModeFromEnv } from './gcp-kms';
import { describeGcpAdminKey } from './gcp-admin-key';
import { operatorKms, parseOperatorInput, reviewAndSign, safeStatus, type ReadRpc } from './operator';

// Public, well-known test scalar; this is NOT a real key and never leaves the test process.
const KNOWN_SECRET = '0101010101010101010101010101010101010101010101010101010101010101';
const VERSION = 'projects/kamui-test-project/locations/europe-west1/keyRings/kamui-registry-admin-sepolia'
  + '/cryptoKeys/registry-admin/cryptoKeyVersions/1';
const TOKEN = 'synthetic-test-token-not-real';
const N = secp256k1.Point.Fn.ORDER;

function pemFor(publicKey: Uint8Array): string {
  const der = Buffer.concat([Buffer.from('3056301006072a8648ce3d020106052b8104000a034200', 'hex'), Buffer.from(publicKey)]);
  const b64 = der.toString('base64').match(/.{1,64}/g)!.join('\n');
  return `-----BEGIN PUBLIC KEY-----\n${b64}\n-----END PUBLIC KEY-----\n`;
}
type Tamper = Partial<{
  version: Record<string, unknown>; publicKey: Record<string, unknown>; sign: Record<string, unknown>;
  highS: boolean; status: number;
}>;
/** Simulates the three Cloud KMS REST calls used by the provider, backed by noble/curves. */
function fakeKms(secretInput: string | Uint8Array = KNOWN_SECRET, tamper: Tamper = {}) {
  // noble 2 takes secret keys as bytes only.
  const secret = typeof secretInput === 'string' ? hexToBytes(secretInput.replace(/^0x/, '')) : secretInput;
  const publicKey = secp256k1.getPublicKey(secret, false);
  const pem = pemFor(publicKey);
  const requests: { url: string; method: string; headers: Record<string, string>; body?: any }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, method: String(init.method), headers, body });
    expect(init.redirect).toBe('error');
    if (tamper.status) return new Response('{"error":{"message":"PRIVATE provider detail"}}', { status: tamper.status });
    const path = url.slice('https://cloudkms.googleapis.com/v1/'.length);
    let out: Record<string, unknown>;
    if (path === VERSION) {
      out = { name: VERSION, state: 'ENABLED', protectionLevel: 'HSM', algorithm: 'EC_SIGN_SECP256K1_SHA256',
        ...tamper.version };
    } else if (path === `${VERSION}/publicKey`) {
      out = { name: VERSION, pem, pemCrc32c: String(crc32c(new TextEncoder().encode(pem))),
        algorithm: 'EC_SIGN_SECP256K1_SHA256', protectionLevel: 'HSM', ...tamper.publicKey };
    } else if (path === `${VERSION}:asymmetricSign` && init.method === 'POST') {
      const digest = Buffer.from(body.digest.sha256, 'base64');
      const verified = String(crc32c(digest)) === body.digestCrc32c;
      let sig: InstanceType<typeof secp256k1.Signature> = secp256k1.Signature.fromBytes(secp256k1.sign(digest, secret, { prehash: false }));
      if (tamper.highS) sig = new secp256k1.Signature(sig.r, N - sig.s);
      const der = Buffer.from(sig.toBytes('der'));
      out = { name: VERSION, signature: der.toString('base64'), signatureCrc32c: String(crc32c(der)),
        verifiedDigestCrc32c: verified, protectionLevel: 'HSM', ...tamper.sign };
    } else return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const provider = gcpKmsProvider(VERSION, { fetch: fetcher, tokenSource: async () => TOKEN });
  return { provider, requests, publicKey: `0x${Buffer.from(publicKey).toString('hex')}` };
}
function limbs(felts: string[]) {
  return { r: BigInt(felts[0]) + (BigInt(felts[1]) << 128n), s: BigInt(felts[2]) + (BigInt(felts[3]) << 128n) };
}
function signerFor(f: ReturnType<typeof fakeKms>, approve: Config['approve'] = async () => true) {
  return new KmsK1Signer(f.provider, { network: 'sepolia', keyId: VERSION, publicKey: f.publicKey, accountAddress: '0x123',
    classHash: '0x456', maxFeeFri: 1000n, approve });
}
const details: InvocationsSignerDetails = {
  walletAddress: '0x123', chainId: constants.StarknetChainId.SN_SEPOLIA, cairoVersion: '1', version: '0x3',
  nonce: 1, tip: 0, resourceBounds: { l1_gas: { max_amount: 2n, max_price_per_unit: 3n },
    l2_gas: { max_amount: 4n, max_price_per_unit: 5n }, l1_data_gas: { max_amount: 6n, max_price_per_unit: 7n } },
  paymasterData: [], accountDeploymentData: [], nonceDataAvailabilityMode: 'L1', feeDataAvailabilityMode: 'L1',
};
const calls = [{ contractAddress: '0xabc', entrypoint: 'set_key', calldata: ['1', '2'] }];

describe('GCP Cloud KMS k1 provider', () => {
  test('CRC32C matches the Castagnoli check value', () => {
    expect(crc32c(new TextEncoder().encode('123456789'))).toBe(0xe3069283);
    expect(crc32c(new Uint8Array())).toBe(0);
  });

  test('known-answer: fixed key signs a fixed Starknet hash into account-verifiable low-s limbs', async () => {
    const f = fakeKms();
    expect(f.publicKey).toBe('0x041b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f'
      + '70beaf8f588b541507fed6a642c5ab42dfdf8120a7f639de5122d47a69a8e8d1');
    const digestHex = '0x123456789abcdef';
    const felts = await signerFor(f)['sign']({ kind: 'invoke', hash: digestHex, account: '0x123',
      chainId: details.chainId, maxFeeFri: '68', details, calls } as any);
    // RFC 6979 makes this deterministic; pin it as a regression vector.
    expect(felts).toEqual(KAT_FELTS);
    const { r, s } = limbs(felts);
    expect(s <= N / 2n).toBe(true);
    // Exactly what Cairo's secp256k1 verification checks: (r, s) over the raw 32-byte hash.
    expect(secp256k1.verify(new secp256k1.Signature(r, s).toBytes('compact'), digestBytes(digestHex), hexToBytes(f.publicKey.slice(2)), { prehash: false })).toBe(true);
    expect(recoveryParity(r, s, digestBytes(digestHex), f.publicKey)).toBe(KAT_PARITY);
  });

  test('signs the exact invoke hash via digest.sha256 with CRC32C and a bearer token', async () => {
    const f = fakeKms();
    const felts = await signerFor(f).signTransaction(calls, details) as string[];
    const expected = hash.calculateInvokeTransactionHash({ ...details, senderAddress: details.walletAddress,
      compiledCalldata: transaction.getExecuteCalldata(calls, '1'),
      nonceDataAvailabilityMode: stark.intDAM(details.nonceDataAvailabilityMode),
      feeDataAvailabilityMode: stark.intDAM(details.feeDataAvailabilityMode) });
    const sign = f.requests.find(r => r.url.endsWith(':asymmetricSign'))!;
    expect(Buffer.from(sign.body.digest.sha256, 'base64')).toEqual(Buffer.from(digestBytes(expected)));
    expect(Object.keys(sign.body).sort()).toEqual(['digest', 'digestCrc32c']);
    expect(Object.keys(sign.body.digest)).toEqual(['sha256']);
    expect(sign.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(f.requests.map(r => `${r.method} ${r.url.split('/').pop()}`)).toEqual(
      ['GET 1', 'GET publicKey', 'POST 1:asymmetricSign']);
    const { r, s } = limbs(felts);
    expect(secp256k1.verify(new secp256k1.Signature(r, s).toBytes('compact'), digestBytes(expected), hexToBytes(f.publicKey.slice(2)), { prehash: false })).toBe(true);
  });

  test('high-s KMS signatures are normalised to low-s', async () => {
    const f = fakeKms(KNOWN_SECRET, { highS: true });
    const der = await f.provider.signDigest(digestBytes('0x42'));
    expect(secp256k1.Signature.fromBytes(der, 'der').s > N / 2n).toBe(true);
    const { r, s } = limbs(await signerFor(f).signTransaction(calls, details) as string[]);
    expect(s <= N / 2n).toBe(true);
    expect(r).toBeGreaterThan(0n);
  });

  const cases: [string, Tamper, string][] = [
    ['bad public key CRC', { publicKey: { pemCrc32c: '1' } }, 'KMS_INTEGRITY_INVALID'],
    ['missing public key CRC', { publicKey: { pemCrc32c: undefined } }, 'KMS_INTEGRITY_INVALID'],
    ['bad signature CRC', { sign: { signatureCrc32c: '12345' } }, 'KMS_INTEGRITY_INVALID'],
    ['digest CRC not verified', { sign: { verifiedDigestCrc32c: false } }, 'KMS_INTEGRITY_INVALID'],
    ['sign response for another version', { sign: { name: VERSION.replace(/1$/, '2') } }, 'KMS_INTEGRITY_INVALID'],
    ['wrong algorithm', { version: { algorithm: 'EC_SIGN_P256_SHA256' } }, 'KMS_KEY_METADATA_INVALID'],
    ['wrong public key algorithm', { publicKey: { algorithm: 'EC_SIGN_P256_SHA256' } }, 'KMS_KEY_METADATA_INVALID'],
    ['software protection level', { version: { protectionLevel: 'SOFTWARE' } }, 'KMS_KEY_METADATA_INVALID'],
    ['external protection level', { version: { protectionLevel: 'EXTERNAL' } }, 'KMS_KEY_METADATA_INVALID'],
    ['disabled version', { version: { state: 'DISABLED' } }, 'KMS_KEY_METADATA_INVALID'],
    ['other version name', { version: { name: VERSION.replace(/1$/, '2') } }, 'KMS_KEY_METADATA_INVALID'],
    ['HTTP error body is not surfaced', { status: 403 }, 'KMS_PUBLIC_KEY_UNAVAILABLE'],
  ];
  for (const [name, tamper, code] of cases) {
    test(`fails closed: ${name}`, async () => {
      const f = fakeKms(KNOWN_SECRET, tamper);
      await expect(signerFor(f).signTransaction(calls, details)).rejects.toThrow(new RegExp(`^${code}$`));
      expect(safeStatus(new Error(code))).toBe(code);
    });
  }

  test('a provider returning the pinned point in uppercase hex still matches', async () => {
    const f = fakeKms();
    const upper = { ...f.provider, keyId: f.provider.keyId, publicKey: async () => `0x${(await f.provider.publicKey()).slice(2).toUpperCase()}` };
    const signer = new KmsK1Signer(upper, { network: 'sepolia', keyId: VERSION, publicKey: f.publicKey, accountAddress: '0x123',
      classHash: '0x456', maxFeeFri: 1000n, approve: async () => true });
    expect(await signer.getPubKey()).toBe(`0x${f.publicKey.toLowerCase().slice(4)}`);
  });

  test('public key that differs from the pinned key is refused before signing', async () => {
    const f = fakeKms(), other = fakeKms('02'.repeat(32));
    const signer = new KmsK1Signer(f.provider, { network: 'sepolia', keyId: VERSION, publicKey: other.publicKey, accountAddress: '0x123',
      classHash: '0x456', maxFeeFri: 1000n, approve: async () => true });
    await expect(signer.signTransaction(calls, details)).rejects.toThrow('KMS_PUBLIC_KEY_MISMATCH');
    expect(f.requests.some(r => r.url.endsWith(':asymmetricSign'))).toBe(false);
  });

  test('signature from another key fails recovery/verification', async () => {
    const f = fakeKms(), other = fakeKms('02'.repeat(32));
    const provider = { ...f.provider, signDigest: other.provider.signDigest };
    const signer = new KmsK1Signer(provider, { network: 'sepolia', keyId: VERSION, publicKey: f.publicKey, accountAddress: '0x123',
      classHash: '0x456', maxFeeFri: 1000n, approve: async () => true });
    await expect(signer.signTransaction(calls, details)).rejects.toThrow('KMS_SIGNATURE_INVALID');
  });

  test('review rejection never requests a token or contacts KMS', async () => {
    let tokens = 0;
    const provider = gcpKmsProvider(VERSION, { fetch: (() => { throw new Error('must not fetch'); }) as any,
      tokenSource: async () => { tokens++; return TOKEN; } });
    const signer = new KmsK1Signer(provider, { network: 'sepolia', keyId: VERSION, publicKey: fakeKms().publicKey,
      accountAddress: '0x123', classHash: '0x456', maxFeeFri: 1000n, approve: async () => false });
    await expect(signer.signTransaction(calls, details)).rejects.toThrow('KMS_NOT_APPROVED');
    expect(tokens).toBe(0);
  });

  test('token failures are sanitized and the token is cached briefly', async () => {
    const failing = gcpKmsProvider(VERSION, { tokenSource: async () => { throw new Error(`secret ${TOKEN}`); } });
    await expect(failing.publicKey()).rejects.toThrow(/^KMS_TOKEN_UNAVAILABLE$/);
    let tokens = 0, clock = 0;
    const counted = gcpKmsProvider(VERSION, { fetch: (async (u: string, i: RequestInit) => {
      expect((i.headers as Record<string, string>).authorization).toBe(`Bearer t${tokens}`);
      return new Response('{"name":"x"}'); }) as any, now: () => clock, tokenSource: async () => `t${++tokens}` });
    await expect(counted.publicKey()).rejects.toThrow('KMS_KEY_METADATA_INVALID');
    await expect(counted.publicKey()).rejects.toThrow('KMS_KEY_METADATA_INVALID');
    expect(tokens).toBe(1);
    clock = 5 * 60_000 + 1;
    await expect(counted.publicKey()).rejects.toThrow('KMS_KEY_METADATA_INVALID');
    expect(tokens).toBe(2);
  });

  test('the cached token is dropped on expiry even while idle', async () => {
    const timers: Array<{ fn: () => void; ms: number }> = [];
    let tokens = 0;
    const provider = gcpKmsProvider(VERSION, { fetch: (async (u: string, i: RequestInit) => {
      expect((i.headers as Record<string, string>).authorization).toBe(`Bearer t${tokens}`);
      return new Response('{"name":"x"}'); }) as any, now: () => 0,
      setTimer: (fn, ms) => { timers.push({ fn, ms }); }, tokenSource: async () => `t${++tokens}` });
    await expect(provider.publicKey()).rejects.toThrow('KMS_KEY_METADATA_INVALID');
    expect(timers.map(t => t.ms)).toEqual([5 * 60_000]);
    timers[0]!.fn(); // expiry fires with no request in between: the token reference is gone
    await expect(provider.publicKey()).rejects.toThrow('KMS_KEY_METADATA_INVALID');
    expect(tokens).toBe(2);
  });

  test('oversized responses are refused while streaming, without buffering them whole', async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({ pull(controller) { pulled++; controller.enqueue(new Uint8Array(16 * 1024).fill(32)); } });
    const big = gcpKmsProvider(VERSION, { tokenSource: async () => TOKEN,
      fetch: (async () => new Response(endless, { status: 200 })) as any });
    await expect(big.publicKey()).rejects.toThrow(/^KMS_PUBLIC_KEY_UNAVAILABLE$/);
    expect(pulled).toBeLessThan(10);
    const declared = gcpKmsProvider(VERSION, { tokenSource: async () => TOKEN,
      fetch: (async () => new Response('{}', { status: 200, headers: { 'content-length': String(10 * 1024 * 1024) } })) as any });
    await expect(declared.publicKey()).rejects.toThrow(/^KMS_PUBLIC_KEY_UNAVAILABLE$/);
  });

  test('key version names are validated strictly', () => {
    expect(GCP_KEY_VERSION.test(VERSION)).toBe(true);
    for (const bad of [
      VERSION.replace(/\/cryptoKeyVersions\/1$/, ''),
      VERSION.replace(/1$/, '0'),
      VERSION.replace(/1$/, 'latest'),
      `${VERSION}/publicKey`,
      `//cloudkms.googleapis.com/${VERSION}`,
      VERSION.replace('kamui-test-project', 'Bad_Project'),
      VERSION.replace('registry-admin/', 'registry-admin/../'),
      `${VERSION}?alt=json`,
      ['arn', 'aws', 'kms', 'eu-west-1', '0'.repeat(12), 'key/00000000-0000-0000-0000-000000000000'].join(':'),
    ]) {
      expect(GCP_KEY_VERSION.test(bad)).toBe(false);
      expect(() => gcpKmsProvider(bad, { tokenSource: async () => TOKEN })).toThrow('KMS_CONFIG_INVALID');
    }
    expect(() => new KmsK1Signer(fakeKms().provider, { network: 'sepolia', keyId: VERSION.replace(/1$/, '2'), publicKey: fakeKms().publicKey,
      accountAddress: '0x123', classHash: '0x456', maxFeeFri: 1n, approve: async () => true })).toThrow('KMS_CONFIG_INVALID');
    expect(tokenModeFromEnv({})).toBe('gcloud');
    expect(tokenModeFromEnv({ KAMUI_GCP_TOKEN_SOURCE: 'adc' })).toBe('adc');
    expect(() => tokenModeFromEnv({ KAMUI_GCP_TOKEN_SOURCE: 'env' })).toThrow('KMS_CONFIG_INVALID');
  });

  test('describe derives constructor calldata and the counterfactual admin address', async () => {
    const f = fakeKms();
    const out = await describeGcpAdminKey(f.provider, '0x456', '0x9');
    expect(out.publicKey).toBe(f.publicKey);
    expect(out.accountAddress).toBe(hash.calculateContractAddressFromHash('0x9', '0x456', out.constructorCalldata, 0));
    const x = BigInt(`0x${f.publicKey.slice(4, 68)}`);
    expect(BigInt(out.constructorCalldata[0]) + (BigInt(out.constructorCalldata[1]) << 128n)).toBe(x);
    expect(f.requests.every(r => r.method === 'GET')).toBe(true);
  });
});

describe('operatorKms', () => {
  test('takes the token mode from the supplied env, not process.env', () => {
    const gcp = { provider: 'gcp', keyId: VERSION } as any;
    expect(() => operatorKms(gcp, { KAMUI_GCP_TOKEN_SOURCE: 'bogus' })).toThrow('KMS_CONFIG_INVALID');
    expect(() => operatorKms(gcp, { KAMUI_GCP_TOKEN_SOURCE: 'adc' })).not.toThrow();
    expect(tokenModeFromEnv({ KAMUI_GCP_TOKEN_SOURCE: 'adc' })).toBe('adc');
  });
});

describe('operator flow with provider "gcp"', () => {
  function input(extra: Record<string, unknown> = {}) {
    return { schema: 'kamui.kms-operator.v1', provider: 'gcp', keyId: VERSION, publicKey: fakeKms().publicKey,
      accountAddress: '0x123', classHash: '0x456', maxFeeFri: '1000', rpcUrl: 'https://rpc.invalid',
      transaction: { kind: 'invoke', calls: [{ contractAddress: '0x789', entrypoint: 'set_key', calldata: ['1', '2'] }],
        details: { walletAddress: '0x123', cairoVersion: '1', chainId: constants.StarknetChainId.SN_SEPOLIA,
          version: '0x3', nonce: '7', tip: '0', resourceBounds: {
            l1_gas: { max_amount: '2', max_price_per_unit: '3' }, l2_gas: { max_amount: '4', max_price_per_unit: '5' },
            l1_data_gas: { max_amount: '6', max_price_per_unit: '7' } }, paymasterData: [], accountDeploymentData: [],
          nonceDataAvailabilityMode: 'L1', feeDataAvailabilityMode: 'L1' } }, ...extra };
  }
  test('schema: provider "gcp" is required, forbids region and requires a key version name', () => {
    expect(parseOperatorInput(input()).provider).toBe('gcp');
    expect(() => parseOperatorInput(input({ region: 'europe-west1' }))).toThrow('OPERATOR_INPUT_INVALID');
    expect(() => parseOperatorInput(input({ keyId: VERSION.replace(/\/cryptoKeyVersions\/1$/, '') }))).toThrow('OPERATOR_INPUT_INVALID');
    expect(() => parseOperatorInput(input({ provider: 'azure' }))).toThrow('OPERATOR_INPUT_INVALID');
    // The removed AWS provider: an input without `provider`, or with `provider: "aws"`, is refused.
    const arn = ['arn', 'aws', 'kms', 'eu-west-1', '0'.repeat(12), 'key/00000000-0000-0000-0000-000000000000'].join(':');
    const { provider, ...aws } = input({ region: 'eu-west-1', keyId: arn });
    expect(() => parseOperatorInput(aws)).toThrow('OPERATOR_INPUT_INVALID');
    expect(() => parseOperatorInput({ ...aws, provider: 'aws' })).toThrow('OPERATOR_INPUT_INVALID');
    const { provider: _p, ...noProvider } = input();
    expect(() => parseOperatorInput(noProvider)).toThrow('OPERATOR_INPUT_INVALID');
  });
  test('preflight + review + GCP signature produce a verifiable artifact without KMS references', async () => {
    const f = fakeKms();
    const parsed = parseOperatorInput(input());
    const signer = signerFor(f);
    const key = signer.constructorCalldata();
    const rpc: ReadRpc = { async request(method) {
      switch (method) {
        case 'starknet_chainId': return constants.StarknetChainId.SN_SEPOLIA;
        case 'starknet_getBlockWithTxHashes': return { block_hash: '0xb10c', status: 'ACCEPTED_ON_L2' };
        case 'starknet_getClassHashAt': return '0x456';
        case 'starknet_call': return key.map(v => `0x${BigInt(v).toString(16)}`);
        case 'starknet_getNonce': return '0x7';
        default: throw new Error('unexpected');
      }
    } };
    const artifact = await reviewAndSign(parsed, { rpc, kms: f.provider, confirm: async () => true });
    const { r, s } = limbs(artifact.signature);
    expect(secp256k1.verify(new secp256k1.Signature(r, s).toBytes('compact'), digestBytes(artifact.transactionHash), hexToBytes(f.publicKey.slice(2)), { prehash: false })).toBe(true);
    const serialized = JSON.stringify(artifact);
    expect(serialized).not.toContain(VERSION); expect(serialized).not.toContain('projects/');
    expect(serialized).not.toContain(TOKEN);
  });
});

// Filled from the deterministic RFC 6979 signature of digest 0x123456789abcdef under KNOWN_SECRET.
const KAT_FELTS = ['0x80772a74052362b796d701a7f3734a87', '0xeefe58d42acd5dc2ff873498191aa199',
  '0xa6736fc36aa3bc41101e3bf0450e004f', '0x75e742362a37c64c12fb89733090466c'];
const KAT_PARITY: 0 | 1 = 1;
