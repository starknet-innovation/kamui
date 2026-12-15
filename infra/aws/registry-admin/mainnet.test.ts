// Mainnet (SN_MAIN) signing: explicit network, pinned key/account/registry, call allowlist, the
// strict decoding of every call, the issuer check on set_key, the planner's KMS digest known-answer
// vector, and no path from a Sepolia key or chain to a mainnet
// signature (or back). Synthetic keys and fake KMS/RPC only: nothing here contacts KMS or a chain.
import { describe, expect, test } from 'bun:test';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hexToBytes } from '@noble/curves/utils.js';
import { CallData, byteArray, constants, hash, transaction, type Call, type InvocationsSignerDetails } from 'starknet';
import { KmsK1Signer, digestBytes, k1ConstructorCalldata, type K1Provider, type Review } from './signer';
import { CHAIN_ID, MAINNET_PINS, REVOKER_ROLE, STRK, assertKeyBinding, assertMainnetCalls, decodeMainnetCalls,
  describeMainnetCalls, parseNetwork, type IssuerName, type MainnetPins } from './networks';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpIssuerKeys, HttpReadRpc, ISSUER_JWKS_URL, assertNetwork, readPrivateInput, broadcastRequest, confirmationPhrase,
  parseArgs, parseOperatorInput, preflight, prepareMainnetInput, reviewAndSign, reviewText, safeStatus,
  type IssuerKeys, type MainnetSignedArtifact, type OperatorInput, type ReadRpc } from './operator';

const MAINNET_RING = 'projects/kamui-test-project/locations/europe-west1/keyRings/kamui-registry-admin-mainnet/cryptoKeys/registry-admin/cryptoKeyVersions/1';
const SEPOLIA_RING = 'projects/kamui-test-project/locations/europe-west1/keyRings/kamui-registry-admin-sepolia/cryptoKeys/registry-admin/cryptoKeyVersions/1';
const AWS_ARN = ['arn', 'aws', 'kms', 'eu-west-1', '0'.repeat(12), 'key/00000000-0000-0000-0000-000000000000'].join(':');

/** Synthetic k1 key behind a fake provider; counts every KMS access. */
function fakeKey(keyId: string, kind: 'gcp' | 'aws' = 'gcp') {
  const secret = secp256k1.utils.randomSecretKey();
  const publicKey = `0x${Buffer.from(secp256k1.getPublicKey(secret, false)).toString('hex')}`;
  let requests = 0;
  const provider: K1Provider = {
    kind, keyId,
    async publicKey() { requests++; return publicKey; },
    async signDigest(digest) { requests++; return secp256k1.Signature.fromBytes(secp256k1.sign(digest, secret, { prehash: false })).toBytes('der'); },
  };
  return { provider, publicKey, requests: () => requests };
}
/** The production pins, except the Google audience: the planner's vector initializes with a placeholder one. */
const KAT_PINS: MainnetPins = { ...MAINNET_PINS, googleRecoveryAud: 'aud.apps.googleusercontent.com' };
/** And with the synthetic key in place of the real one (the real private key is in an HSM). */
const testPins = (publicKey: string): MainnetPins => ({ ...KAT_PINS, publicKey });
/** Synthetic governance and revoker accounts: production pins name none yet (runbook decisions 9 and 2). */
const GOVERNANCE = '0xdef', REVOKER = '0xabc';
const HANDOFF_PINS: MainnetPins = { ...MAINNET_PINS, governance: GOVERNANCE, revoker: REVOKER };
const noKms: K1Provider = { kind: 'gcp', keyId: MAINNET_RING,
  async publicKey() { throw new Error('must not contact KMS'); }, async signDigest() { throw new Error('must not contact KMS'); } };

// ---- The planner's known-answer vector (services/backend/src/scripts/mainnet-registry-plan.test.ts) ----
const KAT_INVOKE_HASH = '0x6b2e97371763bbc797c68812cf85865d5eabc9551ef3ba0b5b4a76dc03c62cb';
const KAT_CALLS: Call[] = [{ contractAddress: MAINNET_PINS.registry, entrypoint: 'initialize',
  calldata: CallData.compile([1, 0, byteArray.byteArrayFromString('aud.apps.googleusercontent.com')]) }];
const KAT_BOUNDS = {
  l1_gas: { max_amount: 0n, max_price_per_unit: 70_000_000_000_000n },
  l2_gas: { max_amount: 80_000_000n, max_price_per_unit: 44_000_000_000n },
  l1_data_gas: { max_amount: 1_500n, max_price_per_unit: 2_000n },
};
const katDetails = (chainId: string = CHAIN_ID.mainnet): InvocationsSignerDetails => ({
  walletAddress: MAINNET_PINS.account, chainId: chainId as never, cairoVersion: '1', version: '0x3', nonce: 3n, tip: 0n,
  resourceBounds: KAT_BOUNDS, paymasterData: [], accountDeploymentData: [],
  nonceDataAvailabilityMode: 'L1', feeDataAvailabilityMode: 'L1',
});
const MAX_C1 = 4n * STRK;

// ---- Issuer keys. Fixtures only: no test fetches a JWKS. ----
// A dated sample, not a pin: one RS256 key Google published on 10 December 2026 (public data), kept
// because the planner computed its `KeySet` modulus hash independently (runbook step C1, block 19279844).
const SAMPLE_KID = '943a3a5d7d919625a454e489b75c29adab57acba';
const SAMPLE_N = 'pIpnzA2ezyEERJSxiqpLBmMeIqATH-V6iuBtKIibXEyYovujrx8niqTeO6RIyXT6uDUUv0V2kJ8V_iWYFxzXY1BqK9IfcAmjg0XUDoyTVkoyLsF0gj299LH-zw5vCvy8jmamFIZKAbKcQ5hpHvSittM1vl-6vVL-i2GxyGbMA9aY6Hq15NylS1t7ELTYfQimlnvxcb7_DM0cuS5U1SfbCZMCpKhh0nrSlYds240oxpCJOV2rBahs_Ea5c7tezS1nwVC9W_E-bR9TF6BHkC_fv-E8DcWfkI_6geaJzBhINNxBfjx-w1-WUp2Jz3YYFWEfeQjxMqu-Fg6cGxwk7V16uQ';
const SAMPLE_MODULUS_HASH = '0x3f2391b684125930c3b17aafa4bd9768547af43d6a703ad55abc97a3f3e3129';
/** A second modulus of the right shape (2048 bits, odd) that no issuer publishes. */
const OTHER_N = Buffer.from(`c5${'5a'.repeat(254)}01`, 'hex').toString('base64url');
/** The planner's encoding (services/backend/src/jwk/modulus.ts `modulusLimbs`), repeated here so the decoder is tested against it. */
function limbsOf(nBase64url: string): string[] {
  const n = BigInt('0x' + Buffer.from(nBase64url, 'base64url').toString('hex'));
  const mask = (1n << 96n) - 1n;
  return Array.from({ length: 24 }, (_, i) => String((n >> (96n * BigInt(i))) & mask));
}
/** As the planner's `setKeyCall`: issuer index, ByteArray kid, 24 limbs. */
const setKey = (issuer: number, kid: string, limbs: string[]): Call => ({ contractAddress: MAINNET_PINS.registry,
  entrypoint: 'set_key', calldata: CallData.compile([issuer, byteArray.byteArrayFromString(kid), ...limbs]) });
const jwk = (kid: string, n: string, patch: Record<string, unknown> = {}) => ({ kty: 'RSA', alg: 'RS256', use: 'sig', e: 'AQAB', kid, n, ...patch });
/** Fixture JWKS per issuer; counts requests. */
function fakeIssuers(google: unknown[] = [jwk(SAMPLE_KID, SAMPLE_N), jwk('other-kid', OTHER_N)], apple: unknown[] = []) {
  const asked: IssuerName[] = [];
  const issuers: IssuerKeys = { async jwks(issuer) { asked.push(issuer); return { keys: issuer === 'Google' ? google : apple }; } };
  return { issuers, asked };
}

