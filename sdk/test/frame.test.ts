// Frame mode: one hidden frame per keychain, requests posted only once the keychain says it is
// ready, answers taken only from the keychain's window and origin and only for the request they
// name, one request at a time, and the ways a request ends without an answer.
import { describe, expect, test } from 'bun:test';
import {
  FRAME_CANCEL,
  FRAME_CANCELLED,
  FRAME_COMMITTED,
  FRAME_READY,
  FRAME_REQUEST,
  FRAME_RESULT,
  KeychainFrameError,
  connectWithFrame,
  executeWithFrame,
  frameUrl,
  fragmentId,
  loadConnection,
  parseConnectRequest,
  parseExecuteRequest,
  prepareFrame,
  signMessageWithFrame,
  parseSignMessageRequest,
  toFragment,
  type ConnectOptions,
  type FrameEnvironment,
  type KeyValueStore,
} from '../src';

const APP = 'https://game.example';
const KEYCHAIN = 'https://keychain.example';
const ACCOUNT = '0x3ec3b3ead6762ecf0172e0d5e3f9df472e66608e3f483f300a784dc9652d193';
const GAME = '0x2f8ce9fcc5f6e165ab5dcccf865c4c08e7d752d6b930938195683eef9f43dfc';
const SEPOLIA = '0x534e5f5345504f4c4941';
const FUTURE = Math.floor(Date.now() / 1000) + 3600;

const options: ConnectOptions = {
  keychainUrl: KEYCHAIN,
  redirectUri: `${APP}/play`,
  appName: 'Example Game',
  validUntil: FUTURE,
  maxCalls: 20,
  calls: [{ to: GAME, entrypoint: 'move' }],
};

