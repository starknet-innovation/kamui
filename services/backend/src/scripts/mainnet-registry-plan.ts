// Pure helpers for plan-mainnet-registry.ts: the Foundation-owned JwkRegistry on Starknet mainnet,
// its KmsK1Admin owner and the KamuiAccount class that pins it (contracts/docs/mainnet-foundation-registry.md).
// Nothing here talks to a network, holds a key or signs: it builds calls, calldata, addresses and
// transaction hashes for review. The planner sends them nowhere.

import { assertSec1Point } from '../kms/gcp-kms-signer';
import { CallData, ETransactionVersion, byteArray, hash, transaction, type Call } from 'starknet';

export const SN_MAIN_CHAIN_ID = '0x534e5f4d41494e';

/** The Universal Deployer (OpenZeppelin v2, `deploy_contract`), as starknet.js 11.12 `UDC`. */
export const UDC_ADDRESS = '0x02ceed65a4bd731034c01113685c831b01c15d7d432f71afb1cf1634b53a2125';
export const UDC_ENTRYPOINT = 'deploy_contract';

/** STRK on mainnet (fee token). */
export const STRK_TOKEN = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';

/** Already declared on mainnet (contracts/docs/mainnet-proof.md). */
export const KMS_K1_ADMIN_CLASS = '0x2c3d6c69e68e4e6410ee4f321b9d012506e4dc52d8d26183dc3968c2dec9aa0';
/**
 * The JwkRegistry with KEY_WRITER_ROLE (contracts/src/jwt/registry.cairo), as `scarb build`
 * (2.22.0) produces it. Not declared on mainnet yet: step B0 declares it.
 */
export const JWK_REGISTRY_CLASS = '0x66620e99f61ba56db6b991a4d4c3f689e1813ffa4dd380983f98814afa86f20';
/**
 * The JwkRegistry class before KEY_WRITER_ROLE, declared on mainnet and deployed as the 1 December
 * test registry. Only a stand-in for fee estimates: the same calls run the same code paths there,
 * except that `initialize` and `set_key` check DEFAULT_ADMIN_ROLE instead of KEY_WRITER_ROLE.
 */
export const PREVIOUS_JWK_REGISTRY_CLASS = '0x49d0fdd509c9d813dd904b42a9225782c87e3cc2c361c8e85a14526e18d5506';

/** Text as the felt of a Cairo short string (at most 31 ASCII bytes). */
export function shortStringHex(text: string): string {
  if (!/^[\x20-\x7e]{1,31}$/.test(text)) throw new Error('short string must be 1-31 printable ASCII bytes');
  return '0x' + Buffer.from(text, 'ascii').toString('hex');
}

/** Salts proposed by this plan. Changing one changes every address derived from it. */
export const ADMIN_SALT = shortStringHex('kamui_registry_admin_v1');
export const REGISTRY_SALT = shortStringHex('jwk_registry_snf_v1');
/** services/backend/src/scripts/deploy-executor.ts */
export const EXECUTOR_SALT = shortStringHex('prover_executor_v1');

export const GOOGLE_ISS = 'https://accounts.google.com';
/** The Google web client whose tokens may recover any Google account (initialize's audience). */
export const GOOGLE_RECOVERY_AUD = '900868881003-lf9r4l2cb9hei61lovavrscur3gc8r3c.apps.googleusercontent.com';

/** `Issuer` enum index (contracts/src/jwt/types.cairo): Google = 0, Apple = 1. */
export type IssuerVariant = 0 | 1;

export const DEFAULT_ADMIN_ROLE = '0x0';
export const REVOKER_ROLE = hash.getSelectorFromName('REVOKER_ROLE');
/** May `initialize` and `set_key`, nothing else. The KMS admin keeps only this role after C2. */
export const KEY_WRITER_ROLE = hash.getSelectorFromName('KEY_WRITER_ROLE');

const hex = (value: bigint | string | number) => '0x' + BigInt(value).toString(16);

/**
 * KmsK1Admin constructor calldata from an uncompressed secp256k1 public key (`0x04` + x + y):
 * [x.low, x.high, y.low, y.high], as KmsK1Signer.constructorCalldata (infra/aws/registry-admin/signer.ts).
 */
export function kmsAdminConstructorCalldata(publicKey: string): string[] {
  if (!/^0x04[0-9a-f]{128}$/.test(publicKey)) throw new Error('public key must be 0x04 + 64 bytes, lowercase hex');
  // An off-curve point would make the KmsK1Admin constructor revert: refuse before any address or call is derived.
  assertSec1Point(publicKey);
  const x = BigInt('0x' + publicKey.slice(4, 68));
  const y = BigInt('0x' + publicKey.slice(68));
  const mask = (1n << 128n) - 1n;
  return [x & mask, x >> 128n, y & mask, y >> 128n].map(hex);
}

