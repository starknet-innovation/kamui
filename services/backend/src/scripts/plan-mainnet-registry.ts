// Read-only planner for the Foundation-owned JwkRegistry on Starknet mainnet, its KmsK1Admin owner,
// the KamuiAccount class that pins it and the ProverExecutor (contracts/docs/mainnet-foundation-registry.md).
//
// It prints every transaction of the runbook UNSIGNED: sender, calls, calldata, the counterfactual
// addresses, a fee estimate (starknet_estimateFee with SKIP_VALIDATE at a fixed block) and, for the
// KMS-signed admin transactions, the V3 transaction hash Cloud KMS would sign for the printed bounds.
//
// It cannot send anything: it imports no Account, holds no key, contacts no KMS, and its only
// network access to the chain is `rpc()` below, which refuses every JSON-RPC method outside
// READ_ONLY_METHODS (no starknet_add*Transaction). It refuses any chain but SN_MAIN.
//
//   bun run src/scripts/plan-mainnet-registry.ts [--rpc URL] [--dev-wallet 0x..] [--revoker 0x..]
//     [--relayer 0x..] [--public-key 0x04..] [--json /abs/path/plan.json]
//
// Needs `scarb build` (default features = mainnet) in contracts/ first.

import { hash, json, type Call } from 'starknet';
import { filterEligibleKeys, modulusHash } from '../jwk/modulus';
import { fetchJwks } from '../jwk/verification';
import {
  ADMIN_SALT, DEFAULT_ADMIN_ROLE, EXECUTOR_SALT, GOOGLE_ISS, GOOGLE_RECOVERY_AUD, JWK_REGISTRY_CLASS, KMS_K1_ADMIN_CLASS,
  REGISTRY_SALT, REVOKER_ROLE, SN_MAIN_CHAIN_ID, UDC_ADDRESS, assertReadOnlyMethod, boundsFromEstimate, executeCalldata,
  grantRoleCall, initializeCall, invokeV3Hash, kmsAdminConstructorCalldata, mainnetRegistryConstant, maxFeeFri,
  renounceRoleCall, setKeyCall, strk, strkTransferCall, udcDeploy, type Bounds, type FeeEstimate,
} from './mainnet-registry-plan';

const CONTRACTS = `${import.meta.dir}/../../../../contracts`;
const ARTIFACTS = `${CONTRACTS}/target/dev`;
const DEFAULT_RPC = 'https://mainnet.nodes.starknet.org/rpc/v0_10';

/**
 * The secp256k1 public key of the mainnet registry-admin Cloud KMS key version 1, read 10 December
 * 2026 with `infra/aws/registry-admin/gcp-admin-key.ts describe` and cross-checked with
 * `gcloud kms keys versions get-public-key`. Public: it goes on chain in the admin's constructor.
 */
const MAINNET_ADMIN_PUBLIC_KEY =
  '0x04d483fdd20d5faf3f4219f01e549f81e8d9c28fdfdb6bc3631d0556eff1e5e6f27c12e0ef0686d5b76b3134c1f92a8a92c18de9dc7d473e36816e6695f645ad2d';

/**
 * Stand-ins used only as `sender_address` of SKIP_VALIDATE estimates, never as signers:
 * - the mainnet-proof DevAccount (contracts/docs/mainnet-proof.md) for the dev-wallet transactions,
 *   until Adrien names the dev wallet (--dev-wallet);
 * - the 1 December test registry and its deployer (DEFAULT_ADMIN_ROLE holder, not initialized):
 *   same JwkRegistry class, so initialize / set_key / grant_role / renounce_role cost the same as on
 *   the Foundation registry, which does not exist yet.
 */
