// The Sepolia dress rehearsal profile (networks.ts SEPOLIA_REHEARSAL_PINS): a Sepolia signer bound to
// the rehearsal admin gets the mainnet checks (allowlist, decoding, audience pin, issuer check, v2
// artifact with the unsent request), every other Sepolia signer keeps the legacy review-only path,
// and nothing about the rehearsal can reach mainnet. Synthetic keys, fake KMS/RPC/JWKS only.
import { describe, expect, test } from 'bun:test';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { CallData, byteArray, constants, type Call } from 'starknet';
import { KmsK1Signer, k1ConstructorCalldata, type K1Provider, type Review } from './signer';
import { CHAIN_ID, MAINNET_PINS, SEPOLIA_REHEARSAL_PINS, STRK, assertKeyBinding, pinsFor, type MainnetPins } from './networks';
import { confirmationPhrase, parseOperatorInput, prepareSepoliaRehearsalInput, reviewAndSign,
  type IssuerKeys, type MainnetSignedArtifact, type ReadRpc } from './operator';

const SEPOLIA_RING = 'projects/kamui-test-project/locations/europe/keyRings/kamui-registry-admin-sepolia/cryptoKeys/registry-admin/cryptoKeyVersions/1';
const MAINNET_RING = 'projects/kamui-test-project/locations/europe/keyRings/kamui-registry-admin-mainnet/cryptoKeys/registry-admin/cryptoKeyVersions/1';
const OTHER_SEPOLIA_RING = 'projects/kamui-test-project/locations/europe/keyRings/kamui-registry-admin-other/cryptoKeys/registry-admin/cryptoKeyVersions/1';

function fakeKey(keyId: string) {
  const secret = secp256k1.utils.randomSecretKey();
  const publicKey = `0x${Buffer.from(secp256k1.getPublicKey(secret, false)).toString('hex')}`;
  let requests = 0;
  const provider: K1Provider = { kind: 'gcp', keyId,
    async publicKey() { requests++; return publicKey; },
    async signDigest(d) { requests++; return secp256k1.Signature.fromBytes(secp256k1.sign(d, secret, { prehash: false })).toBytes('der'); } };
  return { provider, publicKey, requests: () => requests };
}
const rehearsalPins = (publicKey: string): MainnetPins => ({ ...SEPOLIA_REHEARSAL_PINS, publicKey });
function sepoliaRpc(pins: MainnetPins, nonce = '0x0'): ReadRpc {
  return { async request(method) {
    switch (method) {
      case 'starknet_chainId': return constants.StarknetChainId.SN_SEPOLIA;
      case 'starknet_getBlockWithTxHashes': return { block_hash: '0xabc', status: 'ACCEPTED_ON_L2' };
      case 'starknet_getClassHashAt': return pins.classHash;
      case 'starknet_call': return k1ConstructorCalldata(pins.publicKey).map(v => `0x${BigInt(v).toString(16)}`);
      case 'starknet_getNonce': return nonce;
      default: throw new Error('unexpected method');
    }
  } };
}
const N = Buffer.from(`c5${'5a'.repeat(254)}01`, 'hex').toString('base64url');
const limbs = (n: string) => { const v = BigInt('0x' + Buffer.from(n, 'base64url').toString('hex'));
  return Array.from({ length: 24 }, (_, i) => String((v >> (96n * BigInt(i))) & ((1n << 96n) - 1n))); };
const issuers = (keys: unknown[]): IssuerKeys => ({ async jwks() { return { keys }; } });
const published = [{ kty: 'RSA', alg: 'RS256', use: 'sig', e: 'AQAB', kid: 'k1', n: N }];
const initialize = (aud: string): Call => ({ contractAddress: SEPOLIA_REHEARSAL_PINS.registry, entrypoint: 'initialize',
  calldata: CallData.compile([1, 0, byteArray.byteArrayFromString(aud)]).map(String) });
const setKey = (kid: string, n: string): Call => ({ contractAddress: SEPOLIA_REHEARSAL_PINS.registry, entrypoint: 'set_key',
  calldata: CallData.compile([0, byteArray.byteArrayFromString(kid), ...limbs(n)]).map(String) });
const bounds = { l1_gas: { max_amount: '0', max_price_per_unit: '1' }, l2_gas: { max_amount: '1000', max_price_per_unit: '1000' },
  l1_data_gas: { max_amount: '100', max_price_per_unit: '1' } };
