/**
 * Per-network pins for the KmsK1Admin operator tooling. The network is always an explicit argument:
 * nothing here, in signer.ts or in operator.ts defaults to mainnet, and an absent network is an error.
 *
 * Mainnet values come from contracts/docs/mainnet-foundation-registry.md and
 * services/backend/src/scripts/mainnet-registry-plan.ts (kamui#71). They are public: the key and
 * addresses go on chain. The full Cloud KMS key-version name (project, location) stays private.
 */
import { CallData, constants, hash, type Call } from 'starknet';

export type Network = 'sepolia' | 'mainnet';
export const NETWORKS: readonly Network[] = ['sepolia', 'mainnet'];
export const CHAIN_ID: Readonly<Record<Network, string>> = {
  sepolia: constants.StarknetChainId.SN_SEPOLIA,
  mainnet: constants.StarknetChainId.SN_MAIN,
};
/** Strict: only the two literal names. No chain-id strings, no case folding, no default. */
export function parseNetwork(value: unknown): Network {
  if (value !== 'sepolia' && value !== 'mainnet') throw new Error('KMS_NETWORK_REQUIRED');
  return value;
}

export const STRK = 10n ** 18n;
export const REVOKER_ROLE = hash.getSelectorFromName('REVOKER_ROLE');
export const DEFAULT_ADMIN_ROLE = '0x0';

/** What a mainnet signature is bound to. Injectable only by tests (see KmsK1Signer's options). */
export interface MainnetPins {
  /** Cloud KMS key ring and key; the version is implied by `publicKey`. */
  keyRing: string; cryptoKey: string;
  publicKey: string; account: string; classHash: string; registry: string;
  /** Hard per-transaction ceiling, whatever the operator input says. */
  maxFeeFri: bigint;
}
export const MAINNET_PINS: Readonly<MainnetPins> = Object.freeze({
  keyRing: 'kamui-registry-admin-mainnet',
  cryptoKey: 'registry-admin',
  // Cloud KMS key version 1, EC_SIGN_SECP256K1_SHA256, HSM (runbook "Addresses and classes").
  publicKey: '0x04d483fdd20d5faf3f4219f01e549f81e8d9c28fdfdb6bc3631d0556eff1e5e6f27c12e0ef0686d5b76b3134c1f92a8a92c18de9dc7d473e36816e6695f645ad2d',
  account: '0x47a69bea97ed0561d974cf2ce78ef38aac07394b070a7ee96cad7596185030f',
  classHash: '0x2c3d6c69e68e4e6410ee4f321b9d012506e4dc52d8d26183dc3968c2dec9aa0',
  registry: '0x5dbb76de881f1060d186f26e8d7d10f18ac5423866608f722561b35bb1fc7e8',
  maxFeeFri: 5n * STRK,
});

const GCP_RING = /\/keyRings\/([^/]+)\/cryptoKeys\/([^/]+)\/cryptoKeyVersions\/[0-9]+$/;
const same = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };

export interface KeyBinding { kind: 'aws' | 'gcp'; keyId: string; publicKey: string; accountAddress: string; classHash: string; }
/**
 * A mainnet signer must use the pinned Cloud KMS key, account and class. A Sepolia signer must not
 * touch any of them, nor a key ring named for mainnet. Either way: `KMS_NETWORK_KEY_MISMATCH`.
 */
export function assertKeyBinding(network: Network, key: KeyBinding, pins: MainnetPins = MAINNET_PINS): void {
  const ring = key.kind === 'gcp' ? GCP_RING.exec(key.keyId) : null;
  const publicKey = key.publicKey.toLowerCase();
  if (network === 'mainnet') {
    if (key.kind !== 'gcp' || !ring || ring[1] !== pins.keyRing || ring[2] !== pins.cryptoKey
      || publicKey !== pins.publicKey.toLowerCase() || !same(key.accountAddress, pins.account)
      || !same(key.classHash, pins.classHash)) throw new Error('KMS_NETWORK_KEY_MISMATCH');
    return;
  }
  if ((ring && /mainnet/i.test(ring[1])) || publicKey === pins.publicKey.toLowerCase()
    || same(key.accountAddress, pins.account)) throw new Error('KMS_NETWORK_KEY_MISMATCH');
}

/**
 * The only mainnet calls the KMS admin may sign (runbook steps C1, C2 and later key additions),
 * all on the pinned registry:
 * - `initialize`, `set_key`, `add_whitelisted` (any arguments; reviewed by the operator);
 * - `grant_role(REVOKER_ROLE | DEFAULT_ADMIN_ROLE, holder)` with a holder that is neither zero
 *   nor the admin;
 * - `renounce_role(REVOKER_ROLE, admin)`;
 * - `renounce_role(DEFAULT_ADMIN_ROLE, admin)`, only after a `grant_role(DEFAULT_ADMIN_ROLE, holder)`
 *   earlier in the same transaction: the handoff to the governance account (C2) is atomic, so the
 *   registry is never left without an admin.
 * No `propose_upgrade`, `cancel_upgrade` or `upgrade`, no `propose_key_writer`, `cancel_key_writer`
 * or `grant_key_writer`, no `KEY_WRITER_ROLE` grant, revoke or renounce, no other target. Anything else:
 * `KMS_OPERATION_FORBIDDEN`. After C2 the admin holds KEY_WRITER_ROLE only, and the registry itself
 * refuses everything here except `initialize` and `set_key`. Sepolia keeps the existing
 * review-only behaviour.
 */
export function assertMainnetCalls(calls: Call[], pins: MainnetPins = MAINNET_PINS): void {
  if (!Array.isArray(calls) || calls.length === 0) throw new Error('KMS_OPERATION_FORBIDDEN');
  let adminHandedOver = false;
  for (const call of calls) {
    let data: string[];
    try { data = CallData.toCalldata(call.calldata ?? []); } catch { throw new Error('KMS_OPERATION_FORBIDDEN'); }
    if (!same(call.contractAddress, pins.registry)) throw new Error('KMS_OPERATION_FORBIDDEN');
    const role = data.length === 2 ? (same(data[0], REVOKER_ROLE) ? 'revoker' : same(data[0], DEFAULT_ADMIN_ROLE) ? 'admin' : null) : null;
    switch (call.entrypoint) {
      case 'initialize': case 'set_key': case 'add_whitelisted': break;
      case 'grant_role':
        if (!role || BigInt(data[1]) === 0n || same(data[1], pins.account)) throw new Error('KMS_OPERATION_FORBIDDEN');
        if (role === 'admin') adminHandedOver = true;
        break;
      case 'renounce_role':
        if (!role || !same(data[1], pins.account) || (role === 'admin' && !adminHandedOver))
          throw new Error('KMS_OPERATION_FORBIDDEN');
        break;
      default: throw new Error('KMS_OPERATION_FORBIDDEN');
    }
  }
}