const PLACEHOLDER_DEV_SENDER = '0x5dfd1daa10b20cd7a50b1d321b435451e7685abf95f0fc668418c265f72f787';
const PROXY_REGISTRY = '0x1c3441b8c7423ac425cb59155dd4a261ddfb7cb3ad96ff2f531c3019c5f8237';
/** contracts/src/social/component.cairo's Sepolia JWK_REGISTRY_ADDRESS: a build that carries it is a Sepolia build. */
const SEPOLIA_REGISTRY = '0x4bc2b2afcce053e788511a851e6aeb004d18adb243df4fe852e1b727bd09808';
const PROXY_REGISTRY_ADMIN = '0x22f9d7d5a5d1d49c726dc5a9d4605d01901f92f320027fc1e81150ad38670a9';

/**
 * L2 gas added to the admin transactions' bounds for KmsK1Admin.__validate__ (one secp256k1 ECDSA
 * verification), which SKIP_VALIDATE leaves out. An unmeasured allowance, not a measurement. The
 * operator tooling does not estimate fees (infra/aws/registry-admin/OPERATOR.md), so these bounds
 * are for review only: the bounds in the operator input for C1 and C2 must come from a
 * validation-enabled estimate against the deployed admin, reviewed independently before signing.
 */
const KMS_VALIDATE_L2_GAS_ALLOWANCE = 40_000_000n;

// ---------- arguments ----------

const args = new Map<string, string>();
{
  const argv = process.argv.slice(2);
  const known = new Set(['--rpc', '--dev-wallet', '--revoker', '--relayer', '--public-key', '--json']);
  for (let i = 0; i < argv.length; i += 2) {
    if (!known.has(argv[i]!) || argv[i + 1] === undefined) {
      console.error('usage: plan-mainnet-registry.ts [--rpc URL] [--dev-wallet 0x..] [--revoker 0x..] [--relayer 0x..] [--public-key 0x04..] [--json /abs/path]');
      process.exit(2);
    }
    args.set(argv[i]!, argv[i + 1]!);
  }
}
const address = (name: string) => {
  const v = args.get(name);
  if (v !== undefined && (!/^0x[0-9a-fA-F]{1,64}$/.test(v) || BigInt(v) === 0n || BigInt(v) >= 1n << 251n)) throw new Error(`${name} is not an address`);
  return v === undefined ? undefined : '0x' + BigInt(v).toString(16);
};
const rpcUrl = new URL(args.get('--rpc') ?? DEFAULT_RPC);
if (rpcUrl.protocol !== 'https:' || rpcUrl.username || rpcUrl.password) throw new Error('--rpc must be a plain https URL');
const devWallet = address('--dev-wallet');
const revoker = address('--revoker');
const relayer = address('--relayer');
const publicKey = (args.get('--public-key') ?? MAINNET_ADMIN_PUBLIC_KEY).toLowerCase();

// ---------- read-only JSON-RPC ----------

class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) { super(message); }
}
let rpcId = 0;
async function rpc<T = any>(method: string, params: unknown): Promise<T> {
  assertReadOnlyMethod(method);
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
  const body = (await res.json()) as { result?: T; error?: { code: number; message: string; data?: unknown } };
  if (body.error) throw new RpcError(body.error.code, `${method}: ${body.error.message}`, body.error.data);
  return body.result as T;
}

const chainId = await rpc<string>('starknet_chainId', []);
if (BigInt(chainId) !== BigInt(SN_MAIN_CHAIN_ID)) {
  console.error(`PLANNER_CHAIN_REFUSED: the node is on ${chainId}; this planner only reads SN_MAIN`);
  process.exit(1);
}
const head = await rpc<number>('starknet_blockNumber', []);
const block_id = { block_number: head };
const headBlock = await rpc<{ timestamp: number; starknet_version: string }>('starknet_getBlockWithTxHashes', { block_id });

