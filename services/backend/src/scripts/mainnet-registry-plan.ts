// Pure helpers for plan-mainnet-registry.ts: the Foundation-owned JwkRegistry on Starknet mainnet,
// its KmsK1Admin owner and the KamuiAccount class that pins it (contracts/docs/mainnet-foundation-registry.md).
// Nothing here talks to a network, holds a key or signs: it builds calls, calldata, addresses and
// transaction hashes for review. The planner sends them nowhere.

import { assertSec1Point } from '../kms/gcp-kms-signer';
import { CallData, ETransactionVersion, byteArray, hash, transaction, type Call } from 'starknet';
import nextJwkRegistryClass from './next-jwk-registry-class.txt' with { type: 'text' };

export const SN_MAIN_CHAIN_ID = '0x534e5f4d41494e';
export const SN_SEPOLIA_CHAIN_ID = '0x534e5f5345504f4c4941';

/** The Universal Deployer (OpenZeppelin v2, `deploy_contract`), as starknet.js 11.12 `UDC`. */
export const UDC_ADDRESS = '0x02ceed65a4bd731034c01113685c831b01c15d7d432f71afb1cf1634b53a2125';
export const UDC_ENTRYPOINT = 'deploy_contract';

/** STRK on mainnet (fee token). */
export const STRK_TOKEN = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';

/** Already declared on mainnet (contracts/docs/mainnet-proof.md). */
export const KMS_K1_ADMIN_CLASS = '0x2c3d6c69e68e4e6410ee4f321b9d012506e4dc52d8d26183dc3968c2dec9aa0';
// A registry has two classes. The one it was DEPLOYED with gives its address, for ever. The one it
// runs NOW changes when governance upgrades it in place. Derive an address only from
// JWK_REGISTRY_DEPLOYED_CLASS; compare what the chain reports only with JWK_REGISTRY_CLASSES_NOW.
/**
 * The class the mainnet and hosted Sepolia registries were deployed with. Never change it: both
 * addresses follow from it. The JwkRegistry with KEY_WRITER_ROLE, the delayed upgrade, key-writer grant and revoker
 * removal, and `set_key` that never overwrites a kid ('KEY_EXISTS', runbook decision 7)
 * (contracts/src/jwt/registry.cairo), as `scarb build`
 * (2.22.0) produced it at that commit. Declared on mainnet on 15 December 2026 (step B0).
 */
export const JWK_REGISTRY_DEPLOYED_CLASS = '0x265e85231091ca3f339a5b6a2257b867f145f6768739a3e2881f969b34d558';
/** The class with a store for Discord's 4096-bit keys and without Facebook and Twitch. Its source is commit 433aad6. */
export const JWK_REGISTRY_DISCORD_CLASS = '0x1c8729c80a3687b418493267f795a458d99b1d1ba869ea1f8ea40c5ee59d7b8';
/**
 * The class the registries are upgraded to next: what contracts/ builds now. The hash is written
 * only in next-jwk-registry-class.txt; contracts/tests/test_class_list.cairo declares the class
 * and checks it against that file.
 */
export const NEXT_JWK_REGISTRY_CLASS = nextJwkRegistryClass.trim();
/** The reviewed classes a registry may run now, before and after an upgrade. No other is accepted. */
export const JWK_REGISTRY_CLASSES_NOW: readonly string[] = [JWK_REGISTRY_DEPLOYED_CLASS, JWK_REGISTRY_DISCORD_CLASS, NEXT_JWK_REGISTRY_CLASS];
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
/**
 * The Sepolia dress rehearsal's audience: the OAuth client of the hosted Sepolia keychain
 * (kamui-offchain envs/sepolia `google_client_id`). It must equal the operator tooling's pin
 * (infra/registry-admin/networks.ts SEPOLIA_REHEARSAL_PINS.googleRecoveryAud).
 */
export const SEPOLIA_REHEARSAL_GOOGLE_AUD = '900868881003-qcgm36vr5rc31lcttr60d9nmqeb0f6ps.apps.googleusercontent.com';

/** `Issuer` enum index (contracts/src/jwt/types.cairo): Google = 0, Apple = 1. */
export type IssuerVariant = 0 | 1;

export const DEFAULT_ADMIN_ROLE = '0x0';
export const REVOKER_ROLE = hash.getSelectorFromName('REVOKER_ROLE');
/** May `initialize` and `set_key`, nothing else. The KMS admin keeps only this role after C2. */
export const KEY_WRITER_ROLE = hash.getSelectorFromName('KEY_WRITER_ROLE');

const hex = (value: bigint | string | number) => '0x' + BigInt(value).toString(16);

