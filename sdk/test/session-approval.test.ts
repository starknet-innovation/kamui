// A session approval the app pays for (`send: 'app'` on a connect request): the keychain hands the
// signed approval back, the app sends it through its own sponsor route, and the session counts once
// the account has taken it.
import { describe, expect, test } from 'bun:test';
import {
  KamuiSponsorError,
  KamuiWallet,
  approvedSession,
  beginConnect,
  finishConnect,
  finishConnectApproval,
  loadConnection,
  loadSessionApproval,
  parseConnectRequest,
  parseOutsideExecution,
  sendSessionApproval,
  toFragment,
  type PopupEnvironment,
  type SessionApproval,
} from '../src';
import {
  ACCOUNT,
  APP,
  CLASS_HASH,
  FUTURE,
  GAME,
  HANDED_BACK_NONCE,
  KEYCHAIN,
  SEPOLIA,
  TOKEN,
  TX,
  fakeNode,
  keychainAnswers,
  memoryStore,
  sessionRequest,
  world,
} from './wallet-helpers';

const selling = {
  send: 'app' as const,
  calls: [
    { to: GAME, entrypoint: 'move' },
    { to: TOKEN, entrypoint: 'transfer' },
  ],
  limits: [{ token: TOKEN, maxPerCall: 5n, maxPerWindow: 9n, windowSeconds: 3600 }],
};
const ask = (store = memoryStore(), over = {}) => ({
  store,
  url: beginConnect(
    { ...sessionRequest({ send: 'app', ...over }), keychainUrl: KEYCHAIN, redirectUri: `${APP}/play` },
    store,
  ),
});
const approvalOf = (over = {}) => {
  const { store, url } = ask(memoryStore(), over);
  const approval = finishConnectApproval(keychainAnswers(url), store)!;
  if (!approval.call) throw new Error('expected an unsent approval');
  return { store, approval: approval as SessionApproval };
};
const sent = (approval: SessionApproval) => ({
  account: ACCOUNT,
  calls: parseOutsideExecution(approval.call.calldata as string[]).calls,
});

describe('the request and its answer', () => {
  test('send: app reaches the keychain, and only that value is accepted', () => {
    const { url } = ask();
    expect(parseConnectRequest(new URL(url).hash, `${APP}/play`)!.send).toBe('app');
    const request = parseConnectRequest(new URL(url).hash, `${APP}/play`)!;
    expect(() => parseConnectRequest(toFragment({ ...request, send: 'me' } as never), `${APP}/play`)).toThrow(
      'bad send',
    );
  });

  test('an unsent approval is kept apart from the connection', () => {
    const { store, approval } = approvalOf();
    expect(approval.call).toMatchObject({ contractAddress: ACCOUNT, entrypoint: 'execute_from_outside_v2' });
    expect(loadConnection(store)).toBeNull();
    expect(loadSessionApproval(store)).toEqual(approval);
    // Ten minutes on, the account no longer takes it.
    expect(loadSessionApproval(store, FUTURE)).toBeNull();
    expect(loadSessionApproval(store)).toBeNull();
  });

  test('an older keychain sends it itself: the connection is there at once', () => {
    const { store, url } = ask();
    const { id } = parseConnectRequest(new URL(url).hash, `${APP}/play`)!;
    const answered = finishConnectApproval(
      toFragment({ v: 1, id, ok: true, account: ACCOUNT, chainId: SEPOLIA, classHash: CLASS_HASH }),
      store,
    )!;
    expect(answered.call).toBeNull();
    expect(loadConnection(store)).toEqual(answered.connection);
  });

  test('finishConnect does not pass an unsent session off as a live one', () => {
    const { store, url } = ask();
    expect(() => finishConnect(keychainAnswers(url), store)).toThrow('finishConnectApproval');
    expect(loadConnection(store)).toBeNull();
  });

  test('calldata that is not the approval of this very session is refused', () => {
    const other = approvalOf().approval.call.calldata as string[];
    for (const calldata of [other, ['0x1'], 'nonsense', null]) {
      const { store, url } = ask();
      const { id } = parseConnectRequest(new URL(url).hash, `${APP}/play`)!;
      const answer = toFragment({
        v: 1,
        id,
        ok: true,
        account: ACCOUNT,
        chainId: SEPOLIA,
        classHash: CLASS_HASH,
        calldata,
      } as never);
      expect(() => finishConnectApproval(answer, store)).toThrow('malformed');
      expect(loadSessionApproval(store)).toBeNull();
    }
  });
});