/** Deployed class hash, or null on the protocol's CONTRACT_NOT_FOUND (20) only. */
async function classAt(contract: string): Promise<string | null> {
  try { return await rpc<string>('starknet_getClassHashAt', { block_id, contract_address: contract }); }
  catch (e) { if (e instanceof RpcError && e.code === 20) return null; throw e; }
}
/** Whether a class is declared; false on CLASS_HASH_NOT_FOUND (28) only. */
async function declared(classHash: string): Promise<boolean> {
  try { await rpc('starknet_getClass', { block_id, class_hash: classHash }); return true; }
  catch (e) { if (e instanceof RpcError && e.code === 28) return false; throw e; }
}
async function call(contract: string, entrypoint: string, calldata: string[] = []): Promise<string[]> {
  return rpc<string[]>('starknet_call', { block_id, request: { contract_address: contract, entry_point_selector: hash.getSelectorFromName(entrypoint), calldata } });
}
async function nonceOf(contract: string): Promise<bigint> {
  return BigInt(await rpc<string>('starknet_getNonce', { block_id, contract_address: contract }));
}

const QUERY_V3 = '0x100000000000000000000000000000003';
const ZERO_BOUNDS = { l1_gas: { max_amount: '0x0', max_price_per_unit: '0x0' }, l2_gas: { max_amount: '0x0', max_price_per_unit: '0x0' }, l1_data_gas: { max_amount: '0x0', max_price_per_unit: '0x0' } };
const common = (nonce: bigint) => ({
  version: QUERY_V3, signature: [], nonce: '0x' + nonce.toString(16), resource_bounds: ZERO_BOUNDS, tip: '0x0',
  paymaster_data: [], nonce_data_availability_mode: 'L1', fee_data_availability_mode: 'L1',
});
const parseEstimate = (e: Record<string, string>): FeeEstimate => ({
  l1_gas_consumed: BigInt(e.l1_gas_consumed!), l1_gas_price: BigInt(e.l1_gas_price!),
  l2_gas_consumed: BigInt(e.l2_gas_consumed!), l2_gas_price: BigInt(e.l2_gas_price!),
  l1_data_gas_consumed: BigInt(e.l1_data_gas_consumed!), l1_data_gas_price: BigInt(e.l1_data_gas_price!),
  overall_fee: BigInt(e.overall_fee!),
});
async function estimateInvoke(sender: string, calls: Call[]): Promise<FeeEstimate> {
  const tx = { type: 'INVOKE', sender_address: sender, calldata: executeCalldata(calls), account_deployment_data: [], ...common(await nonceOf(sender)) };
  const [e] = await rpc<Record<string, string>[]>('starknet_estimateFee', { request: [tx], simulation_flags: ['SKIP_VALIDATE'], block_id });
  return parseEstimate(e!);
}
async function estimateDeclare(sender: string, artifact: string, compiledClassHash: string): Promise<FeeEstimate> {
  const sierra = json.parse(await Bun.file(`${ARTIFACTS}/${artifact}.contract_class.json`).text());
  const contract_class = {
    sierra_program: sierra.sierra_program, contract_class_version: sierra.contract_class_version,
    entry_points_by_type: sierra.entry_points_by_type, abi: hash.formatSpaces(json.stringify(sierra.abi)),
  };
  const tx = { type: 'DECLARE', sender_address: sender, compiled_class_hash: compiledClassHash, contract_class, account_deployment_data: [], ...common(await nonceOf(sender)) };
  const [e] = await rpc<Record<string, string>[]>('starknet_estimateFee', { request: [tx], simulation_flags: ['SKIP_VALIDATE'], block_id });
  return parseEstimate(e!);
}
async function tryEstimate(f: () => Promise<FeeEstimate>): Promise<FeeEstimate | string> {
  try { return await f(); } catch (e) { return e instanceof Error ? e.message.slice(0, 400) : String(e); }
}

// ---------- local artifacts ----------

