// Read-only planner for the Foundation-owned JwkRegistry on Starknet mainnet, its KmsK1Admin owner,
// the KamuiAccount class that pins it and the ProverExecutor (contracts/docs/mainnet-foundation-registry.md).
//
// It prints every transaction of the runbook UNSIGNED: sender, calls, calldata, the counterfactual
// addresses, a fee estimate (starknet_estimateFee with SKIP_VALIDATE at a fixed block) and, for the
// KMS-signed admin transactions, the V3 transaction hash Cloud KMS would sign for the printed bounds.
//
// It cannot send anything: it imports no Account, holds no key, contacts no KMS, and its only
// network access to the chain is `rpc()` below, which refuses every JSON-RPC method outside
// READ_ONLY_METHODS (no starknet_add*Transaction). It refuses any chain but the one --network names.
//
//   bun run src/scripts/plan-mainnet-registry.ts --network mainnet|sepolia [--rpc URL] [--dev-wallet 0x..]
//     [--governance 0x..] [--revoker 0x..] [--relayer 0x..] [--public-key 0x04..] [--json /abs/path/plan.json]
//
// --network is required: `mainnet` is the runbook; `sepolia` is its dress rehearsal (the Sepolia
// Cloud KMS admin, its own registry and the Sepolia Google audience; runbook "Sepolia dress rehearsal").
//
// --governance is the account that takes DEFAULT_ADMIN_ROLE in C2 (a multisig). --revoker is the
// REVOKER_ROLE holder; without it, governance holds that role too.
//
// Needs `scarb build` (default features = mainnet) in contracts/ first.

import { CallData, byteArray, hash, json, type Call } from 'starknet';
import { filterEligibleKeys, modulusHash, storedKey } from '../jwk/modulus';
import { fetchJwks } from '../jwk/verification';
import {
  ADMIN_SALT, DEFAULT_ADMIN_ROLE, EXECUTOR_SALT, GOOGLE_ISS, GOOGLE_RECOVERY_AUD, JWK_REGISTRY_CLASSES_NOW, JWK_REGISTRY_DEPLOYED_CLASS, KEY_WRITER_ROLE,
  KMS_K1_ADMIN_CLASS, PREVIOUS_JWK_REGISTRY_CLASS, REGISTRY_SALT, REVOKER_ROLE, SEPOLIA_REHEARSAL_GOOGLE_AUD, SN_MAIN_CHAIN_ID,
  SN_SEPOLIA_CHAIN_ID, STRK_TOKEN, UDC_ADDRESS,
  assertReadOnlyMethod, boundsFromEstimate, c1Plan, declareRefusal, executeCalldata, governanceHandoffCalls, initializeCall, invokeV3Hash,
  kmsAdminConstructorCalldata, mainnetRegistryConstant, maxFeeFri, setKeyCall, strk, strkTransferCall, udcDeploy,
  type Bounds, type FeeEstimate,
} from './mainnet-registry-plan';

const CONTRACTS = `${import.meta.dir}/../../../../contracts`;
const ARTIFACTS = `${CONTRACTS}/target/dev`;
const DEFAULT_RPC = 'https://mainnet.nodes.starknet.org/rpc/v0_10';

/**
 * The secp256k1 public key of the mainnet registry-admin Cloud KMS key version 1, read 10 December
 * 2026 with `infra/registry-admin/gcp-admin-key.ts describe` and cross-checked with
 * `gcloud kms keys versions get-public-key`. Public: it goes on chain in the admin's constructor.
 */
const MAINNET_ADMIN_PUBLIC_KEY =
  '0x04d483fdd20d5faf3f4219f01e549f81e8d9c28fdfdb6bc3631d0556eff1e5e6f27c12e0ef0686d5b76b3134c1f92a8a92c18de9dc7d473e36816e6695f645ad2d';
/**
 * The Sepolia registry-admin Cloud KMS key version 1 (kamui-registry-admin-sepolia/registry-admin),
 * read 10 December 2026 the same way. Equals networks.ts SEPOLIA_REHEARSAL_PINS.publicKey.
 */
const SEPOLIA_REHEARSAL_ADMIN_PUBLIC_KEY =
  '0x04e459fad41ea9aa4f4b2564ae95cc626a94adcf76e867fee20d21924287aaf940632358afb746732dfeea4e109a4cde0eaee8a42b23c8f2baaf216a63de323512';

/**
 * Stand-ins used only as `sender_address` of SKIP_VALIDATE estimates, never as signers:
 * - the mainnet-proof DevAccount (contracts/docs/mainnet-proof.md) for the dev-wallet transactions,
 *   until Adrien names the dev wallet (--dev-wallet);
 * - the 1 December test registry and its deployer (DEFAULT_ADMIN_ROLE holder, not initialized):
 *   the JwkRegistry class before KEY_WRITER_ROLE, so initialize / set_key / grant_role /
 *   renounce_role cost about the same as on the Foundation registry, which does not exist yet
 *   (the role checked by initialize and set_key differs; the work done does not).
 */
