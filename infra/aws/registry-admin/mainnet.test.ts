// Mainnet (SN_MAIN) signing: explicit network, pinned key/account/registry, call allowlist, the
// planner's KMS digest known-answer vector, and no path from a Sepolia key or chain to a mainnet
// signature (or back). Synthetic keys and fake KMS/RPC only: nothing here contacts KMS or a chain.
import { describe, expect, test } from 'bun:test';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hexToBytes } from '@noble/curves/utils.js';
import { CallData, byteArray, constants, hash, type Call, type InvocationsSignerDetails } from 'starknet';
import { KmsK1Signer, digestBytes, k1ConstructorCalldata, type K1Provider, type Review } from './signer';
import { CHAIN_ID, MAINNET_PINS, REVOKER_ROLE, STRK, assertKeyBinding, assertMainnetCalls, parseNetwork,
  type MainnetPins } from './networks';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpReadRpc, assertNetwork, readPrivateInput, broadcastRequest, confirmationPhrase, parseArgs, parseOperatorInput,
  prepareMainnetInput, reviewAndSign, type MainnetSignedArtifact, type OperatorInput, type ReadRpc } from './operator';
import { prepareSubmission } from './submit';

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
/** The production pins with the synthetic key in place of the real one (the real private key is in an HSM). */
const testPins = (publicKey: string): MainnetPins => ({ ...MAINNET_PINS, publicKey });
const noKms: K1Provider = { kind: 'gcp', keyId: MAINNET_RING,
  async publicKey() { throw new Error('must not contact KMS'); }, async signDigest() { throw new Error('must not contact KMS'); } };

// ---- The planner's known-answer vector (services/backend/src/scripts/mainnet-registry-plan.test.ts) ----
const KAT_INVOKE_HASH = '0x375e89e6af87bb0c4d531201e16115acb6de68e3b875b083de052f8e49cb4d5';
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
    expect(() => parseArgs(['prepare', '--network', 'sepolia', '--step', 'C1', '--plan', '/p', '--base', '/b', '--output', '/o'])).toThrow('OPERATOR_USAGE');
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
      approve: async review => { reviewed = review; return false; } });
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
    expect(() => assertMainnetCalls([...KAT_CALLS,
      { contractAddress: R, entrypoint: 'set_key', calldata: ['0', '1', '2'] },
      { contractAddress: R, entrypoint: 'add_whitelisted', calldata: ['1', '0', '0', '0'] }])).not.toThrow();
    expect(() => assertMainnetCalls([
      { contractAddress: R, entrypoint: 'grant_role', calldata: [REVOKER_ROLE, holder] },
      { contractAddress: R, entrypoint: 'renounce_role', calldata: [REVOKER_ROLE, A] }])).not.toThrow();
    // C2: governance gets the admin role and the admin gives it up, in one transaction.
    expect(() => assertMainnetCalls(handoff)).not.toThrow();
  });
  test('the admin role is renounced only after it was granted in the same transaction', () => {
    expect(() => assertMainnetCalls([handoff[3]!, handoff[0]!])).toThrow('KMS_OPERATION_FORBIDDEN');
    expect(() => assertMainnetCalls([handoff[1]!, handoff[2]!, handoff[3]!])).toThrow('KMS_OPERATION_FORBIDDEN');
  });
  for (const [name, call] of [
    ['upgrade', { contractAddress: R, entrypoint: 'upgrade', calldata: ['0x1'] }],
    ['propose_upgrade', { contractAddress: R, entrypoint: 'propose_upgrade', calldata: ['0x1'] }],
    ['cancel_upgrade', { contractAddress: R, entrypoint: 'cancel_upgrade', calldata: [] }],
    ['propose_key_writer', { contractAddress: R, entrypoint: 'propose_key_writer', calldata: [holder] }],
    ['cancel_key_writer', { contractAddress: R, entrypoint: 'cancel_key_writer', calldata: [] }],
    ['grant_key_writer', { contractAddress: R, entrypoint: 'grant_key_writer', calldata: [] }],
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
      expect(() => assertMainnetCalls([...KAT_CALLS, call])).toThrow('KMS_OPERATION_FORBIDDEN');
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
    // Sepolia submitter: refuses the mainnet input, and the v2 artifact even with a Sepolia input.
    expect(() => prepareSubmission(input, artifact)).toThrow('SUBMIT_NETWORK_FORBIDDEN');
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
  test('with the production pins, C1 becomes a v2 input whose hash is the planner\'s', async () => {
    const { rpc, methods } = mainnetRpc(MAINNET_PINS);
    const input = await prepareMainnetInput(plan(), base, 'C1', rpc);
    expect(input.network).toBe('mainnet');
    expect(input.schema).toBe('kamui.kms-operator.v2');
    expect(input.transaction.details.nonce).toBe('3');
    expect(methods).toContain('starknet_getNonce');
    // And the signer computes the same digest for that input.
    let reviewed = '';
    await expect(reviewAndSign(input, { rpc, kms: noKms, confirm: async review => { reviewed = review.hash; return false; } }))
      .rejects.toThrow('KMS_NOT_APPROVED');
    expect(reviewed).toBe(KAT_INVOKE_HASH);
  });
  test('a nonce that moved on chain means a stale plan', async () => {
    const { rpc } = mainnetRpc(MAINNET_PINS, { starknet_getNonce: '0x4' });
    await expect(prepareMainnetInput(plan(), base, 'C1', rpc)).rejects.toThrow('OPERATOR_NONCE_MISMATCH');
  });
  test('refuses a hash that does not match, a step not ready, another registry, or a Sepolia node', async () => {
    const { rpc } = mainnetRpc(MAINNET_PINS);
    await expect(prepareMainnetInput(plan({ kmsSignsHash: '0x1234' }), base, 'C1', rpc)).rejects.toThrow('OPERATOR_PLAN_HASH_MISMATCH');
    await expect(prepareMainnetInput(plan(), base, 'C2', rpc)).rejects.toThrow('OPERATOR_PLAN_NOT_READY');
    const other = plan(); other.addresses.registry = '0x1c3441b8c7423ac425cb59155dd4a261ddfb7cb3ad96ff2f531c3019c5f8237';
    await expect(prepareMainnetInput(other, base, 'C1', rpc)).rejects.toThrow('OPERATOR_PLAN_INVALID');
    await expect(prepareMainnetInput(plan(), { ...base, network: 'sepolia' }, 'C1', rpc)).rejects.toThrow('OPERATOR_INPUT_INVALID');
    const sepoliaNode = mainnetRpc(MAINNET_PINS, { starknet_chainId: constants.StarknetChainId.SN_SEPOLIA }).rpc;
    await expect(prepareMainnetInput(plan(), base, 'C1', sepoliaNode)).rejects.toThrow('OPERATOR_CHAIN_MISMATCH');
  });
});
