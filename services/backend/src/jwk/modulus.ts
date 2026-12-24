// Kamui: how an issuer's RSA key maps to what the on-chain registry stores and emits. Shared by
// the rotator (which writes keys) and the watcher (which checks what was written). They share
// this arithmetic and nothing else: no state, no cache, no key.
import { DISCORD_ISS, discordModulus, limbs4096, LIMBS_4096 } from '@kamui/shared/discord';
import { CallData, byteArray, hash } from 'starknet';
import type { Jwk } from './verification';
import { shortStringFelt } from '../short-string';

// Garaga RSA2048PublicKey: 6 u384 chunks x 4 u96 limbs, low to high.
const LIMB_BITS = 96n;
const LIMBS = 24;

export function modulusLimbs(nBase64url: string): bigint[] {
  const bytes = Buffer.from(nBase64url, 'base64url');
  if (bytes.length !== 256) throw new Error(`modulus is ${bytes.length} bytes, need 256`);
  const n = BigInt('0x' + bytes.toString('hex'));
  const mask = (1n << LIMB_BITS) - 1n;
  return Array.from({ length: LIMBS }, (_, i) => (n >> (LIMB_BITS * BigInt(i))) & mask);
}

/**
 * `modulus_hash` in contracts/src/jwt/registry.cairo: poseidon_hash_span over the key's Serde
 * output, which is its 24 u96 limbs, low to high. This is the value in a `KeySet` event's keys.
 * A 4096-bit key has 43 limbs, and its hash is the one in `KeySet4096`.
 */
export function modulusHash(limbs: bigint[]): bigint {
  if (limbs.length !== LIMBS && limbs.length !== LIMBS_4096) throw new Error(`a key has ${LIMBS} or ${LIMBS_4096} limbs, got ${limbs.length}`);
  return BigInt(hash.computePoseidonHashOnElements(limbs));
}

/** The keys the registry mirrors: RS256 signing keys with e = 65537, by kid, as limbs. */
export function filterEligibleKeys(keys: Jwk[], iss?: string): Map<string, bigint[]> {
  if (iss === DISCORD_ISS) return discordKeys(keys);
  const out = new Map<string, bigint[]>();
  for (const k of keys) {
    if (k.kty !== 'RSA' || k.alg !== 'RS256' || k.use !== 'sig' || k.e !== 'AQAB') continue;
    out.set(k.kid, modulusLimbs(k.n));
  }
  return out;
}

/**
 * Discord's keys. A set with nothing in it, or with a key the contract cannot use, is refused as a
 * whole: it must never read as "the issuer retired the key the registry holds".
 */
function discordKeys(keys: Jwk[]): Map<string, bigint[]> {
  const out = new Map<string, bigint[]>();
  for (const key of keys) {
    const n = discordModulus(key);
    if (n === null || !/^[\x21-\x7e]{1,256}$/.test(key.kid) || out.has(key.kid)) throw new Error('DISCORD_KEY_INVALID');
    out.set(key.kid, limbs4096(n));
  }
  if (!out.size) throw new Error('DISCORD_KEYS_EMPTY');
  return out;
}

/** Why `strictEligibleKeys` left a key out. */
export type IneligibleKey = { kid: string; reason: 'not_rs256_sig' | 'exponent' | 'kid' | 'modulus' | 'duplicate_kid' };

/**
 * Kamui: the mainnet rotator's filter. The checks of the operator tooling's `assertIssuerKeys`
 * (infra/registry-admin/operator.ts) and of its call decoder (networks.ts), so the rotator
 * writes only what the operator tooling would have signed:
 * - kty RSA, alg RS256, use sig, e = AQAB (65537);
 * - `n` canonical unpadded base64url of exactly 256 bytes, its top bit set (2048 bits) and odd;
 * - a kid of 1..256 printable ASCII bytes without spaces;
 * - a kid published more than once is refused altogether, whatever its copies say.
 * For Discord the modulus is 4096 bits instead (`discordModulus`), with the same other checks.
 */
