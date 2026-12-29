// Popup mode: connect and approve without leaving the page.
import {
  KeychainPopupError,
  connectWithPopup,
  executeWithPopup,
  finishConnect,
  finishExecute,
  loadConnection,
  pendingRequestKind,
  relayPopupResult,
  sponsor,
  type Connection,
} from '@starknetfoundation/kamui-sdk';

const KEYCHAIN_URL = 'https://sepolia.kamui.page';
const SPONSOR_URL = '/api/kamui/sponsor'; // your server route, see "Sponsorship"
const GAME = '0x2f8ce9fcc5f6e165ab5dcccf865c4c08e7d752d6b930938195683eef9f43dfc';
const redirectUri = `${location.origin}/`;

export type Start = {
  connection: Connection | null;
  /**
   * The hash of a transaction approved before the page came back, once it is sent. Null when there
   * was none. Rejects if it could not be sent: `error` does not say so.
   */
  sent: Promise<string | null>;
  /** Why the keychain said no, or null. */
  error: string | null;
};

/** The one-off approval in `answer`, or null when it answers something else. Throws if the user refused it. */
function readApproval(answer: string) {
  if (pendingRequestKind(localStorage) !== 'execute') return null;
  try {
    return finishExecute(answer, localStorage);
  } catch (error) {
    // Still pending: the user left that approval unanswered, and this answers a later request.
    if (pendingRequestKind(localStorage) === 'execute') return null;
    throw error;
  }
}

/** Call this first, once per load, on the page `redirectUri` names. Null means this window is the popup: draw nothing else. */
export function start(): Start | null {
  if (relayPopupResult()) {
    document.body.textContent = 'Done. You can close this window.';
    return null;
  }
  // An answer is here only after a redirect, which is what a blocked popup falls back to.
  const answer = location.hash;
  const page: Start = { connection: null, sent: Promise.resolve(null), error: null };
  // Out of the address bar first: a reload must not read it again.
  if (answer.includes('kamui=')) history.replaceState(null, '', location.pathname + location.search);
  try {
    const approved = readApproval(answer);
    if (approved) page.sent = approved.call ? sponsor(SPONSOR_URL, approved.call) : Promise.resolve(approved.transactionHash);
    else page.connection = finishConnect(answer, localStorage);
  } catch (error) {
    page.error = (error as Error).message;
  }
  page.connection ??= loadConnection(localStorage);
  return page;
}

/** Call this directly from a click handler: nothing may be awaited before the popup opens. */
export async function connect(): Promise<Connection | null> {
  try {
    return await connectWithPopup(
      {
        keychainUrl: KEYCHAIN_URL,
        redirectUri,
        appName: 'My game',
        validUntil: Math.floor(Date.now() / 1000) + 24 * 3600,
        maxCalls: 200,
        calls: [{ to: GAME, entrypoint: 'move' }],
      },
      localStorage,
    );
  } catch (error) {
    // `closed`, `timeout`, `aborted`: the user did not answer. Anything else is the keychain's reason.
    if (error instanceof KeychainPopupError) return null;
    throw error;
  }
}

/** One transaction outside the session, approved in a popup, handed back signed and sent by your sponsor route. */
export async function upgrade(): Promise<string> {
  const approved = await executeWithPopup(
    { keychainUrl: KEYCHAIN_URL, redirectUri, appName: 'My game', calls: [{ contractAddress: GAME, entrypoint: 'upgrade', calldata: [] }], send: 'app' },
    localStorage,
  );
  return approved.call ? sponsor(SPONSOR_URL, approved.call) : approved.transactionHash;
}
