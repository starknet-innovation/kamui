// Keychain side: parse requests and check what may be shown for approval.
import type { Call, TypedData } from 'starknet';
import { typedDataFelt, typedDataFields, typedDataHash } from '../messages.js';
import { assertValidSession, unlimitedTokenCalls, type ScopedCall, type SessionParams, type SpendingLimit } from '../sessions.js';
import { sameFelt } from '../utils.js';
import {
  KEYCHAIN_PROTOCOL_VERSION, MAX_EXECUTE_CALLDATA, MAX_EXECUTE_CALLS, MAX_SIGN_MESSAGE_BYTES, MAX_SIGN_MESSAGE_FIELDS,
  type ConnectRequest, type ExecuteRequest, type SignMessageRequest, type WireCall, type WireSession,
  fromFragment, isHex, isLanguageTag, isLoopbackHost,
} from './wire.js';

const isPositiveInt = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0;

/** The request's language, when it names a well-formed one; anything else is dropped, not refused. */
const langOf = (data: any): { lang?: string } => (isLanguageTag(data.lang) ? { lang: data.lang } : {});

/** The sign-up pass, or nothing when it is malformed: a user is not turned away for it. */
const passOf = (data: any): { pass?: string } =>
  typeof data.pass === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(data.pass) ? { pass: data.pass } : {};

/** Who sends what the user approves: the keychain, or with `send: 'app'` the app. */
function sendOf(data: any): { send?: 'app' } {
  if (data.send !== undefined && data.send !== 'app') throw new Error('keychain: bad send');
  return data.send === 'app' ? { send: 'app' } : {};
}

/**
 * What every request must get right before the keychain looks at what it asks for: the version,
 * the id, where the answer goes, and that it came from a page on that same origin.
 */
function envelope(data: any, referrer: string): { redirect: URL } {
  if (typeof data !== 'object' || data === null || data.v !== KEYCHAIN_PROTOCOL_VERSION) throw new Error('keychain: unsupported request version');
  if (typeof data.id !== 'string' || !/^0x[0-9a-f]{1,64}$/.test(data.id)) throw new Error('keychain: bad request id');

  let redirect: URL;
  try {
    redirect = new URL(data.redirectUri);
  } catch {
    throw new Error('keychain: bad redirect address');
  }
  const local = isLoopbackHost(redirect.hostname);
  if (redirect.protocol !== 'https:' && !(redirect.protocol === 'http:' && local)) {
    throw new Error('keychain: the redirect address must be https');
  }
  if (redirect.hash !== '') throw new Error('keychain: the redirect address must not have a fragment');

  let from: string;
  try {
    from = new URL(referrer).origin;
  } catch {
    throw new Error('keychain: cannot tell which site sent this request');
  }
  if (from !== redirect.origin) throw new Error('keychain: this request was not sent by the site it names');

  if (data.appName !== undefined && (typeof data.appName !== 'string' || data.appName.length > 60)) {
    throw new Error('keychain: bad app name');
  }
  return { redirect };
}

/** The session a request asks for, in SDK terms. */
export function sessionFromWire(session: WireSession): { params: SessionParams; limits: SpendingLimit[] } {
  return {
    params: {
      sessionPublicKey: session.publicKey,
      validUntil: session.validUntil,
      maxCalls: session.maxCalls,
      maxFeePerTx: BigInt(session.maxFeePerTx),
      scope: { kind: 'contracts', calls: session.calls },
    },
    limits: session.limits.map((limit) => ({
      token: limit.token,
      maxPerCall: BigInt(limit.maxPerCall),
      maxPerWindow: BigInt(limit.maxPerWindow),
      windowSeconds: limit.windowSeconds,
    })),
  };
}

/**
 * Keychain side: reads and checks a connect request. Returns null when the fragment holds no
 * request. Throws with a readable reason when it holds a bad one.
 *
 * `referrer` is `document.referrer` as the keychain first saw it. The request is refused unless
 * it came from a page on the origin of `redirectUri`.
 */