async function classHashes(name: string) {
  const sierra = json.parse(await Bun.file(`${ARTIFACTS}/kamui_${name}.contract_class.json`).text());
  const casm = json.parse(await Bun.file(`${ARTIFACTS}/kamui_${name}.compiled_contract_class.json`).text());
  // The compiled class hash a declaration commits to depends on the network's Starknet version
  // (Blake2s from 0.14.1, Poseidon before), as in infra/aws/registry-admin/live-sepolia.ts.
  return {
    classHash: hash.computeContractClassHash(sierra), compiledClassHash: hash.computeCompiledClassHash(casm, headBlock.starknet_version),
    bytecode: new Set<bigint>((casm.bytecode as string[]).map((felt) => BigInt(felt))),
  };
}
const built = {
  account: await classHashes('KamuiAccount'),
  registry: await classHashes('JwkRegistry'),
  admin: await classHashes('KmsK1Admin'),
  executor: await classHashes('ProverExecutor'),
};
const toolchainMatches = BigInt(built.registry.classHash) === BigInt(JWK_REGISTRY_CLASS) && BigInt(built.admin.classHash) === BigInt(KMS_K1_ADMIN_CLASS);

// ---------- addresses ----------

const adminDeploy = udcDeploy(KMS_K1_ADMIN_CLASS, ADMIN_SALT, kmsAdminConstructorCalldata(publicKey));
const admin = adminDeploy.address;
const registryDeploy = udcDeploy(JWK_REGISTRY_CLASS, REGISTRY_SALT, [admin]);
const registry = registryDeploy.address;
const executorDeploy = udcDeploy(built.executor.classHash, EXECUTOR_SALT, []);
const pinned = mainnetRegistryConstant(await Bun.file(`${CONTRACTS}/src/social/component.cairo`).text());

// ---------- chain state ----------

const state = {
  udcClass: await classAt(UDC_ADDRESS),
  adminDeployed: await classAt(admin),
  registryDeployed: await classAt(registry),
  executorDeployed: await classAt(executorDeploy.address),
  adminClassDeclared: await declared(KMS_K1_ADMIN_CLASS),
  registryClassDeclared: await declared(JWK_REGISTRY_CLASS),
  accountClassDeclared: await declared(built.account.classHash),
  executorClassDeclared: await declared(built.executor.classHash),
};
// The built KamuiAccount must carry the registry this plan deploys, compiled in as a constant: the
// check reads the artifact D would declare, not the source (a stale or Sepolia build, or a source
// edit after the last build, fails it).
const artifactPinsRegistry = built.account.bytecode.has(BigInt(registry));
const artifactCarriesSepoliaPin = built.account.bytecode.has(BigInt(SEPOLIA_REGISTRY));

// The proxy must still be the same class as the Foundation registry (it is upgradeable).
const proxyClass = await classAt(PROXY_REGISTRY);
const proxyUsable = !!proxyClass && BigInt(proxyClass) === BigInt(JWK_REGISTRY_CLASS)
  && (await call(PROXY_REGISTRY, 'has_role', [DEFAULT_ADMIN_ROLE, PROXY_REGISTRY_ADMIN]).catch(() => ['0x0']))[0] === '0x1'
  && (await call(PROXY_REGISTRY, 'is_initialized').catch(() => ['0x1']))[0] === '0x0';

// ---------- Google keys ----------

// A Google outage blocks C1 only; every other transaction is still planned.
let googleError: string | undefined;
const googleKeys = await fetchJwks(GOOGLE_ISS).then((google) => filterEligibleKeys(google.keys)).catch((error) => {
  googleError = error instanceof Error ? error.message : String(error);
  return new Map() as ReturnType<typeof filterEligibleKeys>;
});
// C1 without a usable Google key would initialize a registry every Google proof fails against.
const c1Blocked = googleKeys.size === 0
  ? `blocked: ${googleError ? `Google's keys could not be fetched (${googleError})` : 'no eligible Google RS256 key was fetched'}; C1 is not planned`
  : undefined;

// ---------- admin sequence ----------

