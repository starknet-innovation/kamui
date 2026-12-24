import { describe, expect, test } from 'bun:test';
import { byteArray, constants, defaultDeployer, hash } from 'starknet';
import {
  ADMIN_SALT, EXECUTOR_SALT, GOOGLE_RECOVERY_AUD, JWK_REGISTRY_DEPLOYED_CLASS, KEY_WRITER_ROLE, KMS_K1_ADMIN_CLASS, c1Plan, declareRefusal, REGISTRY_SALT, REVOKER_ROLE, UDC_ADDRESS, UDC_ENTRYPOINT,
  assertReadOnlyMethod, boundsFromEstimate, governanceHandoffCalls, initializeCall, kmsAdminConstructorCalldata, mainnetRegistryConstant, maxFeeFri,
  invokeV3Hash, renounceRoleCall, setKeyCall, shortStringHex, strk, strkTransferCall, udcDeploy,
} from './mainnet-registry-plan';

// The mainnet registry-admin Cloud KMS key, version 1 (public), and what
// infra/registry-admin/gcp-admin-key.ts `describe` printed for it with salt kamui_registry_admin_v1.
const PUBLIC_KEY = '0x04d483fdd20d5faf3f4219f01e549f81e8d9c28fdfdb6bc3631d0556eff1e5e6f27c12e0ef0686d5b76b3134c1f92a8a92c18de9dc7d473e36816e6695f645ad2d';
const DESCRIBE_CALLDATA = [
  '289452698796243558753235287626960201458', '282481674086553060004656101687979639272',
  '257277860313947331896454007738664856877', '164922295018085169387032733738649422482',
];
const DESCRIBE_ADDRESS = '0x47a69bea97ed0561d974cf2ce78ef38aac07394b070a7ee96cad7596185030f';

describe('addresses', () => {
  test('salts are the expected short strings', () => {
    expect(ADMIN_SALT).toBe('0x6b616d75695f72656769737472795f61646d696e5f7631');
    expect(REGISTRY_SALT).toBe('0x6a776b5f72656769737472795f736e665f7631');
    expect(EXECUTOR_SALT).toBe('0x70726f7665725f6578656375746f725f7631'); // deploy-executor.ts
    expect(() => shortStringHex('x'.repeat(32))).toThrow();
  });

  test('the KMS admin constructor and address match the operator tooling', () => {
    expect(kmsAdminConstructorCalldata(PUBLIC_KEY).map((v) => BigInt(v).toString())).toEqual(DESCRIBE_CALLDATA);
    expect(udcDeploy(KMS_K1_ADMIN_CLASS, ADMIN_SALT, kmsAdminConstructorCalldata(PUBLIC_KEY)).address).toBe(DESCRIBE_ADDRESS);
    expect(() => kmsAdminConstructorCalldata('0x02' + 'ab'.repeat(32))).toThrow();
  });

  test('a unique = false UDC deploy matches starknet.js and a from-zero derivation', () => {
    expect(UDC_ADDRESS).toBe(constants.UDC.ADDRESS);
    expect(UDC_ENTRYPOINT).toBe(constants.UDC.ENTRYPOINT);
    const ours = udcDeploy(JWK_REGISTRY_DEPLOYED_CLASS, REGISTRY_SALT, [DESCRIBE_ADDRESS]);
    const theirs = defaultDeployer.buildDeployerCall({ classHash: JWK_REGISTRY_DEPLOYED_CLASS, salt: REGISTRY_SALT, unique: false, constructorCalldata: [DESCRIBE_ADDRESS] }, '0x1234');
    expect(BigInt(ours.address)).toBe(BigInt(theirs.addresses[0]!));
    expect(ours.call.calldata as string[]).toEqual((theirs.calls[0]!.calldata as string[]).map((v) => '0x' + BigInt(v).toString(16)));
    // unique = false: the sender plays no part, so it equals a DEPLOY_ACCOUNT-style derivation from 0.
    expect(BigInt(ours.address)).toBe(BigInt(hash.calculateContractAddressFromHash(REGISTRY_SALT, JWK_REGISTRY_DEPLOYED_CLASS, [DESCRIBE_ADDRESS], 0)));
  });

  test('the Sepolia rehearsal pin (networks.ts) is the registry the Sepolia planner derives', async () => {
    const source = await Bun.file(`${import.meta.dir}/../../../../infra/registry-admin/networks.ts`).text();
    const block = source.slice(source.indexOf('export const SEPOLIA_REHEARSAL_PINS'));
    const account = /\n  account: '(0x[0-9a-f]+)'/.exec(block)![1]!;
    const registry = /\n  registry: '(0x[0-9a-f]+)'/.exec(block)![1]!;
    expect(BigInt(udcDeploy(JWK_REGISTRY_DEPLOYED_CLASS, REGISTRY_SALT, [account]).address)).toBe(BigInt(registry));
  });

  test('component.cairo pins the registry this plan deploys', async () => {
    const source = await Bun.file(`${import.meta.dir}/../../../../contracts/src/social/component.cairo`).text();
    const registry = udcDeploy(JWK_REGISTRY_DEPLOYED_CLASS, REGISTRY_SALT, [DESCRIBE_ADDRESS]).address;
    expect(mainnetRegistryConstant(source)).toBe(registry);
  });
});