export function parseConnectRequest(fragment: string, referrer: string): ConnectRequest | null {
  const data = fromFragment(fragment) as any;
  if (data === null) return null;
  const { redirect } = envelope(data, referrer);

  const s = data.session;
  if (typeof s !== 'object' || s === null) throw new Error('keychain: the request has no session');
  if (!isHex(s.publicKey)) throw new Error('keychain: bad session key');
  if (!isPositiveInt(s.validUntil) || !isPositiveInt(s.maxCalls)) throw new Error('keychain: bad session limits');
  if (!isHex(s.maxFeePerTx)) throw new Error('keychain: bad fee cap');
  if (data.preset !== undefined && (typeof data.preset !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(data.preset))) throw new Error('keychain: bad preset id');
  if (data.override !== undefined && (typeof data.override !== 'boolean' || data.preset === undefined)) throw new Error('keychain: bad preset override');
  const send = sendOf(data);
  if (!Array.isArray(s.calls) || (s.calls.length === 0 && data.preset === undefined)) throw new Error('keychain: the session names no contract');
  for (const call of s.calls) {
    if (!isHex(call?.to) || typeof call?.entrypoint !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(call.entrypoint)) {
      throw new Error('keychain: bad scope entry');
    }
  }
  if (!Array.isArray(s.limits)) throw new Error('keychain: bad spending limits');
  for (const limit of s.limits) {
    if (!isHex(limit?.token) || !isHex(limit?.maxPerCall) || !isHex(limit?.maxPerWindow) || !isPositiveInt(limit?.windowSeconds)) {
      throw new Error('keychain: bad spending limit');
    }
  }

  return {
    v: 1,
    id: data.id,
    redirectUri: redirect.toString(),
    appName: data.appName,
    ...langOf(data),
    ...(data.preset !== undefined ? { preset: data.preset } : {}),
    ...(data.override !== undefined ? { override: data.override } : {}),
    ...send,
    ...passOf(data),
    session: {
      publicKey: s.publicKey,
      validUntil: s.validUntil,
      maxCalls: s.maxCalls,
      maxFeePerTx: s.maxFeePerTx,
      calls: s.calls.map((call: ScopedCall) => ({ to: call.to, entrypoint: call.entrypoint })),
      limits: s.limits.map((limit: WireSession['limits'][number]) => ({
        token: limit.token,
        maxPerCall: limit.maxPerCall,
        maxPerWindow: limit.maxPerWindow,
        windowSeconds: limit.windowSeconds,
      })),
    },
  };
}

/**
 * Keychain side: what the keychain refuses to approve, whatever the user clicks. Returns the
 * reasons; an empty list means the session may be shown for approval.
 */
export function sessionProblems(account: string, session: WireSession, now = Math.floor(Date.now() / 1000)): string[] {
  const { params, limits } = sessionFromWire(session);
  const problems: string[] = [];
  try {
    assertValidSession(account, params, now);
  } catch (error) {
    problems.push((error as Error).message);
  }
  for (const call of unlimitedTokenCalls(params.scope, limits)) {
    problems.push(`no spending limit for ${call.entrypoint} on ${call.to}`);
  }
  return problems;
}

/**
 * Keychain side: reads and checks an execute request. Same rules as a connect request for who
 * is asking; the calls must be few and small enough to show in full.
 */
export function parseExecuteRequest(fragment: string, referrer: string): ExecuteRequest | null {
  const data = fromFragment(fragment) as any;
  if (data === null) return null;
  const { redirect } = envelope(data, referrer);
  if (data.kind !== 'execute') throw new Error('keychain: not a transaction request');
  if (!Array.isArray(data.calls) || data.calls.length === 0) throw new Error('keychain: the request has no call');
  if (data.calls.length > MAX_EXECUTE_CALLS) throw new Error(`keychain: more than ${MAX_EXECUTE_CALLS} calls in one request`);
  const calls: WireCall[] = [];
  for (const call of data.calls) {
    if (!isHex(call?.to) || typeof call?.entrypoint !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(call.entrypoint)) {
      throw new Error('keychain: bad call');
    }
    if (!Array.isArray(call.calldata) || call.calldata.length > MAX_EXECUTE_CALLDATA || !call.calldata.every(isHex)) {
      throw new Error('keychain: bad call arguments');
    }
    calls.push({ to: call.to, entrypoint: call.entrypoint, calldata: [...call.calldata] });
  }
  return { v: 1, kind: 'execute', id: data.id, redirectUri: redirect.toString(), appName: data.appName, ...langOf(data), calls, ...sendOf(data) };
}

/**
 * Why the keychain refuses an execute or sign-message request, whatever the user clicks: a code,
 * and the values the reason names. The keychain shows each one in the page's language;
 * `describeRequestProblem` gives the English sentence.
 */
export type RequestProblem =
  | { code: 'TARGETS_ACCOUNT'; entrypoint: string }
  | { code: 'OUTSIDE_EXECUTION_AS_MESSAGE' }
  | { code: 'NO_NETWORK' }
  | { code: 'OTHER_NETWORK' };

/** The English sentence for a refused request's problem, as `executeProblems` and `signMessageProblems` return it. */
export function describeRequestProblem(problem: RequestProblem): string {
  switch (problem.code) {
    case 'TARGETS_ACCOUNT': return `'${problem.entrypoint}' targets your account itself`;
    case 'OUTSIDE_EXECUTION_AS_MESSAGE': return 'it is a transaction written as a message (an outside execution)';
    case 'NO_NETWORK': return 'it does not name a network';
    case 'OTHER_NETWORK': return "it is for another network than your account's";
  }
}

/**
 * Keychain side: what the keychain refuses to put in front of the user as a transaction.
 * An app may never ask for a call to the account itself: adding or removing device keys,
 * sessions and spending limits are only ever changed from the keychain's own pages.
 */
export function executeRequestProblems(account: string, calls: WireCall[]): RequestProblem[] {
  const problems: RequestProblem[] = [];
  for (const call of calls) {
    if (sameFelt(call.to, account)) problems.push({ code: 'TARGETS_ACCOUNT', entrypoint: call.entrypoint });
  }
  return problems;
}