// The admin's next nonce, and whether C1 already ran (the registry is initialized). A re-run after
// the admin has sent anything (a reverted C1, an add_whitelisted) uses the live nonce, so a review
// hash matches what the operator's nonce preflight expects.
// Once the registry exists, read the relayer's roles from it rather than inferring them.
const relayerRoles = state.registryDeployed && relayer ? {
  defaultAdmin: (await call(registry, 'has_role', [DEFAULT_ADMIN_ROLE, relayer]))[0] === '0x1',
  revoker: (await call(registry, 'has_role', [REVOKER_ROLE, relayer]))[0] === '0x1',
} : undefined;
const adminNonce = state.adminDeployed ? await nonceOf(admin) : 0n;
const registryInitialized = state.registryDeployed ? (await call(registry, 'is_initialized'))[0] === '0x1' : false;
const c1Nonce = adminNonce;
const c2Nonce = registryInitialized ? adminNonce : adminNonce + 1n;
// C2 is done once the deployed registry's admin no longer holds REVOKER_ROLE. A second grant then
// would add a revoker, not hand the role over: a new holder needs a separately reviewed rotation.
const c2Done = state.registryDeployed ? (await call(registry, 'has_role', [REVOKER_ROLE, admin]))[0] === '0x0' : false;
if (c2Done && revoker) {
  console.error('REVOKER_ALREADY_HANDED_OFF: the KMS admin no longer holds REVOKER_ROLE, so C2 already ran. Granting it to another holder would add a revoker, not replace one; a rotation (revoke the current holder, grant the new one) needs its own reviewed plan.');
  process.exit(1);
}

// ---------- transactions ----------

type Planned = {
  id: string; title: string; signer: string; sender: string; nonce: string; calls: Call[];
  estimate: FeeEstimate | string; estimateNote: string; bounds?: Bounds; maxFee?: bigint; kmsHash?: string;
};
const dev = devWallet ?? PLACEHOLDER_DEV_SENDER;
const devNote = devWallet ? 'sender = the named dev wallet' : `sender = placeholder ${PLACEHOLDER_DEV_SENDER} (dev wallet not named yet); __validate__ skipped`;
const plan: Planned[] = [];

// The REVOKER holder must be a separate party: never the KMS admin (C2 would grant it a role it
// holds and then renounce it, leaving no revoker), the dev wallet or the API relayer.
if (revoker && (!devWallet || !relayer)) {
  console.error('REVOKER_CHECK_INCOMPLETE: --revoker needs --dev-wallet and --relayer too, so the holder can be checked against both.');
  process.exit(1);
}
if (revoker) {
  const clash = [['the KMS admin', admin], ['the dev wallet', devWallet], ['the API relayer', relayer]].find(([, a]) => a && BigInt(a) === BigInt(revoker));
  if (clash) {
    console.error(`REVOKER_INVALID: --revoker is ${clash[0]}. Keeping REVOKER_ROLE with the KMS admin means skipping C2, not planning it.`);
    process.exit(1);
  }
}

const adminCalls1: Call[] = [
  initializeCall(registry, [{ issuer: 0, aud: GOOGLE_RECOVERY_AUD }]),
  ...[...googleKeys].map(([kid, limbs]) => setKeyCall(registry, 0, kid, limbs)),
];
const revokerHolder = revoker ?? dev; // estimate only; the hash needs the real holder
const adminCalls2: Call[] = [grantRoleCall(registry, REVOKER_ROLE, revokerHolder), renounceRoleCall(registry, REVOKER_ROLE, admin)];
/** The same calls against the proxy registry; renounce_role must name the caller, so it names the proxy admin. */
const proxied = (calls: Call[]): Call[] => calls.map((c) => ({
  ...c, contractAddress: PROXY_REGISTRY,
  calldata: c.entrypoint === 'renounce_role' ? [(c.calldata as string[])[0]!, PROXY_REGISTRY_ADMIN] : c.calldata,
}));

