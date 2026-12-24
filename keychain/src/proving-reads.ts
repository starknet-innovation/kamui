// The storage a login proof reads, worked out before it runs. Hints only: the executor still says
// what it reads and checks every value against the block's state root, so a slot missing here is
// fetched on demand (known-state.ts) and one too many is only an extra key in the proof request.
import { byteArray, CallData, hash, num } from 'starknet';
import { DISCORD_ISS } from '@kamui/shared/discord';
import { socialStorageName } from '../../sdk/src/pending-recovery';

/** Storage slots of one contract. */
export type StorageReads = { address: string; keys: string[] };

/** A map entry's address is reduced to this range (`storage_base_address_from_felt252`). */
const ADDRESS_BOUND = (1n << 251n) - 256n;
/** An RSA-2048 key as the registry stores it: the Option's marker, then 24 limbs. */
const REGISTRY_KEY_SLOTS = 25;

/** `slot` in contracts/src/jwt/types.cairo: the Poseidon hash of the serialized ByteArray. */
const textSlot = (text: string) =>
  hash.computePoseidonHashOnElements(CallData.compile([byteArray.byteArrayFromString(text)]));

/** Where the entry `(iss, kid)` of the registry's map starts. */
function registryKeyBase(map: 'keys' | 'keys_4096', iss: string, kid: string): bigint {
  const base = [textSlot(iss), textSlot(kid)].reduce(
    (at, key) => hash.computePedersenHash(at, key),
    num.toHex(hash.starknetKeccak(map)),
  );
  return BigInt(base) % ADDRESS_BOUND;
}

/**
 * What `prove_jwt` reads (contracts/src/social/component.cairo) for a token of the application the
 * account was made with. `classHash` is the class the account runs now. The components are embedded flat (`#[substorage(v0)]`), so a scalar lives
 * at `sn_keccak(name)`. A token of another authorized application also reads `original_aud` and the
 * registry's whitelist: that is rare, and left to the on-demand reads.
 */
export function proveJwtReads(args: {
  account: string;
  classHash: string;
  registry: string;
  iss: string;
  kid: string;
}): StorageReads[] {
  // Discord's keys have 4096 bits: the registry holds one hash for each.
  const [map, slots] = args.iss === DISCORD_ISS ? (['keys_4096', 1] as const) : (['keys', REGISTRY_KEY_SLOTS] as const);
  const base = registryKeyBase(map, args.iss, args.kid);
  const social = (name: string) => socialStorageName(args.classHash, name);
  return [
    {
      address: num.toHex(args.registry),
      keys: Array.from({ length: slots }, (_, i) => num.toHex(base + BigInt(i))),
    },
    {
      address: num.toHex(args.account),
      keys: [social('last_recovery'), social('identity'), 'Owners_anchor'].map((name) =>
        num.toHex(hash.starknetKeccak(name)),
      ),
    },
  ];
}