export function strictEligibleKeys(keys: Jwk[], iss?: string): { eligible: Map<string, bigint[]>; ineligible: IneligibleKey[] } {
  const eligible = new Map<string, bigint[]>();
  const ineligible: IneligibleKey[] = [];
  const count = new Map<string, number>();
  for (const k of keys) count.set(k.kid, (count.get(k.kid) ?? 0) + 1);
  for (const k of keys) {
    const kid = typeof k.kid === 'string' ? k.kid : '';
    const reject = (reason: IneligibleKey['reason']) => ineligible.push({ kid: kid.slice(0, 64), reason });
    if (!/^[\x21-\x7e]{1,256}$/.test(kid)) { reject('kid'); continue; }
    if (count.get(kid) !== 1) { reject('duplicate_kid'); continue; }
    if (k.kty !== 'RSA' || k.alg !== 'RS256' || k.use !== 'sig') { reject('not_rs256_sig'); continue; }
    if (k.e !== 'AQAB') { reject('exponent'); continue; }
    const limbs = iss === DISCORD_ISS ? strictLimbs4096(k) : strictLimbs2048(k.n);
    if (!limbs) { reject('modulus'); continue; }
    eligible.set(kid, limbs);
  }
  return { eligible, ineligible };
}

function strictLimbs4096(key: Jwk): bigint[] | null {
  const n = discordModulus(key);
  return n === null ? null : limbs4096(n);
}

/** Limbs of an odd modulus of exactly 2048 bits in canonical unpadded base64url, or null. */
function strictLimbs2048(n: unknown): bigint[] | null {
  if (typeof n !== 'string' || !/^[A-Za-z0-9_-]+$/.test(n)) return null;
  const bytes = Buffer.from(n, 'base64url');
  const valid = bytes.toString('base64url') === n && bytes.length === 256 && (bytes[0]! & 0x80) !== 0 && (bytes[255]! & 1) === 1;
  return valid ? modulusLimbs(n) : null;
}

/** Consecutive Cairo ByteArrays as they appear in event data: [len, ...words, pending_word, pending_word_len]... */
export function byteArraysFromFelts(d: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < d.length;) {
    const len = Number(BigInt(d[i]!));
    out.push(
      byteArray.stringFromByteArray({
        data: d.slice(i + 1, i + 1 + len),
        pending_word: d[i + 1 + len]!,
        pending_word_len: Number(BigInt(d[i + 2 + len]!)),
      }),
    );
    i += len + 3;
  }
  return out;
}

export const KEY_SET_SELECTOR = hash.getSelectorFromName('KeySet');
/** Kamui: a 4096-bit key written. Same shape as `KeySet`, under its own name. */
export const KEY_SET_4096_SELECTOR = hash.getSelectorFromName('KeySet4096');
export const KEY_REMOVED_SELECTOR = hash.getSelectorFromName('KeyRemoved');

export type RegistryEvent = {
  kind: 'set' | 'removed';
  iss: string;
  kid: string;
  /** On `set`: the hash the contract computed from the key it stored. Absent if the contract did not emit one. */
  modulusHash?: bigint;
  blockNumber: number;
  transactionHash: string;
};

export type RawEvent = { keys: string[]; data: string[]; block_number?: number; transaction_hash?: string };

/** A `KeySet`, `KeySet4096` or `KeyRemoved` event decoded, or null for any other event or a malformed one. */
export function parseRegistryEvent(e: RawEvent): RegistryEvent | null {
  try {
    const selector = BigInt(e.keys[0]!);
    const isSet = selector === BigInt(KEY_SET_SELECTOR) || selector === BigInt(KEY_SET_4096_SELECTOR);
    if (!isSet && selector !== BigInt(KEY_REMOVED_SELECTOR)) return null;
    const [iss, kid] = byteArraysFromFelts(e.data);
    if (iss === undefined || kid === undefined) return null;
    return {
      kind: isSet ? 'set' : 'removed',
      iss,
      kid,
      // A registry class older than the hash emits KeySet without it.
      ...(isSet && e.keys[1] !== undefined ? { modulusHash: BigInt(e.keys[1]) } : {}),
      blockNumber: e.block_number ?? 0,
      transactionHash: e.transaction_hash ?? '0x0',
    };
  } catch {
    return null;
  }
}