const a1Estimate = proxyUsable ? await tryEstimate(() => estimateInvoke(PROXY_REGISTRY_ADMIN, proxied(adminCalls1))) : 'proxy registry unusable (initialized or admin changed)';
const a2Estimate = proxyUsable ? await tryEstimate(() => estimateInvoke(PROXY_REGISTRY_ADMIN, proxied(adminCalls2))) : 'proxy registry unusable (initialized or admin changed)';
const adminEstimateNote = `proxy: same calls on the same-class test registry ${PROXY_REGISTRY} from its admin ${PROXY_REGISTRY_ADMIN}, SKIP_VALIDATE; bounds add ${KMS_VALIDATE_L2_GAS_ALLOWANCE} L2 gas for the KMS secp256k1 __validate__ (unmeasured allowance)`;
const withBounds = (p: Planned, extraL2 = 0n): Planned => {
  if (typeof p.estimate === 'string') return p;
  const bounds = boundsFromEstimate(p.estimate, extraL2);
  return { ...p, bounds, maxFee: maxFeeFri(bounds) };
};

const a1 = registryInitialized
  ? { id: 'C1', title: 'initialize + set_key: done (the registry is initialized)', signer: 'KMS admin', sender: admin, nonce: '-', calls: [], estimate: 'done', estimateNote: 'nothing to sign' } as Planned
  : c1Blocked
    ? { id: 'C1', title: 'initialize([(Google, recovery aud)]) + set_key: BLOCKED', signer: 'KMS admin (Cloud KMS, via the operator tooling)', sender: admin, nonce: String(c1Nonce), calls: [], estimate: c1Blocked, estimateNote: 'retry once Google publishes an eligible key' } as Planned
    : withBounds({ id: 'C1', title: 'initialize([(Google, recovery aud)]) + set_key for each current Google RS256 key', signer: 'KMS admin (Cloud KMS, via the operator tooling)', sender: admin, nonce: String(c1Nonce), calls: adminCalls1, estimate: a1Estimate, estimateNote: adminEstimateNote }, KMS_VALIDATE_L2_GAS_ALLOWANCE);
if (a1.bounds && a1.calls.length) a1.kmsHash = invokeV3Hash(admin, adminCalls1, c1Nonce, a1.bounds);
const a2 = c2Done
  ? { id: 'C2', title: 'grant_role(REVOKER_ROLE, holder) + renounce_role: done (the KMS admin no longer holds REVOKER_ROLE)', signer: 'KMS admin', sender: admin, nonce: '-', calls: [], estimate: 'done', estimateNote: 'nothing to sign' } as Planned
  : withBounds({ id: 'C2', title: `grant_role(REVOKER_ROLE, ${revoker ?? '<REVOKER holder: decision pending>'}) + renounce_role(REVOKER_ROLE, admin)`, signer: 'KMS admin (Cloud KMS, via the operator tooling)', sender: admin, nonce: String(c2Nonce), calls: revoker ? adminCalls2 : [], estimate: a2Estimate, estimateNote: adminEstimateNote + (revoker ? '' : `; estimated with ${revokerHolder} as a stand-in holder, whose calls are not exported`) }, KMS_VALIDATE_L2_GAS_ALLOWANCE);
if (!c2Done && a2.bounds && revoker) a2.kmsHash = invokeV3Hash(admin, adminCalls2, c2Nonce, a2.bounds);

// Fund only from known maxima: an unavailable admin estimate must not count as zero. A C1 already
// done needs no funding.
const c1Max = registryInitialized ? 0n : a1.maxFee;
const c2Max = c2Done ? 0n : a2.maxFee;
const fundRounded = c1Max !== undefined && c2Max !== undefined
  ? (((c1Max + c2Max) + 10n ** 18n - 1n) / 10n ** 18n + 2n) * 10n ** 18n // whole STRK, +2 STRK buffer
  : undefined;