const PLACEHOLDER_DEV_SENDER = '0x5dfd1daa10b20cd7a50b1d321b435451e7685abf95f0fc668418c265f72f787';
const PROXY_REGISTRY = '0x1c3441b8c7423ac425cb59155dd4a261ddfb7cb3ad96ff2f531c3019c5f8237';
/** The hosted Sepolia registry before December 2026 (component.cairo's `sepolia` constant until then): a build
 * that carries it is a stale Sepolia build. The `sepolia` constant is now the rehearsal registry itself. */
const SEPOLIA_REGISTRY = '0x4bc2b2afcce053e788511a851e6aeb004d18adb243df4fe852e1b727bd09808';
const PROXY_REGISTRY_ADMIN = '0x22f9d7d5a5d1d49c726dc5a9d4605d01901f92f320027fc1e81150ad38670a9';

/**
 * L2 gas added to the admin transactions' bounds for KmsK1Admin.__validate__ (one secp256k1 ECDSA
 * verification), which SKIP_VALIDATE leaves out. An unmeasured allowance, not a measurement. The
 * operator tooling does not estimate fees (infra/registry-admin/OPERATOR.md), so these bounds
 * are for review only: the bounds in the operator input for C1 and C2 must come from a
 * validation-enabled estimate against the deployed admin, reviewed independently before signing.
 */
const KMS_VALIDATE_L2_GAS_ALLOWANCE = 40_000_000n;

// ---------- arguments ----------

const args = new Map<string, string>();
{
  const argv = process.argv.slice(2);
  const known = new Set(['--network', '--rpc', '--dev-wallet', '--governance', '--revoker', '--relayer', '--public-key', '--json']);
  const usage = () => {
    console.error('usage: plan-mainnet-registry.ts --network mainnet|sepolia [--rpc URL] [--dev-wallet 0x..] [--governance 0x..] [--revoker 0x..] [--relayer 0x..] [--public-key 0x04..] [--json /abs/path]');
    process.exit(2);
  };
  for (let i = 0; i < argv.length; i += 2) {
    if (!known.has(argv[i]!) || argv[i + 1] === undefined) usage();
    args.set(argv[i]!, argv[i + 1]!);
  }
  // Explicit, like the operator tooling: nothing defaults to mainnet.
  if (args.get('--network') !== 'mainnet' && args.get('--network') !== 'sepolia') usage();
}
const NETWORK = args.get('--network') as 'mainnet' | 'sepolia';
/**
 * What differs between the runbook and its Sepolia dress rehearsal. Classes, salts and the UDC are
 * the same; the key (so the admin and registry addresses), the chain, the audience differ. Sepolia
 * has no proxy registry, so C1 and C2 are estimated on the real registry once A and B have landed.
 */
const PROFILE = NETWORK === 'mainnet'
  ? { label: 'Starknet mainnet', chainId: SN_MAIN_CHAIN_ID, rpc: DEFAULT_RPC, publicKey: MAINNET_ADMIN_PUBLIC_KEY,
    aud: GOOGLE_RECOVERY_AUD, proxy: true }
  : { label: 'Starknet Sepolia (dress rehearsal of the mainnet runbook)', chainId: SN_SEPOLIA_CHAIN_ID,
    rpc: 'https://sepolia.nodes.starknet.org/rpc/v0_10', publicKey: SEPOLIA_REHEARSAL_ADMIN_PUBLIC_KEY,
    aud: SEPOLIA_REHEARSAL_GOOGLE_AUD, proxy: false };