describe('calldata', () => {
  test('initialize carries the audiences as (Issuer, ByteArray) pairs', () => {
    const aud = '900868881003-lf9r4l2cb9hei61lovavrscur3gc8r3c.apps.googleusercontent.com';
    const call = initializeCall('0x1', [{ issuer: 0, aud }]);
    const ba = byteArray.byteArrayFromString(aud);
    expect((call.calldata as string[]).map(String)).toEqual(['1', '0', String(ba.data.length), ...ba.data.map((d) => BigInt(d).toString()), BigInt(ba.pending_word).toString(), String(ba.pending_word_len)]);
    expect(() => initializeCall('0x1', [])).toThrow('NO_AUDIENCES');
  });

  test('set_key is issuer, kid, 24 limbs', () => {
    const limbs = Array.from({ length: 24 }, (_, i) => BigInt(i + 1));
    const call = setKeyCall('0x1', 0, '943a3a5d7d919625a454e489b75c29adab57acba', limbs);
    expect(call.entrypoint).toBe('set_key');
    expect((call.calldata as string[]).length).toBe(1 + 4 + 24);
    expect((call.calldata as string[]).slice(-24).map(BigInt)).toEqual(limbs);
    expect(() => setKeyCall('0x1', 0, 'k', limbs.slice(1))).toThrow();
  });

  test('roles and transfers', () => {
    expect(REVOKER_ROLE).toBe(hash.getSelectorFromName('REVOKER_ROLE'));
    expect(renounceRoleCall('0x1', REVOKER_ROLE, '0xabc').calldata).toEqual([REVOKER_ROLE, '0xabc']);
    expect(strkTransferCall('0xabc', (1n << 128n) + 5n).calldata).toEqual(['0xabc', '0x5', '0x1']);
  });
});

describe('fees', () => {
  const estimate = { l1_gas_consumed: 0n, l1_gas_price: 10n, l2_gas_consumed: 100n, l2_gas_price: 3n, l1_data_gas_consumed: 7n, l1_data_gas_price: 2n, overall_fee: 314n };
  test('bounds are 1.5x amounts, 2x prices, plus the validate allowance', () => {
    const b = boundsFromEstimate(estimate, 50n);
    expect(b.l2_gas).toEqual({ max_amount: 200n, max_price_per_unit: 6n });
    expect(b.l1_data_gas).toEqual({ max_amount: 11n, max_price_per_unit: 4n });
    expect(maxFeeFri(b)).toBe(200n * 6n + 11n * 4n);
    expect(maxFeeFri(b, 1n)).toBe(200n * 7n + 11n * 4n);
  });
  test('STRK formatting', () => {
    expect(strk(1_585_624_000_000_000_000n)).toBe('1.585624');
    expect(strk(0n)).toBe('0.000000');
  });
});

test('the planner can only call read-only JSON-RPC methods', () => {
  for (const m of ['starknet_chainId', 'starknet_call', 'starknet_estimateFee', 'starknet_getClassHashAt', 'starknet_getNonce']) expect(() => assertReadOnlyMethod(m)).not.toThrow();
  for (const m of ['starknet_addInvokeTransaction', 'starknet_addDeclareTransaction', 'starknet_addDeployAccountTransaction', 'starknet_simulateTransactions', 'starknet_traceTransaction'])
    expect(() => assertReadOnlyMethod(m)).toThrow('PLANNER_METHOD_FORBIDDEN');
});

