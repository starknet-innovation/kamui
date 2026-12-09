// KamuiWallet in popup and frame mode: `connect`, `renew` and `approveInKeychain` settle with the
// keychain's answer instead of leaving the page. The keychain is the fake of wallet-helpers.ts,
// answering through a fake popup or a fake frame.
import { describe, expect, test } from 'bun:test';
import { FRAME_READY, FRAME_REQUEST, FRAME_RESULT, KamuiWallet, type FrameEnvironment, type PopupEnvironment } from '../src';

// The popup relay's message, as popup.ts spells it (not exported: apps never post it themselves).
const POPUP_RESULT = 'popup-result';
import { ACCOUNT, APP, KEYCHAIN, TX, keychainAnswers, world } from './wallet-helpers';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A page whose keychain frame answers every request as `keychainAnswers` would, after `decide`. */
function fakeFrame(decide: (kind: string) => 'approve' | { error: string } = () => 'approve') {
  const listeners = new Set<(event: { origin: string; source: unknown; data: unknown }) => void>();
  const frameWindow = {};
  const requests: string[] = [];
  const environment: FrameEnvironment = {
    origin: APP,
    mount() {
      queueMicrotask(() => { for (const listener of listeners) listener({ origin: KEYCHAIN, source: frameWindow, data: { kamui: FRAME_READY } }); });
      return {
        post(data: any) {
          if (data.kamui !== FRAME_REQUEST) return;
          requests.push(data.kind);
          const path = data.kind === 'execute' ? '/execute' : '/connect';
          const fragment = keychainAnswers(`${KEYCHAIN}${path}${data.fragment}`, decide(data.kind));
          queueMicrotask(() => { for (const listener of listeners) listener({ origin: KEYCHAIN, source: frameWindow, data: { kamui: FRAME_RESULT, fragment } }); });
        },
        show() {},
        hide() {},
        owns: (source) => source === frameWindow,
      };
    },
    onWindowMessage(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  return { environment, requests };
}

/** A browser whose popup answers every request through the broadcast channel. */
function fakePopup(decide: (path: string) => 'approve' | { error: string } = () => 'approve') {
  const channels = new Set<(data: unknown) => void>();
  const opened: string[] = [];
  const environment: PopupEnvironment = {
    origin: APP,
    open(url) {
      opened.push(url);
      const path = new URL(url).pathname;
      const fragment = keychainAnswers(url, decide(path));
      queueMicrotask(() => { for (const listener of channels) listener({ kamui: POPUP_RESULT, fragment }); });
      return { closed: false, close() {} };
    },
    onBroadcast(_name, listener) {
      channels.add(listener);
      return () => void channels.delete(listener);
    },
    onWindowMessage: () => () => {},
    navigate() { throw new Error('should not navigate'); },
  };
  return { environment, opened };
}

describe('KamuiWallet modes', () => {
  test('frame mode: connect, renew and approveInKeychain settle without leaving the page', async () => {
    const frame = fakeFrame();
    const w = world({ mode: 'frame', frame: { environment: frame.environment } });
    const wallet = new KamuiWallet(w.options);
    const accounts: string[][] = [];
    wallet.on('accountsChanged', (a) => accounts.push(a));

    const connection = await wallet.connect();
    expect(connection.account).toBe(ACCOUNT);
    expect(wallet.connection?.account).toBe(ACCOUNT);
    expect(frame.requests).toEqual(['connect']);
    expect(w.tab.navigatedTo).toEqual([]);
    expect(accounts).toEqual([[ACCOUNT]]);
    expect(w.store.getItem('kamui.connection')).not.toBeNull();

    const renewed = await wallet.renew();
    expect(renewed.session.publicKey).toBe(connection.session.publicKey);
    expect(frame.requests).toEqual(['connect', 'connect']);
    expect(w.tab.navigatedTo).toEqual([]);

    const approved = await wallet.approveInKeychain([{ contractAddress: '0x1', entrypoint: 'upgrade', calldata: [] }], 'Example Game');
    expect(approved).toEqual({ transactionHash: TX });
    expect(wallet.lastApproved).toBe(TX);
    expect(frame.requests).toEqual(['connect', 'connect', 'execute']);
    expect(w.tab.navigatedTo).toEqual([]);
  });

  test('frame mode: a refusal rejects, keeps the wallet disconnected and is reported in `error`', async () => {
    const frame = fakeFrame(() => ({ error: 'denied by the user' }));
    const wallet = new KamuiWallet(world({ mode: 'frame', frame: { environment: frame.environment } }).options);
    await expect(wallet.connect()).rejects.toThrow('keychain: denied by the user');
    expect(wallet.connection).toBeNull();
    expect(wallet.error).toBe('keychain: denied by the user');
  });

  test('popup mode: connect, renew and approveInKeychain settle through the popup', async () => {
    const popup = fakePopup();
    const w = world({ mode: 'popup', popup: { environment: popup.environment } });
    const wallet = new KamuiWallet(w.options);
    const connection = await wallet.connect();
    expect(connection.account).toBe(ACCOUNT);
    expect(popup.opened).toHaveLength(1);
    expect(new URL(popup.opened[0]!).pathname).toBe('/connect');
    const renewed = await wallet.renew();
    expect(renewed.session.publicKey).toBe(connection.session.publicKey);
    expect(new URL(popup.opened[1]!).pathname).toBe('/connect');
    const approved = await wallet.approveInKeychain([{ contractAddress: '0x1', entrypoint: 'upgrade', calldata: [] }]);
    expect(approved.transactionHash).toBe(TX);
    expect(wallet.lastApproved).toBe(TX);
    expect(new URL(popup.opened[2]!).pathname).toBe('/execute');
    expect(w.tab.navigatedTo).toEqual([]);
  });

  test('redirect mode is unchanged: connect navigates and never settles', async () => {
    const w = world();
    const wallet = new KamuiWallet(w.options);
    let settled = false;
    void wallet.connect().then(() => (settled = true));
    await tick();
    await tick();
    expect(w.tab.navigatedTo).toHaveLength(1);
    expect(new URL(w.tab.navigatedTo[0]!).pathname).toBe('/connect');
    expect(settled).toBe(false);
  });
});