const address = (name: string) => {
  const v = args.get(name);
  if (v !== undefined && (!/^0x[0-9a-fA-F]{1,64}$/.test(v) || BigInt(v) === 0n || BigInt(v) >= 1n << 251n)) throw new Error(`${name} is not an address`);
  return v === undefined ? undefined : '0x' + BigInt(v).toString(16);
};
const rpcUrl = new URL(args.get('--rpc') ?? PROFILE.rpc);
if (rpcUrl.protocol !== 'https:' || rpcUrl.username || rpcUrl.password) throw new Error('--rpc must be a plain https URL');
const devWallet = address('--dev-wallet');
const governance = address('--governance');
const revoker = address('--revoker');
const relayer = address('--relayer');
const publicKey = (args.get('--public-key') ?? PROFILE.publicKey).toLowerCase();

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
if (BigInt(chainId) !== BigInt(PROFILE.chainId)) {
  console.error(`PLANNER_CHAIN_REFUSED: the node is on ${chainId}; --network ${NETWORK} reads ${PROFILE.chainId} only`);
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
/** The STRK balance in fri, or undefined when the node cannot say (then nothing is subtracted). */
async function tryBalance(address: string): Promise<bigint | undefined> {
  try { const [low, high] = await call(STRK_TOKEN, 'balance_of', [address]); return BigInt(low!) + (BigInt(high!) << 128n); }
  catch { return undefined; }
}

async function call(contract: string, entrypoint: string, calldata: string[] = []): Promise<string[]> {
  // JSON-RPC felts are 0x-hex; CallData.compile gives decimal strings (is_whitelisted's ByteArrays).
  const felts = calldata.map((value) => '0x' + BigInt(value).toString(16));
  return rpc<string[]>('starknet_call', { block_id, request: { contract_address: contract, entry_point_selector: hash.getSelectorFromName(entrypoint), calldata: felts } });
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
  // (Blake2s from 0.14.1, Poseidon before).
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
const toolchainMatches = BigInt(built.registry.classHash) === BigInt(JWK_REGISTRY_DEPLOYED_CLASS) && BigInt(built.admin.classHash) === BigInt(KMS_K1_ADMIN_CLASS);

// ---------- addresses ----------

const adminDeploy = udcDeploy(KMS_K1_ADMIN_CLASS, ADMIN_SALT, kmsAdminConstructorCalldata(publicKey));
const admin = adminDeploy.address;
const registryDeploy = udcDeploy(JWK_REGISTRY_DEPLOYED_CLASS, REGISTRY_SALT, [admin]);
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
  registryClassDeclared: await declared(JWK_REGISTRY_DEPLOYED_CLASS),
  accountClassDeclared: await declared(built.account.classHash),
  executorClassDeclared: await declared(built.executor.classHash),
};
if (state.registryDeployed && !JWK_REGISTRY_CLASSES_NOW.some((known) => BigInt(known) === BigInt(state.registryDeployed!))) {
  console.error(`REGISTRY_CLASS_UNKNOWN: the registry runs class ${state.registryDeployed}, which is not one of the reviewed classes (${JWK_REGISTRY_CLASSES_NOW.join(', ')}). Find the upgrade before planning anything.`);
  process.exit(1);
}
// The built KamuiAccount must carry the registry this plan deploys, compiled in as a constant: the
// check reads the artifact D would declare, not the source (a stale or Sepolia build, or a source
// edit after the last build, fails it).
const artifactPinsRegistry = built.account.bytecode.has(BigInt(registry));
// A build that also carries another network's registry is the wrong build: for mainnet, the hosted
// Sepolia registry; for the rehearsal, that one or the mainnet constant from component.cairo.
const foreignRegistries = NETWORK === 'mainnet' ? [SEPOLIA_REGISTRY] : [SEPOLIA_REGISTRY, pinned];
const artifactCarriesSepoliaPin = foreignRegistries.some((r) => BigInt(r) !== BigInt(registry) && built.account.bytecode.has(BigInt(r)));

// The proxy must still be the class it was deployed with (it is upgradeable).
const proxyClass = PROFILE.proxy ? await classAt(PROXY_REGISTRY) : null;
const proxyUsable = !!proxyClass && BigInt(proxyClass) === BigInt(PREVIOUS_JWK_REGISTRY_CLASS)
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
  keyWriter: (await call(registry, 'has_role', [KEY_WRITER_ROLE, relayer]))[0] === '0x1',
} : undefined;
const adminNonce = state.adminDeployed ? await nonceOf(admin) : 0n;
const registryInitialized = state.registryDeployed ? (await call(registry, 'is_initialized'))[0] === '0x1' : false;
// C2 is the governance handoff. It is done once the KMS admin holds neither DEFAULT_ADMIN_ROLE nor
// REVOKER_ROLE on the deployed registry. Then it cannot grant anything: a change of governance or
// of the revoker is a governance transaction with its own reviewed plan.
const hasRole = async (role: string, account: string) => (await call(registry, 'has_role', [role, account]))[0] === '0x1';
const adminRoles = state.registryDeployed ? {
  defaultAdmin: await hasRole(DEFAULT_ADMIN_ROLE, admin), revoker: await hasRole(REVOKER_ROLE, admin), keyWriter: await hasRole(KEY_WRITER_ROLE, admin),
} : undefined;
const c2Done = !!adminRoles && !adminRoles.defaultAdmin && !adminRoles.revoker;
// The constructor gives the KMS admin KEY_WRITER_ROLE and nothing in this plan takes it away. A
// registry on which it is gone has no planned key writer: no later step is safe to plan.
if (adminRoles && !adminRoles.keyWriter) {
  console.error('KEY_WRITER_MISSING: the KMS admin does not hold KEY_WRITER_ROLE on the registry. Nothing in this plan removes it: read the registry\'s role events, and have the governance account grant the role back, before planning anything.');
  process.exit(1);
}
// C2 hands the admin role to an account that must be able to act: an address with no contract
// cannot, and after the renounce nothing could repair the registry. This reads deployment only;
// the signers and threshold of the multisig are checked by people (runbook, C2).
for (const [flag, holder] of [['--governance', governance], ['--revoker', revoker]] as const) {
  if (holder && !(await classAt(holder))) {
    console.error(`HOLDER_NOT_DEPLOYED: ${flag} ${holder} is not a deployed contract at block ${head}. Deploy the account and send a transaction from it first.`);
    process.exit(1);
  }
}
const governanceRoles = state.registryDeployed && governance ? {
  defaultAdmin: await hasRole(DEFAULT_ADMIN_ROLE, governance), revoker: await hasRole(REVOKER_ROLE, governance), keyWriter: await hasRole(KEY_WRITER_ROLE, governance),
} : undefined;
if (adminRoles && adminRoles.defaultAdmin !== adminRoles.revoker) {
  console.error('HANDOFF_PARTIAL: the KMS admin holds one of DEFAULT_ADMIN_ROLE and REVOKER_ROLE but not the other. C2 is atomic, so something else changed the roles: read the registry\'s role events before planning anything.');
  process.exit(1);
}
if (c2Done && governanceRoles && !governanceRoles.defaultAdmin) {
  console.error('HANDOFF_MISMATCH: the KMS admin no longer holds DEFAULT_ADMIN_ROLE, and --governance does not hold it either. Find the holder from the registry\'s RoleGranted events before going further.');
  process.exit(1);
}
// Without --revoker, C2 gives REVOKER_ROLE to governance, so that is the holder to check.
const revokerHolderNamed = revoker ?? governance;
if (c2Done && revokerHolderNamed && !(await hasRole(REVOKER_ROLE, revokerHolderNamed))) {
  console.error(`REVOKER_MISMATCH: C2 already ran and ${revoker ? '--revoker' : '--governance (the REVOKER holder when no --revoker is given)'} does not hold REVOKER_ROLE. Changing the revoker is now a governance transaction.`);
  process.exit(1);
}

