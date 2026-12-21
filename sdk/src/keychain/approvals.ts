// App side: one-off transactions and messages, independent of any session.
import { CallData, type Call, type TypedData } from 'starknet';
import { OWNER_ENVELOPE_MAX_LEN, OWNER_ENVELOPE_MIN_LEN, isOwnerEnvelope } from '../signers.js';
import { randomFelt, toHex } from '../utils.js';
import { type KeyValueStore, rememberRequest, takeAnswer } from './storage.js';
import { type ExecuteRequest, type SignMessageRequest, isHex, toFragment } from './wire.js';

/**
 * App side: asks the user to approve one transaction in the keychain. Returns the keychain
 * address to send the user to. Use it for anything a session does not cover.
 */
export function beginExecute(
  options: { keychainUrl: string; redirectUri: string; appName?: string; calls: Call[] },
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
  };
  rememberRequest(store, 'execute', { id: request.id });
  return `${options.keychainUrl.replace(/\/$/, '')}/execute${toFragment(request)}`;
}

/**
 * App side: reads the keychain's answer to an execute request. Returns the transaction hash, or
 * null when the fragment is not an answer. Throws if the user refused or the keychain reported
 * an error. The transaction has been accepted by the network when the user comes back.
 */
export function finishExecute(fragment: string, store: KeyValueStore): { transactionHash: string } | null {
  const answer = takeAnswer(fragment, store, 'execute');
  if (!answer) return null;
  const { data } = answer;
  if (!isHex(data.transactionHash)) throw new Error('keychain: the answer is malformed');
  return { transactionHash: data.transactionHash };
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