function input(publicKey: string, calls: Call[], patch: Record<string, unknown> = {}) {
  return parseOperatorInput({ schema: 'kamui.kms-operator.v2', network: 'sepolia', provider: 'gcp', keyId: SEPOLIA_RING, publicKey,
    accountAddress: SEPOLIA_REHEARSAL_PINS.account, classHash: SEPOLIA_REHEARSAL_PINS.classHash, maxFeeFri: String(STRK), rpcUrl: 'https://rpc.invalid',
    transaction: { kind: 'invoke', calls, details: { walletAddress: SEPOLIA_REHEARSAL_PINS.account, cairoVersion: '1',
      chainId: CHAIN_ID.sepolia, version: '0x3', nonce: '0', tip: '0', resourceBounds: bounds, paymasterData: [],
      accountDeploymentData: [], nonceDataAvailabilityMode: 'L1', feeDataAvailabilityMode: 'L1' } }, ...patch });
}

describe('which pins apply', () => {
  test('mainnet always; Sepolia only for the rehearsal admin', () => {
    expect(pinsFor('mainnet', SEPOLIA_REHEARSAL_PINS.account)).toBe(MAINNET_PINS);
    expect(pinsFor('sepolia', SEPOLIA_REHEARSAL_PINS.account)).toBe(SEPOLIA_REHEARSAL_PINS);
    expect(pinsFor('sepolia', '0x123')).toBeUndefined();
  });
  test('the rehearsal shares nothing with mainnet but the classes and salts', () => {
    for (const field of ['keyRing', 'publicKey', 'account', 'registry', 'googleRecoveryAud'] as const)
      expect(SEPOLIA_REHEARSAL_PINS[field]).not.toBe(MAINNET_PINS[field]);
    expect(SEPOLIA_REHEARSAL_PINS.classHash).toBe(MAINNET_PINS.classHash);
  });
});

describe('key binding', () => {
  const key = (keyId: string, publicKey: string, accountAddress: string) =>
    ({ kind: 'gcp' as const, keyId, publicKey, accountAddress, classHash: SEPOLIA_REHEARSAL_PINS.classHash });
  test('the rehearsal admin must use exactly the rehearsal key', () => {
    const p = SEPOLIA_REHEARSAL_PINS;
    expect(() => assertKeyBinding('sepolia', key(SEPOLIA_RING, p.publicKey, p.account))).not.toThrow();
    expect(() => assertKeyBinding('sepolia', key(OTHER_SEPOLIA_RING, p.publicKey, p.account))).toThrow('KMS_NETWORK_KEY_MISMATCH');
    expect(() => assertKeyBinding('sepolia', key(SEPOLIA_RING, fakeKey(SEPOLIA_RING).publicKey, p.account))).toThrow('KMS_NETWORK_KEY_MISMATCH');
    // The rehearsal key cannot sign as another Sepolia account either.
    expect(() => assertKeyBinding('sepolia', key(SEPOLIA_RING, p.publicKey, '0x123'))).toThrow('KMS_NETWORK_KEY_MISMATCH');
    // A binding of any kind but Cloud KMS is refused (the type allows only 'gcp'; the check stays).
    expect(() => assertKeyBinding('sepolia', { ...key(SEPOLIA_RING, p.publicKey, p.account), kind: 'aws' as 'gcp' })).toThrow('KMS_NETWORK_KEY_MISMATCH');
  });
  test('neither the rehearsal key nor its admin can be a mainnet signer', () => {
    const p = SEPOLIA_REHEARSAL_PINS;
    expect(() => assertKeyBinding('mainnet', key(SEPOLIA_RING, p.publicKey, p.account))).toThrow('KMS_NETWORK_KEY_MISMATCH');
    expect(() => assertKeyBinding('mainnet', key(MAINNET_RING, p.publicKey, MAINNET_PINS.account))).toThrow('KMS_NETWORK_KEY_MISMATCH');
  });
  test('another Sepolia account keeps the legacy path', () => {
    const k = fakeKey(OTHER_SEPOLIA_RING);
    expect(() => assertKeyBinding('sepolia', key(OTHER_SEPOLIA_RING, k.publicKey, '0x123'))).not.toThrow();
  });
});