// What the registry holds of C1, read from storage: `is_initialized` alone would call an
// initialize-only registry done.
const readKey = async (kid: string) => storedKey({
  registryContractAddress: registry,
  provider: { callContract: async (c) => {
    try { return await call(c.contractAddress, c.entrypoint, c.calldata); }
    catch (e) { throw e instanceof RpcError ? new Error(`${e.message} ${JSON.stringify(e.data ?? '')}`) : e; }
  } },
}, GOOGLE_ISS, kid);
const registryContent = state.registryDeployed ? {
  initialized: registryInitialized,
  audienceWhitelisted: (await call(registry, 'is_whitelisted', CallData.compile([byteArray.byteArrayFromString(GOOGLE_ISS), byteArray.byteArrayFromString(PROFILE.aud)])))[0] === '0x1',
  keys: googleKeys.size ? await Promise.all([...googleKeys].map(async ([kid, limbs]) => ({ kid, limbs, stored: await readKey(kid) }))) : undefined,
} : { initialized: false, audienceWhitelisted: false, keys: googleKeys.size ? [...googleKeys].map(([kid, limbs]) => ({ kid, limbs, stored: null })) : undefined };
const c1 = c1Plan(registry, registryContent, !adminRoles || adminRoles.defaultAdmin, PROFILE.aud);
const c1Done = c1.status === 'done';
const c1Nonce = adminNonce;
const c2Nonce = c1.status === 'calls' ? adminNonce + 1n : adminNonce;

// ---------- transactions ----------

type Planned = {
  id: string; title: string; signer: string; sender: string; nonce: string; calls: Call[];
  estimate: FeeEstimate | string; estimateNote: string; bounds?: Bounds; maxFee?: bigint; kmsHash?: string;
};
const dev = devWallet ?? PLACEHOLDER_DEV_SENDER;
const devNote = devWallet ? 'sender = the named dev wallet' : `sender = placeholder ${PLACEHOLDER_DEV_SENDER} (dev wallet not named yet); __validate__ skipped`;
const plan: Planned[] = [];

// Governance and the REVOKER holder must be separate from the KMS admin (C2 hands roles away from
// it), from the dev wallet and from the API relayer. Governance may hold REVOKER_ROLE itself.
if ((governance || revoker) && (!devWallet || !relayer)) {
  console.error('HANDOFF_CHECK_INCOMPLETE: --governance and --revoker need --dev-wallet and --relayer too, so the holders can be checked against both.');
  process.exit(1);
}
if (revoker && !governance) {
  console.error('GOVERNANCE_REQUIRED: --revoker needs --governance. C2 hands DEFAULT_ADMIN_ROLE and REVOKER_ROLE over in one transaction.');
  process.exit(1);
}
for (const [flag, holder] of [['--governance', governance], ['--revoker', revoker]] as const) {
  const clash = holder && [['the KMS admin', admin], ['the dev wallet', devWallet], ['the API relayer', relayer]].find(([, a]) => a && BigInt(a) === BigInt(holder));
  if (clash) {
    console.error(`HANDOFF_INVALID: ${flag} is ${clash[0]}. The governance account and the revoker must be accounts of their own.`);
    process.exit(1);
  }
}