describe('approvedSession', () => {
  test('reads the session and everything it may call', () => {
    const { approval } = approvalOf(selling);
    const session = approvedSession(sent(approval))!;
    expect(session).toMatchObject({
      publicKey: approval.connection.session.publicKey,
      validUntil: FUTURE,
      maxCalls: 3,
      maxFeePerTx: 0n,
    });
    expect(session.scope.map((entry) => BigInt(entry.contractAddress))).toEqual([BigInt(GAME), BigInt(TOKEN)]);
  });

  test('anything more, less or else is not a session approval', () => {
    const { account, calls } = sent(approvalOf(selling).approval);
    const [add, policy] = calls as [(typeof calls)[0], (typeof calls)[0]];
    expect(approvedSession({ account, calls: [] })).toBeNull();
    expect(approvedSession({ account, calls: [policy] })).toBeNull();
    expect(approvedSession({ account, calls: [add, add] })).toBeNull();
    expect(approvedSession({ account: GAME, calls: [add] })).toBeNull();
    expect(approvedSession({ account, calls: [add, { ...policy, contractAddress: GAME }] })).toBeNull();
    expect(
      approvedSession({ account, calls: [add, { ...policy, calldata: ['0x999', ...policy.calldata.slice(1)] }] }),
    ).toBeNull();
    expect(approvedSession({ account, calls: [{ ...add, calldata: add.calldata.slice(0, 4) }] })).toBeNull();
    expect(
      approvedSession({ account, calls: [{ ...add, calldata: [...add.calldata.slice(0, 4), '0x0'] }] }),
    ).toBeNull();
    expect(approvedSession({ account, calls: [{ ...add, calldata: add.calldata.slice(0, -1) }] })).toBeNull();
  });
});

describe('sendSessionApproval', () => {
  const quick = { timeoutMs: 30, pollMs: 1 };

  test('stores the connection once the account has taken the approval', async () => {
    const { store, approval } = approvalOf();
    const node = fakeNode();
    const connection = await sendSessionApproval(approval, {
      ...quick,
      store,
      provider: node.provider,
      sponsor: async () => {
        setTimeout(() => node.state.used.add(HANDED_BACK_NONCE), 5);
        expect(loadConnection(store)).toBeNull();
        return TX;
      },
    });
    expect(loadConnection(store)).toEqual(connection);
    expect(loadSessionApproval(store)).toBeNull();
  });

  test('a refusal is thrown as it is, and the approval kept', async () => {
    for (const [code, status] of [
      ['RATE_LIMITED', 429],
      ['NOT_A_PLAYER', 403],
    ] as const) {
      const { store, approval } = approvalOf();
      const sponsor = async () => {
        throw new KamuiSponsorError(code, status);
      };
      await expect(sendSessionApproval(approval, { store, provider: fakeNode().provider, sponsor })).rejects.toThrow(
        code,
      );
      expect(loadConnection(store)).toBeNull();
      expect(loadSessionApproval(store)).toEqual(approval);
    }
  });

  test('an approval that landed counts, whatever the route answered', async () => {
    for (const error of [
      new KamuiSponsorError('REVERTED', 400),
      new KamuiSponsorError('SPONSOR_NONCE_USED', 409),
      new Error('connection lost'),
    ]) {
      const { store, approval } = approvalOf();
      const node = fakeNode();
      const sponsor = async () => {
        node.state.used.add(HANDED_BACK_NONCE);
        throw error;
      };
      expect((await sendSessionApproval(approval, { ...quick, store, provider: node.provider, sponsor })).account).toBe(
        ACCOUNT,
      );
    }
  });

  test('one the account refuses is forgotten, so the next try asks the user again', async () => {
    const refusedFirst = approvalOf();
    const sponsor = async () => {
      throw new KamuiSponsorError('REVERTED', 400);
    };
    await expect(
      sendSessionApproval(refusedFirst.approval, {
        ...quick,
        store: refusedFirst.store,
        provider: fakeNode().provider,
        sponsor,
      }),
    ).rejects.toThrow('REVERTED');
    expect(loadSessionApproval(refusedFirst.store)).toBeNull();

    const undone = approvalOf();
    const provider = Object.assign(fakeNode().provider, {
      getTransactionReceipt: async () => ({ execution_status: 'REVERTED' }),
    });
    await expect(
      sendSessionApproval(undone.approval, { ...quick, store: undone.store, provider, sponsor: async () => TX }),
    ).rejects.toThrow('undone on chain');
    expect(loadSessionApproval(undone.store)).toBeNull();
  });

  test('one that does not land in time is kept', async () => {
    const { store, approval } = approvalOf();
    await expect(
      sendSessionApproval(approval, { ...quick, store, provider: fakeNode().provider, sponsor: async () => TX }),
    ).rejects.toThrow('has not landed yet');
    expect(loadSessionApproval(store)).toEqual(approval);
  });
});

