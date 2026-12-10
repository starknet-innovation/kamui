// A software passkey for tests: a P-256 key in Web Crypto behind the same `create` and `get`
// shape the browser's credentials container has, producing real authenticator data, client data
// and DER signatures. Also a small CBOR encoder, to build attestation objects by hand.
import { be32, bytesToBigInt, concatBytes, sha256, toBase64Url, type P256PublicKey, type PasskeyAsserted, type PasskeyCreated, type PasskeyCreateOptions, type PasskeyCredentials, type PasskeyGetOptions } from '../src/signers';

export const RP_ID = 'keychain.kamui.example';
export const ORIGIN = 'https://keychain.kamui.example';

/** Strict DER for a P-256 signature `(r, s)`, minimal integers, as an authenticator emits. */
export function derSignature(r: bigint, s: bigint): Uint8Array {
  const integer = (value: bigint) => {
    let digits = be32(value);
    let start = 0;
    while (start < 31 && digits[start] === 0) start++;
    digits = digits.subarray(start);
    const padded = digits[0]! & 0x80 ? concatBytes(new Uint8Array([0]), digits) : digits;
    return concatBytes(new Uint8Array([0x02, padded.length]), padded);
  };
  const body = concatBytes(integer(r), integer(s));
  return concatBytes(new Uint8Array([0x30, body.length]), body);
}

/** A small CBOR encoder: integers, byte strings, text strings, maps with integer or text keys. */
export function cbor(value: bigint | number | Uint8Array | string | Map<bigint | number | string, unknown> | [bigint | number | string, unknown][]): Uint8Array {
  const head = (major: number, length: number | bigint): Uint8Array => {
    const n = BigInt(length);
    if (n < 24n) return new Uint8Array([(major << 5) | Number(n)]);
    if (n < 256n) return new Uint8Array([(major << 5) | 24, Number(n)]);
    if (n < 65536n) return new Uint8Array([(major << 5) | 25, Number(n >> 8n), Number(n & 0xffn)]);
    throw new Error('cbor: too long for this encoder');
  };
  if (typeof value === 'number' || typeof value === 'bigint') {
    const n = BigInt(value);
    return n >= 0n ? head(0, n) : head(1, -1n - n);
  }
  if (value instanceof Uint8Array) return concatBytes(head(2, value.length), value);
  if (typeof value === 'string') {
    const bytes = new TextEncoder().encode(value);
    return concatBytes(head(3, bytes.length), bytes);
  }
  const entries = value instanceof Map ? [...value.entries()] : value;
  const parts = entries.map(([k, v]) => concatBytes(cbor(k), cbor(v as never)));
  return concatBytes(head(5, entries.length), ...parts);
}

export type SoftwarePasskeyOptions = {
  rpId?: string;
  origin?: string;
  /** The flags byte the fake authenticator reports (default UP | UV = 0x05). */
  flags?: number;
  /** When set, the fake `create` returns no `getPublicKey`, so the attestation object is parsed. */
  noSpki?: boolean;
  /** When set, `create` reports this algorithm instead of ES256. */
  reportAlgorithm?: number;
};

type Stored = { id: Uint8Array; key: CryptoKeyPair; publicKey: P256PublicKey; userHandle: Uint8Array; counter: number };

/**
 * A credentials container holding software passkeys. `create` mints one and `get` signs with it
 * the way an authenticator does. Discoverable: `get` without `allowCredentials` picks the first.
 */
export class SoftwarePasskeys implements PasskeyCredentials {
  readonly stored: Stored[] = [];
  lastCreate?: PasskeyCreateOptions;
  lastGet?: PasskeyGetOptions;

  constructor(readonly options: SoftwarePasskeyOptions = {}) {}

  get rpId() {
    return this.options.rpId ?? RP_ID;
  }

  get origin() {
    return this.options.origin ?? ORIGIN;
  }