const adminCalls1: Call[] = c1.status === 'calls' ? c1.calls : [];
// The proxy registry is uninitialized and holds no key, so the estimate always uses the full C1.
const fullC1: Call[] = [
  initializeCall(registry, [{ issuer: 0, aud: PROFILE.aud }]),
  ...[...googleKeys].map(([kid, limbs]) => setKeyCall(registry, 0, kid, limbs)),
];
// Without --governance the stand-ins below are for the estimate only; the hash needs the real holders.
const governanceHolder = governance ?? dev;
const revokerHolder = revoker ?? governanceHolder;
const adminCalls2: Call[] = governanceHandoffCalls(registry, admin, governanceHolder, revokerHolder);
/** The same calls against the proxy registry; renounce_role must name the caller, so it names the proxy admin. */
const proxied = (calls: Call[]): Call[] => calls.map((c) => ({
  ...c, contractAddress: PROXY_REGISTRY,
  calldata: c.entrypoint === 'renounce_role' ? [(c.calldata as string[])[0]!, PROXY_REGISTRY_ADMIN] : c.calldata,
}));

// Once the admin and the registry exist, estimate on them (SKIP_VALIDATE, from the admin): the real
// class, the real storage. Before that, the proxy on mainnet; nothing on Sepolia, which has none.
const realC1 = !!state.adminDeployed && !!state.registryDeployed && !!adminRoles?.keyWriter;
const realC2 = !!state.adminDeployed && !!state.registryDeployed && !!adminRoles?.defaultAdmin;
const noProxy = PROFILE.proxy ? 'proxy registry unusable (initialized or admin changed)' : 'not estimable before A and B land (no proxy registry on this network)';
const a1Estimate = realC1 ? (adminCalls1.length ? await tryEstimate(() => estimateInvoke(admin, adminCalls1)) : 'nothing left to estimate')
  : proxyUsable ? await tryEstimate(() => estimateInvoke(PROXY_REGISTRY_ADMIN, proxied(fullC1))) : noProxy;
const a2Estimate = realC2 ? await tryEstimate(() => estimateInvoke(admin, adminCalls2))
  : proxyUsable ? await tryEstimate(() => estimateInvoke(PROXY_REGISTRY_ADMIN, proxied(adminCalls2))) : noProxy;
const validateNote = `bounds add ${KMS_VALIDATE_L2_GAS_ALLOWANCE} L2 gas for the KMS secp256k1 __validate__ (allowance; measured at about 18.45M on Sepolia)`;
const realNote = `the calls on the deployed registry from the deployed KMS admin, SKIP_VALIDATE; ${validateNote}`;
const proxyNote = `proxy: same calls on the test registry ${PROXY_REGISTRY} (the JwkRegistry class before KEY_WRITER_ROLE) from its admin ${PROXY_REGISTRY_ADMIN}, SKIP_VALIDATE; ${validateNote}`;
const noteFor = (real: boolean) => real ? realNote : proxyUsable ? proxyNote : `no estimate yet; once estimable, ${validateNote}`;
const adminEstimateNote = noteFor(realC1);
const c2EstimateNote = noteFor(realC2);
const withBounds = (p: Planned, extraL2 = 0n): Planned => {
  if (typeof p.estimate === 'string') return p;
  const bounds = boundsFromEstimate(p.estimate, extraL2);
  return { ...p, bounds, maxFee: maxFeeFri(bounds) };
};

const c1Title = c1.status !== 'calls' ? '' : c1.initialize
  ? 'initialize([(Google, recovery aud)]) + set_key for each current Google RS256 key'
  : `the registry is initialized but incomplete: ${c1.calls.map((c) => c.entrypoint).join(' + ')} for the missing ${c1.calls.some((c) => c.entrypoint === 'add_whitelisted') ? 'Google recovery audience and ' : ''}Google key(s), without repeating initialize`;
const a1 = c1.status === 'done'
  ? { id: 'C1', title: 'initialize + set_key: done (initialized, the Google recovery audience is whitelisted, every key Google publishes now is stored)', signer: 'KMS admin', sender: admin, nonce: '-', calls: [], estimate: 'done', estimateNote: 'nothing to sign' } as Planned
  : c1.status === 'blocked'
    ? { id: 'C1', title: 'initialize([(Google, recovery aud)]) + set_key: BLOCKED', signer: 'KMS admin (Cloud KMS, via the operator tooling)', sender: admin, nonce: String(c1Nonce), calls: [], estimate: c1Blocked ?? `blocked: ${c1.reason}`, estimateNote: c1Blocked ? 'retry once Google publishes an eligible key' : 'nothing is planned until this is resolved' } as Planned
    : withBounds({ id: 'C1', title: c1Title, signer: 'KMS admin (Cloud KMS, via the operator tooling)', sender: admin, nonce: String(c1Nonce), calls: adminCalls1, estimate: a1Estimate, estimateNote: adminEstimateNote + (c1.initialize ? '' : '; the estimate is for the full C1 (initialize and every key), an upper bound for these calls') }, KMS_VALIDATE_L2_GAS_ALLOWANCE);
