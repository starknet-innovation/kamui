// Kamui: how an issuer's RSA key maps to what the on-chain registry stores and emits. Shared by
// the rotator (which writes keys) and the watcher (which checks what was written). They share
// this arithmetic and nothing else: no state, no cache, no key.
import { discord, discordKey } from '@kamui/shared/discord';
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
 * output, 24 u96 limbs for RSA-2048 or 48 for Discord, low to high. This is the value in a `KeySet` event's keys.
 */
export function modulusHash(limbs: bigint[]): bigint {
  if (limbs.length !== LIMBS && limbs.length !== 48) throw new Error(`a key has ${LIMBS} limbs, got ${limbs.length}`);
  return BigInt(hash.computePoseidonHashOnElements(limbs));
}

/** The keys the registry mirrors: RS256 signing keys with e = 65537, by kid, as limbs. */
export function filterEligibleKeys(keys: Jwk[], iss?: string): Map<string, bigint[]> {
  if (iss === discord.iss) return discordKeys(keys);
  const out = new Map<string, bigint[]>();
  for (const k of keys) {
    if (k.kty !== 'RSA' || k.alg !== 'RS256' || k.use !== 'sig' || k.e !== 'AQAB') continue;
    out.set(k.kid, modulusLimbs(k.n));
  }
  return out;
}

// Fail the whole refresh on an ambiguous or unsupported set. Never interpret
// a malformed key as a reason to remove the previous key from the registry.
function discordKeys(keys: Jwk[]): Map<string, bigint[]> {
  const out = new Map<string, bigint[]>();
  if (!keys.length) throw Error('DISCORD_KEYS_EMPTY');
  for (const k of keys) {
    if (!discordKey(k) || !/^[\x21-\x7e]{1,256}$/.test(k.kid) || out.has(k.kid)) throw Error('DISCORD_KEY_INVALID');
    const n = BigInt('0x' + Buffer.from(k.n, 'base64url').toString('hex'));
    out.set(
      k.kid,
      Array.from({ length: 48 }, (_, i) => (n >> BigInt(i * 96)) & ((1n << 96n) - 1n)),
    );
  }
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
 */
export function strictEligibleKeys(keys: Jwk[]): { eligible: Map<string, bigint[]>; ineligible: IneligibleKey[] } {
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
    if (typeof k.n !== 'string' || !/^[A-Za-z0-9_-]+$/.test(k.n)) { reject('modulus'); continue; }
    const bytes = Buffer.from(k.n, 'base64url');
    if (bytes.toString('base64url') !== k.n || bytes.length !== 256 || (bytes[0]! & 0x80) === 0 || (bytes[255]! & 1) === 0) { reject('modulus'); continue; }
    eligible.set(kid, modulusLimbs(k.n));
  }
  return { eligible, ineligible };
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

/** A `KeySet` or `KeyRemoved` event decoded, or null for any other event or a malformed one. */
export function parseRegistryEvent(e: RawEvent): RegistryEvent | null {
  try {
    const selector = BigInt(e.keys[0]!);
    const isSet = selector === BigInt(KEY_SET_SELECTOR);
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

/** Every `KeySet` and `KeyRemoved` event of the registry from `fromBlock`, oldest first. */
export async function registryEvents(provider: EventsProvider, address: string, fromBlock: number, toBlock: 'latest' | number = 'latest'): Promise<RegistryEvent[]> {
  const out: RegistryEvent[] = [];
  let continuation_token: string | undefined;
  do {
    const chunk = await provider.getEvents({
      address,
      from_block: { block_number: fromBlock },
      to_block: toBlock === 'latest' ? 'latest' : { block_number: toBlock },
      keys: [[KEY_SET_SELECTOR, KEY_REMOVED_SELECTOR]],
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

/**
 * The key read with `get_key` or `get_discord_key` (48 limbs). null when the registry has no such key. Any other failure throws, so
 * a node error can never be mistaken for "no key". With `blockNumber`, storage is read as of
 * that block (`block_id: {block_number}`) instead of the node's default (latest).
 */
export async function storedKey(ctx: { provider: { callContract(call: { contractAddress: string; entrypoint: string; calldata: string[] }, blockIdentifier?: number): Promise<string[]> }; registryContractAddress: string }, iss: string, kid: string, blockNumber?: number): Promise<bigint[] | null> {
  let felts: string[];
  try {
    const call = {
      contractAddress: ctx.registryContractAddress,
      entrypoint: iss === discord.iss ? 'get_discord_key' : 'get_key',
      calldata: CallData.compile(
        (iss === discord.iss ? [kid] : [iss, kid]).map((v) => byteArray.byteArrayFromString(v)),
      ),
    };
    felts = await (blockNumber === undefined ? ctx.provider.callContract(call) : ctx.provider.callContract(call, blockNumber));
  } catch (e) {
    const text = `${(e as Error).message ?? ''} ${JSON.stringify((e as { baseError?: unknown }).baseError ?? '')}`;
    if (text.includes(UNKNOWN_KID) || text.toLowerCase().includes(UNKNOWN_KID_FELT)) return null;
    throw e;
  }
  const count = iss === discord.iss ? 48 : 24;
  if (felts.length !== count) throw new Error(`get_key returned ${felts.length} felts, expected ${count}`);
  return felts.map(BigInt);
}
