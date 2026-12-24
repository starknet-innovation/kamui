/**
 * Per-network pins for the KmsK1Admin operator tooling. The network is always an explicit argument:
 * nothing here, in signer.ts or in operator.ts defaults to mainnet, and an absent network is an error.
 *
 * Mainnet values come from contracts/docs/mainnet-foundation-registry.md and
 * services/backend/src/scripts/mainnet-registry-plan.ts (kamui#71). They are public: the key and
 * addresses go on chain. The full Cloud KMS key-version name (project, location) stays private.
 */
import { createHash } from 'node:crypto';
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
  /**
   * The only Google audience `initialize` or `add_whitelisted` may whitelist (the planner's
   * `GOOGLE_RECOVERY_AUD`). There is no Apple audience pin: until one is decided and added here,
   * an Apple audience is refused on mainnet.
   */
  googleRecoveryAud: string;
  /**
   * The only account `grant_role(DEFAULT_ADMIN_ROLE, ..)` may name: the governance multisig
   * (runbook decision 9). While it is unset, no role grant can be signed (`KMS_GOVERNANCE_UNPINNED`);
   * C1 never needed it.
   */
  governance?: string;
  /** The only account `grant_role(REVOKER_ROLE, ..)` may name (decision 2). Defaults to `governance`. */
  revoker?: string;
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
  registry: '0x42af5e310e393f7e83533cea62f907b8cd08eb745fef0e0243faf0b5bc1d403',
  // OAuth client kamui-keychain-mainnet (runbook step C1).
  googleRecoveryAud: '900868881003-lf9r4l2cb9hei61lovavrscur3gc8r3c.apps.googleusercontent.com',
  // The governance multisig (decision 9): Argent Multisig 0.2.0, 2 of 3 Starknet signers, class
  // 0x7aeca345…2594, deployed on 15 December 2026 (block 19545334). It also holds REVOKER_ROLE
  // (decision 2), so `revoker` stays unset.
  governance: '0x0023d9f61bfcff1288cfe381431d39253521a3d1c5230c0b30e289798490c391',
  maxFeeFri: 5n * STRK,
});

/**
 * The Sepolia dress rehearsal of the mainnet runbook (contracts/docs/mainnet-foundation-registry.md,
 * "Sepolia dress rehearsal"): a KmsK1Admin on the Sepolia Cloud KMS key, its own JwkRegistry, and the
 * Sepolia Google audience. A Sepolia signer bound to this admin account gets every mainnet check
 * (call allowlist, decoding, audience and holder pins, issuer check, `prepare`, the unsent request),
 * so the mainnet path is exercised end to end on Sepolia. Any other Sepolia account keeps the
 * original review-only behaviour. Public values: they are on Sepolia.
 */
export const SEPOLIA_REHEARSAL_PINS: Readonly<MainnetPins> = Object.freeze({
  keyRing: 'kamui-registry-admin-sepolia',
  cryptoKey: 'registry-admin',
  // Cloud KMS key version 1 (EC_SIGN_SECP256K1_SHA256, HSM), read with gcp-admin-key.ts describe and
  // cross-checked with `gcloud kms keys versions get-public-key` on 10 December 2026.
  publicKey: '0x04e459fad41ea9aa4f4b2564ae95cc626a94adcf76e867fee20d21924287aaf940632358afb746732dfeea4e109a4cde0eaee8a42b23c8f2baaf216a63de323512',
  // UDC, unique = false, the mainnet salts and classes: only the key differs from mainnet.
  account: '0x5d5d1ed8392e874352c450af58f2009b503b7dba4f237e8100af10c039c106d',
  classHash: '0x2c3d6c69e68e4e6410ee4f321b9d012506e4dc52d8d26183dc3968c2dec9aa0',
  // The registry the planner derives: UDC, unique = false, the JwkRegistry class it was deployed with
  // (0x265e8523…d558, with set_key's no-overwrite rule) and this admin as constructor argument. An
  // upgrade in place changes the class it runs, never this address; services/backend/src/scripts/mainnet-registry-plan.test.ts
  // checks this pin against the planner. Deployed on Sepolia on 11 December 2026 (block 19487744),
  // run through C1, C2 and D, and now the hosted Sepolia registry. The 10 December 2026 rehearsal
  // deployed earlier classes at 0x7652fd18…e761 and 0x4a5464ae…a4e (see the runbook).
  registry: '0x7cb870e570a286ecea871866723ad148693273c1227cacff1cc213415e2e8a2',
  // OAuth client of the hosted Sepolia keychain (kamui-offchain envs/sepolia google_client_id).
  googleRecoveryAud: '900868881003-qcgm36vr5rc31lcttr60d9nmqeb0f6ps.apps.googleusercontent.com',
  // Stand-ins for the governance multisig and the separate REVOKER holder: deployed Sepolia dev
  // accounts that have sent transactions (sncast `deployer` and `eip712-account`).
  governance: '0x66fb4e0de0cc19a658c014bcc6e15d26e3dc1d53357b7762b0ffe12dedf8573',
  revoker: '0x2e96e6e563f18dfdfa0cd4db57e7ba948037bd9bf9033b43c018f3ad2710384',
  maxFeeFri: 5n * STRK,
});