function memoryStore(): KeyValueStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A browser as frame mode sees it: the frames it mounted, what was posted into them, and the window's messages. */
function fakeBrowser() {
  const listeners = new Set<(event: { origin: string; source: unknown; data: unknown }) => void>();
  const frameWindow = { name: 'the keychain frame' };
  const posted: { data: any; targetOrigin: string }[] = [];
  const mounted: string[] = [];
  /**
   * What the keychain replies to a cancel: `cancelled` (it put the request away), `committed`
   * (the user approved and it is sending the transaction), or nothing.
   */
  const state = { visible: false, shows: 0, hides: 0, cancelReply: 'cancelled' as 'cancelled' | 'committed' | 'none' };
  const environment: FrameEnvironment = {
    origin: APP,
    mount(url) {
      mounted.push(url);
      return {
        post(data: any, targetOrigin) {
          posted.push({ data, targetOrigin });
          if (data.kamui !== FRAME_CANCEL || state.cancelReply === 'none') return;
          const kamui = state.cancelReply === 'cancelled' ? FRAME_CANCELLED : FRAME_COMMITTED;
          queueMicrotask(() => deliver({ kamui, id: data.id }));
        },
        show() {
          state.visible = true;
          state.shows += 1;
        },
        hide() {
          state.visible = false;
          state.hides += 1;
        },
        owns: (source) => source === frameWindow,
      };
    },
    onWindowMessage(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  /** A message event on the app's window; by default from the keychain's frame. */
  const deliver = (data: unknown, { origin = KEYCHAIN, source = frameWindow as unknown } = {}) => {
    for (const listener of [...listeners]) listener({ origin, source, data });
  };
  const ready = () => deliver({ kamui: FRAME_READY });
  const requests = () => posted.filter((p) => p.data.kamui === FRAME_REQUEST);
  const cancels = () => posted.filter((p) => p.data.kamui === FRAME_CANCEL);
  return { environment, posted, mounted, state, deliver, ready, requests, cancels, listeners };
}

/** The answer the keychain would post for a connect request. */
function connectAnswer(fragment: string, over: Record<string, unknown> = {}) {
  const request = parseConnectRequest(fragment, APP)!;
  return toFragment({ v: 1, id: request.id, ok: true, account: ACCOUNT, chainId: SEPOLIA, classHash: '0x1234', ...over } as any);
}

describe('frame mode', () => {
  test('the frame address names the app', () => {
    expect(frameUrl(`${KEYCHAIN}/`, APP)).toBe(`${KEYCHAIN}/frame?app=${encodeURIComponent(APP)}`);
    expect(frameUrl(KEYCHAIN, 'http://localhost:5199')).toBe(`${KEYCHAIN}/frame?app=http%3A%2F%2Flocalhost%3A5199`);
  });

  test('a request is posted once the keychain is ready, the frame is shown, and the answer for that id resolves it', async () => {
    const browser = fakeBrowser();
    const store = memoryStore();
    const result = connectWithFrame(options, store, { environment: browser.environment });
    await tick();
    expect(browser.mounted).toEqual([frameUrl(KEYCHAIN, APP)]);
    expect(browser.requests()).toHaveLength(0);
    expect(browser.state.visible).toBe(false);

    browser.ready();
    await tick();
    expect(browser.state.visible).toBe(true);
    const [request] = browser.requests();
    expect(request!.targetOrigin).toBe(KEYCHAIN);
    expect(request!.data.kind).toBe('connect');
    const parsed = parseConnectRequest(request!.data.fragment, APP)!;
    expect(parsed.redirectUri).toBe(`${APP}/play`);
    expect(parsed.session.calls).toEqual([{ to: GAME, entrypoint: 'move' }]);
    // The pending request never touched the app's store.
    expect(store.data.size).toBe(0);

    browser.deliver({ kamui: FRAME_RESULT, fragment: connectAnswer(request!.data.fragment) });
    const connection = await result;
    expect(connection.account).toBe(ACCOUNT);
    expect(loadConnection(store)!.account).toBe(ACCOUNT);
    expect(browser.state.visible).toBe(false);
    expect(browser.cancels()).toHaveLength(0);
  });

  test('an answer from another origin, another window or for another request is ignored', async () => {
    const browser = fakeBrowser();
    const result = connectWithFrame(options, memoryStore(), { environment: browser.environment });
    browser.ready();
    await tick();
    const fragment = browser.requests()[0]!.data.fragment;
    const answer = connectAnswer(fragment);
    let settled = false;
    void result.then(() => (settled = true), () => (settled = true));

    browser.deliver({ kamui: FRAME_RESULT, fragment: answer }, { origin: APP });
    browser.deliver({ kamui: FRAME_RESULT, fragment: answer }, { source: { name: 'another window' } });
    browser.deliver({ kamui: FRAME_RESULT, fragment: connectAnswer(fragment, { id: '0xbad' }) });
    browser.deliver({ kamui: FRAME_RESULT, fragment: 42 });
    browser.deliver('frame-result');
    await tick();
    expect(settled).toBe(false);
    expect(browser.state.visible).toBe(true);

    browser.deliver({ kamui: FRAME_RESULT, fragment: answer });
    expect((await result).account).toBe(ACCOUNT);
  });

  test('a refusal rejects with the keychain\'s reason and the frame is hidden', async () => {
    const browser = fakeBrowser();
    const result = connectWithFrame(options, memoryStore(), { environment: browser.environment });
    browser.ready();
    await tick();
    const id = fragmentId(browser.requests()[0]!.data.fragment)!;
    browser.deliver({ kamui: FRAME_RESULT, fragment: toFragment({ v: 1, id, ok: false, error: 'denied by the user' }) });
    await expect(result).rejects.toThrow('keychain: denied by the user');
    expect(browser.state.visible).toBe(false);
    expect(browser.cancels()).toHaveLength(0);
  });

  test('one frame per keychain, prepared ahead, and requests go through it one at a time', async () => {
    const browser = fakeBrowser();
    prepareFrame(KEYCHAIN, { environment: browser.environment });
    prepareFrame(`${KEYCHAIN}/`, { environment: browser.environment });
    expect(browser.mounted).toHaveLength(1);
    browser.ready();

    const first = connectWithFrame(options, memoryStore(), { environment: browser.environment });
    const second = executeWithFrame({ keychainUrl: KEYCHAIN, redirectUri: `${APP}/play`, calls: [{ contractAddress: GAME, entrypoint: 'move', calldata: ['0x1'] }] }, { environment: browser.environment });
    await tick();
    expect(browser.mounted).toHaveLength(1);
    expect(browser.requests()).toHaveLength(1);
    expect(browser.requests()[0]!.data.kind).toBe('connect');

    browser.deliver({ kamui: FRAME_RESULT, fragment: connectAnswer(browser.requests()[0]!.data.fragment) });
    await first;
    await tick();
    expect(browser.requests()).toHaveLength(2);
    const execute = browser.requests()[1]!.data;
    expect(execute.kind).toBe('execute');
    const request = parseExecuteRequest(execute.fragment, APP)!;
    expect(request.calls[0]!.entrypoint).toBe('move');
    expect(browser.state.visible).toBe(true);
    browser.deliver({ kamui: FRAME_RESULT, fragment: toFragment({ v: 1, id: request.id, ok: true, transactionHash: '0xabc' }) });
    expect(await second).toEqual({ transactionHash: '0xabc' });
    expect(browser.state.visible).toBe(false);
  });

  test('a failed request does not block the next one', async () => {
    const browser = fakeBrowser();
    const first = connectWithFrame(options, memoryStore(), { environment: browser.environment, timeoutMs: 5 });
    const second = connectWithFrame(options, memoryStore(), { environment: browser.environment });
    browser.ready();
    await expect(first).rejects.toBeInstanceOf(KeychainFrameError);
    await tick();
    expect(browser.requests()).toHaveLength(2);
    browser.deliver({ kamui: FRAME_RESULT, fragment: connectAnswer(browser.requests()[1]!.data.fragment) });
    expect((await second).account).toBe(ACCOUNT);
  });

  test('aborting hides the frame, withdraws the request and rejects with `aborted`', async () => {
    const browser = fakeBrowser();
    const controller = new AbortController();
    const result = connectWithFrame(options, memoryStore(), { environment: browser.environment, signal: controller.signal });
    browser.ready();
    await tick();
    const id = fragmentId(browser.requests()[0]!.data.fragment);
    controller.abort();
    const error = (await result.catch((e) => e)) as KeychainFrameError;
    expect(error).toBeInstanceOf(KeychainFrameError);
    expect(error.code).toBe('aborted');
    expect(browser.state.visible).toBe(false);
    expect(browser.cancels()).toEqual([{ data: { kamui: FRAME_CANCEL, id }, targetOrigin: KEYCHAIN }]);
    // A late answer changes nothing.
    browser.deliver({ kamui: FRAME_RESULT, fragment: connectAnswer(browser.requests()[0]!.data.fragment) });
    await tick();
    expect(browser.state.visible).toBe(false);
  });

  test('aborting a queued request rejects it at once, posts nothing for it and leaves the active one alone', async () => {
    const browser = fakeBrowser();
    const first = connectWithFrame(options, memoryStore(), { environment: browser.environment });
    const controller = new AbortController();
    const second = connectWithFrame(options, memoryStore(), { environment: browser.environment, signal: controller.signal });
    browser.ready();
    await tick();
    expect(browser.requests()).toHaveLength(1);
    controller.abort();
    const outcome = await Promise.race([second.then(() => 'resolved', (e: KeychainFrameError) => e.code), new Promise((r) => setTimeout(() => r('still pending'), 50))]);
    expect(outcome).toBe('aborted');
    // The active request is untouched: still shown, not cancelled, and answered as usual.
    expect(browser.state.visible).toBe(true);
    expect(browser.cancels()).toHaveLength(0);
    browser.deliver({ kamui: FRAME_RESULT, fragment: connectAnswer(browser.requests()[0]!.data.fragment) });
    expect((await first).account).toBe(ACCOUNT);
    await tick();
    // Nothing is ever posted for the aborted one.
    expect(browser.requests()).toHaveLength(1);
  });

  test('an abort before the frame is ready posts nothing into it', async () => {
    const browser = fakeBrowser();
    const controller = new AbortController();
    controller.abort();
    const result = connectWithFrame(options, memoryStore(), { environment: browser.environment, signal: controller.signal });
    await expect(result).rejects.toMatchObject({ code: 'aborted' });
    browser.ready();
    await tick();
    expect(browser.posted).toHaveLength(0);
  });

  test('no answer in time rejects with `timeout` and withdraws the request', async () => {
    const browser = fakeBrowser();
    const result = connectWithFrame(options, memoryStore(), { environment: browser.environment, timeoutMs: 10 });
    browser.ready();
    await expect(result).rejects.toMatchObject({ code: 'timeout' });
    expect(browser.cancels()).toHaveLength(1);
    expect(browser.state.visible).toBe(false);
  });

  test('a keychain that never confirms a cancel: the request still rejects, after `cancelReplyTimeoutMs`', async () => {
    const browser = fakeBrowser();
    browser.state.cancelReply = 'none';
    const controller = new AbortController();
    const result = connectWithFrame(options, memoryStore(), { environment: browser.environment, signal: controller.signal, cancelReplyTimeoutMs: 20 });
    browser.ready();
    await tick();
    controller.abort();
    expect(browser.state.visible).toBe(false);
    await expect(result).rejects.toMatchObject({ code: 'aborted' });
  });

  for (const how of ['aborted', 'timeout'] as const) {
    test(`a request ${how === 'aborted' ? 'aborted' : 'timed out'} after the user approved it waits for the keychain's answer and settles with it`, async () => {
      const browser = fakeBrowser();
      const controller = new AbortController();
      const store = memoryStore();
      const result = connectWithFrame(options, store, how === 'aborted' ? { environment: browser.environment, signal: controller.signal } : { environment: browser.environment, timeoutMs: 20 });
      browser.ready();
      await tick();
      const fragment = browser.requests()[0]!.data.fragment;
      const id = fragmentId(fragment);
      // The user approved: the keychain says so just before it sends the transaction.
      browser.deliver({ kamui: FRAME_COMMITTED, id });
      browser.state.cancelReply = 'committed';
      if (how === 'aborted') controller.abort();
      else await Bun.sleep(40);
      expect(browser.cancels()).toEqual([{ data: { kamui: FRAME_CANCEL, id }, targetOrigin: KEYCHAIN }]);
      expect(browser.state.visible).toBe(false);
      let settled = false;
      void result.then(() => (settled = true), () => (settled = true));
      await Bun.sleep(20);
      expect(settled).toBe(false);
      // The keychain finishes: the app gets the session the chain now holds, not `aborted`.
      browser.deliver({ kamui: FRAME_RESULT, fragment: connectAnswer(fragment) });
      expect((await result).account).toBe(ACCOUNT);
      expect(loadConnection(store)?.account).toBe(ACCOUNT);
    });
  }

  test('a cancel that reaches the keychain after the user approved is answered `committed`, and the answer follows', async () => {
    const browser = fakeBrowser();
    const controller = new AbortController();
    const result = executeWithFrame({ keychainUrl: KEYCHAIN, redirectUri: `${APP}/play`, calls: [{ contractAddress: GAME, entrypoint: 'move', calldata: ['0x1'] }] }, { environment: browser.environment, signal: controller.signal });
    browser.ready();
    await tick();
    const fragment = browser.requests()[0]!.data.fragment;
    const request = parseExecuteRequest(fragment, APP)!;
    // The app aborts before the keychain's note that the request is committed has reached it.
    browser.state.cancelReply = 'committed';
    controller.abort();
    await tick();
    await tick();
    browser.deliver({ kamui: FRAME_RESULT, fragment: toFragment({ v: 1, id: request.id, ok: true, transactionHash: '0xabc' } as any) });
    expect(await result).toEqual({ transactionHash: '0xabc' });
  });

  test('a committed request with no answer in time rejects with `outcome-unknown` and the transaction hash', async () => {
    const browser = fakeBrowser();
    const controller = new AbortController();
    const result = executeWithFrame(
      { keychainUrl: KEYCHAIN, redirectUri: `${APP}/play`, calls: [{ contractAddress: GAME, entrypoint: 'move', calldata: ['0x1'] }] },
      { environment: browser.environment, signal: controller.signal, outcomeTimeoutMs: 20 },
    );
    browser.ready();
    await tick();
    const id = fragmentId(browser.requests()[0]!.data.fragment);
    browser.deliver({ kamui: FRAME_COMMITTED, id });
    browser.deliver({ kamui: FRAME_COMMITTED, id, transactionHash: '0xfeed' });
    // A note for another request, or from another window, is not this request's.
    browser.deliver({ kamui: FRAME_COMMITTED, id: '0x99', transactionHash: '0xbad' });
    browser.deliver({ kamui: FRAME_COMMITTED, id, transactionHash: '0xbad' }, { source: { name: 'elsewhere' } });
    browser.state.cancelReply = 'committed';
    controller.abort();
    const error = (await result.catch((e) => e)) as KeychainFrameError;
    expect(error).toBeInstanceOf(KeychainFrameError);
    expect(error.code).toBe('outcome-unknown');
    expect(error.transactionHash).toBe('0xfeed');
    expect(error.message).toContain('0xfeed');
  });

  test('a committed request the keychain could not finish after the abort rejects with `outcome-unknown`, not with a refusal', async () => {
    const browser = fakeBrowser();
    const controller = new AbortController();
    const result = connectWithFrame(options, memoryStore(), { environment: browser.environment, signal: controller.signal });
    browser.ready();
    await tick();
    const fragment = browser.requests()[0]!.data.fragment;
    const id = fragmentId(fragment);
    browser.deliver({ kamui: FRAME_COMMITTED, id, transactionHash: '0xfeed' });
    browser.state.cancelReply = 'committed';
    controller.abort();
    await tick();
    browser.deliver({ kamui: FRAME_RESULT, fragment: toFragment({ v: 1, id, ok: false, error: 'the relayer did not answer' } as any) });
    await expect(result).rejects.toMatchObject({ code: 'outcome-unknown', transactionHash: '0xfeed' });
  });

  test('a frame that never says it is ready fails with `unavailable` and is mounted again next time', async () => {
    const browser = fakeBrowser();
    const result = connectWithFrame(options, memoryStore(), { environment: browser.environment, readyTimeoutMs: 10 });
    // A ready note from the wrong origin or window does not count.
    browser.deliver({ kamui: FRAME_READY }, { origin: APP });
    browser.deliver({ kamui: FRAME_READY }, { source: { name: 'elsewhere' } });
    await expect(result).rejects.toMatchObject({ code: 'unavailable' });
    expect(browser.state.visible).toBe(false);
    expect(browser.posted).toHaveLength(0);

    const again = connectWithFrame(options, memoryStore(), { environment: browser.environment });
    await tick();
    expect(browser.mounted).toHaveLength(2);
    browser.ready();
    await tick();
    browser.deliver({ kamui: FRAME_RESULT, fragment: connectAnswer(browser.requests()[0]!.data.fragment) });
    expect((await again).account).toBe(ACCOUNT);
  });

  test('a message is signed in the frame', async () => {
    const browser = fakeBrowser();
    const typedData = {
      types: {
        StarknetDomain: [{ name: 'name', type: 'shortstring' }, { name: 'version', type: 'shortstring' }, { name: 'chainId', type: 'shortstring' }, { name: 'revision', type: 'shortstring' }],
        Note: [{ name: 'text', type: 'string' }],
      },
      primaryType: 'Note',
      domain: { name: 'Example Game', version: '1', chainId: SEPOLIA, revision: '1' },
      message: { text: 'hello' },
    };
    const result = signMessageWithFrame({ keychainUrl: KEYCHAIN, redirectUri: `${APP}/play`, typedData }, { environment: browser.environment });
    browser.ready();
    await tick();
    const posted = browser.requests()[0]!.data;
    expect(posted.kind).toBe('signMessage');
    const request = parseSignMessageRequest(posted.fragment, APP)!;
    expect(request.typedData.message).toEqual({ text: 'hello' });
    browser.deliver({ kamui: FRAME_RESULT, fragment: toFragment({ v: 1, id: request.id, ok: true, account: ACCOUNT, chainId: SEPOLIA, signature: ['0x1', '0x2'] }) });
    expect(await result).toEqual({ account: ACCOUNT, chainId: SEPOLIA, signature: ['0x1', '0x2'] });
  });

  test('a redirect address on another origin than the page is refused before anything is posted', async () => {
    const browser = fakeBrowser();
    const result = connectWithFrame({ ...options, redirectUri: 'https://other.example/play' }, memoryStore(), { environment: browser.environment });
    browser.ready();
    await expect(result).rejects.toThrow("the redirect address must be on this page's origin");
    expect(browser.mounted).toHaveLength(0);
  });
});