if (a1.bounds && a1.calls.length) a1.kmsHash = invokeV3Hash(admin, adminCalls1, c1Nonce, a1.bounds, 0n, PROFILE.chainId);
const c2Title = `grant_role(DEFAULT_ADMIN_ROLE, ${governance ?? '<governance account: decision pending>'}) + grant_role(REVOKER_ROLE, ${revoker ?? (governance ? 'governance' : '<REVOKER holder: decision pending>')}) + renounce_role(REVOKER_ROLE, admin) + renounce_role(DEFAULT_ADMIN_ROLE, admin)`;
const a2 = c2Done
  ? { id: 'C2', title: 'hand DEFAULT_ADMIN_ROLE and REVOKER_ROLE to governance: done (the KMS admin holds neither)', signer: 'KMS admin', sender: admin, nonce: '-', calls: [], estimate: 'done', estimateNote: 'nothing to sign' } as Planned
  : withBounds({ id: 'C2', title: c2Title, signer: 'KMS admin (Cloud KMS, via the operator tooling)', sender: admin, nonce: String(c2Nonce), calls: governance ? adminCalls2 : [], estimate: a2Estimate, estimateNote: c2EstimateNote + (governance ? '' : `; estimated with ${governanceHolder} as a stand-in holder, whose calls are not exported`) }, KMS_VALIDATE_L2_GAS_ALLOWANCE);
if (!c2Done && a2.bounds && governance) a2.kmsHash = invokeV3Hash(admin, adminCalls2, c2Nonce, a2.bounds, 0n, PROFILE.chainId);

// Fund only from known maxima: an unavailable admin estimate must not count as zero. A C1 already
// done needs no funding.
const c1Max = c1Done ? 0n : a1.maxFee;
const c2Max = c2Done ? 0n : a2.maxFee;
const fundTarget = c1Max !== undefined && c2Max !== undefined
  ? (((c1Max + c2Max) + 10n ** 18n - 1n) / 10n ** 18n + 2n) * 10n ** 18n // whole STRK, +2 STRK buffer
  : undefined;
// What the admin already holds counts: a re-run after funding must not ask for the same transfer again.
const adminBalance = state.adminDeployed ? await tryBalance(admin) : 0n;
const fundRounded = fundTarget === undefined || adminBalance === undefined ? undefined
  : fundTarget <= adminBalance ? 0n
  : ((fundTarget - adminBalance + 10n ** 18n - 1n) / 10n ** 18n) * 10n ** 18n;