describe('explicit network', () => {
  test('only the literal names; no default, no chain-id spellings', () => {
    expect(parseNetwork('mainnet')).toBe('mainnet');
    expect(parseNetwork('sepolia')).toBe('sepolia');
    for (const bad of [undefined, null, '', 'Mainnet', 'SN_MAIN', CHAIN_ID.mainnet, 'main', 1])
      expect(() => parseNetwork(bad)).toThrow('KMS_NETWORK_REQUIRED');
  });
  test('a signer without a network refuses to exist', () => {
    const k = fakeKey(MAINNET_RING);
    expect(() => new KmsK1Signer(k.provider, { keyId: MAINNET_RING, publicKey: k.publicKey, accountAddress: MAINNET_PINS.account,
      classHash: MAINNET_PINS.classHash, maxFeeFri: 1n, approve: async () => true } as never)).toThrow('KMS_NETWORK_REQUIRED');
  });
  test('the CLI requires --network and never defaults it', () => {
    expect(() => parseArgs(['check', '--input', '/x'])).toThrow('OPERATOR_USAGE');
    expect(() => parseArgs(['check', '--network', 'SN_MAIN', '--input', '/x'])).toThrow('OPERATOR_NETWORK_REQUIRED');
    expect(parseArgs(['check', '--network', 'mainnet', '--input', '/x']).network).toBe('mainnet');
    expect(() => parseArgs(['sign', '--input', '/x', '--network', 'mainnet', '--output', '/y'])).toThrow('OPERATOR_USAGE');
    // The Sepolia dress rehearsal prepares too; the network still has to be named.
    expect(parseArgs(['prepare', '--network', 'sepolia', '--step', 'C1', '--plan', '/p', '--base', '/b', '--output', '/o']).network).toBe('sepolia');
    expect(() => parseArgs(['prepare', '--network', 'mainnet', '--step', 'B', '--plan', '/p', '--base', '/b', '--output', '/o'])).toThrow('OPERATOR_USAGE');
  });
  test('mainnet confirmation names the chain', () => {
    const details = { version: '0x3' } as Review['details'];
    const query = { version: '0x100000000000000000000000000000003' } as Review['details'];
    expect(confirmationPhrase({ network: 'mainnet', hash: '0x1', details } as Review)).toBe('SIGN SN_MAIN 0x1');
    expect(confirmationPhrase({ network: 'mainnet', hash: '0x1', details: query } as Review)).toBe('SIGN SN_MAIN ESTIMATE 0x1');
    expect(confirmationPhrase({ network: 'sepolia', hash: '0x1', details } as Review)).toBe('SIGN 0x1');
  });
});

describe('KMS digest known-answer test on SN_MAIN (same vector as the planner)', () => {
  test('the vector is the planner\'s, byte for byte', async () => {
    const source = await Bun.file(`${import.meta.dir}/../../../services/backend/src/scripts/mainnet-registry-plan.test.ts`).text();
    expect(source).toContain(`const KAT_INVOKE_HASH = '${KAT_INVOKE_HASH}';`);
    expect(source).toContain("initializeCall(registry, [{ issuer: 0, aud: 'aud.apps.googleusercontent.com' }])");
  });
  test('the production-pinned mainnet signer asks to sign exactly the planner hash, before any KMS access', async () => {
    let reviewed: Review | undefined;
    const signer = new KmsK1Signer(noKms, { network: 'mainnet', keyId: MAINNET_RING, publicKey: MAINNET_PINS.publicKey,
      accountAddress: MAINNET_PINS.account, classHash: MAINNET_PINS.classHash, maxFeeFri: MAX_C1,
      approve: async review => { reviewed = review; return false; } }, { mainnetPins: KAT_PINS });
    await expect(signer.signTransaction(KAT_CALLS, katDetails())).rejects.toThrow('KMS_NOT_APPROVED');
    expect(reviewed?.hash).toBe(KAT_INVOKE_HASH);
    expect(reviewed?.network).toBe('mainnet');
    expect(BigInt(reviewed!.chainId)).toBe(BigInt(constants.StarknetChainId.SN_MAIN));
  });
  test('a synthetic key signs that digest and the signature verifies against it', async () => {
    const k = fakeKey(MAINNET_RING);
    const signer = new KmsK1Signer(k.provider, { network: 'mainnet', keyId: MAINNET_RING, publicKey: k.publicKey,
      accountAddress: MAINNET_PINS.account, classHash: MAINNET_PINS.classHash, maxFeeFri: MAX_C1, approve: async () => true },
      { mainnetPins: testPins(k.publicKey) });
    const felts = await signer.signTransaction(KAT_CALLS, katDetails()) as string[];
    const r = BigInt(felts[0]) + (BigInt(felts[1]) << 128n), s = BigInt(felts[2]) + (BigInt(felts[3]) << 128n);
    expect(secp256k1.verify(new secp256k1.Signature(r, s).toBytes('compact'), digestBytes(KAT_INVOKE_HASH),
      hexToBytes(k.publicKey.slice(2)), { prehash: false })).toBe(true);
  });
});

describe('a Sepolia key or chain cannot produce a mainnet signature, and the other way round', () => {
  test('mainnet signer refuses a Sepolia chain id before review or KMS', async () => {
    const k = fakeKey(MAINNET_RING); let asked = false;
    const signer = new KmsK1Signer(k.provider, { network: 'mainnet', keyId: MAINNET_RING, publicKey: k.publicKey,
      accountAddress: MAINNET_PINS.account, classHash: MAINNET_PINS.classHash, maxFeeFri: MAX_C1,
      approve: async () => { asked = true; return true; } }, { mainnetPins: testPins(k.publicKey) });
    await expect(signer.signTransaction(KAT_CALLS, katDetails(CHAIN_ID.sepolia))).rejects.toThrow('KMS_TRANSACTION_DOMAIN_INVALID');
    expect(asked).toBe(false); expect(k.requests()).toBe(0);
  });
  test('Sepolia signer refuses a mainnet chain id before review or KMS', async () => {
    const k = fakeKey(SEPOLIA_RING); let asked = false;
    const signer = new KmsK1Signer(k.provider, { network: 'sepolia', keyId: SEPOLIA_RING, publicKey: k.publicKey,
      accountAddress: '0x123', classHash: MAINNET_PINS.classHash, maxFeeFri: MAX_C1,
      approve: async () => { asked = true; return true; } });
    const details = { ...katDetails(CHAIN_ID.mainnet), walletAddress: '0x123' };
    await expect(signer.signTransaction(KAT_CALLS, details)).rejects.toThrow('KMS_TRANSACTION_DOMAIN_INVALID');
    expect(asked).toBe(false); expect(k.requests()).toBe(0);
  });
  test('a Sepolia key ring, an AWS key or an unpinned public key cannot be a mainnet signer', () => {
    const sep = fakeKey(SEPOLIA_RING), aws = fakeKey(AWS_ARN, 'aws'), other = fakeKey(MAINNET_RING);
    const base = { network: 'mainnet' as const, accountAddress: MAINNET_PINS.account, classHash: MAINNET_PINS.classHash,
      maxFeeFri: 1n, approve: async () => true };
    // Even with test pins carrying the same synthetic key, the ring name decides.
    expect(() => new KmsK1Signer(sep.provider, { ...base, keyId: SEPOLIA_RING, publicKey: sep.publicKey },
      { mainnetPins: testPins(sep.publicKey) })).toThrow('KMS_NETWORK_KEY_MISMATCH');
    expect(() => new KmsK1Signer(aws.provider, { ...base, keyId: AWS_ARN, publicKey: aws.publicKey },
      { mainnetPins: testPins(aws.publicKey) })).toThrow('KMS_NETWORK_KEY_MISMATCH');
    // Production pins: a mainnet ring with any key but the pinned one is refused.
    expect(() => new KmsK1Signer(other.provider, { ...base, keyId: MAINNET_RING, publicKey: other.publicKey }))
      .toThrow('KMS_NETWORK_KEY_MISMATCH');
    // Pinned account and class only.
    expect(() => new KmsK1Signer(noKms, { ...base, keyId: MAINNET_RING, publicKey: MAINNET_PINS.publicKey, accountAddress: '0x123' }))
      .toThrow('KMS_NETWORK_KEY_MISMATCH');
    expect(() => new KmsK1Signer(noKms, { ...base, keyId: MAINNET_RING, publicKey: MAINNET_PINS.publicKey, classHash: '0x456' }))
      .toThrow('KMS_NETWORK_KEY_MISMATCH');
  });
  test('the mainnet key ring, key or admin account cannot be a Sepolia signer', () => {
    const k = fakeKey(MAINNET_RING);
    const base = { network: 'sepolia' as const, classHash: '0x456', maxFeeFri: 1n, approve: async () => true };
    expect(() => new KmsK1Signer(k.provider, { ...base, keyId: MAINNET_RING, publicKey: k.publicKey, accountAddress: '0x123' }))
      .toThrow('KMS_NETWORK_KEY_MISMATCH');
    const sepoliaRingWithMainnetKey = { ...noKms, keyId: SEPOLIA_RING };
    expect(() => new KmsK1Signer(sepoliaRingWithMainnetKey, { ...base, keyId: SEPOLIA_RING, publicKey: MAINNET_PINS.publicKey,
      accountAddress: '0x123' })).toThrow('KMS_NETWORK_KEY_MISMATCH');
    const sep = fakeKey(SEPOLIA_RING);
    expect(() => new KmsK1Signer(sep.provider, { ...base, keyId: SEPOLIA_RING, publicKey: sep.publicKey,
      accountAddress: MAINNET_PINS.account })).toThrow('KMS_NETWORK_KEY_MISMATCH');
  });
  test('the same transaction hashes differently per chain, so one signature never serves both', () => {
    const on = (chainId: string) => hash.calculateInvokeTransactionHash({ ...katDetails(chainId),
      senderAddress: MAINNET_PINS.account, compiledCalldata: CallData.toCalldata([]) as never,
      nonceDataAvailabilityMode: 0, feeDataAvailabilityMode: 0 } as never);
    expect(on(CHAIN_ID.mainnet)).not.toBe(on(CHAIN_ID.sepolia));
  });
  test('mainnet fee ceiling is 5 STRK whatever the input says', () => {
    expect(() => new KmsK1Signer(noKms, { network: 'mainnet', keyId: MAINNET_RING, publicKey: MAINNET_PINS.publicKey,
      accountAddress: MAINNET_PINS.account, classHash: MAINNET_PINS.classHash, maxFeeFri: 5n * STRK + 1n,
      approve: async () => true })).toThrow('KMS_CONFIG_INVALID');
  });
});

