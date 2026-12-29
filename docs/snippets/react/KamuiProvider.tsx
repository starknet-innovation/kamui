import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { Call } from 'starknet';
import {
  beginConnect,
  beginExecute,
  finishConnect,
  finishExecute,
  forgetConnection,
  isConnectionAlive,
  loadConnection,
  pendingRequestKind,
  sessionCall,
  sponsor,
  watchSession,
  type Connection,
} from '@starknetfoundation/kamui-sdk';
import { KEYCHAIN_URL, SPONSOR_URL, provider, sessionRequest } from './kamui';

type Status = 'loading' | 'disconnected' | 'connected';

type KamuiState = {
  status: Status;
  connection: Connection | null;
  /** The last keychain answer that was not a success, e.g. "denied by the user" or "cancelled by the user". */
  error: string | null;
  /** Hash of a one-off transaction the user just approved in the keychain. */
  lastExecuted: string | null;
  connect(): void;
  disconnect(): void;
  /** Sends calls inside the session, signed here and paid for by your sponsor route. */
  send(calls: Call[]): Promise<string>;
  /** Sends the user to the keychain to approve calls outside the session. Leaves the page. */
  execute(calls: Call[]): void;
};

const KamuiContext = createContext<KamuiState | null>(null);

// localStorage keeps the session across tabs and reloads. sessionStorage forgets it with the tab.
const store = () => window.localStorage;
const here = () => `${window.location.origin}${window.location.pathname}`;

/** The one-off approval in `fragment`, or null when it answers something else. Throws if the user refused it. */
function readApproval(fragment: string) {
  if (pendingRequestKind(store()) !== 'execute') return null;
  try {
    return finishExecute(fragment, store());
  } catch (error) {
    // Still pending: the user left that approval unanswered, and this answers a later request.
    if (pendingRequestKind(store()) === 'execute') return null;
    throw error;
  }
}

/**
 * Reads the keychain's answer from the URL fragment, once per page load, and removes it from the
 * address bar. Kept outside React so StrictMode's double effects cannot read it twice, nor send an
 * approved transaction twice.
 */
let answer: { connection: Connection | null; executed: Promise<string | null>; error: string | null } | undefined;
function readAnswer() {
  if (answer) return answer;
  answer = { connection: null, executed: Promise.resolve(null), error: null };
  const fragment = window.location.hash;
  try {
    const approved = readApproval(fragment);
    // The keychain signed it and sent nothing: your sponsor route sends it, like a session call.
    if (approved) answer.executed = approved.call ? sponsor(SPONSOR_URL, approved.call) : Promise.resolve(approved.transactionHash);
    else answer.connection = finishConnect(fragment, store());
  } catch (error) {
    answer.error = (error as Error).message;
  }
  if (fragment.includes('kamui=')) window.history.replaceState(null, '', here() + window.location.search);
  return answer;
}

export function KamuiProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>('loading');
  const [connection, setConnection] = useState<Connection | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastExecuted, setLastExecuted] = useState<string | null>(null);

  useEffect(() => {
    const { connection: fresh, executed, error } = readAnswer();
    setError(error);
    executed.then(setLastExecuted, (failed: Error) => setError(`could not send the approved transaction: ${failed.message}`));
    const current = fresh ?? loadConnection(store());
    if (!current) return setStatus('disconnected');
    // A session ends when it expires, when it is revoked, and when the user adds or removes a device.
    isConnectionAlive(current, provider).then(
      (alive) => {
        if (!alive) forgetConnection(store());
        setConnection(alive ? current : null);
        setStatus(alive ? 'connected' : 'disconnected');
      },
      (failed: Error) => {
        // The node did not answer, which says nothing about the session: keep it for the next load.
        // A failed send is the more important message.
        setError((earlier) => earlier ?? `could not check the session: ${failed.message}`);
        setStatus('disconnected');
      },
    );
  }, []);

  // Told once when the session ends later on, without asking the account before every call.
  useEffect(() => {
    if (!connection) return;
    return watchSession(connection, provider, (end) => {
      // Replaced: renewed elsewhere, perhaps in another tab that still needs what is in the store.
      if (end.reason !== 'replaced') forgetConnection(store());
      setConnection(null);
      setStatus('disconnected');
    });
  }, [connection]);

  const connect = useCallback(() => {
    window.location.assign(beginConnect({ ...sessionRequest(), keychainUrl: KEYCHAIN_URL, redirectUri: here() }, store()));
  }, []);

  const disconnect = useCallback(() => {
    forgetConnection(store());
    setConnection(null);
    setStatus('disconnected');
  }, []);

  const send = useCallback(
    async (calls: Call[]) => {
      if (!connection) throw new Error('not connected');
      const prepared = await sessionCall(connection, calls, provider);
      if (!prepared) throw new Error('this session has used all its calls: connect again');
      return sponsor(SPONSOR_URL, prepared.call);
    },
    [connection],
  );

  const execute = useCallback((calls: Call[]) => {
    // send: 'app': the keychain hands the signed transaction back, and readAnswer sends it.
    window.location.assign(beginExecute({ keychainUrl: KEYCHAIN_URL, redirectUri: here(), appName: 'My game', calls, send: 'app' }, store()));
  }, []);

  return (
    <KamuiContext.Provider value={{ status, connection, error, lastExecuted, connect, disconnect, send, execute }}>
      {children}
    </KamuiContext.Provider>
  );
}

export function useKamui(): KamuiState {
  const value = useContext(KamuiContext);
  if (!value) throw new Error('useKamui must be used inside <KamuiProvider>');
  return value;
}
