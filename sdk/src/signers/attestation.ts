import { bytesToBigInt, bytesEqual, hexToBytes } from './encoding.js';
import { type P256PublicKey, checkP256PublicKey } from './p256.js';

const FLAG_AT = 0x40;

/** The DER prefix of a P-256 SubjectPublicKeyInfo (`ecPublicKey`, `prime256v1`, uncompressed point). */
const P256_SPKI_PREFIX = hexToBytes('3059301306072a8648ce3d020106082a8648ce3d03010703420004');

/** The key inside the 91-byte SPKI `getPublicKey()` returns for an ES256 credential. Anything else is refused. */
export function passkeyPublicKeyFromSpki(spki: Uint8Array): P256PublicKey {
  if (spki.length !== 91 || !bytesEqual(spki.subarray(0, P256_SPKI_PREFIX.length), P256_SPKI_PREFIX)) {
    throw new Error('signers: not a P-256 SubjectPublicKeyInfo');
  }
  const key = { x: spki.slice(27, 59), y: spki.slice(59, 91) };
  checkP256PublicKey(key);
  return key;
}

// A bounded CBOR reader: enough for an attestation object and a COSE key, nothing else.
type Cbor = bigint | Uint8Array | string | Map<bigint | string, Cbor>;

function readCbor(bytes: Uint8Array, offset: number, depth: number): { value: Cbor; next: number } {
  if (depth > 4) throw new Error('signers: CBOR nested too deep');
  if (offset >= bytes.length) throw new Error('signers: CBOR ended early');
  const initial = bytes[offset]!;
  const major = initial >> 5;
  const info = initial & 0x1f;
  let length: bigint;
  let next = offset + 1;
  if (info < 24) length = BigInt(info);
  else if (info <= 27) {
    const size = 1 << (info - 24);
    if (next + size > bytes.length) throw new Error('signers: CBOR ended early');
    length = bytesToBigInt(bytes.subarray(next, next + size));
    next += size;
  } else throw new Error('signers: CBOR indefinite lengths are not accepted');
  const take = (n: bigint) => {
    if (n > 65536n || next + Number(n) > bytes.length) throw new Error('signers: CBOR item too long');
    const slice = bytes.subarray(next, next + Number(n));
    next += Number(n);
    return slice;
  };
  switch (major) {
    case 0: return { value: length, next };
    case 1: return { value: -1n - length, next };
    case 2: return { value: new Uint8Array(take(length)), next };
    case 3: return { value: new TextDecoder().decode(take(length)), next };
    case 5: {
      const map = new Map<bigint | string, Cbor>();
      if (length > 64n) throw new Error('signers: CBOR map too large');
      for (let i = 0n; i < length; i++) {
        const key = readCbor(bytes, next, depth + 1);
        if (typeof key.value !== 'bigint' && typeof key.value !== 'string') throw new Error('signers: CBOR map key must be an integer or a string');
        if (map.has(key.value)) throw new Error('signers: CBOR duplicate map key');
        const value = readCbor(bytes, key.next, depth + 1);
        map.set(key.value, value.value);
        next = value.next;
      }
      return { value: map, next };
    }
    default: throw new Error(`signers: CBOR major type ${major} is not accepted here`);
  }
}

/** The ES256 key in a COSE_Key map: `kty 2`, `alg -7`, `crv 1`, 32-byte `x` and `y`. */
function coseEs256Key(map: Cbor): P256PublicKey {
  if (!(map instanceof Map)) throw new Error('signers: COSE key is not a map');
  if (map.get(1n) !== 2n) throw new Error('signers: COSE key is not EC2');
  if (map.get(3n) !== -7n) throw new Error('signers: COSE key is not ES256');
  if (map.get(-1n) !== 1n) throw new Error('signers: COSE key is not P-256');
  const x = map.get(-2n);
  const y = map.get(-3n);
  if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array)) throw new Error('signers: COSE key has no coordinates');
  const key = { x: new Uint8Array(x), y: new Uint8Array(y) };
  checkP256PublicKey(key);
  return key;
}

/**
 * The credential's public key from an attestation object, for browsers that do not implement
 * `getPublicKey()`: `authData` must carry attested credential data (AT flag), and the COSE key
 * must be ES256 on P-256.
 */
export function passkeyPublicKeyFromAttestation(attestationObject: Uint8Array): P256PublicKey {
  const { value, next } = readCbor(attestationObject, 0, 0);
  if (next !== attestationObject.length) throw new Error('signers: attestation object has trailing bytes');
  if (!(value instanceof Map)) throw new Error('signers: attestation object is not a map');
  const authData = value.get('authData');
  if (!(authData instanceof Uint8Array)) throw new Error('signers: attestation object has no authData');
  if (authData.length < 37 + 16 + 2) throw new Error('signers: authData too short for attested credential data');
  if ((authData[32]! & FLAG_AT) === 0) throw new Error('signers: authData carries no credential data');
  const idLength = (authData[53]! << 8) | authData[54]!;
  if (idLength < 16 || idLength > 1023) throw new Error('signers: credential id length out of range');
  const keyOffset = 55 + idLength;
  if (keyOffset >= authData.length) throw new Error('signers: authData ended before the credential key');
  const key = readCbor(authData, keyOffset, 0);
  return coseEs256Key(key.value);
}