/** A popup that answers as the fake keychain does. */
function popupMode() {
  const channels = new Set<(data: unknown) => void>();
  const opened: string[] = [];
  const environment: PopupEnvironment = {
    origin: APP,
    open(url) {
      opened.push(url);
      queueMicrotask(() =>
        channels.forEach((listener) => listener({ kamui: 'popup-result', fragment: keychainAnswers(url) })),
      );
      return { closed: false, close() {} };
    },
    navigate() {},
    onWindowMessage: () => () => {},
    onBroadcast(_, listener) {
      channels.add(listener);
      return () => channels.delete(listener);
    },
  };
  return { opened, options: { mode: 'popup' as const, popup: { environment } } };
}

describe('KamuiWallet', () => {
  const session = sessionRequest({ send: 'app' });

  test('back from the keychain, resume() sends the approval and is connected', async () => {
    const w = world({ session });
    void new KamuiWallet(w.options).connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    w.tab.fragment = keychainAnswers(w.tab.navigatedTo[0]!);
    const back = new KamuiWallet(w.options);
    expect((await back.resume())?.account).toBe(ACCOUNT);
    expect(w.relayed.map((call) => call.nonce)).toEqual([HANDED_BACK_NONCE]);
    expect(back.error).toBeNull();
    await back.execute({ contractAddress: GAME, entrypoint: 'move', calldata: [] });
    expect(w.relayed).toHaveLength(2);
  });

  test('a refused send is reported, and connect() sends the same approval again without asking', async () => {
    let refuse = true;
    const w = world({ session });
    const relay = w.options.sponsor as (call: never) => Promise<string>;
    w.options.sponsor = async (call) => {
      if (refuse) throw new KamuiSponsorError('RATE_LIMITED', 429);
      return relay(call as never);
    };
    void new KamuiWallet(w.options).connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    w.tab.fragment = keychainAnswers(w.tab.navigatedTo[0]!);
    const back = new KamuiWallet(w.options);
    expect(await back.resume()).toBeNull();
    expect(back.error).toBe('kamui: could not send the session approval: sponsor: RATE_LIMITED');
    refuse = false;
    expect((await back.connect()).account).toBe(ACCOUNT);
    expect(w.tab.navigatedTo).toHaveLength(1);
  });

  test('a page reloaded while the approval was on its way picks it up', async () => {
    const w = world({ session });
    const { url } = ask(w.store);
    finishConnectApproval(keychainAnswers(url), w.store);
    expect((await new KamuiWallet(w.options).resume())?.account).toBe(ACCOUNT);
    expect(loadSessionApproval(w.store)).toBeNull();
  });

  test('in a popup, connect() and renew() settle once the session is there', async () => {
    const popup = popupMode();
    const w = world({ session, ...popup.options });
    const wallet = new KamuiWallet(w.options);
    const first = await wallet.connect();
    expect(w.relayed).toHaveLength(1);

    w.node.state.used.clear();
    const renewed = await wallet.renew();
    expect(renewed.session.publicKey).toBe(first.session.publicKey);
    expect(w.relayed).toHaveLength(2);
    expect(popup.opened).toHaveLength(2);
    expect(wallet.connection).toEqual(renewed);
    expect(loadConnection(w.store)).toEqual(renewed);
  });

  test('a renewal that could not be sent leaves the session as it was', async () => {
    const w = world({ session, ...popupMode().options });
    const wallet = new KamuiWallet(w.options);
    const before = await wallet.connect();
    w.node.state.used.clear();
    w.options.sponsor = async () => {
      throw new KamuiSponsorError('RATE_LIMITED', 429);
    };
    await expect(wallet.renew()).rejects.toThrow('RATE_LIMITED');
    expect(wallet.connection).toEqual(before);
    expect(loadConnection(w.store)).toEqual(before);
  });

  test('disconnect() while the approval is on its way leaves nothing behind', async () => {
    const w = world({ session, ...popupMode().options });
    let reached = () => {};
    const sending = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let release = () => {};
    w.options.sponsor = async () => {
      reached();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      w.node.state.used.add(HANDED_BACK_NONCE);
      return TX;
    };
    const wallet = new KamuiWallet(w.options);
    const connecting = wallet.connect();
    await sending;
    wallet.disconnect();
    release();
    await expect(connecting).rejects.toThrow('superseded');
    expect(wallet.connection).toBeNull();
    expect(w.store.data.size).toBe(0);
  });

  test('needs a sponsor', async () => {
    const wallet = new KamuiWallet(world({ session, sponsor: undefined }).options);
    await expect(wallet.connect()).rejects.toThrow('needs a sponsor');
  });
});
