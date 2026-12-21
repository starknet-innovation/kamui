// KamuiWallet in popup and redirect mode: in popup mode `connect`, `renew` and `approveInKeychain`
// settle with the keychain's answer instead of leaving the page. The keychain is the fake of
// wallet-helpers.ts, answering through a fake popup.
import { describe, expect, test } from 'bun:test';
import { hash } from 'starknet';
import { KamuiWallet, KamuiWalletError, loadConnection, type PopupEnvironment, type SessionEnd } from '../src';
import { ACCOUNT, APP, FUTURE, TX, keychainAnswers, sessionRequest, world } from './wallet-helpers';

// The popup relay's message, as popup.ts spells it (not exported: apps never post it themselves).
const POPUP_RESULT = 'popup-result';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Holds the fake keychain's next answers back while `hold` is set, as a keychain still at work would. */
type Gate = { hold?: Promise<void> };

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
  test('popup mode: connect, renew and approveInKeychain settle through the popup', async () => {
    const popup = fakePopup();
    const w = world({ mode: 'popup', popup: { environment: popup.environment } });
    const wallet = new KamuiWallet(w.options);
    const accounts: string[][] = [];
    wallet.on('accountsChanged', (a) => accounts.push(a));

    const connection = await wallet.connect();
    expect(connection.account).toBe(ACCOUNT);
    expect(wallet.connection?.account).toBe(ACCOUNT);
    expect(popup.opened).toHaveLength(1);
    expect(new URL(popup.opened[0]!).pathname).toBe('/connect');
    expect(accounts).toEqual([[ACCOUNT]]);
    expect(w.store.getItem('kamui.connection')).not.toBeNull();

    const renewed = await wallet.renew();
    expect(renewed.session.publicKey).toBe(connection.session.publicKey);
    expect(new URL(popup.opened[1]!).pathname).toBe('/connect');

    const approved = await wallet.approveInKeychain([{ contractAddress: '0x1', entrypoint: 'upgrade', calldata: [] }]);
    expect(approved.transactionHash).toBe(TX);
    expect(wallet.lastApproved).toBe(TX);
    expect(new URL(popup.opened[2]!).pathname).toBe('/execute');
    expect(w.tab.navigatedTo).toEqual([]);
  });

  for (const action of ['connect', 'renew'] as const) {
    test(`popup mode: a late ${action} cannot restore or overwrite a disconnected session`, async () => {
      const gate: Gate = {};
      const popup = fakePopup(undefined, gate);
      const w = world({ mode: 'popup', popup: { environment: popup.environment } });
      const wallet = new KamuiWallet(w.options);
      if (action === 'renew') await wallet.connect();
      const accounts: string[][] = [];
      wallet.on('accountsChanged', (a) => accounts.push(a));

      let release = () => {};
      gate.hold = new Promise<void>((resolve) => (release = resolve));
      const pending = wallet[action]();
      await tick();
      wallet.disconnect();
      expect(loadConnection(w.store)).toBeNull();
      gate.hold = undefined;
      const fresh = await wallet.connect();
      release();
      await expect(pending).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
      expect(wallet.connection).toBe(fresh);
      expect(await wallet.resume()).toBe(fresh);
      expect(loadConnection(w.store)).toEqual(fresh);
      expect(wallet.error).toBeNull();
      expect(accounts).toEqual([[], [ACCOUNT]]);
    });

    test(`popup mode: overlapping ${action} requests share one popup`, async () => {
      const popup = fakePopup();
      const w = world({ mode: 'popup', popup: { environment: popup.environment } });
      const wallet = new KamuiWallet(w.options);
      if (action === 'renew') await wallet.connect();
      const before = popup.opened.length;
      const [a, b] = await Promise.all([wallet[action](), wallet[action]()]);
      expect(a).toBe(b);
      expect(popup.opened.length).toBe(before + 1);
    });
  }

  test('popup mode: a refusal rejects, keeps the wallet disconnected and is reported in `error`', async () => {
    const popup = fakePopup(() => ({ error: 'denied by the user' }));
    const wallet = new KamuiWallet(world({ mode: 'popup', popup: { environment: popup.environment } }).options);
    await expect(wallet.connect()).rejects.toThrow('keychain: denied by the user');
    expect(wallet.connection).toBeNull();
    expect(wallet.error).toBe('keychain: denied by the user');
  });

  for (const otherTab of [false, true]) {
    test(`popup mode: watcher sees ${otherTab ? 'another tab’s' : 'its own'} renewal before adoption`, async () => {
      let deadline = FUTURE;
      const w = world({ mode: 'popup', session: () => sessionRequest({ validUntil: deadline }), popup: { environment: fakePopup().environment } });
      const wallet = new KamuiWallet(w.options);
      const original = await wallet.connect();
      const accounts: string[][] = [];
      wallet.on('accountsChanged', (list) => accounts.push(list));
      let push!: (event: { keys: string[]; data: string[] }) => void;
      const stop = wallet.watch(undefined, {
        channel: { subscribeEvents: async () => ({ on(handler) { push = handler; }, async unsubscribe() {} }) },
      });
      await tick();
      deadline += 3600;
      const write = w.store.setItem.bind(w.store);
      w.store.setItem = (key, value) => {
        write(key, value);
        // Deliver the event after finishConnect writes but before adopt resumes.
        queueMicrotask(() => {
          if (otherTab) write(key, JSON.stringify({ ...original, session: { ...original.session, validUntil: deadline, maxCalls: 123 } }));
          w.node.state.validUntil = deadline;
          push({ keys: [hash.getSelectorFromName('SessionKeySet'), original.session.publicKey], data: [String(deadline)] });
        });
      };
      try {
        const renewal = wallet.renew();
        if (otherTab) {
          await expect(renewal).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
          expect(wallet.connection?.session.maxCalls).toBe(123);
          expect(accounts).toEqual([]);
        } else {
          const renewed = await renewal;
          expect(wallet.connection).toBe(renewed);
          expect(accounts).toEqual([[ACCOUNT]]);
        }
        expect(wallet.connection).toEqual(loadConnection(w.store));
        expect(wallet.connection?.session.validUntil).toBe(deadline);
      } finally { stop(); }
    });
  }

  test('popup mode: a watch carries on with the renewed session and still reports its end', async () => {
    const later = FUTURE + 3600;
    let asked = 0;
    // The first request asks for FUTURE, the renewal for a later deadline.
    const session = () => sessionRequest({ validUntil: asked++ === 0 ? FUTURE : later });
    const w = world({ mode: 'popup', session, popup: { environment: fakePopup().environment } });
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

  for (const outcome of ['approved', 'refused'] as const) {
    test(`popup mode: a renewal seen on chain before the keychain answers is waited for (${outcome})`, async () => {
      const later = FUTURE + 3600;
      let asked = 0;
      const session = () => sessionRequest({ validUntil: asked++ === 0 ? FUTURE : later });
      let answer: 'approve' | { error: string } = 'approve';
      const gate: Gate = {};
      const w = world({ mode: 'popup', session, popup: { environment: fakePopup(() => answer, gate).environment } });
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

  for (const outcome of ['approved', 'refused'] as const) {
    test(`popup mode: the old deadline passing while a renewal waits for the user is not an end until it is refused (${outcome})`, async () => {
      const later = FUTURE + 3600;
      let asked = 0;
      const session = () => sessionRequest({ validUntil: asked++ === 0 ? FUTURE : later });
      let answer: 'approve' | { error: string } = 'approve';
      const gate: Gate = {};
      const w = world({ mode: 'popup', session, popup: { environment: fakePopup(() => answer, gate).environment } });
      const wallet = new KamuiWallet(w.options);
      const connection = await wallet.connect();
      const accounts: string[][] = [];
      wallet.on('accountsChanged', (list: string[]) => accounts.push(list));
      // The watch's clock, and its expiry timer, which the test fires.
      let clock = Math.floor(Date.now() / 1000);
      const expiries: (() => void)[] = [];
      const timers = {
        setTimeout: (run: () => void, ms: number) => (ms > 1000 ? expiries.push(run) : setTimeout(run, ms)),
        clearTimeout: (timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>),
      };
      const ends: SessionEnd[] = [];
      const stop = wallet.watch((end) => ends.push(end), { pollIntervalMs: 5, now: () => clock, timers });
      await Bun.sleep(20);

      // The user is still approving (a passkey prompt) when the old session's deadline passes.
      let release = () => {};
      gate.hold = new Promise<void>((resolve) => (release = resolve));
      const renewing = wallet.renew();
      clock = FUTURE + 1;
      for (const expire of expiries.splice(0)) expire();
      await Bun.sleep(20);
      expect(ends).toEqual([]);
      expect(accounts).toEqual([]);
      expect(wallet.connection).toBe(connection);

      if (outcome === 'refused') {
        answer = { error: 'denied by the user' };
        release();
        await expect(renewing).rejects.toThrow('denied by the user');
        await Bun.sleep(10);
        expect(ends.map((end) => end.reason)).toEqual(['expired']);
        expect(accounts).toEqual([[]]);
        expect(wallet.connection).toBeNull();
        return stop();
      }

      w.node.state.validUntil = later;
      release();
      const renewed = await renewing;
      expect(renewed.session.validUntil).toBe(later);
      await Bun.sleep(20);
      expect(ends).toEqual([]);
      expect(accounts).toEqual([[ACCOUNT]]);
      expect(wallet.connection).toBe(renewed);

      // The watch moved onto the renewed session: its own deadline still ends it.
      clock = later + 1;
      for (const expire of expiries.splice(0)) expire();
      await Bun.sleep(10);
      expect(ends.map((end) => end.reason)).toEqual(['expired']);
      expect(wallet.connection).toBeNull();
      stop();
    });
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

  test('rejects unsupported modes in the constructor instead of falling back to redirect', () => {
    for (const mode of ['frame', 'iframe', ''] as unknown as ('redirect' | 'popup')[]) {
      let caught: unknown;
      try {
        new KamuiWallet({ ...world().options, mode });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(KamuiWalletError);
      expect((caught as KamuiWalletError).code).toBe('UNSUPPORTED');
    }
  });
});