const GCP_RING = /\/keyRings\/([^/]+)\/cryptoKeys\/([^/]+)\/cryptoKeyVersions\/[0-9]+$/;
const same = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };

/**
 * The pins a signer is bound to: the mainnet ones on mainnet, always; on Sepolia, the rehearsal ones
 * when the account is the rehearsal admin, otherwise none (the original Sepolia review-only path).
 */
export function pinsFor(network: Network, accountAddress: string, mainnetPins: MainnetPins = MAINNET_PINS,
  sepoliaPins: MainnetPins = SEPOLIA_REHEARSAL_PINS): MainnetPins | undefined {
  if (network === 'mainnet') return mainnetPins;
  return same(accountAddress, sepoliaPins.account) ? sepoliaPins : undefined;
}

export interface KeyBinding { kind: 'gcp'; keyId: string; publicKey: string; accountAddress: string; classHash: string; }
function assertPinnedKey(key: KeyBinding, pins: MainnetPins): void {
  const ring = key.kind === 'gcp' ? GCP_RING.exec(key.keyId) : null;
  if (key.kind !== 'gcp' || !ring || ring[1] !== pins.keyRing || ring[2] !== pins.cryptoKey
    || key.publicKey.toLowerCase() !== pins.publicKey.toLowerCase() || !same(key.accountAddress, pins.account)
    || !same(key.classHash, pins.classHash)) throw new Error('KMS_NETWORK_KEY_MISMATCH');
}
/**
 * A mainnet signer must use the pinned Cloud KMS key, account and class. A Sepolia signer must not
 * touch any of them, nor a key ring named for mainnet; and if it is the rehearsal admin, it must use
 * exactly the rehearsal key. Either way: `KMS_NETWORK_KEY_MISMATCH`.
 */
export function assertKeyBinding(network: Network, key: KeyBinding, pins: MainnetPins = MAINNET_PINS,
  sepoliaPins: MainnetPins = SEPOLIA_REHEARSAL_PINS): void {
  const ring = key.kind === 'gcp' ? GCP_RING.exec(key.keyId) : null;
  const publicKey = key.publicKey.toLowerCase();
  if (network === 'mainnet') { assertPinnedKey(key, pins); return; }
  if ((ring && /mainnet/i.test(ring[1])) || publicKey === pins.publicKey.toLowerCase()
    || same(key.accountAddress, pins.account)) throw new Error('KMS_NETWORK_KEY_MISMATCH');
  if (same(key.accountAddress, sepoliaPins.account) || publicKey === sepoliaPins.publicKey.toLowerCase())
    assertPinnedKey(key, sepoliaPins);
}

export type IssuerName = 'Google' | 'Apple';
/** `Issuer` in contracts/src/jwt/types.cairo, by variant index: Google = 0, Apple = 1. */
const ISSUERS: readonly IssuerName[] = ['Google', 'Apple'];
/**
 * An RSA modulus as a person can recognise it: `sha256` of its 256 big-endian bytes, `n` as the
 * issuer's JWKS spells it (base64url), and `modulusHash`, the value the registry emits in `KeySet`
 * (poseidon over the 24 limbs; `modulus_hash` in contracts/src/jwt/registry.cairo).
 */
export interface DecodedModulus { bits: 2048; sha256: string; n: string; modulusHash: string; }
export type DecodedCall =
  | { entrypoint: 'initialize'; audiences: { issuer: IssuerName; audience: string }[] }
  | { entrypoint: 'add_whitelisted'; issuer: IssuerName; audience: string }
  | { entrypoint: 'set_key'; issuer: IssuerName; kid: string; modulus: DecodedModulus }
  | { entrypoint: 'grant_role' | 'renounce_role'; role: RoleName; holder: string };

function forbidden(): never { throw new Error('KMS_OPERATION_FORBIDDEN'); }
/** Hands out a call's felts one at a time; running out is an error, and so is any felt left over. */
type Felts = () => bigint;
function issuer(next: Felts): IssuerName {
  const index = next();
  return index < BigInt(ISSUERS.length) ? ISSUERS[Number(index)] : forbidden();
}
/**
 * A Cairo ByteArray `[full words, ...31-byte words, pending word, pending length]`, decoded only if
 * every word fits its length and the result is non-empty printable ASCII without spaces, so what
 * the operator reads is exactly what the contract receives.
 */
