// Frame mode: connect and approve in a frame over the page. Nothing is reloaded, no window opens.
import { KeychainFrameError, connectWithFrame, executeWithFrame, loadConnection, prepareFrame, type Connection } from '@starknetfoundation/kamui-sdk';

const KEYCHAIN_URL = 'https://sepolia.kamui.page';
const GAME = '0x2f8ce9fcc5f6e165ab5dcccf865c4c08e7d752d6b930938195683eef9f43dfc';
const redirectUri = `${location.origin}/`;

/** At page load: the stored connection, if any, and the keychain loading in its hidden frame. */
export function start(): Connection | null {
  prepareFrame(KEYCHAIN_URL);
  return loadConnection(localStorage);
}

/** From a click handler, or not: the frame needs no user action to open. */
export async function connect(signal?: AbortSignal): Promise<Connection | null> {
  try {
    return await connectWithFrame(
      {
        keychainUrl: KEYCHAIN_URL,
        redirectUri,
        appName: 'My game',
        validUntil: Math.floor(Date.now() / 1000) + 24 * 3600,
        maxCalls: 200,
        calls: [{ to: GAME, entrypoint: 'move' }],
      },
      localStorage,
      { signal },
    );
  } catch (error) {
    // `unavailable`, `timeout`, `aborted`: no answer. Anything else is the keychain's reason.
    if (error instanceof KeychainFrameError) return null;
    throw error;
  }
}

/** One transaction outside the session, approved in the frame. */
export async function upgrade(): Promise<string> {
  const { transactionHash } = await executeWithFrame({
    keychainUrl: KEYCHAIN_URL,
    redirectUri,
    appName: 'My game',
    calls: [{ contractAddress: GAME, entrypoint: 'upgrade', calldata: [] }],
  });
  return transactionHash;
}