describe('mainnet call allowlist', () => {
  const R = MAINNET_PINS.registry, A = MAINNET_PINS.account, holder = '0xabc';
  const KEY_WRITER_ROLE = hash.getSelectorFromName('KEY_WRITER_ROLE');
  const handoff: Call[] = [
    { contractAddress: R, entrypoint: 'grant_role', calldata: ['0x0', '0xdef'] },
    { contractAddress: R, entrypoint: 'grant_role', calldata: [REVOKER_ROLE, holder] },
    { contractAddress: R, entrypoint: 'renounce_role', calldata: [REVOKER_ROLE, A] },
    { contractAddress: R, entrypoint: 'renounce_role', calldata: ['0x0', A] }];
  test('runbook C1 and C2 calls pass', () => {
    expect(() => assertMainnetCalls([...KAT_CALLS, setKey(0, SAMPLE_KID, limbsOf(SAMPLE_N)),
      { contractAddress: R, entrypoint: 'add_whitelisted', calldata: CallData.compile([0, byteArray.byteArrayFromString(KAT_PINS.googleRecoveryAud)]) }],
      KAT_PINS)).not.toThrow();
    expect(() => assertMainnetCalls([
      { contractAddress: R, entrypoint: 'grant_role', calldata: [REVOKER_ROLE, holder] },
      { contractAddress: R, entrypoint: 'renounce_role', calldata: [REVOKER_ROLE, A] }], HANDOFF_PINS)).not.toThrow();
    // C2: governance gets the admin role and the admin gives it up, in one transaction.
    expect(() => assertMainnetCalls(handoff, HANDOFF_PINS)).not.toThrow();
  });
  test('a role is granted only to the pinned holder, and to nobody while governance is not pinned', () => {
    const grant = (role: string, to: string): Call => ({ contractAddress: R, entrypoint: 'grant_role', calldata: [role, to] });
    // The production pins name the governance multisig, which also takes REVOKER_ROLE (decision 2).
    const GOV = '0x23d9f61bfcff1288cfe381431d39253521a3d1c5230c0b30e289798490c391';
    expect(BigInt(MAINNET_PINS.governance!)).toBe(BigInt(GOV));
    expect(MAINNET_PINS.revoker).toBeUndefined();
    expect(() => assertMainnetCalls([grant('0x0', GOV), grant(REVOKER_ROLE, GOV),
      { contractAddress: R, entrypoint: 'renounce_role', calldata: [REVOKER_ROLE, A] },
      { contractAddress: R, entrypoint: 'renounce_role', calldata: ['0x0', A] }])).not.toThrow();
    expect(() => assertMainnetCalls(handoff)).toThrow('KMS_HOLDER_MISMATCH');
    expect(() => assertMainnetCalls([grant(REVOKER_ROLE, holder)])).toThrow('KMS_HOLDER_MISMATCH');
    // With no governance pin, no grant can be signed, whoever it names.
    const unpinned: MainnetPins = { ...MAINNET_PINS, governance: undefined };
    expect(() => assertMainnetCalls([grant('0x0', GOV)], unpinned)).toThrow('KMS_GOVERNANCE_UNPINNED');
    expect(() => assertMainnetCalls([grant(REVOKER_ROLE, holder)], unpinned)).toThrow('KMS_GOVERNANCE_UNPINNED');
    // C1 does not wait for that pin.
    expect(() => assertMainnetCalls([...KAT_CALLS, setKey(0, SAMPLE_KID, limbsOf(SAMPLE_N))], KAT_PINS)).not.toThrow();
    // With the pins set, each role goes to its own holder and to no other address.
    expect(() => assertMainnetCalls([grant('0x0', '0xbad'), ...handoff.slice(1)], HANDOFF_PINS)).toThrow('KMS_HOLDER_MISMATCH');
    expect(() => assertMainnetCalls([handoff[0]!, grant(REVOKER_ROLE, '0xbad'), ...handoff.slice(2)], HANDOFF_PINS)).toThrow('KMS_HOLDER_MISMATCH');
    expect(() => assertMainnetCalls([grant('0x0', REVOKER)], HANDOFF_PINS)).toThrow('KMS_HOLDER_MISMATCH');
    expect(() => assertMainnetCalls([grant(REVOKER_ROLE, GOVERNANCE)], HANDOFF_PINS)).toThrow('KMS_HOLDER_MISMATCH');
    // Without a separate revoker pin, the revoker is the governance account.
    const one: MainnetPins = { ...MAINNET_PINS, governance: GOVERNANCE };
    expect(() => assertMainnetCalls([grant('0x0', GOVERNANCE), grant(REVOKER_ROLE, GOVERNANCE)], one)).not.toThrow();
    expect(() => assertMainnetCalls([grant(REVOKER_ROLE, REVOKER)], one)).toThrow('KMS_HOLDER_MISMATCH');
    for (const code of ['KMS_HOLDER_MISMATCH', 'KMS_GOVERNANCE_UNPINNED']) expect(safeStatus(new Error(code))).toBe(code);
  });
  test('the admin role is renounced only after it was granted in the same transaction', () => {
    expect(() => assertMainnetCalls([handoff[3]!, handoff[0]!], HANDOFF_PINS)).toThrow('KMS_OPERATION_FORBIDDEN');
    expect(() => assertMainnetCalls([handoff[1]!, handoff[2]!, handoff[3]!], HANDOFF_PINS)).toThrow('KMS_OPERATION_FORBIDDEN');
  });
  for (const [name, call] of [
    ['upgrade', { contractAddress: R, entrypoint: 'upgrade', calldata: ['0x1'] }],
    ['propose_upgrade', { contractAddress: R, entrypoint: 'propose_upgrade', calldata: ['0x1'] }],
    ['cancel_upgrade', { contractAddress: R, entrypoint: 'cancel_upgrade', calldata: [] }],
    ['propose_key_writer', { contractAddress: R, entrypoint: 'propose_key_writer', calldata: [holder] }],
    ['cancel_key_writer', { contractAddress: R, entrypoint: 'cancel_key_writer', calldata: [] }],
    ['grant_key_writer', { contractAddress: R, entrypoint: 'grant_key_writer', calldata: [] }],
    ['propose_revoker_removal', { contractAddress: R, entrypoint: 'propose_revoker_removal', calldata: [holder] }],
    ['cancel_revoker_removal', { contractAddress: R, entrypoint: 'cancel_revoker_removal', calldata: [] }],
    ['remove_revoker', { contractAddress: R, entrypoint: 'remove_revoker', calldata: [] }],
    ['DEFAULT_ADMIN_ROLE grant to the admin', { contractAddress: R, entrypoint: 'grant_role', calldata: ['0x0', A] }],
    ['DEFAULT_ADMIN_ROLE grant to zero', { contractAddress: R, entrypoint: 'grant_role', calldata: ['0x0', '0x0'] }],
    ['DEFAULT_ADMIN_ROLE renounce without a grant', { contractAddress: R, entrypoint: 'renounce_role', calldata: ['0x0', A] }],
    ['KEY_WRITER_ROLE grant', { contractAddress: R, entrypoint: 'grant_role', calldata: [KEY_WRITER_ROLE, holder] }],
    ['KEY_WRITER_ROLE renounce', { contractAddress: R, entrypoint: 'renounce_role', calldata: [KEY_WRITER_ROLE, A] }],
    ['revoke_role', { contractAddress: R, entrypoint: 'revoke_role', calldata: [REVOKER_ROLE, holder] }],
    ['REVOKER grant to the admin', { contractAddress: R, entrypoint: 'grant_role', calldata: [REVOKER_ROLE, A] }],
    ['REVOKER grant to zero', { contractAddress: R, entrypoint: 'grant_role', calldata: [REVOKER_ROLE, '0x0'] }],
    ['renounce for someone else', { contractAddress: R, entrypoint: 'renounce_role', calldata: [REVOKER_ROLE, holder] }],
    ['another contract', { contractAddress: '0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d', entrypoint: 'transfer', calldata: ['0x1', '0x1', '0x0'] }],
    ['remove_key', { contractAddress: R, entrypoint: 'remove_key', calldata: ['0'] }],
  ] as [string, Call][]) {
    test(`refuses ${name}, before review or KMS`, async () => {
      expect(() => assertMainnetCalls([...KAT_CALLS, call], KAT_PINS)).toThrow('KMS_OPERATION_FORBIDDEN');
      let asked = false;
      const signer = new KmsK1Signer(noKms, { network: 'mainnet', keyId: MAINNET_RING, publicKey: MAINNET_PINS.publicKey,
        accountAddress: A, classHash: MAINNET_PINS.classHash, maxFeeFri: MAX_C1, approve: async () => { asked = true; return true; } });
      await expect(signer.signTransaction([call], katDetails())).rejects.toThrow('KMS_OPERATION_FORBIDDEN');
      expect(asked).toBe(false);
    });
  }
  test('an empty multicall is refused', () => expect(() => assertMainnetCalls([])).toThrow('KMS_OPERATION_FORBIDDEN'));
  test('key binding helper is usable on its own', () => {
    expect(() => assertKeyBinding('mainnet', { kind: 'gcp', keyId: MAINNET_RING, publicKey: MAINNET_PINS.publicKey,
      accountAddress: A, classHash: MAINNET_PINS.classHash })).not.toThrow();
  });
});

