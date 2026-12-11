import { toHex } from '../utils.js';
import { OWNER_KINDS, type OwnerSigner } from './envelope.js';
import { bytesToBigInt, be32, bytesEqual, bytesToHex } from './encoding.js';
import { type P256PublicKey, p256PubkeyFelts, p256PublicKeyFromFelts } from './p256.js';
import { passkeyPublicKeyFromSpki, passkeyPublicKeyFromAttestation } from './attestation.js';
import { type WebAuthnAssertion, parseAuthenticatorData, webauthnPayload, verifyWebauthnAssertion, assertionIsForRpId } from './webauthn.js';

// The browser's credentials container, reduced to what this module uses, so a test can supply one.

export type PasskeyCreateOptions = {
  rp: { id: string; name: string };
  user: { id: Uint8Array; name: string; displayName: string };
  challenge: Uint8Array;
  pubKeyCredParams: { type: 'public-key'; alg: number }[];
  authenticatorSelection: { residentKey: 'required'; requireResidentKey: true; userVerification: 'required' };
  attestation: 'none';
  excludeCredentials?: { type: 'public-key'; id: Uint8Array }[];
  timeout: number;
  extensions: { credProps: true };
};

export type PasskeyGetOptions = {
  challenge: Uint8Array;
  rpId: string;
  allowCredentials?: { type: 'public-key'; id: Uint8Array }[];
  userVerification: 'required';
  timeout: number;
};

export type PasskeyCreated = {
  rawId: ArrayBuffer;
  response: {
    clientDataJSON: ArrayBuffer;
    attestationObject: ArrayBuffer;
    getPublicKey?: () => ArrayBuffer | null;
    getPublicKeyAlgorithm?: () => number;
    getTransports?: () => string[];
  };
  getClientExtensionResults?: () => { credProps?: { rk?: boolean } };
};

export type PasskeyAsserted = {
  rawId: ArrayBuffer;
  response: {
    clientDataJSON: ArrayBuffer;
    authenticatorData: ArrayBuffer;
    signature: ArrayBuffer;
    userHandle: ArrayBuffer | null;
  };
};

