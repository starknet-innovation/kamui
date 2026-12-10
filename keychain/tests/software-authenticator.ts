// A software WebAuthn authenticator for the browsers without Chrome's virtual authenticator
// (Firefox and WebKit). The page's `navigator.credentials` is replaced by a shim that asks the test
// process, through an exposed function, to register and assert; keys, counters and resident
// credentials live in the test process, so they survive navigations, reloads and a cleared vault,
// as a platform authenticator's do. It produces what a real one does: ES256 keys, a `none`
// attestation with the COSE key, SPKI through `getPublicKey()`, authenticator data with the UP, UV
// and AT flags, a strict `clientDataJSON` serialisation and strict DER signatures, and the same
// refusals (`NotAllowedError` when user verification is required but unavailable or no credential
// matches, `InvalidStateError` for an excluded credential).
import type { BrowserContext } from '@playwright/test';

type Credential = { id: Uint8Array; rpId: string; userHandle: Uint8Array; key: CryptoKeyPair; point: Uint8Array; signCount: number };

const SPKI_PREFIX = Uint8Array.from([0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00]);
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const unb64 = (text: string) => new Uint8Array(Buffer.from(text, 'base64'));
const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const sha256 = async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
const concat = (...parts: Uint8Array[]) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

// Just enough CBOR for an attestation object and a COSE key: unsigned and negative integers,
// byte strings, text strings and maps with definite lengths.
function cbor(value: unknown): Uint8Array {
  const head = (major: number, n: number) => {
    if (n < 24) return Uint8Array.from([(major << 5) | n]);
    if (n < 0x100) return Uint8Array.from([(major << 5) | 24, n]);
    return Uint8Array.from([(major << 5) | 25, n >> 8, n & 0xff]);
  };
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (value instanceof Uint8Array) return concat(head(2, value.length), value);
  if (typeof value === 'string') { const bytes = new TextEncoder().encode(value); return concat(head(3, bytes.length), bytes); }
  if (value instanceof Map) return concat(head(5, value.size), ...[...value.entries()].flatMap(([k, v]) => [cbor(k), cbor(v)]));
  throw new Error('cbor: unsupported value');
}

/** Raw `r || s` from Web Crypto to strict DER: minimal integers, a leading zero only when needed. */
function derSignature(raw: Uint8Array): Uint8Array {
  const integer = (bytes: Uint8Array) => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i++;
    let body = bytes.slice(i);
    if (body[0]! & 0x80) body = concat(Uint8Array.from([0]), body);
    return concat(Uint8Array.from([0x02, body.length]), body);
  };
  const r = integer(raw.slice(0, 32));
  const s = integer(raw.slice(32, 64));
  return concat(Uint8Array.from([0x30, r.length + s.length]), r, s);
}

function failure(name: 'NotAllowedError' | 'InvalidStateError') {
  return { error: name, message: name === 'NotAllowedError' ? 'The operation either timed out or was not allowed.' : 'The authenticator already holds one of the excluded credentials.' };
}

/**
 * Installs the authenticator in every page of `context`. `verified` is whether it can verify the
 * user; without it, a request with `userVerification: 'required'` is refused, as Chrome does.
 */