// ---------- operator: input schema, preflight, artifact ----------
function mainnetRpc(pins: MainnetPins, overrides: Partial<Record<string, unknown>> = {}) {
  const methods: string[] = [];
  const rpc: ReadRpc = { async request(method) {
    methods.push(method);
    if (Object.hasOwn(overrides, method)) return overrides[method];
    switch (method) {
      case 'starknet_chainId': return constants.StarknetChainId.SN_MAIN;
      case 'starknet_getBlockWithTxHashes': return { block_hash: '0xabc', status: 'ACCEPTED_ON_L2' };
      case 'starknet_getClassHashAt': return pins.classHash;
      case 'starknet_call': return k1ConstructorCalldata(pins.publicKey).map(v => `0x${BigInt(v).toString(16)}`);
      case 'starknet_getNonce': return '0x3';
      default: throw new Error('unexpected method');
    }
  } };
  return { rpc, methods };
}
const wireBounds = Object.fromEntries(Object.entries(KAT_BOUNDS).map(([k, v]) =>
  [k, { max_amount: String(v.max_amount), max_price_per_unit: String(v.max_price_per_unit) }]));
function mainnetInput(publicKey: string, patch: Record<string, unknown> = {}): Record<string, unknown> {
  return { schema: 'kamui.kms-operator.v2', network: 'mainnet', provider: 'gcp', keyId: MAINNET_RING, publicKey,
    accountAddress: MAINNET_PINS.account, classHash: MAINNET_PINS.classHash, maxFeeFri: String(MAX_C1),
    rpcUrl: 'https://rpc.invalid',
    transaction: { kind: 'invoke', calls: KAT_CALLS.map(c => ({ ...c, calldata: (c.calldata as string[]).map(String) })),
      details: { walletAddress: MAINNET_PINS.account, cairoVersion: '1', chainId: CHAIN_ID.mainnet, version: '0x3', nonce: '3',
        tip: '0', resourceBounds: wireBounds, paymasterData: [], accountDeploymentData: [],
        nonceDataAvailabilityMode: 'L1', feeDataAvailabilityMode: 'L1' } }, ...patch };
}

describe('operator input', () => {
  test('mainnet needs schema v2 with an explicit network and a GCP key', () => {
    expect(parseOperatorInput(mainnetInput(MAINNET_PINS.publicKey)).network).toBe('mainnet');
    const { network: _drop, ...noNetwork } = mainnetInput(MAINNET_PINS.publicKey);
    expect(() => parseOperatorInput(noNetwork)).toThrow('OPERATOR_NETWORK_REQUIRED');
    expect(() => parseOperatorInput(mainnetInput(MAINNET_PINS.publicKey, { network: 'SN_MAIN' }))).toThrow('OPERATOR_NETWORK_REQUIRED');
    const { provider: _p, ...aws } = mainnetInput(MAINNET_PINS.publicKey, { region: 'eu-west-1', keyId: AWS_ARN });
    expect(() => parseOperatorInput(aws)).toThrow('OPERATOR_INPUT_INVALID');
  });
  test('v1 stays Sepolia: it cannot carry a mainnet chain id or network', () => {
    const v1 = { ...mainnetInput(MAINNET_PINS.publicKey), schema: 'kamui.kms-operator.v1' } as Record<string, unknown>;
    delete v1.network;
    expect(() => parseOperatorInput(v1)).toThrow('OPERATOR_DOMAIN_INVALID');
    expect(() => parseOperatorInput({ ...v1, network: 'mainnet' })).toThrow('OPERATOR_INPUT_INVALID');
  });
  test('a v2 Sepolia input cannot carry the mainnet chain id, and the CLI network must match the input', () => {
    expect(() => parseOperatorInput(mainnetInput(MAINNET_PINS.publicKey, { network: 'sepolia' }))).toThrow('OPERATOR_DOMAIN_INVALID');
    const input = parseOperatorInput(mainnetInput(MAINNET_PINS.publicKey));
    expect(() => assertNetwork(input, 'sepolia')).toThrow('OPERATOR_NETWORK_MISMATCH');
    expect(() => assertNetwork(input, 'mainnet')).not.toThrow();
  });
});