// The runbook assumes the KmsK1Admin class is declared (it is on mainnet). Where it is not (Sepolia),
// A cannot land until it is: A0 declares it.
if (!state.adminClassDeclared) plan.push(withBounds({ id: 'A0', title: `declare KmsK1Admin ${built.admin.classHash} (compiled ${built.admin.compiledClassHash})`, signer: 'dev wallet', sender: dev, nonce: 'wallet', calls: [], estimate: !toolchainMatches ? 'REFUSED: the built KmsK1Admin is not the planned class' : await tryEstimate(() => estimateDeclare(dev, 'kamui_KmsK1Admin', built.admin.compiledClassHash)), estimateNote: devNote }));
// A deployed contract makes its UDC deploy revert, so a landed A or B is shown as done, not as an estimate error.
const deployedRow = (id: string, what: string, at: string): Planned => ({ id, title: `${what}: done (deployed, class ${at})`, signer: 'dev wallet', sender: dev, nonce: '-', calls: [], estimate: 'done', estimateNote: 'nothing to sign' });
plan.push(state.adminDeployed ? deployedRow('A', 'deploy KmsK1Admin', state.adminDeployed) : withBounds({ id: 'A', title: 'deploy KmsK1Admin through the UDC (unique = false)', signer: 'dev wallet', sender: dev, nonce: 'wallet', calls: [adminDeploy.call], estimate: await tryEstimate(() => estimateInvoke(dev, [adminDeploy.call])), estimateNote: devNote }));
plan.push(fundRounded === 0n && !(c1Done && c2Done) ? { id: 'A2', title: `fund the KMS admin: not needed (it holds ${strk(adminBalance!)} STRK, the C1 + C2 maxima + 2 STRK need ${strk(fundTarget!)})`, signer: 'dev wallet', sender: dev, nonce: '-', calls: [], estimate: 'done', estimateNote: 'nothing to sign' } as Planned : c1Done && c2Done ? { id: 'A2', title: 'fund the KMS admin: not needed (C1 and C2 are done)', signer: 'dev wallet', sender: dev, nonce: '-', calls: [], estimate: 'done', estimateNote: 'nothing to sign' } as Planned : withBounds({ id: 'A2', title: fundRounded === undefined ? 'fund the KMS admin: amount PENDING (a C1 or C2 maximum fee, or the admin balance, is unavailable)' : `fund the KMS admin with ${strk(fundRounded)} STRK (C1 + C2 maxima + 2 STRK = ${strk(fundTarget!)}, less the ${strk(adminBalance!)} STRK it holds)`, signer: 'dev wallet', sender: dev, nonce: 'wallet', calls: fundRounded === undefined ? [] : [strkTransferCall(admin, fundRounded)], estimate: await tryEstimate(() => estimateInvoke(dev, [strkTransferCall(admin, 1n)])), estimateNote: devNote + '; estimated with a 1 fri transfer so the placeholder balance does not matter' }));
plan.push(withBounds({ id: 'B0', title: `declare JwkRegistry ${built.registry.classHash} (compiled ${built.registry.compiledClassHash})`, signer: 'dev wallet', sender: dev, nonce: 'wallet', calls: [], estimate: !toolchainMatches ? 'REFUSED: the built JwkRegistry is not the class this plan deploys: build contracts/ at this commit with scarb 2.22.0' : state.registryClassDeclared ? 'already declared' : await tryEstimate(() => estimateDeclare(dev, 'kamui_JwkRegistry', built.registry.compiledClassHash)), estimateNote: devNote }));
plan.push(state.registryDeployed ? deployedRow('B', 'deploy JwkRegistry', state.registryDeployed) : withBounds({ id: 'B', title: 'deploy JwkRegistry(owner = KMS admin) through the UDC (unique = false)', signer: 'dev wallet', sender: dev, nonce: 'wallet', calls: [registryDeploy.call], estimate: state.registryClassDeclared ? await tryEstimate(() => estimateInvoke(dev, [registryDeploy.call])) : 'not estimable before B0 lands (class not declared)', estimateNote: devNote }));
plan.push(a1);
plan.push(a2);
// Nothing in this plan proposes an upgrade, a key writer or a revoker's removal, so all three must
// read (0, 0) on the deployed registry: `pending_upgrade()`, `pending_key_writer()` and
// `pending_revoker_removal()` each return (felt, timestamp).
const pendingOf = async (view: string) => {
  const [value, readyAt] = await call(registry, view);
  return BigInt(value!) === 0n ? undefined : { value: '0x' + BigInt(value!).toString(16), readyAt: Number(BigInt(readyAt!)) };
};
const pending = state.registryDeployed ? { upgrade: await pendingOf('pending_upgrade'), keyWriter: await pendingOf('pending_key_writer'), revokerRemoval: await pendingOf('pending_revoker_removal') } : undefined;
const pendingNames = [...(pending?.upgrade ? [`upgrade to ${pending.upgrade.value}`] : []), ...(pending?.keyWriter ? [`key writer ${pending.keyWriter.value}`] : []), ...(pending?.revokerRemoval ? [`removal of revoker ${pending.revokerRemoval.value}`] : [])];
const dRefused = declareRefusal({ registryDeployed: !!state.registryDeployed, c1Done, c2Done, governanceIsAdmin: governanceRoles?.defaultAdmin, pending: pendingNames });
plan.push(withBounds({ id: 'D', title: `declare KamuiAccount ${built.account.classHash} (compiled ${built.account.compiledClassHash})`, signer: 'dev wallet', sender: dev, nonce: 'wallet', calls: [], estimate: dRefused ? dRefused : !artifactPinsRegistry || artifactCarriesSepoliaPin ? (NETWORK === 'mainnet' ? 'REFUSED: the built KamuiAccount does not carry this registry (stale or Sepolia build): run `scarb build` with the mainnet feature and re-run' : 'REFUSED: the built KamuiAccount does not carry the rehearsal registry, or still carries another network\'s: build the rehearsal class (runbook, Sepolia dress rehearsal, step D) and re-run') : state.accountClassDeclared ? 'already declared' : await tryEstimate(() => estimateDeclare(dev, 'kamui_KamuiAccount', built.account.compiledClassHash)), estimateNote: devNote }));
plan.push(withBounds({ id: 'E1', title: `declare ProverExecutor ${built.executor.classHash} (compiled ${built.executor.compiledClassHash})`, signer: 'dev wallet', sender: dev, nonce: 'wallet', calls: [], estimate: state.executorClassDeclared ? 'already declared' : await tryEstimate(() => estimateDeclare(dev, 'kamui_ProverExecutor', built.executor.compiledClassHash)), estimateNote: devNote }));
plan.push(state.executorDeployed ? deployedRow('E2', 'deploy ProverExecutor', state.executorDeployed) : withBounds({ id: 'E2', title: 'deploy ProverExecutor through the UDC (unique = false, salt prover_executor_v1, no calldata)', signer: 'dev wallet', sender: dev, nonce: 'wallet', calls: [executorDeploy.call], estimate: state.executorClassDeclared ? await tryEstimate(() => estimateInvoke(dev, [executorDeploy.call])) : 'not estimable before E1 lands (class not declared); expect about the cost of B', estimateNote: devNote }));