/**
 * A Universal Deployer call with unique = false (`not_from_zero` = false). The UDC then deploys
 * "from zero": the deployer address in the derivation is 0 and the salt is used as given, so the
 * address is the same counterfactual address a DEPLOY_ACCOUNT with this class, salt and calldata
 * would get, whoever sends it. Same derivation as starknet.js Deployer.buildDeployerCall.
 */
export function udcDeploy(classHash: string, salt: string, constructorCalldata: string[]): { call: Call; address: string } {
  const compiled = CallData.compile(constructorCalldata);
  return {
    call: {
      contractAddress: UDC_ADDRESS,
      entrypoint: UDC_ENTRYPOINT,
      calldata: [hex(classHash), hex(salt), '0x0', hex(compiled.length), ...compiled.map(hex)],
    },
    address: hex(hash.calculateContractAddressFromHash(salt, classHash, compiled, 0)),
  };
}

/** `initialize(audiences: Array<(Issuer, ByteArray)>)` */
export function initializeCall(registry: string, audiences: { issuer: IssuerVariant; aud: string }[]): Call {
  if (audiences.length === 0) throw new Error('NO_AUDIENCES');
  return {
    contractAddress: registry,
    entrypoint: 'initialize',
    calldata: CallData.compile([audiences.length, ...audiences.flatMap((a) => [a.issuer, byteArray.byteArrayFromString(a.aud)])]),
  };
}

/** `add_whitelisted(issuer, aud)`: admin only, callable before or after initialize. */
export function addWhitelistedCall(registry: string, issuer: IssuerVariant, aud: string): Call {
  return { contractAddress: registry, entrypoint: 'add_whitelisted', calldata: CallData.compile([issuer, byteArray.byteArrayFromString(aud)]) };
}

/** `set_key(issuer, kid, key)`, the key as 24 u96 limbs low to high (jwk/modulus.ts modulusLimbs), as the rotator sends it. */
export function setKeyCall(registry: string, issuer: IssuerVariant, kid: string, limbs: bigint[]): Call {
  if (limbs.length !== 24) throw new Error('an RSA-2048 key has 24 limbs');
  return { contractAddress: registry, entrypoint: 'set_key', calldata: CallData.compile([issuer, byteArray.byteArrayFromString(kid), ...limbs]) };
}

export function grantRoleCall(registry: string, role: string, account: string): Call {
  return { contractAddress: registry, entrypoint: 'grant_role', calldata: [hex(role), hex(account)] };
}

/** OpenZeppelin AccessControl: `account` must be the caller. */
export function renounceRoleCall(registry: string, role: string, account: string): Call {
  return { contractAddress: registry, entrypoint: 'renounce_role', calldata: [hex(role), hex(account)] };
}

/**
 * C2, one atomic transaction from the registry's owner (the KMS admin): the governance account gets
 * DEFAULT_ADMIN_ROLE (role administration, audience additions, upgrade), `revoker` gets
 * REVOKER_ROLE, and the owner renounces both. It keeps KEY_WRITER_ROLE. The admin role is
 * renounced last: until then the owner needs it to grant.
 */
export function governanceHandoffCalls(registry: string, owner: string, governance: string, revoker: string): Call[] {
  for (const [name, holder] of [['governance', governance], ['revoker', revoker]] as const) {
    if (BigInt(holder) === 0n || BigInt(holder) === BigInt(owner)) throw new Error(`HANDOFF_INVALID: ${name} must be a separate, non-zero account`);
  }
  return [
    grantRoleCall(registry, DEFAULT_ADMIN_ROLE, governance),
    grantRoleCall(registry, REVOKER_ROLE, revoker),
    renounceRoleCall(registry, REVOKER_ROLE, owner),
    renounceRoleCall(registry, DEFAULT_ADMIN_ROLE, owner),
  ];
}

export function strkTransferCall(to: string, amountFri: bigint): Call {
  const mask = (1n << 128n) - 1n;
  return { contractAddress: STRK_TOKEN, entrypoint: 'transfer', calldata: [hex(to), hex(amountFri & mask), hex(amountFri >> 128n)] };
}

/** The account `__execute__` calldata of a multicall (Cairo 1 Call array). */
export function executeCalldata(calls: Call[]): string[] {
  return transaction.getExecuteCalldata(calls, '1').map(hex);
}

