// KamuiWallet in popup and frame mode: `connect`, `renew` and `approveInKeychain` settle with the
// keychain's answer instead of leaving the page. The keychain is the fake of wallet-helpers.ts,
// answering through a fake popup or a fake frame.
import { describe, expect, test } from 'bun:test';
import { hash } from 'starknet';
import { FRAME_READY, FRAME_REQUEST, FRAME_RESULT, KamuiWallet, type FrameEnvironment, type PopupEnvironment, type SessionEnd } from '../src';

// The popup relay's message, as popup.ts spells it (not exported: apps never post it themselves).
const POPUP_RESULT = 'popup-result';
import { ACCOUNT, APP, FUTURE, KEYCHAIN, TX, keychainAnswers, sessionRequest, world } from './wallet-helpers';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Holds the fake keychain's next answers back while `hold` is set, as a keychain still at work would. */
type Gate = { hold?: Promise<void> };

/** A page whose keychain frame answers every request as `keychainAnswers` would, after `decide`. */
function fakeFrame(decide: (kind: string) => 'approve' | { error: string } = () => 'approve', gate: Gate = {}) {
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
          void (gate.hold ?? Promise.resolve()).then(() => {
            const fragment = keychainAnswers(`${KEYCHAIN}${path}${data.fragment}`, decide(data.kind));
            for (const listener of listeners) listener({ origin: KEYCHAIN, source: frameWindow, data: { kamui: FRAME_RESULT, fragment } });
          });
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
function fakePopup(decide: (path: string) => 'approve' | { error: string } = () => 'approve', gate: Gate = {}) {
  const channels = new Set<(data: unknown) => void>();
  const opened: string[] = [];
  const environment: PopupEnvironment = {
    origin: APP,
    open(url) {
      opened.push(url);
      const path = new URL(url).pathname;
      void (gate.hold ?? Promise.resolve()).then(() => {
        const fragment = keychainAnswers(url, decide(path));
        for (const listener of channels) listener({ kamui: POPUP_RESULT, fragment });
      });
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

  for (const mode of ['frame', 'popup'] as const) {
    test(`${mode} mode: a watch carries on with the renewed session and still reports its end`, async () => {
      const later = FUTURE + 3600;
      let asked = 0;
      // The first request asks for FUTURE, the renewal for a later deadline.
      const session = () => sessionRequest({ validUntil: asked++ === 0 ? FUTURE : later });
      const env = mode === 'frame' ? { frame: { environment: fakeFrame().environment } } : { popup: { environment: fakePopup().environment } };
      const w = world({ mode, session, ...env });
      const wallet = new KamuiWallet(w.options);
      const connection = await wallet.connect();
      const ends: SessionEnd[] = [];
      const stop = wallet.watch((end) => ends.push(end), { pollIntervalMs: 5 });
      await Bun.sleep(20);

      // The keychain answers once the renewal is on chain: the same key registered again with
      // the later deadline. To the watch on the old connection that reads as `replaced`.
      const renewing = wallet.renew();
      w.node.state.validUntil = later;
      w.node.state.events.push({
        keys: [hash.getSelectorFromName('SessionKeySet'), connection.session.publicKey],
        data: [`0x${later.toString(16)}`, '0x3', '0x0', '0x1', '0x1', '0x2'],
        block_number: 101,
      });
      w.node.state.block = 101;
      const renewed = await renewing;
      expect(renewed.session.validUntil).toBe(later);
      await Bun.sleep(30);
      expect(ends).toEqual([]);
      expect(wallet.connection).toBe(renewed);

      // Revoking the renewed session still disconnects the wallet.
      w.node.state.events.push({ keys: [hash.getSelectorFromName('SessionKeyRevoked'), connection.session.publicKey], data: [], block_number: 102 });
      w.node.state.block = 102;
      await Bun.sleep(30);
      expect(ends.map((end) => end.reason)).toEqual(['revoked']);
      expect(wallet.connection).toBeNull();
      stop();
    });
  }

  for (const mode of ['frame', 'popup'] as const) {
    for (const outcome of ['approved', 'refused'] as const) {
      test(`${mode} mode: a renewal seen on chain before the keychain answers is waited for (${outcome})`, async () => {
        const later = FUTURE + 3600;
        let asked = 0;
        const session = () => sessionRequest({ validUntil: asked++ === 0 ? FUTURE : later });
        let answer: 'approve' | { error: string } = 'approve';
        const gate: Gate = {};
        const env = mode === 'frame'
          ? { frame: { environment: fakeFrame(() => answer, gate).environment } }
          : { popup: { environment: fakePopup(() => answer, gate).environment } };
        const w = world({ mode, session, ...env });
        const wallet = new KamuiWallet(w.options);
        const connection = await wallet.connect();
        const accounts: string[][] = [];
        wallet.on('accountsChanged', (list: string[]) => accounts.push(list));
        const ends: SessionEnd[] = [];
        const stop = wallet.watch((end) => ends.push(end), { pollIntervalMs: 5 });
        await Bun.sleep(20);

        // The keychain lands the renewal on chain, then is still busy (recording the session)
        // while the watch reads the account's events.
        let release = () => {};
        gate.hold = new Promise<void>((resolve) => (release = resolve));
        const renewing = wallet.renew();
        w.node.state.validUntil = later;
        w.node.state.events.push({
          keys: [hash.getSelectorFromName('SessionKeySet'), connection.session.publicKey],
          data: [`0x${later.toString(16)}`, '0x3', '0x0', '0x1', '0x1', '0x2'],
          block_number: 101,
        });
        w.node.state.block = 101;
        await Bun.sleep(30);
        expect(ends).toEqual([]);
        expect(accounts).toEqual([]);
        expect(wallet.connection).toBe(connection);

        if (outcome === 'refused') {
          // The renewal is on chain but this app never gets it: its connection is replaced.
          answer = { error: 'closed by the user' };
          release();
          await expect(renewing).rejects.toThrow('closed by the user');
          await Bun.sleep(10);
          expect(ends.map((end) => end.reason)).toEqual(['replaced']);
          expect(accounts).toEqual([[]]);
          expect(wallet.connection).toBeNull();
          return stop();
        }

        release();
        const renewed = await renewing;
        expect(renewed.session.validUntil).toBe(later);
        await Bun.sleep(30);
        expect(ends).toEqual([]);
        expect(accounts).toEqual([[ACCOUNT]]);
        expect(wallet.connection).toBe(renewed);

        // The watch moved onto the renewed session: revoking it still disconnects the wallet.
        w.node.state.events.push({ keys: [hash.getSelectorFromName('SessionKeyRevoked'), connection.session.publicKey], data: [], block_number: 102 });
        w.node.state.block = 102;
        await Bun.sleep(30);
        expect(ends.map((end) => end.reason)).toEqual(['revoked']);
        expect(wallet.connection).toBeNull();
        stop();
      });
    }
  }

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