// ---------- output ----------

const out = {
  network: { name: NETWORK, chainId, block: head, blockTimestamp: headBlock.timestamp },
  toolchain: { builtClasses: built, buildsPlannedRegistryAndAdmin: toolchainMatches },
  addresses: {
    kmsAdmin: admin, kmsAdminSalt: ADMIN_SALT, kmsAdminPublicKey: publicKey,
    registry, registrySalt: REGISTRY_SALT, componentCairoMainnetPin: pinned, pinMatchesRegistry: BigInt(pinned) === BigInt(registry), builtAccountPinsRegistry: artifactPinsRegistry && !artifactCarriesSepoliaPin,
    proverExecutor: executorDeploy.address, executorSalt: EXECUTOR_SALT,
  },
  state,
  google: { fetchedAt: new Date().toISOString(), kids: [...googleKeys].map(([kid, limbs]) => ({ kid, modulusHash: '0x' + modulusHash(limbs).toString(16) })) },
  roles: {
    governance: governance ?? 'DECISION PENDING',
    revoker: revoker ?? (governance ? 'governance (no separate --revoker)' : 'DECISION PENDING'),
    relayer: relayer ?? 'not given',
    // Address comparisons only, not a chain read: after B and after C2, read has_role for the relayer.
    relayerIsNotAdminOrRevoker: relayer ? BigInt(relayer) !== BigInt(admin) && (!governance || BigInt(relayer) !== BigInt(governance)) && (!revoker || BigInt(relayer) !== BigInt(revoker)) : 'unchecked (pass --relayer)',
    kmsAdminRoles: adminRoles ?? 'not read (registry not deployed)',
    pendingUpgrade: pending ? pending.upgrade ?? 'none' : 'not read (registry not deployed)',
    pendingKeyWriter: pending ? pending.keyWriter ?? 'none' : 'not read (registry not deployed)',
    pendingRevokerRemoval: pending ? pending.revokerRemoval ?? 'none' : 'not read (registry not deployed)',
    governanceRoles: governanceRoles ?? 'not read (registry not deployed, or no --governance)',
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

console.log(`${PROFILE.label} (${chainId}) at block ${head}, read-only. Nothing below is signed or sent.\n`);
console.log(`KMS admin       ${admin}  (${state.adminDeployed ? 'DEPLOYED ' + state.adminDeployed : 'not deployed'})`);
console.log(`JwkRegistry     ${registry}  (${state.registryDeployed ? 'DEPLOYED ' + state.registryDeployed : 'not deployed'})`);
if (NETWORK === 'mainnet') console.log(`  component.cairo mainnet pin ${pinned} ${out.addresses.pinMatchesRegistry ? 'matches' : 'DOES NOT MATCH: rebuild the class'}`);
console.log(`  built KamuiAccount artifact ${out.addresses.builtAccountPinsRegistry ? 'carries this registry' : `DOES NOT carry this registry: rebuild for ${NETWORK === 'mainnet' ? 'mainnet' : 'the rehearsal'} (D refused)`}`);
console.log(`ProverExecutor  ${executorDeploy.address}  (${state.executorDeployed ? 'DEPLOYED' : 'not deployed'}; class ${state.executorClassDeclared ? 'declared' : 'not declared'})`);
console.log(`KamuiAccount    ${built.account.classHash}  (${state.accountClassDeclared ? 'declared' : 'not declared'}), compiled ${built.account.compiledClassHash}`);
console.log(`JwkRegistry class at deployment ${JWK_REGISTRY_DEPLOYED_CLASS}  (${state.registryClassDeclared ? 'declared' : 'not declared: B0'})`);
console.log(`The build produces the planned JwkRegistry class and the declared KmsK1Admin class: ${toolchainMatches}`);
if (pending) console.log(`Pending on the registry: upgrade ${pending.upgrade ? `${pending.upgrade.value}, ready at ${new Date(pending.upgrade.readyAt * 1000).toISOString()}` : 'none'}; key writer ${pending.keyWriter ? `${pending.keyWriter.value}, ready at ${new Date(pending.keyWriter.readyAt * 1000).toISOString()}` : 'none'}; revoker removal ${pending.revokerRemoval ? `${pending.revokerRemoval.value}, ready at ${new Date(pending.revokerRemoval.readyAt * 1000).toISOString()}` : 'none'}${pendingNames.length ? ' (NOT EXPECTED by this plan: find out who proposed it; the admin can cancel any of them, a revoker the upgrade or the key writer)' : ''}`);
if (adminRoles) console.log(`KMS admin roles on the registry: DEFAULT_ADMIN ${adminRoles.defaultAdmin}, REVOKER ${adminRoles.revoker}, KEY_WRITER ${adminRoles.keyWriter}${c2Done ? ' (handoff done)' : ' (handoff C2 pending)'}`);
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