export async function installSoftwareAuthenticator(context: BrowserContext, options: { verified?: boolean } = {}): Promise<void> {
  const verified = options.verified ?? true;
  const credentials: Credential[] = [];

  await context.exposeFunction('__kamuiSoftwareAuthenticator', async (op: string, raw: string) => {
    const args = JSON.parse(raw) as Record<string, any>;
    const clientData = (type: string) => new TextEncoder().encode(`{"type":"${type}","challenge":"${b64url(unb64(args.challenge))}","origin":"${args.origin}","crossOrigin":false}`);
    const flags = (attested: boolean) => (0x01 | (verified ? 0x04 : 0) | (attested ? 0x40 : 0));
    if (op === 'create') {
      if (args.userVerification === 'required' && !verified) return failure('NotAllowedError');
      const excluded = (args.excludeCredentials as string[]).map(unb64);
      if (credentials.some((c) => c.rpId === args.rpId && excluded.some((id) => same(id, c.id)))) return failure('InvalidStateError');
      const key = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
      const point = new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey));
      const id = crypto.getRandomValues(new Uint8Array(16));
      const credential: Credential = { id, rpId: args.rpId, userHandle: unb64(args.userId), key, point, signCount: 0 };
      credentials.push(credential);
      const cose = new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, point.slice(1, 33)], [-3, point.slice(33, 65)]]);
      const authData = concat(await sha256(new TextEncoder().encode(args.rpId)), Uint8Array.from([flags(true)]), new Uint8Array(4), new Uint8Array(16), Uint8Array.from([id.length >> 8, id.length & 0xff]), id, cbor(cose));
      const attestation = cbor(new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
      return { id: b64(id), clientDataJSON: b64(clientData('webauthn.create')), attestationObject: b64(attestation), publicKey: b64(concat(SPKI_PREFIX, point)), authenticatorData: b64(authData) };
    }
    if (op === 'get') {
      if (args.userVerification === 'required' && !verified) return failure('NotAllowedError');
      const allowed = (args.allowCredentials as string[]).map(unb64);
      const candidates = credentials.filter((c) => c.rpId === args.rpId && (allowed.length === 0 || allowed.some((id) => same(id, c.id))));
      const credential = candidates[0];
      if (!credential) return failure('NotAllowedError');
      credential.signCount += 1;
      const counter = new Uint8Array(4); new DataView(counter.buffer).setUint32(0, credential.signCount);
      const authData = concat(await sha256(new TextEncoder().encode(args.rpId)), Uint8Array.from([flags(false)]), counter);
      const data = clientData('webauthn.get');
      const signed = concat(authData, await sha256(data));
      const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, credential.key.privateKey, signed));
      return { id: b64(credential.id), clientDataJSON: b64(data), authenticatorData: b64(authData), signature: b64(derSignature(raw)), userHandle: b64(credential.userHandle) };
    }
    throw new Error(`software authenticator: unknown operation ${op}`);
  });

  await context.addInitScript(() => {
    const call = (window as any).__kamuiSoftwareAuthenticator as (op: string, args: string) => Promise<any>;
    const toBytes = (source: BufferSource) => source instanceof ArrayBuffer ? new Uint8Array(source) : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
    const b64 = (source: BufferSource) => btoa(String.fromCharCode(...toBytes(source)));
    const buffer = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0)).buffer;
    const b64url = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const fail = (answer: { error: string; message: string }) => { throw new DOMException(answer.message, answer.error); };
    const credentials = {
      async create(options: CredentialCreationOptions) {
        const pk = options.publicKey!;
        if (!pk.pubKeyCredParams.some((p) => p.alg === -7)) throw new DOMException('No supported algorithm.', 'NotSupportedError');
        const answer = await call('create', JSON.stringify({
          rpId: pk.rp.id ?? location.hostname, origin: location.origin, challenge: b64(pk.challenge), userId: b64(pk.user.id),
          userVerification: pk.authenticatorSelection?.userVerification ?? 'preferred',
          excludeCredentials: (pk.excludeCredentials ?? []).map((c) => b64(c.id)),
        }));
        if (answer.error) fail(answer);
        const rawId = buffer(answer.id);
        return {
          id: b64url(rawId), rawId, type: 'public-key', authenticatorAttachment: 'platform',
          response: {
            clientDataJSON: buffer(answer.clientDataJSON), attestationObject: buffer(answer.attestationObject),
            getPublicKey: () => buffer(answer.publicKey), getPublicKeyAlgorithm: () => -7, getTransports: () => ['internal'], getAuthenticatorData: () => buffer(answer.authenticatorData),
          },
          getClientExtensionResults: () => ({ credProps: { rk: true } }),
        };
      },
      async get(options: CredentialRequestOptions) {
        const pk = options.publicKey!;
        const answer = await call('get', JSON.stringify({
          rpId: pk.rpId ?? location.hostname, origin: location.origin, challenge: b64(pk.challenge), userVerification: pk.userVerification ?? 'preferred',
          allowCredentials: (pk.allowCredentials ?? []).map((c) => b64(c.id)),
        }));
        if (answer.error) fail(answer);
        const rawId = buffer(answer.id);
        return {
          id: b64url(rawId), rawId, type: 'public-key', authenticatorAttachment: 'platform',
          response: { clientDataJSON: buffer(answer.clientDataJSON), authenticatorData: buffer(answer.authenticatorData), signature: buffer(answer.signature), userHandle: buffer(answer.userHandle) },
          getClientExtensionResults: () => ({}),
        };
      },
    };
    Object.defineProperty(navigator, 'credentials', { value: credentials, configurable: true });
    (window as any).PublicKeyCredential = class PublicKeyCredential {
      static isUserVerifyingPlatformAuthenticatorAvailable() { return Promise.resolve(true); }
      static isConditionalMediationAvailable() { return Promise.resolve(false); }
    };
  });
}
