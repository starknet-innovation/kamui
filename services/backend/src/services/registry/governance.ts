// Startup gate for the selected offline registry-administration model. This only
// checks that the configured API relayer holds none of the registry's three roles on the registry pinned for the configured
// chain; it does not prove custody of other keys, a timelock, or general host isolation.
import { hash, type RpcProvider } from 'starknet';

// The hosted Sepolia registry: the no-overwrite rehearsal registry (contracts/src/social/component.cairo
// `sepolia`, infra/aws/registry-admin/networks.ts SEPOLIA_REHEARSAL_PINS.registry). Until December 2026
// it was 0x4bc2b2af…9808.
export const PINNED_SEPOLIA_REGISTRY = '0x7cb870e570a286ecea871866723ad148693273c1227cacff1cc213415e2e8a2';
const SEPOLIA_CHAIN_ID = '0x534e5f5345504f4c4941';
const MAINNET_CHAIN_ID = '0x534e5f4d41494e';
/**
 * The registry each supported chain is pinned to in code. A chain listed here ignores
 * configuration: a different `<CHAIN>_PINNED_REGISTRY_ADDRESS` refuses startup.
 * SN_MAIN has no code pin yet: the production mainnet registry has not been decided, so the
 * operator must state it in `SN_MAIN_PINNED_REGISTRY_ADDRESS`, and it must equal the registry
 * the API is configured with. TODO: pin it here once decided, and drop the configured pin.
 */
const CODE_PINS = new Map<bigint, string>([[BigInt(SEPOLIA_CHAIN_ID), PINNED_SEPOLIA_REGISTRY]]);
const SUPPORTED_CHAINS = new Set([BigInt(SEPOLIA_CHAIN_ID), BigInt(MAINNET_CHAIN_ID)]);
const HEX = /^0x[0-9a-fA-F]{1,64}$/;
const ADDRESS_BOUND = 1n << 251n;
const REVOKER_ROLE = hash.getSelectorFromName('REVOKER_ROLE');
/** Writes issuer keys. A registry deployed before this role existed answers false for it. */
const KEY_WRITER_ROLE = hash.getSelectorFromName('KEY_WRITER_ROLE');

export type RegistryGovernanceContext = {
  provider: Pick<RpcProvider, 'getChainId' | 'callContract'>;
  /** The configured chain (CHAIN_ID as a felt). The node must report the same chain. */
  chainId: string;
  registryAddress: string;
  relayerAddress: string;
  /** `<CHAIN>_PINNED_REGISTRY_ADDRESS`. Required for a chain without a code pin (SN_MAIN). */
  configuredPin?: string;
};

/** The registry pinned for `chainId`: the code pin, else the operator's explicit pin. */
export function pinnedRegistryFor(chainId: string, configuredPin?: string): string {
  if (!SUPPORTED_CHAINS.has(BigInt(chainId))) throw new Error('REGISTRY_GOVERNANCE_CHAIN_MISMATCH');
  const pin = configuredPin || undefined;
  if (pin !== undefined && (!HEX.test(pin) || BigInt(pin) === 0n || BigInt(pin) >= ADDRESS_BOUND)) throw new Error('REGISTRY_GOVERNANCE_CONFIG_INVALID');
  const code = CODE_PINS.get(BigInt(chainId));
  if (code) {
    if (pin !== undefined && BigInt(pin) !== BigInt(code)) throw new Error('REGISTRY_GOVERNANCE_PIN_MISMATCH');
    return code;
  }
  if (pin === undefined) throw new Error('REGISTRY_GOVERNANCE_PIN_UNSET');
  return pin;
}

/** No mutations or secrets. Any ambiguous/unavailable role view refuses startup. */
export async function assertRegistryAdminOffHost(ctx: RegistryGovernanceContext): Promise<void> {
  if (![ctx.chainId, ctx.registryAddress, ctx.relayerAddress].every(value => typeof value === 'string' && HEX.test(value))
    || BigInt(ctx.relayerAddress) === 0n || BigInt(ctx.relayerAddress) >= ADDRESS_BOUND) throw new Error('REGISTRY_GOVERNANCE_CONFIG_INVALID');
  const pinned = pinnedRegistryFor(ctx.chainId, ctx.configuredPin);
  if (BigInt(ctx.registryAddress) !== BigInt(pinned)) throw new Error('REGISTRY_GOVERNANCE_PIN_MISMATCH');

  let chainId: string;
  try { chainId = await ctx.provider.getChainId(); }
  catch { throw new Error('REGISTRY_GOVERNANCE_UNAVAILABLE'); }
  if (typeof chainId !== 'string' || !HEX.test(chainId)) throw new Error('REGISTRY_GOVERNANCE_MALFORMED_RESPONSE');
  if (BigInt(chainId) !== BigInt(ctx.chainId)) throw new Error('REGISTRY_GOVERNANCE_CHAIN_MISMATCH');

  let roles: string[][];
  try {
    roles = await Promise.all(['0x0', REVOKER_ROLE, KEY_WRITER_ROLE].map(role => ctx.provider.callContract({
      contractAddress: pinned,
      entrypoint: 'has_role',
      calldata: [role, '0x' + BigInt(ctx.relayerAddress).toString(16)],
    })));
  } catch { throw new Error('REGISTRY_GOVERNANCE_UNAVAILABLE'); }

  const held = roles.map(result => {
    if (!Array.isArray(result) || result.length !== 1 || typeof result[0] !== 'string'
      || !HEX.test(result[0]) || BigInt(result[0]) > 1n) throw new Error('REGISTRY_GOVERNANCE_MALFORMED_RESPONSE');
    return BigInt(result[0]) === 1n;
  });
  if (held.some(Boolean)) throw new Error('REGISTRY_ADMIN_STILL_ONLINE');
}

/** The refusal codes this gate throws. Only these are logged by name; anything else is logged as a generic failure. */
export const GOVERNANCE_REFUSALS: ReadonlySet<string> = new Set([
  'REGISTRY_GOVERNANCE_PIN_UNSET', 'REGISTRY_GOVERNANCE_PIN_MISMATCH', 'REGISTRY_GOVERNANCE_CHAIN_MISMATCH',
  'REGISTRY_GOVERNANCE_CONFIG_INVALID', 'REGISTRY_ADMIN_STILL_ONLINE', 'REGISTRY_GOVERNANCE_UNAVAILABLE',
  'REGISTRY_GOVERNANCE_MALFORMED_RESPONSE',
]);

/** The code to log for a gate failure: an allowlisted refusal code, never a raw RPC error message. */
export function governanceRefusalCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return GOVERNANCE_REFUSALS.has(message) ? message : 'REGISTRY_GOVERNANCE_FAILED';
}
