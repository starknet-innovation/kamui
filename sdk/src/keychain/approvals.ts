// App side: one-off transactions and messages, independent of any session.
import { CallData, type Call, type TypedData } from 'starknet';
import { ANY_CALLER } from '../constants.js';
import { OWNER_ENVELOPE_MAX_LEN, OWNER_ENVELOPE_MIN_LEN, isOwnerEnvelope } from '../signers.js';
import { randomFelt, sameFelt, toHex } from '../utils.js';
import { type KeyValueStore, rememberRequest, takeAnswer } from './storage.js';
import { MAX_EXECUTE_CALLDATA, MAX_EXECUTE_CALLS, type ExecuteRequest, type SignMessageRequest, isHex, toFragment } from './wire.js';

/**
 * App side: asks the user to approve one transaction in the keychain. Returns the keychain
 * address to send the user to. Use it for anything a session does not cover.
 *
 * With `send: 'app'` the keychain signs the transaction and hands it back unsent, and your own
 * sponsor route sends it (`finishExecute`). Without it the keychain sends it through the Kamui
 * backend's `/sponsor`, which the hosted backend refuses without an app credential.
 */
export function beginExecute(
  options: { keychainUrl: string; redirectUri: string; appName?: string; calls: Call[]; send?: 'app' },
  store: KeyValueStore,
): string {
  const request: ExecuteRequest = {
    v: 1,
    kind: 'execute',
    id: randomFelt(),
    redirectUri: options.redirectUri,
    appName: options.appName,
    calls: options.calls.map((call) => ({
      to: call.contractAddress,
      entrypoint: call.entrypoint,
      calldata: CallData.compile(call.calldata ?? []).map((felt) => toHex(felt)),
    })),
    ...(options.send === 'app' ? { send: 'app' as const } : {}),
  };
  rememberRequest(store, 'execute', { id: request.id });
  return `${options.keychainUrl.replace(/\/$/, '')}/execute${toFragment(request)}`;
}

/**
 * What the keychain answers to an approved transaction: the hash when it sent the transaction
 * itself, or with `send: 'app'` the owner-signed `execute_from_outside_v2` call, not yet sent.
 */
export type ExecuteApproval =
  | { transactionHash: string; account?: never; call?: never }
  | { transactionHash?: never; account: string; call: Call };

/**
 * Whether `calldata` is an `execute_from_outside_v2` the keychain could have signed for an
 * execute request: any caller, 1 to `MAX_EXECUTE_CALLS` calls of at most `MAX_EXECUTE_CALLDATA`
 * felts, then one owner signature (an `[r, s]`, or the envelope of another kind of owner, such as
 * a passkey), and nothing after it.
 */
function isHandedBackCalldata(calldata: string[]): boolean {
  if (calldata.length < 5 || !sameFelt(calldata[0]!, ANY_CALLER)) return false;
  const calls = Number(BigInt(calldata[4]!));
  if (calls < 1 || calls > MAX_EXECUTE_CALLS) return false;
  let at = 5;
  for (let i = 0; i < calls; i++) {
    if (at + 3 > calldata.length) return false;
    const length = Number(BigInt(calldata[at + 2]!));
    if (length > MAX_EXECUTE_CALLDATA) return false;
    at += 3 + length;
  }
  if (at >= calldata.length) return false;
  const signatureLength = Number(BigInt(calldata[at]!));
  const signature = calldata.slice(at + 1);
  if (signatureLength !== signature.length) return false;
  return signatureLength === 2 || (signatureLength >= OWNER_ENVELOPE_MIN_LEN && signatureLength <= OWNER_ENVELOPE_MAX_LEN && isOwnerEnvelope(signature));
}

/** The longest calldata a handed-back transaction can have: the window, every call in full, the longest owner signature. */
const MAX_HANDED_BACK_CALLDATA = 5 + MAX_EXECUTE_CALLS * (3 + MAX_EXECUTE_CALLDATA) + 1 + OWNER_ENVELOPE_MAX_LEN;

/**
 * App side: reads the keychain's answer to an execute request. Returns the approval, or null
 * when the fragment is not an answer. Throws if the user refused or the keychain reported an
 * error.
 *
 * `{ transactionHash }`: the keychain sent the transaction, and the network accepted it before
 * the user came back. `{ account, call }`, only for a request made with `send: 'app'`: nothing
 * has been sent. `call` is the owner-signed `execute_from_outside_v2` call: send it with
 * `sponsor(url, call)` through your own sponsor route. The account accepts it once, within ten
 * minutes of the approval, so sending it again after an uncertain failure cannot run it twice.
 */
export function finishExecute(fragment: string, store: KeyValueStore): ExecuteApproval | null {
  const answer = takeAnswer(fragment, store, 'execute');
  if (!answer) return null;
  const { data } = answer;
  if (isHex(data.transactionHash)) return { transactionHash: data.transactionHash };
  if (
    !isHex(data.account) ||
    !Array.isArray(data.calldata) ||
    data.calldata.length > MAX_HANDED_BACK_CALLDATA ||
    !data.calldata.every(isHex) ||
    !isHandedBackCalldata(data.calldata)
  ) {
    throw new Error('keychain: the answer is malformed');
  }
  return { account: data.account, call: { contractAddress: data.account, entrypoint: 'execute_from_outside_v2', calldata: [...data.calldata] } };
}

/**
 * App side: asks the user to sign one message in the keychain with their account's owner key,
 * for example to sign in. Returns the keychain address to send the user to. Needs no session.
 * `typedData` is SNIP-12 revision 1 and its domain must name the account's network (`chainId`).
 *
 * Inside a session, `sessionSignTypedData` signs without leaving the app.
 */
export function beginSignMessage(
  options: { keychainUrl: string; redirectUri: string; appName?: string; typedData: TypedData },
  store: KeyValueStore,
): string {
  const request: SignMessageRequest = {
    v: 1,
    kind: 'signMessage',
    id: randomFelt(),
    redirectUri: options.redirectUri,
    appName: options.appName,
    typedData: options.typedData,
  };
  rememberRequest(store, 'signMessage', { id: request.id });
  return `${options.keychainUrl.replace(/\/$/, '')}/sign${toFragment(request)}`;
}

/**
 * App side: reads the keychain's answer to a sign-message request. Returns the account that
 * signed, its network and the signature, or null when the fragment is not an answer. Throws if
 * the user refused or the keychain reported an error.
 *
 * The answer arrives through the browser: check the signature against the message you asked
 * for with `verifyMessageSignature` (on your server, for a sign-in) before relying on it.
 */
export function finishSignMessage(fragment: string, store: KeyValueStore): { account: string; chainId: string; signature: string[] } | null {
  const answer = takeAnswer(fragment, store, 'signMessage');
  if (!answer) return null;
  const { data } = answer;
  // An owner's `[r, s]`, or the envelope of an owner of another kind (a passkey): 5 to 128 felts behind the tag.
  const envelope = Array.isArray(data.signature) && data.signature.length >= OWNER_ENVELOPE_MIN_LEN && data.signature.length <= OWNER_ENVELOPE_MAX_LEN && isOwnerEnvelope(data.signature);
  if (!isHex(data.account) || !isHex(data.chainId) || !Array.isArray(data.signature) || (data.signature.length !== 2 && !envelope) || !data.signature.every(isHex)) {
    throw new Error('keychain: the answer is malformed');
  }
  return { account: data.account, chainId: data.chainId, signature: [...data.signature] };
}
