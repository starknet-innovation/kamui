// How this device signs for the account: with a Stark device key, as the keychain always has, or
// with a passkey the user added to the account. A `Signing` hides the difference from the pages:
// a device key signs `[r, s]` the way it did before, a passkey signs the owner envelope
// `['KAMUI_SIGNER_V1', slot, kind, payload...]`, and the slot is read from the account right
// before each signature, never remembered.
import {
  KamuiReader,
  OWNER_KINDS,
  OwnerAccount,
  fromBase64Url,
  hexToBytes,
  ownerKey,
  ownerOutsideExecution,
  ownerOutsideExecutionWith,
  ownerSignTypedData,
  ownerSignTypedDataWith,
  passkeyOwnerSigner,
  registryClient,
  signRegistryRequestWith,
  type KeyPair,
  type OwnerSigner,
  type RegistryClient,
} from '../../sdk/src';
import { Account, type Call, type TypedData } from 'starknet';
import { config, provider } from './context';
import type { AccountRecord } from './vault';
import { t } from './i18n';

/** How long the keychain waits for the session registry to answer a signed request. */
export const REGISTRY_TIMEOUT_MS = 5000;

/**
 * The registry client's fetch: the request and its whole answer within `REGISTRY_TIMEOUT_MS`.
 * The client signs each request before it fetches, so only the network is timed: a passkey owner
 * may take as long as it likes to approve the signature, and a slow approval is not taken for a
 * registry that cannot be reached.
 */
export async function registryFetch(url: string, init: { method: string; headers: Record<string, string>; body: string }): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('registry: timed out')), REGISTRY_TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const body = await response.text();
    const empty = [101, 204, 205, 304].includes(response.status);
    return new Response(empty ? null : body, { status: response.status, statusText: response.statusText, headers: response.headers });
  } finally {
    clearTimeout(timer);
  }
}

/** What the vault holds about the owner this device signs as. */
export type StoredOwner =
  | { kind: 'STARK'; privateKey: string; publicKey: string }
  | { kind: 'WEBAUTHN_P256'; credentialId: string; publicKey: { x: string; y: string }; signCount: number };

export const storedStarkOwner = (device: KeyPair): StoredOwner => ({ kind: 'STARK', ...device });

/** The passkey's relying party is this page's host; its origin is this page's origin. */
export const rpId = () => location.hostname;

/** The `(kind, pubkey)` the account lists this owner under. */
export function ownerIdentity(owner: StoredOwner): { kind: string; pubkey: string[] } {
  if (owner.kind === 'STARK') return { kind: OWNER_KINDS.STARK, pubkey: [owner.publicKey] };
  return { kind: OWNER_KINDS.WEBAUTHN_P256, pubkey: passkeySigner(owner).pubkey };
}

function passkeySigner(owner: Extract<StoredOwner, { kind: 'WEBAUTHN_P256' }>, onSignCount?: (count: number) => void): OwnerSigner {
  return passkeyOwnerSigner({
    credentialId: fromBase64Url(owner.credentialId),
    publicKey: { x: hexToBytes(owner.publicKey.x, 32), y: hexToBytes(owner.publicKey.y, 32) },
    rpId: rpId(),
    origin: location.origin,
    onSignCount,
  });
}

export type Signing = {
  owner: StoredOwner;
  /** A sponsored call from the account, signed by this owner. */
  outside(calls: Call[], executeBefore: number): Promise<Call>;
  /** The account itself as the sender of a transaction, signed by this owner: the account pays the fee. */
  payer(): Promise<Account>;
  /** Typed data signed as the account. */
  typedData(data: TypedData): Promise<string[]>;
  /** The session registry's client, authorised by this owner. Each request is timed once signed (`registryFetch`). */
  registry(): RegistryClient;
  /** Whether the account still lists this owner. */
  isOwner(): Promise<boolean>;
};

/** Signs as `owner` for `record.account`. */
export function signingFor(owner: StoredOwner, record: AccountRecord, onSignCount?: (count: number) => void): Signing {
  const reader = new KamuiReader(provider, record.account);
  // Named, so that starknet.js does not fetch the whole class, some megabytes, to find it out.
  const sender = { provider, address: record.account, cairoVersion: '1' as const };
  if (owner.kind === 'STARK') {
    return {
      owner,
      async outside(calls, executeBefore) {
        return ownerOutsideExecution({ chainId: record.chainId, account: record.account, calls, ownerPrivateKey: owner.privateKey, window: { executeBefore } });
      },
      async payer() {
        return new Account({ ...sender, signer: owner.privateKey });
      },
      async typedData(data) {
        return ownerSignTypedData(data, record.account, owner.privateKey);
      },
      registry: () => registryClient({ apiUrl: config.apiUrl, chainId: record.chainId, account: record.account, ownerPrivateKey: owner.privateKey, fetch: registryFetch }),
      isOwner: () => reader.isOwner(owner.publicKey),
    };
  }
  const signer = passkeySigner(owner, onSignCount);
  // The slot is read right before signing: the owner set may have changed since the page was drawn.
  const slot = async () => {
    const found = await reader.ownerSlot(signer.kind, signer.pubkey);
    if (found === null) throw new Error(t.passkeyRemovedSignIn);
    return found;
  };
  return {
    owner,
    async outside(calls, executeBefore) {
      return ownerOutsideExecutionWith({ chainId: record.chainId, account: record.account, calls, signer, slot: await slot(), window: { executeBefore } });
    },
    async payer() {
      return new OwnerAccount(sender, signer, await slot());
    },
    async typedData(data) {
      return ownerSignTypedDataWith(data, record.account, signer, await slot());
    },
    registry: () =>
      registryClient({ apiUrl: config.apiUrl, chainId: record.chainId, account: record.account, sign: async (request) => signRegistryRequestWith(request, signer, await slot()), fetch: registryFetch }),
    isOwner: async () => (await reader.ownerSlot(signer.kind, signer.pubkey)) !== null,
  };
}

/** Whether `owner` is the account's owner `(kind, pubkey)`. */
export function isSameOwner(owner: StoredOwner, kind: string, pubkey: string[]): boolean {
  const mine = ownerIdentity(owner);
  return BigInt(mine.kind) === BigInt(kind) && BigInt(ownerKey(mine.kind, mine.pubkey)) === BigInt(ownerKey(kind, pubkey));
}