describe('operator signing on mainnet', () => {
  test('signs, returns a v2 artifact with the unsent request, and the Sepolia submitter refuses it', async () => {
    const k = fakeKey(MAINNET_RING), pins = testPins(k.publicKey), { rpc, methods } = mainnetRpc(pins);
    const input = parseOperatorInput(mainnetInput(k.publicKey));
    let phrase = '';
    const artifact = await reviewAndSign(input, { rpc, kms: k.provider, mainnetPins: pins,
      confirm: async review => { phrase = confirmationPhrase(review); return true; } }) as MainnetSignedArtifact;
    expect(artifact.schema).toBe('kamui.kms-signed.v2');
    expect(artifact.network).toBe('mainnet');
    expect(artifact.transactionHash).toBe(KAT_INVOKE_HASH);
    expect(phrase).toBe(`SIGN SN_MAIN ${KAT_INVOKE_HASH}`);
    const body = artifact.unsentRequest.params.invoke_transaction as Record<string, unknown>;
    expect(artifact.unsentRequest.method).toBe('starknet_addInvokeTransaction');
    expect(BigInt(body.sender_address as string)).toBe(BigInt(MAINNET_PINS.account));
    expect(body.signature).toEqual(artifact.signature.map(v => `0x${BigInt(v).toString(16)}`));
    expect(body.nonce).toBe('0x3');
    // Only read methods were used.
    expect(methods.every(m => !m.startsWith('starknet_add'))).toBe(true);
    // The unsent request recomputes to the signed hash; a tampered request does not.
    expect(() => broadcastRequest(input, KAT_INVOKE_HASH, artifact.signature)).not.toThrow();
    const tampered = structuredClone(input) as OperatorInput & { transaction: { details: { nonce: string } } };
    tampered.transaction.details.nonce = '4';
    expect(() => broadcastRequest(tampered, KAT_INVOKE_HASH, artifact.signature)).toThrow('OPERATOR_SIGNATURE_INVALID');
  });
  test('a query-version signature yields a validation-enabled estimate request, never an add* body', async () => {
    const k = fakeKey(MAINNET_RING), pins = testPins(k.publicKey), { rpc } = mainnetRpc(pins);
    const raw = mainnetInput(k.publicKey) as { transaction: { details: Record<string, unknown> } };
    raw.transaction.details.version = '0x100000000000000000000000000000003';
    raw.transaction.details.resourceBounds = Object.fromEntries(['l1_gas', 'l2_gas', 'l1_data_gas']
      .map(n => [n, { max_amount: '0', max_price_per_unit: '0' }]));
    let phrase = '';
    const artifact = await reviewAndSign(parseOperatorInput(raw), { rpc, kms: k.provider, mainnetPins: pins,
      confirm: async review => { phrase = confirmationPhrase(review); return true; } }) as MainnetSignedArtifact;
    expect(phrase).toBe(`SIGN SN_MAIN ESTIMATE ${artifact.transactionHash}`);
    expect(artifact.unsentRequest.method).toBe('starknet_estimateFee');
    const params = artifact.unsentRequest.params as { request: Record<string, unknown>[]; simulation_flags: unknown[] };
    expect(params.simulation_flags).toEqual([]); // validation enabled
    expect(params.request[0].version).toBe('0x100000000000000000000000000000003');
    expect(params.request[0].signature).toEqual(artifact.signature.map(v => `0x${BigInt(v).toString(16)}`));
  });
  test('a v2 input file without a valid network reports OPERATOR_NETWORK_REQUIRED', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kamui-net-'));
    try {
      const file = join(dir, 'input.json');
      const { network: _n, ...raw } = mainnetInput(MAINNET_PINS.publicKey);
      await writeFile(file, JSON.stringify(raw)); await chmod(file, 0o600);
      await expect(readPrivateInput(file)).rejects.toThrow('OPERATOR_NETWORK_REQUIRED');
      await writeFile(file, JSON.stringify({ ...raw, network: 'Mainnet' }));
      await expect(readPrivateInput(file)).rejects.toThrow('OPERATOR_NETWORK_REQUIRED');
      await writeFile(file, JSON.stringify({ ...raw, network: 'mainnet', rpcUrl: 'ftp://x' }));
      await expect(readPrivateInput(file)).rejects.toThrow('OPERATOR_PRIVATE_FILE_INVALID');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  test('a node that reports Sepolia stops a mainnet signature before KMS', async () => {
    const k = fakeKey(MAINNET_RING), pins = testPins(k.publicKey);
    const { rpc } = mainnetRpc(pins, { starknet_chainId: constants.StarknetChainId.SN_SEPOLIA });
    await expect(reviewAndSign(parseOperatorInput(mainnetInput(k.publicKey)), { rpc, kms: k.provider, mainnetPins: pins,
      confirm: async () => true })).rejects.toThrow('OPERATOR_CHAIN_MISMATCH');
    expect(k.requests()).toBe(0);
  });
  test('the operator transport cannot send a transaction', async () => {
    const rpc = new HttpReadRpc('https://rpc.invalid', (async () => { throw new Error('no network in tests'); }) as never);
    for (const method of ['starknet_addInvokeTransaction', 'starknet_addDeployAccountTransaction', 'starknet_addDeclareTransaction'])
      await expect(rpc.request(method as never, {})).rejects.toThrow('OPERATOR_RPC_METHOD_FORBIDDEN');
  });
});

describe('prepare: planner --json step to operator input, with the live nonce', () => {
  const base = { schema: 'kamui.kms-operator-base.v1', network: 'mainnet', provider: 'gcp', keyId: MAINNET_RING,
    maxFeeFri: String(MAX_C1), rpcUrl: 'https://rpc.invalid' };
  function plan(patch: Record<string, unknown> = {}) {
    return {
      network: { chainId: CHAIN_ID.mainnet, block: 1 },
      addresses: { kmsAdmin: MAINNET_PINS.account, registry: MAINNET_PINS.registry, kmsAdminPublicKey: MAINNET_PINS.publicKey },
      transactions: [
        { id: 'A', sender: '0x5', nonce: 'wallet', calls: [] },
        { id: 'C1', sender: MAINNET_PINS.account, nonce: '3', calls: KAT_CALLS, bounds: wireBounds, kmsSignsHash: KAT_INVOKE_HASH, ...patch },
        { id: 'C2', sender: MAINNET_PINS.account, nonce: '4', calls: [], kmsSignsHash: 'not derivable yet (decision, keys or estimate missing)' },
      ],
    };
  }
  test('with the production key, account and registry pins, C1 becomes a v2 input whose hash is the planner\'s', async () => {
    const { rpc, methods } = mainnetRpc(MAINNET_PINS);
    const input = await prepareMainnetInput(plan(), base, 'C1', rpc, KAT_PINS);
    expect(input.network).toBe('mainnet');
    expect(input.schema).toBe('kamui.kms-operator.v2');
    expect(input.transaction.details.nonce).toBe('3');
    expect(methods).toContain('starknet_getNonce');
    // And the signer computes the same digest for that input.
    let reviewed = '';
    await expect(reviewAndSign(input, { rpc, kms: noKms, mainnetPins: KAT_PINS, confirm: async review => { reviewed = review.hash; return false; } }))
      .rejects.toThrow('KMS_NOT_APPROVED');
    expect(reviewed).toBe(KAT_INVOKE_HASH);
  });
  test('a nonce that moved on chain means a stale plan', async () => {
    const { rpc } = mainnetRpc(MAINNET_PINS, { starknet_getNonce: '0x4' });
    await expect(prepareMainnetInput(plan(), base, 'C1', rpc, KAT_PINS)).rejects.toThrow('OPERATOR_NONCE_MISMATCH');
  });
  test('refuses a hash that does not match, a step not ready, another registry, or a Sepolia node', async () => {
    const { rpc } = mainnetRpc(MAINNET_PINS);
    await expect(prepareMainnetInput(plan({ kmsSignsHash: '0x1234' }), base, 'C1', rpc)).rejects.toThrow('OPERATOR_PLAN_HASH_MISMATCH');
    await expect(prepareMainnetInput(plan(), base, 'C2', rpc)).rejects.toThrow('OPERATOR_PLAN_NOT_READY');
    const other = plan(); other.addresses.registry = '0x1c3441b8c7423ac425cb59155dd4a261ddfb7cb3ad96ff2f531c3019c5f8237';
    await expect(prepareMainnetInput(other, base, 'C1', rpc)).rejects.toThrow('OPERATOR_PLAN_INVALID');
    await expect(prepareMainnetInput(plan(), { ...base, network: 'sepolia' }, 'C1', rpc)).rejects.toThrow('OPERATOR_INPUT_INVALID');
    const sepoliaNode = mainnetRpc(MAINNET_PINS, { starknet_chainId: constants.StarknetChainId.SN_SEPOLIA }).rpc;
    await expect(prepareMainnetInput(plan(), base, 'C1', sepoliaNode, KAT_PINS)).rejects.toThrow('OPERATOR_CHAIN_MISMATCH');
  });
});

describe('mainnet calls are decoded exactly, or refused', () => {
  const R = MAINNET_PINS.registry, A = MAINNET_PINS.account;
  const aud = MAINNET_PINS.googleRecoveryAud;
  const init = (...pairs: [number, string][]): Call => ({ contractAddress: R, entrypoint: 'initialize',
    calldata: CallData.compile([pairs.length, ...pairs.flatMap(([issuer, value]) => [issuer, byteArray.byteArrayFromString(value)])]) });
  const data = (call: Call) => call.calldata as string[];
  const refused = (call: Call, code = 'KMS_OPERATION_FORBIDDEN') => expect(() => decodeMainnetCalls([call])).toThrow(code);

  test('the encoding under test is the planner\'s, and the limb order is the registry\'s', async () => {
    const backend = `${import.meta.dir}/../../../services/backend/src`;
    expect(await Bun.file(`${backend}/jwk/modulus.ts`).text())
      .toContain('Array.from({ length: LIMBS }, (_, i) => (n >> (LIMB_BITS * BigInt(i))) & mask)');
    expect(await Bun.file(`${backend}/scripts/mainnet-registry-plan.ts`).text())
      .toContain("calldata: CallData.compile([issuer, byteArray.byteArrayFromString(kid), ...limbs])");
    expect(await Bun.file(`${import.meta.dir}/../../../contracts/src/jwt/types.cairo`).text())
      .toMatch(/pub enum Issuer \{\s+Google,\s+Apple,\s+\}/);
  });
  test('decode(encode(jwk)) round-trips a real 2048-bit modulus, with the hash the registry emits', () => {
    const [call] = decodeMainnetCalls([setKey(0, SAMPLE_KID, limbsOf(SAMPLE_N))]);
    expect(call).toEqual({ entrypoint: 'set_key', issuer: 'Google', kid: SAMPLE_KID, modulus: { bits: 2048,
      sha256: new Bun.CryptoHasher('sha256').update(Buffer.from(SAMPLE_N, 'base64url')).digest('hex'),
      n: SAMPLE_N, modulusHash: SAMPLE_MODULUS_HASH } });
    // Reversed limbs are a different number: the order is not interchangeable.
    const reversed = limbsOf(SAMPLE_N).reverse();
    expect(() => decodeMainnetCalls([setKey(0, SAMPLE_KID, reversed)])).toThrow('KMS_OPERATION_FORBIDDEN');
    expect(decodeMainnetCalls([setKey(1, 'GNCf4J83Oh', limbsOf(OTHER_N))])[0]).toMatchObject({ issuer: 'Apple', kid: 'GNCf4J83Oh', modulus: { n: OTHER_N } });
  });
  test('initialize, add_whitelisted and the role calls decode to names and strings', () => {
    expect(decodeMainnetCalls([init([0, aud]),
      { contractAddress: R, entrypoint: 'add_whitelisted', calldata: CallData.compile([0, byteArray.byteArrayFromString(aud)]) },
      { contractAddress: R, entrypoint: 'grant_role', calldata: [REVOKER_ROLE, '0xabc'] },
      { contractAddress: R, entrypoint: 'renounce_role', calldata: [REVOKER_ROLE, A] }], HANDOFF_PINS)).toEqual([
      { entrypoint: 'initialize', audiences: [{ issuer: 'Google', audience: aud }] },
      { entrypoint: 'add_whitelisted', issuer: 'Google', audience: aud },
      { entrypoint: 'grant_role', role: 'REVOKER_ROLE', holder: '0xabc' },
      { entrypoint: 'renounce_role', role: 'REVOKER_ROLE', holder: A },
    ]);
  });
  test('initialize may whitelist only the pinned Google audience', () => {
    refused(init([0, 'aud.apps.googleusercontent.com']), 'KMS_AUDIENCE_MISMATCH');
    refused(init([1, 'page.kamui.signin'], [0, `${aud}x`]), 'KMS_AUDIENCE_MISMATCH');
  });
  test('add_whitelisted takes the same pin, and an Apple audience is refused everywhere', () => {
    const add = (issuer: number, audience: string): Call => ({ contractAddress: R, entrypoint: 'add_whitelisted',
      calldata: CallData.compile([issuer, byteArray.byteArrayFromString(audience)]) });
    // The audit case: between B and C2 the KMS admin could whitelist any OAuth client.
    refused(add(0, 'attacker.apps.googleusercontent.com'), 'KMS_AUDIENCE_MISMATCH');
    refused(add(0, `${aud}x`), 'KMS_AUDIENCE_MISMATCH');
    expect(decodeMainnetCalls([add(0, aud)])).toEqual([{ entrypoint: 'add_whitelisted', issuer: 'Google', audience: aud }]);
    // No Apple audience is pinned, so none can be signed, alone or beside the Google one.
    refused(add(1, 'page.kamui.signin'), 'KMS_AUDIENCE_MISMATCH');
    refused(add(1, aud), 'KMS_AUDIENCE_MISMATCH');
    refused(init([0, aud], [1, 'page.kamui.signin']), 'KMS_AUDIENCE_MISMATCH');
    expect(safeStatus(new Error('KMS_AUDIENCE_MISMATCH'))).toBe('KMS_AUDIENCE_MISMATCH');
  });
  test('the audit case: set_key with 24 arbitrary limbs is refused before review and before KMS', async () => {
    const arbitrary: Call = { contractAddress: R, entrypoint: 'set_key', calldata: ['0', '0', '0x6b6964', '3', ...Array(24).fill('1')] };
    refused(arbitrary);
    let asked = false;
    const signer = new KmsK1Signer(noKms, { network: 'mainnet', keyId: MAINNET_RING, publicKey: MAINNET_PINS.publicKey,
      accountAddress: A, classHash: MAINNET_PINS.classHash, maxFeeFri: MAX_C1, approve: async () => { asked = true; return true; } });
    await expect(signer.signTransaction([arbitrary], katDetails())).rejects.toThrow('KMS_OPERATION_FORBIDDEN');
    expect(asked).toBe(false);
    // The operator path stops at the same place, without asking an issuer or a node.
    const k = fakeKey(MAINNET_RING), pins = testPins(k.publicKey), { rpc, methods } = mainnetRpc(pins), { issuers, asked: fetched } = fakeIssuers();
    const raw = mainnetInput(k.publicKey) as { transaction: { calls: Call[] } };
    raw.transaction.calls = [arbitrary];
    await expect(reviewAndSign(parseOperatorInput(raw), { rpc, issuers, kms: k.provider, mainnetPins: pins,
      confirm: async () => { asked = true; return true; } })).rejects.toThrow('KMS_OPERATION_FORBIDDEN');
    expect(asked).toBe(false); expect(k.requests()).toBe(0); expect(fetched).toEqual([]); expect(methods).toEqual([]);
  });
  test('a modulus that is not odd and exactly 2048 bits, or a limb over 96 bits, is refused', () => {
    const good = limbsOf(SAMPLE_N), n = BigInt('0x' + Buffer.from(SAMPLE_N, 'base64url').toString('hex'));
    const limbs = (value: bigint) => Array.from({ length: 24 }, (_, i) => String((value >> (96n * BigInt(i))) & ((1n << 96n) - 1n)));
    refused(setKey(0, SAMPLE_KID, Array(24).fill('0')));
    refused(setKey(0, SAMPLE_KID, limbs(n - 1n)));               // even
    refused(setKey(0, SAMPLE_KID, limbs(n >> 1n | 1n)));          // 2047 bits
    refused(setKey(0, SAMPLE_KID, [...good.slice(0, 22), '1', '0'])); // above 2048 bits
    refused(setKey(0, SAMPLE_KID, [String(1n << 96n), ...good.slice(1)]));
    refused(setKey(0, SAMPLE_KID, good.slice(0, 23)));            // one limb short
    refused(setKey(0, SAMPLE_KID, [...good, '0']));               // one felt too many
  });
  test('a bad issuer index, a malformed ByteArray or trailing calldata is refused', () => {
    const good = limbsOf(SAMPLE_N), ok = setKey(0, SAMPLE_KID, good);
    refused(setKey(2, SAMPLE_KID, good));
    refused({ ...ok, calldata: [String(1n << 200n), ...data(ok).slice(1)] });
    // kid "kid" is [0 words, 0x6b6964, 3]: wrong pending length, pending word too wide, 31-byte pending, short word count.
    refused({ ...ok, calldata: ['0', '0', '0x6b6964', '2', ...good] });
    refused({ ...ok, calldata: ['0', '0', '0x6b6964', '4', ...good] });
    refused({ ...ok, calldata: ['0', '0', '0x6b6964', '31', ...good] });
    refused({ ...ok, calldata: ['0', '1', '0x6b6964', '3', ...good] });
    refused({ ...ok, calldata: ['0', '1', String(1n << 248n), '0', '0', ...good] });
    refused({ ...ok, calldata: ['0', '0', '0', '0', ...good] });          // empty kid
    refused({ ...ok, calldata: ['0', '0', '0x6b2064', '3', ...good] });    // a space
    refused({ ...ok, calldata: ['0', '0', '0x6b0a64', '3', ...good] });    // a line feed
    refused({ ...ok, calldata: ['0', '0', '0x6bc364', '3', ...good] });    // not ASCII
    expect(decodeMainnetCalls([{ ...ok, calldata: ['0', '0', '0x6b6964', '3', ...good] }])[0]).toMatchObject({ kid: 'kid' });
    const whitelist: Call = { contractAddress: R, entrypoint: 'add_whitelisted', calldata: CallData.compile([0, byteArray.byteArrayFromString(aud)]) };
    expect(() => decodeMainnetCalls([whitelist])).not.toThrow();
    refused({ ...whitelist, calldata: [...data(whitelist), '0'] });
    refused({ ...whitelist, calldata: data(whitelist).slice(0, -1) });
    refused({ ...whitelist, calldata: ['1', '0', '0', '0'] });
    refused({ ...init([0, aud]), calldata: [...data(init([0, aud])), '0'] });
    refused({ ...init([0, aud]), calldata: ['2', ...data(init([0, aud])).slice(1)] });
    refused({ contractAddress: R, entrypoint: 'initialize', calldata: ['0'] });
    expect(() => decodeMainnetCalls([{ contractAddress: R, entrypoint: 'grant_role', calldata: [REVOKER_ROLE, '0xabc', '0'] }], HANDOFF_PINS)).toThrow('KMS_OPERATION_FORBIDDEN');
    // An entrypoint is looked up as an own entry of the table, never through a prototype.
    for (const entrypoint of ['constructor', 'toString', '__proto__', 'hasOwnProperty'])
      refused({ contractAddress: R, entrypoint, calldata: [] });
  });
});

describe('a mainnet set_key must carry the key its issuer publishes', () => {
  const sampleCall = () => setKey(0, SAMPLE_KID, limbsOf(SAMPLE_N));
  function inputWith(publicKey: string, calls: Call[]) {
    const raw = mainnetInput(publicKey) as { transaction: { calls: Call[] } };
    raw.transaction.calls = [...raw.transaction.calls, ...calls];
    return parseOperatorInput(raw);
  }
  test('a correct plan passes, and the review carries the decoded fields before the confirmation phrase', async () => {
    const k = fakeKey(MAINNET_RING), pins = testPins(k.publicKey), { rpc } = mainnetRpc(pins), { issuers, asked } = fakeIssuers();
    let shown: Review | undefined;
    const artifact = await reviewAndSign(inputWith(k.publicKey, [sampleCall()]), { rpc, issuers, kms: k.provider, mainnetPins: pins,
      confirm: async review => { shown = review; return true; } }) as MainnetSignedArtifact;
    expect(shown?.calls).toHaveLength(2); // the raw calls are still there
    expect(shown?.decoded).toEqual([
      { entrypoint: 'initialize', audiences: [{ issuer: 'Google', audience: 'aud.apps.googleusercontent.com' }] },
      { entrypoint: 'set_key', issuer: 'Google', kid: SAMPLE_KID, modulus: expect.objectContaining({ n: SAMPLE_N, modulusHash: SAMPLE_MODULUS_HASH }) },
    ]);
    expect(shown?.issuerCheck).toEqual([`Google kid "${SAMPLE_KID}": modulus equals the RS256 key published at ${ISSUER_JWKS_URL.Google}`]);
    const text = reviewText(shown!);
    for (const line of ['1. initialize: 1 recovery audience(s)', '     Google audience "aud.apps.googleusercontent.com"',
      `2. set_key: Google kid "${SAMPLE_KID}"`, `     n ${SAMPLE_N.slice(0, 16)}…${SAMPLE_N.slice(-16)}`,
      `     KeySet modulus_hash ${SAMPLE_MODULUS_HASH}`, `Issuer check: Google kid "${SAMPLE_KID}"`, '"entrypoint": "set_key"'])
      expect(text).toContain(line);
    expect(text).toMatch(/modulus 2048 bits, sha256 [0-9a-f]{64}\n/);
    // Before the prompt (preflight, then for the review) and again after the confirmation.
    expect(asked).toEqual(['Google', 'Google', 'Google']);
    expect(artifact.transactionHash).toBe(shown!.hash);
    expect(confirmationPhrase(shown!)).toBe(`SIGN SN_MAIN ${shown!.hash}`);
  });
  test('a modulus that differs from the published one for that kid is refused before review and KMS', async () => {
    const k = fakeKey(MAINNET_RING), pins = testPins(k.publicKey), { rpc } = mainnetRpc(pins), { issuers } = fakeIssuers();
    let asked = false;
    // OTHER_N is published, but under another kid.
    await expect(reviewAndSign(inputWith(k.publicKey, [setKey(0, SAMPLE_KID, limbsOf(OTHER_N))]), { rpc, issuers, kms: k.provider,
      mainnetPins: pins, confirm: async () => { asked = true; return true; } })).rejects.toThrow('OPERATOR_JWK_MISMATCH');
    expect(asked).toBe(false); expect(k.requests()).toBe(0);
    expect(safeStatus(new Error('OPERATOR_JWK_MISMATCH'))).toBe('OPERATOR_JWK_MISMATCH');
  });
  test('refuses a kid the issuer does not publish, publishes twice, or publishes as anything but an RS256 signing key', async () => {
    const k = fakeKey(MAINNET_RING), pins = testPins(k.publicKey), { rpc } = mainnetRpc(pins);
    const input = inputWith(k.publicKey, [sampleCall()]);
    for (const keys of [[], [jwk('other-kid', SAMPLE_N)], [jwk(SAMPLE_KID, SAMPLE_N), jwk(SAMPLE_KID, SAMPLE_N)],
      [jwk(SAMPLE_KID, SAMPLE_N, { kty: 'EC' })], [jwk(SAMPLE_KID, SAMPLE_N, { e: 'Aw' })], [jwk(SAMPLE_KID, SAMPLE_N, { alg: 'RS384' })],
      [jwk(SAMPLE_KID, SAMPLE_N, { use: 'enc' })], [jwk(SAMPLE_KID, `${SAMPLE_N}=`)], [jwk(SAMPLE_KID, SAMPLE_N, { n: 7 })], [null, 'x']])
      await expect(preflight(input, rpc, pins, fakeIssuers(keys).issuers)).rejects.toThrow('OPERATOR_JWK_MISMATCH');
    // The same kid under the other issuer is not a match: an Apple set_key is checked against Apple.
    const apple = inputWith(k.publicKey, [setKey(1, SAMPLE_KID, limbsOf(SAMPLE_N))]);
    await expect(preflight(apple, rpc, pins, fakeIssuers().issuers)).rejects.toThrow('OPERATOR_JWK_MISMATCH');
    await expect(preflight(apple, rpc, pins, fakeIssuers([], [jwk(SAMPLE_KID, SAMPLE_N)]).issuers)).resolves.toBeDefined();
  });
  test('without the issuer\'s keys nothing is signed: no source, a failed fetch or a document without keys', async () => {
    const k = fakeKey(MAINNET_RING), pins = testPins(k.publicKey), { rpc } = mainnetRpc(pins);
    const input = inputWith(k.publicKey, [sampleCall()]);
    const failing: IssuerKeys = { async jwks() { throw new Error('offline'); } }, empty: IssuerKeys = { async jwks() { return {}; } };
    for (const issuers of [undefined, failing, empty]) {
      await expect(reviewAndSign(input, { rpc, issuers, kms: k.provider, mainnetPins: pins, confirm: async () => true }))
        .rejects.toThrow('OPERATOR_JWK_UNAVAILABLE');
    }
    expect(k.requests()).toBe(0);
    // A transaction without set_key needs no issuer.
    await expect(preflight(parseOperatorInput(mainnetInput(k.publicKey)), rpc, pins)).resolves.toBeDefined();
  });
  test('a key the issuer withdraws while the prompt is open stops the signature before KMS', async () => {
    const k = fakeKey(MAINNET_RING), pins = testPins(k.publicKey), { rpc } = mainnetRpc(pins);
    let rotated = false;
    const issuers: IssuerKeys = { async jwks() { return { keys: rotated ? [jwk(SAMPLE_KID, OTHER_N)] : [jwk(SAMPLE_KID, SAMPLE_N)] }; } };
    await expect(reviewAndSign(inputWith(k.publicKey, [sampleCall()]), { rpc, issuers, kms: k.provider, mainnetPins: pins,
      confirm: async () => { rotated = true; return true; } })).rejects.toThrow('OPERATOR_JWK_MISMATCH');
    expect(k.requests()).toBe(0);
  });
  test('prepare refuses an edited plan whose hash was recomputed, and accepts the issuer\'s key', async () => {
    const base = { schema: 'kamui.kms-operator-base.v1', network: 'mainnet', provider: 'gcp', keyId: MAINNET_RING,
      maxFeeFri: String(MAX_C1), rpcUrl: 'https://rpc.invalid' };
    const { rpc } = mainnetRpc(MAINNET_PINS);
    const planWith = (key: Call) => {
      const calls = [...KAT_CALLS, key];
      // What an editor of the plan would do: recompute the hash over the edited calls.
      const kmsSignsHash = hash.calculateInvokeTransactionHash({ ...katDetails(), senderAddress: MAINNET_PINS.account,
        compiledCalldata: transaction.getExecuteCalldata(calls, '1'), nonceDataAvailabilityMode: 0, feeDataAvailabilityMode: 0 } as never);
      return { network: { chainId: CHAIN_ID.mainnet, block: 1 },
        addresses: { kmsAdmin: MAINNET_PINS.account, registry: MAINNET_PINS.registry, kmsAdminPublicKey: MAINNET_PINS.publicKey },
        transactions: [{ id: 'C1', sender: MAINNET_PINS.account, nonce: '3', calls, bounds: wireBounds, kmsSignsHash }] };
    };
    const { issuers } = fakeIssuers();
    const input = await prepareMainnetInput(planWith(sampleCall()), base, 'C1', rpc, KAT_PINS, issuers);
    expect(input.transaction.kind === 'invoke' && input.transaction.calls).toHaveLength(2);
    await expect(prepareMainnetInput(planWith(setKey(0, SAMPLE_KID, limbsOf(OTHER_N))), base, 'C1', rpc, KAT_PINS, issuers))
      .rejects.toThrow('OPERATOR_JWK_MISMATCH');
    await expect(prepareMainnetInput(planWith(sampleCall()), base, 'C1', rpc, KAT_PINS)).rejects.toThrow('OPERATOR_JWK_UNAVAILABLE');
    // With the production audience pin, the planner vector's placeholder audience is itself refused.
    await expect(prepareMainnetInput(planWith(sampleCall()), base, 'C1', rpc, MAINNET_PINS, issuers)).rejects.toThrow('KMS_AUDIENCE_MISMATCH');
  });
  test('the issuer transport fetches only the two fixed URLs, with GET and no redirect', async () => {
    const seen: [string, RequestInit][] = [];
    const send = (async (url: string, init: RequestInit) => { seen.push([url, init]);
      return new Response(JSON.stringify({ keys: [jwk(SAMPLE_KID, SAMPLE_N)] })); }) as never;
    const http = new HttpIssuerKeys(send);
    expect(await http.jwks('Google')).toEqual({ keys: [jwk(SAMPLE_KID, SAMPLE_N)] });
    await http.jwks('Apple');
    expect(seen.map(([url]) => url)).toEqual(['https://www.googleapis.com/oauth2/v3/certs', 'https://appleid.apple.com/auth/keys']);
    expect(seen.every(([, init]) => init.method === 'GET' && init.redirect === 'error' && init.body === undefined)).toBe(true);
    await expect(http.jwks('https://example.invalid/keys' as never)).rejects.toThrow('OPERATOR_JWK_UNAVAILABLE');
    await expect(http.jwks('constructor' as never)).rejects.toThrow('OPERATOR_JWK_UNAVAILABLE');
    expect(seen).toHaveLength(2);
    const failing = (status: number, body: string) => new HttpIssuerKeys((async () => new Response(body, { status })) as never);
    await expect(failing(500, '{}').jwks('Google')).rejects.toThrow('OPERATOR_JWK_UNAVAILABLE');
    await expect(failing(200, 'not json').jwks('Google')).rejects.toThrow('OPERATOR_JWK_UNAVAILABLE');
    await expect(failing(200, 'x'.repeat(256 * 1024 + 1)).jwks('Google')).rejects.toThrow('OPERATOR_JWK_UNAVAILABLE');
  });
  test('the decoded text for C2 names the role and the holder', () => {
    expect(describeMainnetCalls(decodeMainnetCalls([
      { contractAddress: MAINNET_PINS.registry, entrypoint: 'grant_role', calldata: [REVOKER_ROLE, '0xabc'] },
      { contractAddress: MAINNET_PINS.registry, entrypoint: 'renounce_role', calldata: [REVOKER_ROLE, MAINNET_PINS.account] }], HANDOFF_PINS)))
      .toEqual(['1. grant_role: REVOKER_ROLE to 0xabc', `2. renounce_role: REVOKER_ROLE by ${MAINNET_PINS.account}`]);
  });
});