/**
 * KmsK1Admin constructor calldata from an uncompressed secp256k1 public key (`0x04` + x + y):
 * [x.low, x.high, y.low, y.high], as KmsK1Signer.constructorCalldata (infra/registry-admin/signer.ts).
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

/** What the deployed registry holds of C1, read from chain. `keys` is undefined when the issuer's keys could not be fetched. */
export type RegistryContent = {
  initialized: boolean;
  /** `is_whitelisted(Google, GOOGLE_RECOVERY_AUD)`. */
  audienceWhitelisted: boolean;
  /** Each key Google publishes now, and what `get_key` returns for its kid (null: no such key). */
  keys?: { kid: string; limbs: bigint[]; stored: bigint[] | null }[];
};
export type C1Plan =
  | { status: 'done' }
  | { status: 'calls'; calls: Call[]; initialize: boolean }
  | { status: 'blocked'; reason: string };

/**
 * What is left of C1 on a registry, from its content rather than from `is_initialized` alone:
 * an `initialize` without keys leaves a registry no Google proof verifies against. C1 is done
 * only when the registry is initialized, the Google recovery audience is whitelisted and every
 * key Google publishes now is stored with the same modulus. Otherwise the missing writes are
 * planned, and `initialize` is not repeated (it reverts on a second call). A stored key that
 * differs from the published one is never overwritten by a plan: it blocks.
 * `ownerIsAdmin`: whether the KMS admin still holds DEFAULT_ADMIN_ROLE, which `add_whitelisted` needs.
 */
export function c1Plan(registry: string, content: RegistryContent, ownerIsAdmin: boolean, aud: string = GOOGLE_RECOVERY_AUD): C1Plan {
  if (!content.keys || content.keys.length === 0) return { status: 'blocked', reason: "Google's current keys are not available, so the registry's keys cannot be planned or checked" };
  const differs = content.keys.find((k) => k.stored && (k.stored.length !== k.limbs.length || k.stored.some((limb, i) => limb !== k.limbs[i])));
  if (differs) return { status: 'blocked', reason: `REGISTRY_KEY_MISMATCH: the registry stores another modulus than Google publishes for kid ${differs.kid}; investigate before any write` };
  const missing = content.keys.filter((k) => !k.stored).map((k) => setKeyCall(registry, 0, k.kid, k.limbs));
  if (!content.initialized) return { status: 'calls', initialize: true, calls: [initializeCall(registry, [{ issuer: 0, aud }]), ...missing] };
  if (!content.audienceWhitelisted && !ownerIsAdmin) {
    return { status: 'blocked', reason: 'the registry is initialized without the Google recovery audience, and the KMS admin no longer holds DEFAULT_ADMIN_ROLE: the governance account must send add_whitelisted(Google, recovery aud)' };
  }
  const calls = [...(content.audienceWhitelisted ? [] : [addWhitelistedCall(registry, 0, aud)]), ...missing];
  return calls.length ? { status: 'calls', initialize: false, calls } : { status: 'done' };
}

/**
 * Why D (declaring the account class that pins the registry) is refused on a deployed registry,
 * or undefined when it may go ahead. The class is declared only once the registry it pins works
 * for Google recovery (C1), the KMS admin is reduced to key writer (C2), no upgrade, no key
 * writer and no revoker's removal is proposed (`pending`), and a named governance
 * account has been read on chain as the holder of DEFAULT_ADMIN_ROLE: without that last read,
 * "the KMS admin holds no admin role" also describes a registry nobody administers.
 */
export function declareRefusal(s: { registryDeployed: boolean; c1Done: boolean; c2Done: boolean; governanceIsAdmin: boolean | undefined; pending?: string[] }): string | undefined {
  if (!s.registryDeployed) return undefined;
  if (!s.c1Done || !s.c2Done) return 'REFUSED: the registry is deployed but C1 and the governance handoff (C2) are not both done; the account class is declared only once the KMS admin holds KEY_WRITER_ROLE alone';
  if (s.governanceIsAdmin === undefined) return 'REFUSED: C2 is done, but no governance account was named: pass --governance so its DEFAULT_ADMIN_ROLE is read on chain before the account class is declared';
  if (!s.governanceIsAdmin) return 'REFUSED: --governance does not hold DEFAULT_ADMIN_ROLE on the registry';
  // A registry with an upgrade, a key writer or a revoker's removal on its way is about to change
  // what it trusts, or who can stop that.
  if (s.pending?.length) return `REFUSED: the registry has a pending ${s.pending.join(' and a pending ')}; the account class is declared only on a registry with nothing proposed`;
  return undefined;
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