describe('invokeV3Hash, the digest the KMS admin signs', () => {
  const sender = '0x47a69bea97ed0561d974cf2ce78ef38aac07394b070a7ee96cad7596185030f';
  const registry = '0x42af5e310e393f7e83533cea62f907b8cd08eb745fef0e0243faf0b5bc1d403';
  const calls = [initializeCall(registry, [{ issuer: 0, aud: 'aud.apps.googleusercontent.com' }])];
  const bounds = {
    l1_gas: { max_amount: 0n, max_price_per_unit: 70_000_000_000_000n },
    l2_gas: { max_amount: 80_000_000n, max_price_per_unit: 44_000_000_000n },
    l1_data_gas: { max_amount: 1_500n, max_price_per_unit: 2_000n },
  };

  test('matches the hash starknet.js signs for an account (the path the operator signer uses)', async () => {
    // The operator's KMS signer signs calculateInvokeTransactionHash of the same details
    // (infra/registry-admin/gcp-kms.test.ts); a Stark signer over those details must verify
    // against this digest.
    const { Signer, ec } = await import('starknet');
    const key = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcd';
    const signature = await new Signer(key).signTransaction(calls, {
      walletAddress: sender, chainId: constants.StarknetChainId.SN_MAIN, cairoVersion: '1', nonce: 3n, version: '0x3',
      resourceBounds: bounds, tip: 0n, paymasterData: [], accountDeploymentData: [],
      nonceDataAvailabilityMode: 'L1', feeDataAvailabilityMode: 'L1',
    } as any) as unknown;
    const digest = invokeV3Hash(sender, calls, 3n, bounds);
    const [r, sValue] = Array.isArray(signature) ? signature : [(signature as { r: bigint }).r, (signature as { s: bigint }).s];
    const sig = new ec.starkCurve.Signature(BigInt(r), BigInt(sValue));
    expect(ec.starkCurve.verify(sig, digest.replace(/^0x/, '').padStart(64, '0'), ec.starkCurve.getPublicKey(key))).toBe(true);
  });

  test('a fixed vector, and every signed field changes it', () => {
    const digest = invokeV3Hash(sender, calls, 3n, bounds);
    expect(digest).toBe(KAT_INVOKE_HASH);
    expect(invokeV3Hash(sender, calls, 4n, bounds)).not.toBe(digest);
    expect(invokeV3Hash(sender, calls, 3n, { ...bounds, l2_gas: { ...bounds.l2_gas, max_amount: 80_000_001n } })).not.toBe(digest);
    expect(invokeV3Hash(sender, calls, 3n, bounds, 1n)).not.toBe(digest);
    expect(invokeV3Hash(sender, calls, 3n, bounds, 0n, '0x534e5f5345504f4c4941')).not.toBe(digest);
    expect(invokeV3Hash(sender, [...calls, calls[0]!], 3n, bounds)).not.toBe(digest);
  });
});
// Computed once from the inputs above; a change in nonce, bounds, DA mode or calldata encoding breaks it.
const KAT_INVOKE_HASH = '0x6b2e97371763bbc797c68812cf85865d5eabc9551ef3ba0b5b4a76dc03c62cb';

test('C2 hands both roles to governance and renounces the admin role last', () => {
  const registry = '0x42af5e310e393f7e83533cea62f907b8cd08eb745fef0e0243faf0b5bc1d403';
  const owner = '0x47a69bea97ed0561d974cf2ce78ef38aac07394b070a7ee96cad7596185030f';
  const calls = governanceHandoffCalls(registry, owner, '0xa11', '0xb22');
  expect(calls.map((c) => [c.entrypoint, ...(c.calldata as string[])])).toEqual([
    ['grant_role', '0x0', '0xa11'],
    ['grant_role', REVOKER_ROLE, '0xb22'],
    ['renounce_role', REVOKER_ROLE, owner],
    ['renounce_role', '0x0', owner],
  ]);
  expect(calls.every((c) => c.contractAddress === registry)).toBe(true);
  // KEY_WRITER_ROLE is never granted, renounced or revoked: the owner keeps it.
  expect(calls.some((c) => (c.calldata as string[])[0] === KEY_WRITER_ROLE)).toBe(false);
  // Governance may hold REVOKER_ROLE itself; neither holder may be the owner or zero.
  expect(() => governanceHandoffCalls(registry, owner, '0xa11', '0xa11')).not.toThrow();
  for (const [g, r] of [[owner, '0xb22'], ['0xa11', owner], ['0x0', '0xb22'], ['0xa11', '0x0']] as const)
    expect(() => governanceHandoffCalls(registry, owner, g, r)).toThrow('HANDOFF_INVALID');
});

test('kmsAdminConstructorCalldata refuses an off-curve public key', () => {
  // Same length and prefix as a real key, y changed by one: not on secp256k1.
  const offCurve = PUBLIC_KEY.slice(0, -1) + (PUBLIC_KEY.endsWith('d') ? 'e' : 'd');
  expect(() => kmsAdminConstructorCalldata(offCurve)).toThrow('KMS_PUBLIC_KEY_INVALID');
  expect(() => kmsAdminConstructorCalldata(PUBLIC_KEY)).not.toThrow();
});