/** `executeRequestProblems`, as English sentences. */
export function executeProblems(account: string, calls: WireCall[]): string[] {
  return executeRequestProblems(account, calls).map(describeRequestProblem);
}

export type CallDescription =
  | { kind: 'transfer'; token: string; recipient: string; amount: bigint }
  | { kind: 'approve'; token: string; spender: string; amount: bigint }
  | { kind: 'other' };

/**
 * Recognises the standard token calls, so the approval screen can say what they do. Anything
 * else is shown raw. The amount is in the token's smallest unit.
 */
export function describeCall(call: WireCall): CallDescription {
  if (call.calldata.length !== 3) return { kind: 'other' };
  const [party, low, high] = call.calldata as [string, string, string];
  if (BigInt(low) >= 1n << 128n || BigInt(high) >= 1n << 128n) return { kind: 'other' };
  const amount = (BigInt(high) << 128n) + BigInt(low);
  if (call.entrypoint === 'transfer') return { kind: 'transfer', token: call.to, recipient: party, amount };
  if (call.entrypoint === 'approve' || call.entrypoint === 'increase_allowance' || call.entrypoint === 'increaseAllowance') {
    return { kind: 'approve', token: call.to, spender: party, amount };
  }
  return { kind: 'other' };
}

/** The calls of an execute request, as starknet.js calls. */
export function callsFromWire(calls: WireCall[]): Call[] {
  return calls.map((call) => ({ contractAddress: call.to, entrypoint: call.entrypoint, calldata: call.calldata }));
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const has = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);

/**
 * Keychain side: reads and checks a sign-message request. Same rules as the other requests for
 * who is asking. The typed data must be SNIP-12 revision 1, small enough to show in full, and
 * hashable as written, with every value of the message declared by its types.
 */
export function parseSignMessageRequest(fragment: string, referrer: string): SignMessageRequest | null {
  const data = fromFragment(fragment) as any;
  if (data === null) return null;
  const { redirect } = envelope(data, referrer);
  if (data.kind !== 'signMessage') throw new Error('keychain: not a message request');

  const raw = data.typedData;
  if (!isPlainObject(raw)) throw new Error('keychain: the request has no message');
  if (JSON.stringify(raw).length > MAX_SIGN_MESSAGE_BYTES) throw new Error('keychain: the message is too large to show');
  const { types, primaryType, domain, message } = raw;
  if (!isPlainObject(types) || !isPlainObject(domain) || !isPlainObject(message) || typeof primaryType !== 'string') {
    throw new Error('keychain: bad message');
  }
  for (const fields of Object.values(types)) {
    if (!Array.isArray(fields) || !fields.every((field) => isPlainObject(field) && typeof field.name === 'string' && typeof field.type === 'string')) {
      throw new Error('keychain: bad message types');
    }
  }
  // Revision 1 only: it is what the account's own messages use, and its domain names the chain.
  if (!has(types, 'StarknetDomain') || String(domain.revision) !== '1') {
    throw new Error('keychain: only SNIP-12 revision 1 messages can be signed');
  }
  if (primaryType === 'StarknetDomain' || !has(types, primaryType)) throw new Error('keychain: bad message type');

  // Unknown fields are dropped; the copy shares nothing with the request.
  const typedData = JSON.parse(JSON.stringify({ types, primaryType, domain, message })) as TypedData;
  try {
    typedDataHash(typedData, '0x1');
    typedDataFields(typedData, MAX_SIGN_MESSAGE_FIELDS);
  } catch (error) {
    throw new Error(`keychain: the message cannot be signed as written (${(error as Error).message})`);
  }
  return { v: 1, kind: 'signMessage', id: data.id, redirectUri: redirect.toString(), appName: data.appName, ...langOf(data), typedData };
}

/** The SNIP-12 domain name of SNIP-9 outside execution: a signature over it runs calls. */
const OUTSIDE_EXECUTION_DOMAIN = 'Account.execute_from_outside';

/**
 * Keychain side: messages the keychain refuses to sign, whatever the user clicks.
 *
 * An owner's signature over an outside execution IS a transaction: anyone holding it can have
 * the account run those calls. Those are only ever signed on the transaction screen, where the
 * calls are shown and checked. And a message must name the account's own network, so that a
 * signature given on a test network is worth nothing elsewhere.
 */
export function signMessageRequestProblems(chainId: string, data: TypedData): RequestProblem[] {
  const problems: RequestProblem[] = [];
  const domain = data.domain as Record<string, unknown>;
  const name = typedDataFelt(domain.name);
  if (name !== null && name === typedDataFelt(OUTSIDE_EXECUTION_DOMAIN)) {
    problems.push({ code: 'OUTSIDE_EXECUTION_AS_MESSAGE' });
  }
  const chain = typedDataFelt(domain.chainId);
  if (chain === null) problems.push({ code: 'NO_NETWORK' });
  else if (chain !== BigInt(chainId)) problems.push({ code: 'OTHER_NETWORK' });
  return problems;
}

/** `signMessageRequestProblems`, as English sentences. */
export function signMessageProblems(chainId: string, data: TypedData): string[] {
  return signMessageRequestProblems(chainId, data).map(describeRequestProblem);
}