export interface PasskeyCredentials {
  create(options: { publicKey: PasskeyCreateOptions }): Promise<PasskeyCreated | null>;
  get(options: { publicKey: PasskeyGetOptions }): Promise<PasskeyAsserted | null>;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const ES256 = -7;

function browserCredentials(): PasskeyCredentials {
  const nav = (globalThis as { navigator?: { credentials?: unknown } }).navigator;
  if (!nav?.credentials) throw new Error('signers: this browser has no credentials API');
  return nav.credentials as PasskeyCredentials;
}

/**
 * Whether this browser has WebAuthn at all: enough to sign in with a passkey that lives on a
 * platform authenticator, security key, phone or password manager, and to register one there.
 * Gate sign-in and registration buttons on this and let the browser offer whatever authenticators
 * it has.
 */
export function webAuthnAvailable(): boolean {
  const g = globalThis as { PublicKeyCredential?: unknown; navigator?: { credentials?: { get?: unknown } } };
  return typeof g.PublicKeyCredential === 'function' && typeof g.navigator?.credentials?.get === 'function';
}

export type PasskeyRecord = {
  credentialId: Uint8Array;
  publicKey: P256PublicKey;
  /** Whether the authenticator said the credential is discoverable (needed to sign in on another device). Null when it did not say. */
  discoverable: boolean | null;
  transports: string[];
};

/**
 * Registers a passkey for `account` on the authenticator: ES256 only, resident, user-verified, no
 * attestation. `user.id` is the account address, so a later discoverable sign-in returns it.
 * Returns the credential and its public key, checked on the curve. Nothing is sent to the chain.
 */
export async function registerPasskey(args: {
  rpId: string;
  rpName: string;
  account: string;
  label: string;
  excludeCredentialIds?: Uint8Array[];
  credentials?: PasskeyCredentials;
  timeoutMs?: number;
}): Promise<PasskeyRecord> {
  const credentials = args.credentials ?? browserCredentials();
  const created = await credentials.create({
    publicKey: {
      rp: { id: args.rpId, name: args.rpName },
      user: { id: be32(BigInt(args.account)), name: args.label, displayName: args.label },
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [{ type: 'public-key', alg: ES256 }],
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      attestation: 'none',
      ...(args.excludeCredentialIds?.length ? { excludeCredentials: args.excludeCredentialIds.map((id) => ({ type: 'public-key' as const, id })) } : {}),
      timeout: args.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      extensions: { credProps: true },
    },
  });
  if (!created) throw new Error('signers: the browser returned no credential');
  const algorithm = created.response.getPublicKeyAlgorithm?.();
  if (algorithm !== undefined && algorithm !== ES256) throw new Error(`signers: the authenticator chose algorithm ${algorithm}, not ES256`);
  const spki = created.response.getPublicKey?.();
  const publicKey = spki ? passkeyPublicKeyFromSpki(new Uint8Array(spki)) : passkeyPublicKeyFromAttestation(new Uint8Array(created.response.attestationObject));
  const rk = created.getClientExtensionResults?.().credProps?.rk;
  return {
    credentialId: new Uint8Array(created.rawId),
    publicKey,
    discoverable: typeof rk === 'boolean' ? rk : null,
    transports: created.response.getTransports?.() ?? [],
  };
}

export type DiscoveredPasskey = {
  credentialId: Uint8Array;
  /** The account the passkey was registered for, from `userHandle`; null when the handle is not a 32-byte address. */
  account: string | null;
  /** The assertion over a random challenge, to find which owner the passkey is (`findPasskeyOwner`). */
  assertion: WebAuthnAssertion;
  challengeHash: string;
};

/**
 * Asks the authenticator for any passkey it holds for `rpId`, with no credential named: the way a
 * new device finds the account. The assertion signs a random challenge; it proves nothing to the
 * chain and is only used to match the passkey against the account's owners.
 */
export async function discoverPasskey(args: { rpId: string; credentials?: PasskeyCredentials; timeoutMs?: number }): Promise<DiscoveredPasskey> {
  const credentials = args.credentials ?? browserCredentials();
  const challengeHash = bytesToHex(crypto.getRandomValues(new Uint8Array(31)));
  const asserted = await credentials.get({
    publicKey: { challenge: be32(BigInt(challengeHash)), rpId: args.rpId, userVerification: 'required', timeout: args.timeoutMs ?? DEFAULT_TIMEOUT_MS },
  });
  if (!asserted) throw new Error('signers: the browser returned no assertion');
  const handle = asserted.response.userHandle ? new Uint8Array(asserted.response.userHandle) : null;
  const account = handle && handle.length === 32 && bytesToBigInt(handle) < 1n << 251n && bytesToBigInt(handle) !== 0n ? toHex(bytesToBigInt(handle)) : null;
  return {
    credentialId: new Uint8Array(asserted.rawId),
    account,
    assertion: {
      authenticatorData: new Uint8Array(asserted.response.authenticatorData),
      clientDataJSON: new Uint8Array(asserted.response.clientDataJSON),
      signature: new Uint8Array(asserted.response.signature),
    },
    challengeHash,
  };
}

/** Which of the account's passkey owners produced `assertion`: the first candidate it verifies against, or null. */
export async function findPasskeyOwner(
  candidates: { slot: number; pubkey: string[] }[],
  assertion: WebAuthnAssertion,
): Promise<{ slot: number; pubkey: string[]; publicKey: P256PublicKey } | null> {
  for (const candidate of candidates) {
    let publicKey: P256PublicKey;
    try {
      publicKey = p256PublicKeyFromFelts(candidate.pubkey);
    } catch {
      continue;
    }
    if (await verifyWebauthnAssertion(assertion, publicKey)) return { ...candidate, publicKey };
  }
  return null;
}

/**
 * A passkey. `sign` asks the authenticator for an assertion over the message hash and returns the
 * verifier's payload, after checking locally that the assertion is for `rpId`, from `origin` when
 * given, by the named credential, user-verified, and that its signature verifies under the key.
 */
export function passkeyOwnerSigner(args: {
  credentialId: Uint8Array;
  publicKey: P256PublicKey;
  rpId: string;
  origin?: string;
  credentials?: PasskeyCredentials;
  timeoutMs?: number;
  /** Called with the authenticator's counter after each signature, for clone detection. */
  onSignCount?: (count: number) => void;
}): OwnerSigner {
  const pubkey = p256PubkeyFelts(args.publicKey);
  return {
    kind: OWNER_KINDS.WEBAUTHN_P256,
    pubkey,
    async sign(messageHash) {
      const credentials = args.credentials ?? browserCredentials();
      const asserted = await credentials.get({
        publicKey: {
          challenge: be32(BigInt(messageHash)),
          rpId: args.rpId,
          allowCredentials: [{ type: 'public-key', id: args.credentialId }],
          userVerification: 'required',
          timeout: args.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        },
      });
      if (!asserted) throw new Error('signers: the browser returned no assertion');
      if (!bytesEqual(new Uint8Array(asserted.rawId), args.credentialId)) throw new Error('signers: the authenticator answered with another passkey');
      const assertion: WebAuthnAssertion = {
        authenticatorData: new Uint8Array(asserted.response.authenticatorData),
        clientDataJSON: new Uint8Array(asserted.response.clientDataJSON),
        signature: new Uint8Array(asserted.response.signature),
      };
      const payload = webauthnPayload(assertion, messageHash, args.origin);
      if (!(await assertionIsForRpId(assertion.authenticatorData, args.rpId))) throw new Error(`signers: the assertion is not for ${args.rpId}`);
      if (!(await verifyWebauthnAssertion(assertion, args.publicKey))) throw new Error('signers: the assertion does not verify under the registered key');
      args.onSignCount?.(parseAuthenticatorData(assertion.authenticatorData).signCount);
      return payload;
    },
  };
}