plan.push(withBounds({ id: 'A', title: 'deploy KmsK1Admin through the UDC (unique = false)', signer: 'dev wallet', sender: dev, nonce: 'wallet', calls: [adminDeploy.call], estimate: await tryEstimate(() => estimateInvoke(dev, [adminDeploy.call])), estimateNote: devNote }));
plan.push(registryInitialized && c2Done ? { id: 'A2', title: 'fund the KMS admin: not needed (C1 and C2 are done)', signer: 'dev wallet', sender: dev, nonce: '-', calls: [], estimate: 'done', estimateNote: 'nothing to sign' } as Planned : withBounds({ id: 'A2', title: fundRounded === undefined ? 'fund the KMS admin: amount PENDING (a C1 or C2 maximum fee is unavailable)' : `fund the KMS admin with ${strk(fundRounded)} STRK (covers C1 + C2 maxima + 2 STRK)`, signer: 'dev wallet', sender: dev, nonce: 'wallet', calls: fundRounded === undefined ? [] : [strkTransferCall(admin, fundRounded)], estimate: await tryEstimate(() => estimateInvoke(dev, [strkTransferCall(admin, 1n)])), estimateNote: devNote + '; estimated with a 1 fri transfer so the placeholder balance does not matter' }));
plan.push(withBounds({ id: 'B', title: 'deploy JwkRegistry(owner = KMS admin) through the UDC (unique = false)', signer: 'dev wallet', sender: dev, nonce: 'wallet', calls: [registryDeploy.call], estimate: await tryEstimate(() => estimateInvoke(dev, [registryDeploy.call])), estimateNote: devNote }));
plan.push(a1);
plan.push(withBounds({ id: 'D', title: `declare KamuiAccount ${built.account.classHash} (compiled ${built.account.compiledClassHash})`, signer: 'dev wallet', sender: dev, nonce: 'wallet', calls: [], estimate: !artifactPinsRegistry || artifactCarriesSepoliaPin ? 'REFUSED: the built KamuiAccount does not carry this registry (stale or Sepolia build): run `scarb build` with the mainnet feature and re-run' : state.accountClassDeclared ? 'already declared' : await tryEstimate(() => estimateDeclare(dev, 'kamui_KamuiAccount', built.account.compiledClassHash)), estimateNote: devNote }));
plan.push(withBounds({ id: 'E1', title: `declare ProverExecutor ${built.executor.classHash} (compiled ${built.executor.compiledClassHash})`, signer: 'dev wallet', sender: dev, nonce: 'wallet', calls: [], estimate: state.executorClassDeclared ? 'already declared' : await tryEstimate(() => estimateDeclare(dev, 'kamui_ProverExecutor', built.executor.compiledClassHash)), estimateNote: devNote }));
plan.push(withBounds({ id: 'E2', title: 'deploy ProverExecutor through the UDC (unique = false, salt prover_executor_v1, no calldata)', signer: 'dev wallet', sender: dev, nonce: 'wallet', calls: [executorDeploy.call], estimate: state.executorClassDeclared ? await tryEstimate(() => estimateInvoke(dev, [executorDeploy.call])) : 'not estimable before E1 lands (class not declared); expect about the cost of B', estimateNote: devNote }));
plan.push(a2);

// ---------- output ----------

const out = {
  network: { chainId, block: head, blockTimestamp: headBlock.timestamp },
  toolchain: { builtClasses: built, reproducesDeclaredRegistryAndAdmin: toolchainMatches },
  addresses: {
    kmsAdmin: admin, kmsAdminSalt: ADMIN_SALT, kmsAdminPublicKey: publicKey,
    registry, registrySalt: REGISTRY_SALT, componentCairoMainnetPin: pinned, pinMatchesRegistry: BigInt(pinned) === BigInt(registry), builtAccountPinsRegistry: artifactPinsRegistry && !artifactCarriesSepoliaPin,
    proverExecutor: executorDeploy.address, executorSalt: EXECUTOR_SALT,
  },
  state,
  google: { fetchedAt: new Date().toISOString(), kids: [...googleKeys].map(([kid, limbs]) => ({ kid, modulusHash: '0x' + modulusHash(limbs).toString(16) })) },
  roles: {
    revoker: revoker ?? 'DECISION PENDING',
    relayer: relayer ?? 'not given',
    // Address comparisons only, not a chain read: after B and after C2, read has_role for the relayer.
    relayerIsNotAdminOrRevoker: relayer ? BigInt(relayer) !== BigInt(admin) && (!revoker || BigInt(relayer) !== BigInt(revoker)) : 'unchecked (pass --relayer)',
    relayerRoles: relayerRoles ?? 'not read (registry not deployed, or no --relayer)',
  },
  transactions: plan.map((p) => ({
    id: p.id, title: p.title, signer: p.signer, sender: p.sender, nonce: p.nonce,
    calls: p.calls, executeCalldata: p.calls.length ? executeCalldata(p.calls) : undefined,
    estimate: typeof p.estimate === 'string' ? p.estimate : { overallFeeStrk: strk(p.estimate.overall_fee), l2Gas: String(p.estimate.l2_gas_consumed), l1DataGas: String(p.estimate.l1_data_gas_consumed), l2GasPrice: String(p.estimate.l2_gas_price) },
    estimateNote: p.estimateNote,
    bounds: p.bounds && Object.fromEntries(Object.entries(p.bounds).map(([k, v]) => [k, { max_amount: String(v.max_amount), max_price_per_unit: String(v.max_price_per_unit) }])),
    maxFeeStrk: p.maxFee === undefined ? undefined : strk(p.maxFee),
    kmsSignsHash: p.kmsHash ?? (p.sender === admin && p.estimate !== 'done' ? 'not derivable yet (decision, keys or estimate missing)' : undefined),
  })),
};