export type Bounds = Record<'l1_gas' | 'l2_gas' | 'l1_data_gas', { max_amount: bigint; max_price_per_unit: bigint }>;

/** What starknet_estimateFee returns per transaction (RPC v0.8+), as bigints. */
export type FeeEstimate = {
  l1_gas_consumed: bigint; l1_gas_price: bigint;
  l2_gas_consumed: bigint; l2_gas_price: bigint;
  l1_data_gas_consumed: bigint; l1_data_gas_price: bigint;
  overall_fee: bigint;
};

/**
 * Resource bounds from an estimate: amounts x1.5 (plus `extraL2Gas`, e.g. for a __validate__ the
 * estimate skipped), prices x2. Same shape the operator input and the wallets use.
 */
export function boundsFromEstimate(e: FeeEstimate, extraL2Gas = 0n): Bounds {
  const up = (n: bigint) => (n * 3n + 1n) / 2n;
  return {
    l1_gas: { max_amount: up(e.l1_gas_consumed), max_price_per_unit: e.l1_gas_price * 2n },
    l2_gas: { max_amount: up(e.l2_gas_consumed) + extraL2Gas, max_price_per_unit: e.l2_gas_price * 2n },
    l1_data_gas: { max_amount: up(e.l1_data_gas_consumed), max_price_per_unit: e.l1_data_gas_price * 2n },
  };
}

/** The most a transaction with these bounds and tip can be charged, in fri. */
export function maxFeeFri(b: Bounds, tip = 0n): bigint {
  return b.l1_gas.max_amount * b.l1_gas.max_price_per_unit
    + b.l2_gas.max_amount * (b.l2_gas.max_price_per_unit + tip)
    + b.l1_data_gas.max_amount * b.l1_data_gas.max_price_per_unit;
}

/**
 * The V3 INVOKE transaction hash an account signs (for KmsK1Admin: the 32-byte big-endian digest
 * Cloud KMS signs). L1 data availability, no paymaster, no deployment data, no proof facts.
 */
export function invokeV3Hash(sender: string, calls: Call[], nonce: bigint, bounds: Bounds, tip = 0n, chainId = SN_MAIN_CHAIN_ID): string {
  return hex(hash.calculateInvokeTransactionHash({
    senderAddress: sender,
    version: ETransactionVersion.V3,
    compiledCalldata: transaction.getExecuteCalldata(calls, '1'),
    chainId: chainId as Parameters<typeof hash.calculateInvokeTransactionHash>[0]['chainId'],
    nonce,
    accountDeploymentData: [],
    nonceDataAvailabilityMode: 0,
    feeDataAvailabilityMode: 0,
    resourceBounds: bounds,
    tip,
    paymasterData: [],
  } as Parameters<typeof hash.calculateInvokeTransactionHash>[0]));
}

/** fri as STRK with six decimals. */
export function strk(fri: bigint): string {
  const sign = fri < 0n ? '-' : '';
  const abs = fri < 0n ? -fri : fri;
  const micro = (abs + 500_000_000_000n) / 1_000_000_000_000n;
  return `${sign}${micro / 1_000_000n}.${(micro % 1_000_000n).toString().padStart(6, '0')}`;
}

/**
 * The only JSON-RPC methods the planner may call. No starknet_add*Transaction is listed, so the
 * planner has no way to submit anything even if its code were changed to try.
 */
export const READ_ONLY_METHODS: ReadonlySet<string> = new Set([
  'starknet_chainId', 'starknet_blockNumber', 'starknet_getBlockWithTxHashes', 'starknet_call',
  'starknet_estimateFee', 'starknet_getClassHashAt', 'starknet_getClass', 'starknet_getNonce',
]);

export function assertReadOnlyMethod(method: string): void {
  if (!READ_ONLY_METHODS.has(method)) throw new Error(`PLANNER_METHOD_FORBIDDEN: ${method}`);
}

/** The mainnet JWK_REGISTRY_ADDRESS compiled into the KamuiAccount class (contracts/src/social/component.cairo). */
export function mainnetRegistryConstant(componentSource: string): string {
  const match = /#\[cfg\(feature: 'mainnet'\)\]\s*pub const JWK_REGISTRY_ADDRESS: ContractAddress =\s*(0x[0-9a-fA-F]+);/.exec(componentSource);
  if (!match) throw new Error('mainnet JWK_REGISTRY_ADDRESS not found in component.cairo');
  return hex(match[1]!);
}