describe('C1 is judged on what the registry stores, not on is_initialized alone', () => {
  const R = '0x792a';
  const limbs = (seed: bigint) => Array.from({ length: 24 }, (_, i) => seed + BigInt(i));
  const key = (kid: string, seed: bigint, stored: bigint[] | null) => ({ kid, limbs: limbs(seed), stored });
  const entrypoints = (plan: ReturnType<typeof c1Plan>) => plan.status === 'calls' ? plan.calls.map((c) => c.entrypoint) : plan.status;

  test('a fresh registry gets initialize and every key', () => {
    const plan = c1Plan(R, { initialized: false, audienceWhitelisted: false, keys: [key('a', 1n, null), key('b', 2n, null)] }, true);
    expect(entrypoints(plan)).toEqual(['initialize', 'set_key', 'set_key']);
    expect(plan).toMatchObject({ initialize: true });
  });

  test('initialized with no key stored is not done: the missing keys are planned, initialize is not repeated', () => {
    const plan = c1Plan(R, { initialized: true, audienceWhitelisted: true, keys: [key('a', 1n, null), key('b', 2n, limbs(2n))] }, false);
    expect(entrypoints(plan)).toEqual(['set_key']);
    expect(plan).toMatchObject({ initialize: false });
  });

  test('done only when initialized, the audience is whitelisted and every published key is stored unchanged', () => {
    expect(c1Plan(R, { initialized: true, audienceWhitelisted: true, keys: [key('a', 1n, limbs(1n))] }, false)).toEqual({ status: 'done' });
  });

  test('a missing audience is added by the KMS admin while it is admin, and blocks once it is not', () => {
    const content = { initialized: true, audienceWhitelisted: false, keys: [key('a', 1n, limbs(1n))] };
    const plan = c1Plan(R, content, true);
    expect(entrypoints(plan)).toEqual(['add_whitelisted']);
    expect(plan.status === 'calls' && plan.calls[0]!.calldata).toEqual((initializeCall(R, [{ issuer: 0, aud: GOOGLE_RECOVERY_AUD }]).calldata as string[]).slice(1));
    const blocked = c1Plan(R, content, false);
    expect(blocked).toMatchObject({ status: 'blocked' });
    expect((blocked as { reason: string }).reason).toContain('governance');
  });

  test('a stored key that differs from the published one blocks; it is never overwritten by a plan', () => {
    const plan = c1Plan(R, { initialized: true, audienceWhitelisted: true, keys: [key('a', 1n, limbs(9n)), key('b', 2n, null)] }, true);
    expect(plan).toMatchObject({ status: 'blocked' });
    expect((plan as { reason: string }).reason).toContain('REGISTRY_KEY_MISMATCH');
  });

  test('without Google keys nothing can be checked, so C1 is blocked, never done', () => {
    expect(c1Plan(R, { initialized: true, audienceWhitelisted: true, keys: undefined }, false)).toMatchObject({ status: 'blocked' });
    expect(c1Plan(R, { initialized: true, audienceWhitelisted: true, keys: [] }, false)).toMatchObject({ status: 'blocked' });
  });
});

describe('D is refused on a deployed registry until C1, C2 and a verified governance admin', () => {
  const ok = { registryDeployed: true, c1Done: true, c2Done: true, governanceIsAdmin: true as boolean | undefined };
  test('goes ahead before the registry exists and when everything is verified', () => {
    expect(declareRefusal({ registryDeployed: false, c1Done: false, c2Done: false, governanceIsAdmin: undefined })).toBeUndefined();
    expect(declareRefusal(ok)).toBeUndefined();
  });
  test('refused while C1 or C2 is open', () => {
    expect(declareRefusal({ ...ok, c1Done: false })).toContain('REFUSED');
    expect(declareRefusal({ ...ok, c2Done: false })).toContain('REFUSED');
  });
  test('refused while an upgrade, a key writer or a revoker removal is pending on the registry', () => {
    expect(declareRefusal({ ...ok, pending: [] })).toBeUndefined();
    expect(declareRefusal({ ...ok, pending: ['upgrade to 0xbeef'] })).toContain('pending upgrade to 0xbeef');
    expect(declareRefusal({ ...ok, pending: ['upgrade to 0xbeef', 'key writer 0xabc'] })).toContain('and a pending key writer 0xabc');
    expect(declareRefusal({ ...ok, pending: ['removal of revoker 0xdef'] })).toContain('pending removal of revoker 0xdef');
  });
  test('refused after C2 when no governance account was named, or when it is not the admin', () => {
    expect(declareRefusal({ ...ok, governanceIsAdmin: undefined })).toContain('--governance');
    expect(declareRefusal({ ...ok, governanceIsAdmin: false })).toContain('does not hold DEFAULT_ADMIN_ROLE');
  });
});