function ascii(next: Felts): string {
  const words = next(), bytes: number[] = [];
  if (words > 16n) forbidden();
  const push = (word: bigint, size: number) => {
    if (word >> BigInt(8 * size) !== 0n) forbidden();
    for (let i = size - 1; i >= 0; i--) bytes.push(Number((word >> BigInt(8 * i)) & 0xffn));
  };
  for (let i = 0n; i < words; i++) push(next(), 31);
  const pending = next(), size = next();
  if (size >= 31n) forbidden();
  push(pending, Number(size));
  if (bytes.length === 0 || bytes.some(byte => byte < 0x21 || byte > 0x7e)) forbidden();
  return String.fromCharCode(...bytes);
}
/**
 * garaga `RSA2048PublicKey`: 24 u96 limbs, least significant first (six u384 chunks w0..w5 of four
 * limbs each), the inverse of `modulusLimbs` in services/backend/src/jwk/modulus.ts. Only an odd
 * modulus of exactly 2048 bits is accepted.
 */
function modulus(next: Felts): DecodedModulus {
  const limbs: bigint[] = []; let n = 0n;
  for (let i = 0; i < 24; i++) {
    const limb = next();
    if (limb >> 96n !== 0n) forbidden();
    limbs.push(limb); n |= limb << (96n * BigInt(i));
  }
  if (n >> 2047n !== 1n || (n & 1n) !== 1n) forbidden();
  const bytes = Buffer.from(n.toString(16), 'hex');
  return { bits: 2048, sha256: createHash('sha256').update(bytes).digest('hex'), n: bytes.toString('base64url'),
    modulusHash: hash.computePoseidonHashOnElements(limbs) };
}
export type RoleName = 'REVOKER_ROLE' | 'DEFAULT_ADMIN_ROLE';
/** The two roles the KMS admin hands over in C2. KEY_WRITER_ROLE, its own, is never named. */
function role(next: Felts): RoleName {
  const value = next();
  return value === BigInt(REVOKER_ROLE) ? 'REVOKER_ROLE' : value === BigInt(DEFAULT_ADMIN_ROLE) ? 'DEFAULT_ADMIN_ROLE' : forbidden();
}
const address = (value: bigint) => `0x${value.toString(16)}`;
/**
 * No issuer publishes its audiences, so an audience is compared with a pin and nothing else. Google's
 * is pinned; Apple has no pin yet, so an Apple audience is refused. Both: `KMS_AUDIENCE_MISMATCH`.
 */
function assertAudience(item: { issuer: IssuerName; audience: string }, pins: MainnetPins): void {
  if (item.issuer !== 'Google' || item.audience !== pins.googleRecoveryAud) throw new Error('KMS_AUDIENCE_MISMATCH');
}
/**
 * One strict decoder per entrypoint the KMS admin may sign on mainnet. An entrypoint without an
 * entry here cannot be signed; to allow or withdraw one, add or remove its entry.
 */
const MAINNET_ENTRYPOINTS: Readonly<Record<string, (next: Felts, pins: MainnetPins) => DecodedCall>> = {
  initialize(next, pins) {
    const count = next();
    if (count < 1n || count > 16n) forbidden();
    const audiences = Array.from({ length: Number(count) }, () => ({ issuer: issuer(next), audience: ascii(next) }));
    audiences.forEach(item => assertAudience(item, pins));
    return { entrypoint: 'initialize', audiences };
  },
  add_whitelisted(next, pins) {
    const item = { issuer: issuer(next), audience: ascii(next) };
    assertAudience(item, pins);
    return { entrypoint: 'add_whitelisted', ...item };
  },
  set_key: next => ({ entrypoint: 'set_key', issuer: issuer(next), kid: ascii(next), modulus: modulus(next) }),
  grant_role(next, pins) {
    const granted = role(next), holder = next();
    if (holder === 0n || holder === BigInt(pins.account)) forbidden();
    // A role handed to a wrong address cannot be taken back by this account once it renounces.
    if (pins.governance === undefined) throw new Error('KMS_GOVERNANCE_UNPINNED');
    const expected = granted === 'DEFAULT_ADMIN_ROLE' ? pins.governance : pins.revoker ?? pins.governance;
    if (!same(address(holder), expected)) throw new Error('KMS_HOLDER_MISMATCH');
    return { entrypoint: 'grant_role', role: granted, holder: address(holder) };
  },
  renounce_role(next, pins) {
    const renounced = role(next), holder = next();
    if (holder !== BigInt(pins.account)) forbidden();
    return { entrypoint: 'renounce_role', role: renounced, holder: address(holder) };
  },
};

