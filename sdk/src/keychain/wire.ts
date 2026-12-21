import type { TypedData } from 'starknet';
import type { ScopedCall } from '../sessions.js';

export const KEYCHAIN_PROTOCOL_VERSION = 1;

/** The hosts an app may use over plain http: the browser's own loopback names, for development. */
export const isLoopbackHost = (hostname: string) => hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '127.0.0.1' || hostname === '[::1]';

/** A session as it travels in a request: numbers as hex strings, scope by contract only. */
export type WireSession = {
  publicKey: string;
  validUntil: number;
  maxCalls: number;
  maxFeePerTx: string;
  calls: ScopedCall[];
  limits: { token: string; maxPerCall: string; maxPerWindow: string; windowSeconds: number }[];
};

export type ConnectRequest = {
  v: 1;
  /** Random; the answer repeats it. */
  id: string;
  /** Where the keychain sends the answer. Its origin is what the user is shown. */
  redirectUri: string;
  /** A display name. Shown next to the origin, never instead of it. */
  appName?: string;
  session: WireSession;
  /**
   * The id of a reviewed preset (`presets/<id>.json`). When the keychain has it for this origin
   * and network, the preset's scope and spending limits replace `session.calls` and
   * `session.limits`, and the approval screen shows the reviewed names. See presets.ts.
   */
  preset?: string;
  /** With `preset`: use the request's own scope even where the preset has one. Shown as unverified. */
  override?: boolean;
};

export type ConnectResult =
  /** `calls` is present when a preset's scope replaced the request's: what the session covers. */
  | { v: 1; id: string; ok: true; account: string; chainId: string; classHash: string; calls?: ScopedCall[] }
  | { v: 1; id: string; ok: false; error: string };

/** One call of an execute request, as it travels: calldata as hex felts. */
export type WireCall = { to: string; entrypoint: string; calldata: string[] };

export type ExecuteRequest = {
  v: 1;
  kind: 'execute';
  id: string;
  redirectUri: string;
  appName?: string;
  calls: WireCall[];
  /**
   * `'app'`: the keychain signs the transaction and hands it back unsent, and the app sends it
   * through its own sponsor route. Without it the keychain sends the transaction itself.
   */
  send?: 'app';
};

export type ExecuteResult =
  /** The keychain sent the transaction, and the network accepted it. */
  | { v: 1; id: string; ok: true; transactionHash: string }
  /**
   * With `send: 'app'`: the owner-signed calldata of `execute_from_outside_v2` on `account`,
   * not yet sent. The account accepts it once, before its `execute_before`.
   */
  | { v: 1; id: string; ok: true; account: string; calldata: string[] }
  | { v: 1; id: string; ok: false; error: string };

export type SignMessageRequest = {
  v: 1;
  kind: 'signMessage';
  id: string;
  redirectUri: string;
  appName?: string;
  /** SNIP-12 revision 1 typed data. */
  typedData: TypedData;
};

export type SignMessageResult =
  /** `signature` is an owner key's `[r, s]`, valid for `account` on `chainId`. */
  | { v: 1; id: string; ok: true; account: string; chainId: string; signature: string[] }
  | { v: 1; id: string; ok: false; error: string };

/** Bounds on a sign-message request, so the approval screen can show all of it. */
export const MAX_SIGN_MESSAGE_BYTES = 16_384;
export const MAX_SIGN_MESSAGE_FIELDS = 200;

/** Bounds on an execute request, so the approval screen can show all of it. */
export const MAX_EXECUTE_CALLS = 10;
export const MAX_EXECUTE_CALLDATA = 100;

const FRAGMENT_KEY = 'kamui';
export const isHex = (value: unknown): value is string => typeof value === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(value);

function encode(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decode(text: string): unknown {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** `#kamui=<payload>` for a request or an answer. */
export function toFragment(value: ConnectRequest | ConnectResult | ExecuteRequest | ExecuteResult | SignMessageRequest | SignMessageResult): string {
  return `#${FRAGMENT_KEY}=${encode(value)}`;
}

export function fromFragment(fragment: string): unknown | null {
  const payload = new URLSearchParams(fragment.replace(/^#/, '')).get(FRAGMENT_KEY);
  if (payload === null) return null;
  try {
    return decode(payload);
  } catch {
    throw new Error('keychain: the request cannot be read');
  }
}

/**
 * The id a request or an answer carries in its fragment, or null when there is none. Tells which
 * request an answer is for without consuming the pending request.
 */
export function fragmentId(fragment: string): string | null {
  try {
    const data = fromFragment(fragment) as any;
    return typeof data === 'object' && data !== null && typeof data.id === 'string' ? data.id : null;
  } catch {
    return null;
  }
}

/**
 * The keychain's reason when `fragment` is an answer that did not succeed, null otherwise (a
 * successful answer, or no answer at all). Reads without consuming the pending request.
 */
export function fragmentFailure(fragment: string): string | null {
  try {
    const data = fromFragment(fragment) as any;
    if (typeof data !== 'object' || data === null || data.ok === true) return null;
    return typeof data.error === 'string' ? data.error : 'refused';
  } catch {
    return null;
  }
}

/** The address the keychain sends the user back to, with the answer in the fragment. */
export function resultUrl(request: { redirectUri: string }, result: ConnectResult | ExecuteResult | SignMessageResult): string {
  return request.redirectUri + toFragment(result);
}
