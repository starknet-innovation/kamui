// Kamui state for a Svelte 5 app, as a module of runes. Import `kamui` anywhere.
// Call `kamui.init()` once, in the root layout's onMount (it needs the browser).
import { RpcProvider, type Call } from 'starknet';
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
  type Connection,
} from '@starknetfoundation/kamui-sdk';

export const KEYCHAIN_URL = 'https://sepolia.kamui.page';
export const SPONSOR_URL = '/api/kamui/sponsor'; // your server route, see "Sponsorship"
export const RPC_URL = 'https://YOUR-SEPOLIA-RPC';
export const GAME = '0x2f8ce9fcc5f6e165ab5dcccf865c4c08e7d752d6b930938195683eef9f43dfc';
export const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';

export const provider = new RpcProvider({ nodeUrl: RPC_URL });
const here = () => `${location.origin}${location.pathname}`;

/** The one-off approval in `fragment`, or null when it answers something else. Throws if the user refused it. */
function readApproval(fragment: string) {
  if (pendingRequestKind(localStorage) !== 'execute') return null;
  try {
    return finishExecute(fragment, localStorage);
  } catch (error) {
    // Still pending: the user left that approval unanswered, and this answers a later request.
    if (pendingRequestKind(localStorage) === 'execute') return null;
    throw error;
  }
}

class Kamui {
  status = $state<'loading' | 'disconnected' | 'connected'>('loading');
  connection = $state<Connection | null>(null);
  error = $state<string | null>(null);
  lastExecuted = $state<string | null>(null);
  #initialised = false;

  /** Reads the keychain's answer, if the user just came back, then checks the session. */
  async init() {
    if (this.#initialised) return;
    this.#initialised = true;
    let fresh: Connection | null = null;
    let approved: ReturnType<typeof finishExecute> = null;
    try {
      approved = readApproval(location.hash);
      if (!approved) fresh = finishConnect(location.hash, localStorage);
    } catch (error) {
      this.error = (error as Error).message;
    }
    // Out of the address bar before sending: a reload must not read the answer again.
    if (location.hash.includes('kamui=')) history.replaceState(history.state, '', here() + location.search);
    // The keychain signed it and sent nothing: your sponsor route sends it, like a session call.
    if (approved?.call) {
      try {
        this.lastExecuted = await sponsor(SPONSOR_URL, approved.call);
      } catch (error) {
        this.error = `could not send the approved transaction: ${(error as Error).message}`;
      }
    } else if (approved) {
      this.lastExecuted = approved.transactionHash;
    }

    const current = fresh ?? loadConnection(localStorage);
    try {
      const alive = current !== null && (await isConnectionAlive(current, provider));
      if (current && !alive) forgetConnection(localStorage);
      this.connection = alive ? current : null;
    } catch (error) {
      // The node did not answer, which says nothing about the session: keep it for the next load.
      // A failed send is the more important message.
      this.error ??= `could not check the session: ${(error as Error).message}`;
    }
    this.status = this.connection ? 'connected' : 'disconnected';
  }

  connect() {
    location.assign(
      beginConnect(
        {
          keychainUrl: KEYCHAIN_URL,
          redirectUri: here(),
          appName: 'My game',
          validUntil: Math.floor(Date.now() / 1000) + 24 * 3600,
          maxCalls: 200,
          calls: [
            { to: GAME, entrypoint: 'ping' },
            { to: STRK, entrypoint: 'transfer' },
          ],
          limits: [{ token: STRK, maxPerCall: 10n ** 18n, maxPerWindow: 5n * 10n ** 18n, windowSeconds: 86_400 }],
        },
        localStorage,
      ),
    );
  }

  disconnect() {
    forgetConnection(localStorage);
    this.connection = null;
    this.status = 'disconnected';
  }

  /** Inside the session: signed here, paid for by your sponsor route. Returns the transaction hash. */
  async send(calls: Call[]): Promise<string> {
    if (!this.connection) throw new Error('not connected');
    const prepared = await sessionCall(this.connection, calls, provider);
    if (!prepared) throw new Error('this session has used all its calls: connect again');
    return sponsor(SPONSOR_URL, prepared.call);
  }

  /** Outside the session: the user approves these calls in the keychain. Leaves the page; init() sends them when the user is back. */
  execute(calls: Call[]) {
    location.assign(beginExecute({ keychainUrl: KEYCHAIN_URL, redirectUri: here(), appName: 'My game', calls, send: 'app' }, localStorage));
  }
}

export const kamui = new Kamui();