  /** Adds a key without going through `create`, for tests that start signed in. */
  async enroll(userHandle: Uint8Array = new Uint8Array(32)): Promise<Stored> {
    const key = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey));
    const entry: Stored = { id: crypto.getRandomValues(new Uint8Array(16)), key, publicKey: { x: raw.slice(1, 33), y: raw.slice(33, 65) }, userHandle, counter: 0 };
    this.stored.push(entry);
    return entry;
  }

  async create(options: { publicKey: PasskeyCreateOptions }): Promise<PasskeyCreated> {
    this.lastCreate = options.publicKey;
    if (options.publicKey.excludeCredentials?.some((c) => this.stored.some((s) => bytesToBigInt(s.id) === bytesToBigInt(c.id)))) {
      throw new DOMException('excluded', 'InvalidStateError');
    }
    const entry = await this.enroll(options.publicKey.user.id);
    const authData = concatBytes(
      await sha256(new TextEncoder().encode(this.rpId)),
      new Uint8Array([0x45, 0, 0, 0, 0]),
      new Uint8Array(16),
      new Uint8Array([entry.id.length >> 8, entry.id.length & 0xff]),
      entry.id,
      cbor(new Map<bigint | number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, entry.publicKey.x], [-3, entry.publicKey.y]])),
    );
    const attestationObject = cbor(new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
    const spki = concatBytes(
      new Uint8Array([0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00, 0x04]),
      entry.publicKey.x,
      entry.publicKey.y,
    );
    return {
      rawId: entry.id.buffer.slice(entry.id.byteOffset, entry.id.byteOffset + entry.id.byteLength) as ArrayBuffer,
      response: {
        clientDataJSON: new TextEncoder().encode(JSON.stringify({ type: 'webauthn.create', challenge: toBase64Url(options.publicKey.challenge), origin: this.origin, crossOrigin: false })).buffer as ArrayBuffer,
        attestationObject: attestationObject.buffer.slice(attestationObject.byteOffset, attestationObject.byteOffset + attestationObject.byteLength) as ArrayBuffer,
        ...(this.options.noSpki ? {} : { getPublicKey: () => spki.buffer.slice(spki.byteOffset, spki.byteOffset + spki.byteLength) as ArrayBuffer }),
        getPublicKeyAlgorithm: () => this.options.reportAlgorithm ?? -7,
        getTransports: () => ['internal'],
      },
      getClientExtensionResults: () => ({ credProps: { rk: true } }),
    };
  }

  async get(options: { publicKey: PasskeyGetOptions }): Promise<PasskeyAsserted> {
    this.lastGet = options.publicKey;
    const wanted = options.publicKey.allowCredentials?.[0]?.id;
    const entry = wanted ? this.stored.find((s) => bytesToBigInt(s.id) === bytesToBigInt(wanted)) : this.stored[0];
    if (!entry) throw new DOMException('no credential', 'NotAllowedError');
    return this.assert(entry, options.publicKey.challenge);
  }

  /** The assertion `entry` makes over `challenge`, with this container's flags and origin. */
  async assert(entry: Stored, challenge: Uint8Array): Promise<PasskeyAsserted> {
    entry.counter += 1;
    const flags = this.options.flags ?? 0x05;
    const authData = concatBytes(await sha256(new TextEncoder().encode(this.rpId)), new Uint8Array([flags]), be32(BigInt(entry.counter)).slice(28));
    const clientData = new TextEncoder().encode(JSON.stringify({ type: 'webauthn.get', challenge: toBase64Url(challenge), origin: this.origin, crossOrigin: false }));
    const data = concatBytes(authData, await sha256(clientData));
    const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, entry.key.privateKey, data as BufferSource));
    const der = derSignature(bytesToBigInt(raw.subarray(0, 32)), bytesToBigInt(raw.subarray(32)));
    const buf = (b: Uint8Array) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
    return {
      rawId: buf(entry.id),
      response: { clientDataJSON: buf(clientData), authenticatorData: buf(authData), signature: buf(der), userHandle: buf(entry.userHandle) },
    };
  }
}