/**
 * The only mainnet calls the KMS admin may sign (runbook steps C1, C2 and later key additions),
 * all on the pinned registry, each decoded exactly or refused:
 * - `initialize(Array<(Issuer, ByteArray)>)` and `add_whitelisted(Issuer, aud)`, where every audience
 *   must be the pinned Google one; an Apple audience is refused until one is pinned
 *   (`KMS_AUDIENCE_MISMATCH` either way);
 * - `set_key(Issuer, kid, 24 limbs)` with an odd 2048-bit modulus;
 * - `grant_role(DEFAULT_ADMIN_ROLE, pins.governance)` and `grant_role(REVOKER_ROLE, pins.revoker ??
 *   pins.governance)`: any other holder is `KMS_HOLDER_MISMATCH`, and while `pins.governance` is
 *   unset every grant is `KMS_GOVERNANCE_UNPINNED`;
 * - `renounce_role(REVOKER_ROLE, admin)`;
 * - `renounce_role(DEFAULT_ADMIN_ROLE, admin)`, only after a `grant_role(DEFAULT_ADMIN_ROLE, holder)`
 *   earlier in the same transaction: the handoff to the governance account (C2) is atomic, so the
 *   registry is never left without an admin.
 * No `propose_upgrade`, `cancel_upgrade` or `upgrade`, no `propose_key_writer`, `cancel_key_writer`
 * or `grant_key_writer`, no `propose_revoker_removal`, `cancel_revoker_removal` or `remove_revoker`,
 * no `KEY_WRITER_ROLE` grant, revoke or renounce, no other target, no calldata
 * that is short, long or malformed. Anything else:
 * `KMS_OPERATION_FORBIDDEN`. After C2 the admin holds KEY_WRITER_ROLE only, and the registry itself
 * refuses everything here except `initialize` and `set_key`. Whether a `set_key` modulus is the key
 * its issuer publishes is checked by the operator tool (operator.ts `assertIssuerKeys`), not here:
 * this file makes no network request. Sepolia keeps the existing review-only behaviour.
 */
export function decodeMainnetCalls(calls: Call[], pins: MainnetPins = MAINNET_PINS): DecodedCall[] {
  if (!Array.isArray(calls) || calls.length === 0) forbidden();
  // The admin role may only be renounced once this transaction has granted it to someone else.
  let adminHandedOver = false;
  return calls.map(call => {
    let data: bigint[];
    try { data = CallData.toCalldata(call.calldata ?? []).map(BigInt); } catch { forbidden(); }
    if (!same(call.contractAddress, pins.registry) || !Object.hasOwn(MAINNET_ENTRYPOINTS, call.entrypoint)
      || data.some(value => value < 0n)) forbidden();
    let used = 0;
    const decoded = MAINNET_ENTRYPOINTS[call.entrypoint](() => used < data.length ? data[used++] : forbidden(), pins);
    if (used !== data.length) forbidden();
    if (decoded.entrypoint === 'grant_role' && decoded.role === 'DEFAULT_ADMIN_ROLE') adminHandedOver = true;
    if (decoded.entrypoint === 'renounce_role' && decoded.role === 'DEFAULT_ADMIN_ROLE' && !adminHandedOver) forbidden();
    return decoded;
  });
}
export function assertMainnetCalls(calls: Call[], pins: MainnetPins = MAINNET_PINS): void {
  decodeMainnetCalls(calls, pins);
}
const short = (value: string) => value.length > 40 ? `${value.slice(0, 16)}…${value.slice(-16)}` : value;
/** The decoded calls as numbered text for the signing prompt. Strings are JSON-quoted. */
export function describeMainnetCalls(decoded: DecodedCall[]): string[] {
  return decoded.flatMap((call, index) => {
    const head = `${index + 1}. ${call.entrypoint}`;
    switch (call.entrypoint) {
      case 'initialize': return [`${head}: ${call.audiences.length} recovery audience(s)`,
        ...call.audiences.map(item => `     ${item.issuer} audience ${JSON.stringify(item.audience)}`)];
      case 'add_whitelisted': return [`${head}: ${call.issuer} audience ${JSON.stringify(call.audience)}`];
      case 'set_key': return [`${head}: ${call.issuer} kid ${JSON.stringify(call.kid)}`,
        `     modulus ${call.modulus.bits} bits, sha256 ${call.modulus.sha256}`,
        `     n ${short(call.modulus.n)}`,
        `     KeySet modulus_hash ${call.modulus.modulusHash}`];
      default: return [`${head}: ${call.role} ${call.entrypoint === 'grant_role' ? 'to' : 'by'} ${call.holder}`];
    }
  });
}
