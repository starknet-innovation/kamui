// The page: <button id="play">Play with Kamui</button> <p id="status"></p>
import { KamuiSponsorError, KamuiWalletError, describeSponsorError } from '@starknetfoundation/kamui-sdk';
import { preConfirmed } from '../browser/transaction-result';
import { GAME, kamui, provider } from './wallet';

const button = document.querySelector<HTMLButtonElement>('#play')!;
const status = document.querySelector<HTMLElement>('#status')!;
const show = (sentence: string) => {
  status.textContent = sentence;
};

/** What went wrong, as a sentence for the player. Never a code. */
function sentence(error: unknown): string {
  if (error instanceof KamuiSponsorError) {
    if (error.code === 'RATE_LIMITED') return 'That was a lot of moves at once. Wait a minute, then play on.';
    const { title, retry } = describeSponsorError(error.code);
    return retry === 'check-chain'
      ? 'We do not know yet if that move counted. Look at the board before you repeat it.'
      : title;
  }
  if (error instanceof KamuiWalletError && error.code === 'SESSION_EXPIRED') {
    return 'Your session is over. Reload the page to start a new one.';
  }
  return 'That move did not go through. Try again.';
}

async function play() {
  if (!kamui.connection) return void (await kamui.connect()); // leaves for the keychain
  try {
    show('Sending your move.');
    const { transaction_hash } = await kamui.execute({ contractAddress: GAME, entrypoint: 'ping', calldata: [] });
    await preConfirmed(provider, transaction_hash);
    show('Your move counted.');
  } catch (error) {
    // The session has used all its calls: ask for more, which leaves for the keychain.
    if (error instanceof KamuiWalletError && error.code === 'SESSION_EXHAUSTED') return void (await kamui.renew());
    show(sentence(error));
  }
}

// Reads the keychain's answer when the player comes back, or the session from the last visit.
const connection = await kamui.resume();
show(connection ? 'Ready.' : kamui.error ? 'You are not connected. Press Play to try again.' : 'Press Play to start.');
button.addEventListener('click', () => void play());