console.log(`Starknet mainnet (${chainId}) at block ${head}, read-only. Nothing below is signed or sent.\n`);
console.log(`KMS admin       ${admin}  (${state.adminDeployed ? 'DEPLOYED ' + state.adminDeployed : 'not deployed'})`);
console.log(`JwkRegistry     ${registry}  (${state.registryDeployed ? 'DEPLOYED ' + state.registryDeployed : 'not deployed'})`);
console.log(`  component.cairo mainnet pin ${pinned} ${out.addresses.pinMatchesRegistry ? 'matches' : 'DOES NOT MATCH: rebuild the class'}`);
console.log(`  built KamuiAccount artifact ${out.addresses.builtAccountPinsRegistry ? 'carries this registry' : 'DOES NOT carry this registry: rebuild for mainnet (D refused)'}`);
console.log(`ProverExecutor  ${executorDeploy.address}  (${state.executorDeployed ? 'DEPLOYED' : 'not deployed'}; class ${state.executorClassDeclared ? 'declared' : 'not declared'})`);
console.log(`KamuiAccount    ${built.account.classHash}  (${state.accountClassDeclared ? 'declared' : 'not declared'}), compiled ${built.account.compiledClassHash}`);
console.log(`Toolchain reproduces the declared JwkRegistry and KmsK1Admin classes: ${toolchainMatches}`);
console.log(`Google kids: ${out.google.kids.map((k) => k.kid).join(', ')}\n`);
for (const t of out.transactions) {
  console.log(`[${t.id}] ${t.title}\n    signer: ${t.signer}; sender ${t.sender}; nonce ${t.nonce}`);
  for (const c of t.calls) console.log(`    call ${c.contractAddress}.${c.entrypoint}(${(c.calldata as string[]).join(', ')})`);
  if (t.executeCalldata) console.log(`    __execute__ calldata: [${(t.executeCalldata as string[]).join(', ')}]`);
  if (t.bounds) console.log(`    bounds: ${Object.entries(t.bounds).map(([k, v]) => `${k} ${v.max_amount} @ ${v.max_price_per_unit}`).join('; ')}`);
  console.log(`    estimate: ${typeof t.estimate === 'string' ? t.estimate : `${t.estimate.overallFeeStrk} STRK (L2 gas ${t.estimate.l2Gas})`}${t.maxFeeStrk ? `; max fee with bounds ${t.maxFeeStrk} STRK` : ''}`);
  console.log(`    ${t.estimateNote}`);
  if (t.kmsSignsHash) console.log(`    KMS would sign: ${t.kmsSignsHash}`);
}
if (args.has('--json')) {
  await Bun.write(args.get('--json')!, json.stringify(out, null, 2));
  console.log(`\nfull plan (calldata, bounds) written to ${args.get('--json')}`);
}
