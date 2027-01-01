// A sign-in that waits: the account's owners chose a waiting period for new devices (class
// version 2, sdk/src/login-delay.ts), so the login is recorded on the account and this device joins
// once the period is over. The key made for it stays in the vault meanwhile, next to the account
// it is for. login.ts stores the login when it is finished, and main.ts decides when this page shows.
import { KamuiReader, signNewOwner, waitingLogin, type KeyPair, type WaitingLogin } from '../../sdk/src';
import { config, provider } from './context';
import { t } from './i18n';
import { answer, pendingRequest } from './request';
import { inWords, localTime, reached } from './time';
import { button, el, guardLeaving, ring, show, stacked, status, title } from './ui';
import { loadPendingAccount, loadPendingDevice, savePendingAccount, type AccountRecord } from './vault';

export type WaitingSignIn = { device: KeyPair; account: AccountRecord; waiting: WaitingLogin };

/**
 * The sign-in from this device that waits, or null. When the chain cannot be read, what this device
 * last saw of it stands: the page must not say that nothing was added.
 */
export async function waitingSignIn(): Promise<WaitingSignIn | null> {
  const [device, account] = await Promise.all([loadPendingDevice(), loadPendingAccount()]);
  if (!device || !account) return null;
  let waiting: WaitingLogin | null;
  try {
    waiting = await waitingLogin(new KamuiReader(provider, account.account), device.publicKey);
  } catch {
    waiting = account.loginWait ?? null;
  }
  if (!waiting) return null;
  if (account.loginWait?.readyAt !== waiting.readyAt) await savePendingAccount({ ...account, loginWait: waiting });
  return { device, account, waiting };
}

/** Adds the device of a sign-in whose waiting period is over, through the backend. Answers with the transaction. */
export async function finishWaitingLogin(account: string, device: KeyPair): Promise<string> {
  status(t.finishingSignIn);
  const reader = new KamuiReader(provider, account);
  const signature = signNewOwner(account, await reader.ownersAnchor(), device.privateKey);
  const unguard = guardLeaving();
  try {
    const response = await fetch(`${config.apiUrl}/recovery/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account, newPubkey: device.publicKey, signature }),
    });
    const body = (await response.json().catch(() => ({}))) as { transaction_hash?: string; error?: string };
    // The code goes in brackets, where explain.ts finds it.
    if (!response.ok || !body.transaction_hash)
      throw new Error(`Kamui could not send the recovery (${body.error ?? response.status}).`);
    await provider.waitForTransaction(body.transaction_hash, { errorStates: ['REVERTED'] });
    if (!(await reader.isOwner(device.publicKey))) throw new Error(t.loginSentNotListed);
    return body.transaction_hash;
  } finally {
    unguard();
  }
}

/** The page of a sign-in that waits. `finish` adds this device and stores the login; `otherWays` is the sign-in page. */
export function showWaitingSignIn(
  { waiting }: WaitingSignIn,
  finish: () => Promise<void>,
  resume: () => Promise<void>,
  otherWays: () => void,
): void {
  const ready = reached(waiting.readyAt);
  const check = button(t.checkAgain, () => resume(), !ready);
  const request = pendingRequest()?.request;
  status('');
  show(
    ring('clock'),
    title(t.loginWaitingHeading),
    el('p', ready ? t.loginWaitingReady(localTime(waiting.endsAt)) : t.loginWaitingUntil(inWords(waiting.readyAt))),
    el('p', t.loginWaitingKeep, 'note'),
    stacked(
      ...(ready ? [button(t.finishSignIn, finish, true)] : []),
      check,
      button(t.signInAnotherWay, () => otherWays()),
      ...(request ? [button(t.cancel, () => answer(request, { ok: false, error: 'cancelled by the user' }))] : []),
    ),
  );
}