describe('a rehearsal signature goes through every mainnet check', () => {
  test('decoded review, issuer check, v2 artifact with the unsent request, Sepolia phrase', async () => {
    const k = fakeKey(SEPOLIA_RING), pins = rehearsalPins(k.publicKey);
    let shown: Review | undefined;
    const artifact = await reviewAndSign(input(k.publicKey, [initialize(pins.googleRecoveryAud), setKey('k1', N)]),
      { rpc: sepoliaRpc(pins), issuers: issuers(published), kms: k.provider, sepoliaPins: pins,
        confirm: async review => { shown = review; return true; } }) as MainnetSignedArtifact;
    expect(shown?.decoded?.map(c => c.entrypoint)).toEqual(['initialize', 'set_key']);
    expect(shown?.issuerCheck).toHaveLength(1);
    expect(confirmationPhrase(shown!)).toBe(`SIGN SN_SEPOLIA ${shown!.hash}`);
    expect(confirmationPhrase({ ...shown!, details: { ...shown!.details, version: '0x100000000000000000000000000000003' } })).toBe(`SIGN SN_SEPOLIA ESTIMATE ${shown!.hash}`);
    expect(artifact.schema).toBe('kamui.kms-signed.v2');
    expect(artifact.network).toBe('sepolia');
    expect(artifact.unsentRequest.method).toBe('starknet_addInvokeTransaction');
  });
  test('a set_key modulus Google does not publish is refused before review and KMS', async () => {
    const k = fakeKey(SEPOLIA_RING), pins = rehearsalPins(k.publicKey);
    let asked = false;
    await expect(reviewAndSign(input(k.publicKey, [setKey('k1', N)]), { rpc: sepoliaRpc(pins), issuers: issuers([]), kms: k.provider,
      sepoliaPins: pins, confirm: async () => { asked = true; return true; } })).rejects.toThrow('OPERATOR_JWK_MISMATCH');
    expect(asked).toBe(false); expect(k.requests()).toBe(0);
  });
  test('the mainnet audience, another registry or a forbidden entrypoint is refused', async () => {
    const k = fakeKey(SEPOLIA_RING), pins = rehearsalPins(k.publicKey);
    const attempt = (calls: Call[]) => reviewAndSign(input(k.publicKey, calls), { rpc: sepoliaRpc(pins), issuers: issuers(published),
      kms: k.provider, sepoliaPins: pins, confirm: async () => true });
    await expect(attempt([initialize(MAINNET_PINS.googleRecoveryAud)])).rejects.toThrow('KMS_AUDIENCE_MISMATCH');
    await expect(attempt([{ ...setKey('k1', N), contractAddress: MAINNET_PINS.registry }])).rejects.toThrow('KMS_OPERATION_FORBIDDEN');
    await expect(attempt([{ contractAddress: pins.registry, entrypoint: 'propose_upgrade', calldata: ['1'] }])).rejects.toThrow('KMS_OPERATION_FORBIDDEN');
    expect(k.requests()).toBe(0);
  });
  test('the rehearsal fee ceiling is 5 STRK too', () => {
    const k = fakeKey(SEPOLIA_RING), pins = rehearsalPins(k.publicKey);
    expect(() => new KmsK1Signer(k.provider, { network: 'sepolia', keyId: SEPOLIA_RING, publicKey: k.publicKey, accountAddress: pins.account,
      classHash: pins.classHash, maxFeeFri: 6n * STRK, approve: async () => true }, { sepoliaPins: pins })).toThrow('KMS_CONFIG_INVALID');
  });
});

describe('prepare --network sepolia', () => {
  test('refuses a mainnet plan or a mainnet base file', async () => {
    const k = fakeKey(SEPOLIA_RING), pins = rehearsalPins(k.publicKey);
    const base = { schema: 'kamui.kms-operator-base.v1', network: 'sepolia', provider: 'gcp', keyId: SEPOLIA_RING, maxFeeFri: String(STRK), rpcUrl: 'https://rpc.invalid' };
    const plan = { network: { chainId: CHAIN_ID.mainnet }, addresses: { kmsAdmin: pins.account, registry: pins.registry, kmsAdminPublicKey: pins.publicKey }, transactions: [] };
    await expect(prepareSepoliaRehearsalInput(plan, base, 'C1', sepoliaRpc(pins), pins, issuers(published))).rejects.toThrow('OPERATOR_PLAN_INVALID');
    await expect(prepareSepoliaRehearsalInput({ ...plan, network: { chainId: CHAIN_ID.sepolia } }, { ...base, network: 'mainnet' }, 'C1',
      sepoliaRpc(pins), pins, issuers(published))).rejects.toThrow('OPERATOR_INPUT_INVALID');
  });
});