export type EventsProvider = {
  getEvents(filter: {
    address: string;
    from_block: { block_number: number };
    to_block: 'latest' | { block_number: number };
    keys: string[][];
    chunk_size: number;
    continuation_token?: string;
  }): Promise<{ events: RawEvent[]; continuation_token?: string }>;
};

/** Every `KeySet`, `KeySet4096` and `KeyRemoved` event of the registry from `fromBlock`, oldest first. */
export async function registryEvents(provider: EventsProvider, address: string, fromBlock: number, toBlock: 'latest' | number = 'latest'): Promise<RegistryEvent[]> {
  const out: RegistryEvent[] = [];
  let continuation_token: string | undefined;
  do {
    const chunk = await provider.getEvents({
      address,
      from_block: { block_number: fromBlock },
      to_block: toBlock === 'latest' ? 'latest' : { block_number: toBlock },
      keys: [[KEY_SET_SELECTOR, KEY_SET_4096_SELECTOR, KEY_REMOVED_SELECTOR]],
      chunk_size: 1000,
      continuation_token,
    });
    for (const raw of chunk.events) {
      const event = parseRegistryEvent(raw);
      if (event) out.push(event);
    }
    continuation_token = chunk.continuation_token;
  } while (continuation_token);
  return out;
}

const UNKNOWN_KID = 'UNKNOWN_KID';
const UNKNOWN_KID_FELT = shortStringFelt(UNKNOWN_KID).replace(/^0x0*/, '');

type RegistryReader = {
  provider: { callContract(call: { contractAddress: string; entrypoint: string; calldata: string[] }, blockIdentifier?: number): Promise<string[]> };
  registryContractAddress: string;
};

/**
 * One registry read by (iss, kid), or null when the registry has no such key. Any other failure
 * throws, so a node error can never be mistaken for "no key". With `blockNumber`, storage is read as
 * of that block (`block_id: {block_number}`) instead of the node's default (latest).
 */
async function readKey(ctx: RegistryReader, entrypoint: string, count: number, iss: string, kid: string, blockNumber?: number): Promise<bigint[] | null> {
  let felts: string[];
  try {
    const call = {
      contractAddress: ctx.registryContractAddress,
      entrypoint,
      calldata: CallData.compile([byteArray.byteArrayFromString(iss), byteArray.byteArrayFromString(kid)]),
    };
    felts = await (blockNumber === undefined ? ctx.provider.callContract(call) : ctx.provider.callContract(call, blockNumber));
  } catch (e) {
    const text = `${(e as Error).message ?? ''} ${JSON.stringify((e as { baseError?: unknown }).baseError ?? '')}`;
    if (text.includes(UNKNOWN_KID) || text.toLowerCase().includes(UNKNOWN_KID_FELT)) return null;
    throw e;
  }
  if (felts.length !== count) throw new Error(`${entrypoint} returned ${felts.length} felts, expected ${count}`);
  return felts.map(BigInt);
}

/** The 2048-bit key the registry stores for (iss, kid), as 24 limbs, read with `get_key`. */
export function storedKey(ctx: RegistryReader, iss: string, kid: string, blockNumber?: number): Promise<bigint[] | null> {
  return readKey(ctx, 'get_key', LIMBS, iss, kid, blockNumber);
}

/**
 * The hash of the key the registry stores for (iss, kid), whatever its size. For a 4096-bit issuer
 * the hash is all the registry keeps.
 */
export async function storedKeyHash(ctx: RegistryReader, iss: string, kid: string, blockNumber?: number): Promise<bigint | null> {
  if (iss === DISCORD_ISS) return (await readKey(ctx, 'get_key_hash_4096', 1, iss, kid, blockNumber))?.[0] ?? null;
  const limbs = await storedKey(ctx, iss, kid, blockNumber);
  return limbs && modulusHash(limbs);
}
