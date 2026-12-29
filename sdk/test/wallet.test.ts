// The Kamui wallet object: connecting across a full-page redirect, resuming on the next page
// load, and what it refuses to send. The page, the keychain and the node are faked in memory.
import { describe, expect, test } from 'bun:test';
import { hash, type TypedData } from 'starknet';
import { KamuiSponsorError, KamuiWallet, KamuiWalletError, beginSignMessage, callsOutsideSession, finishSignMessage, injectKamuiWallet, loadConnection, parseConnectRequest, parseExecuteRequest, sessionSignTypedData, storeConnection, toFragment, type KamuiWalletOptions, type SessionEnd } from '../src';
import { ACCOUNT, APP, FUTURE, GAME, HANDED_BACK_NONCE, KEYCHAIN, SEPOLIA, TOKEN, TX, fakeNode, keychainAnswers, sessionRequest, signInMessage, world } from './wallet-helpers';

const move = { contractAddress: GAME, entrypoint: 'move', calldata: [] };

/** A promise that is still pending after the event loop has turned. */
async function isPending(promise: Promise<unknown>): Promise<boolean> {
  const marker = Symbol();
  const first = await Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(marker), 10))]);
  return first === marker;
}

/** Connects through the fake keychain and returns the wallet of the page load after the redirect. */
async function connected(over: Partial<KamuiWalletOptions> = {}, node = fakeNode()) {
  const w = world(over, node);
  void new KamuiWallet(w.options).connect();
  await Bun.sleep(0);
  w.tab.fragment = keychainAnswers(w.tab.navigatedTo[0]!);
  const wallet = new KamuiWallet(w.options);
  await wallet.resume();
  return { ...w, wallet };
}

async function refusal(run: () => Promise<unknown>): Promise<KamuiWalletError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(KamuiWalletError);
    return error as KamuiWalletError;
  }
  throw new Error('expected a refusal');
}

describe('connecting', () => {
  test('connect sends the user to the keychain and does not settle', async () => {
    const w = world();
    const wallet = new KamuiWallet(w.options);
    const connecting = wallet.connect();
    expect(await isPending(connecting)).toBe(true);
    expect(w.tab.navigatedTo).toHaveLength(1);
    expect(w.tab.navigatedTo[0]).toStartWith(`${KEYCHAIN}/connect#kamui=`);
    expect(wallet.connection).toBeNull();
  });

  test('the next page load picks up the approved session and cleans the address bar', async () => {
    const { wallet, tab, store } = await connected();
    expect(wallet.connection?.account).toBe(ACCOUNT);
    expect(wallet.connection?.chainId).toBe(SEPOLIA);
    expect(wallet.connection?.session.calls).toEqual([{ to: GAME, entrypoint: 'move' }]);
    expect(wallet.error).toBeNull();
    expect(tab.fragment).toBe('');
    expect(loadConnection(store)?.account).toBe(ACCOUNT);
  });

  test('a later page load resumes from storage, and connect settles without a redirect', async () => {
    const w = await connected();
    const later = new KamuiWallet(w.options);
    expect((await later.connect()).account).toBe(ACCOUNT);
    expect(w.tab.navigatedTo).toHaveLength(1);
  });

  test('disconnect while resuming invalidates the outstanding session check', async () => {
    const w = await connected();
    const wallet = new KamuiWallet(w.options);
    const pending = wallet.resume();
    wallet.disconnect();
    expect(await pending).toBeNull();
    expect(wallet.connection).toBeNull();
    expect(await wallet.resume()).toBeNull();
    expect(loadConnection(w.store)).toBeNull();
  });

  test('a stale dead-session check cannot erase a connection saved after disconnect', async () => {
    const w = await connected();
    const fresh = await connected();
    w.node.state.alive = false;
    const wallet = new KamuiWallet(w.options);
    const pending = wallet.resume();
    wallet.disconnect();
    storeConnection(fresh.wallet.connection!, w.store);
    expect(await pending).toBeNull();
    expect(loadConnection(w.store)).toEqual(fresh.wallet.connection);
  });

  test('disconnect while connect awaits resume prevents a redirect', async () => {
    const w = world();
    const wallet = new KamuiWallet(w.options);
    const pending = wallet.connect();
    wallet.disconnect();
    await expect(pending).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    expect(w.tab.navigatedTo).toEqual([]);
  });

  test('resume reads the page once, however often it is called', async () => {
    const w = world();
    void new KamuiWallet(w.options).connect();
    await Bun.sleep(0);
    w.tab.fragment = keychainAnswers(w.tab.navigatedTo[0]!);
    const wallet = new KamuiWallet(w.options);
    const [a, b] = await Promise.all([wallet.resume(), wallet.resume()]);
    expect(a).toBe(b);
    expect(w.tab.cleared).toBe(1);
    expect(w.node.state.reads.filter((r) => r === 'get_session_data')).toHaveLength(1);
  });

  test('a refusal is reported, not thrown, and leaves the wallet disconnected', async () => {
    const w = world();
    void new KamuiWallet(w.options).connect();
    await Bun.sleep(0);
    w.tab.fragment = keychainAnswers(w.tab.navigatedTo[0]!, { error: 'denied by the user' });
    const wallet = new KamuiWallet(w.options);
    expect(await wallet.resume()).toBeNull();
    expect(wallet.error).toBe('keychain: denied by the user');
    expect(w.tab.fragment).toBe('');
    expect(w.tab.navigatedTo).toHaveLength(1);
  });

  test('an answer nobody asked for is reported and does not connect', async () => {
    const other = world();
    void new KamuiWallet(other.options).connect();
    await Bun.sleep(0);
    const w = world();
    w.tab.fragment = keychainAnswers(other.tab.navigatedTo[0]!);
    const wallet = new KamuiWallet(w.options);
    expect(await wallet.resume()).toBeNull();
    expect(wallet.error).toBe('keychain: an answer arrived but nothing was asked');
  });

  test('a session that died on chain is forgotten', async () => {
    const w = await connected();
    w.node.state.alive = false;
    const later = new KamuiWallet(w.options);
    expect(await later.resume()).toBeNull();
    expect(loadConnection(w.store)).toBeNull();
  });

  test('an unreachable node does not connect, and does not throw the session away', async () => {
    const w = await connected();
    w.node.state.down = true;
    const later = new KamuiWallet(w.options);
    expect(await later.resume()).toBeNull();
    expect(later.error).toBe('could not check the session: node unreachable');
    expect(loadConnection(w.store)?.account).toBe(ACCOUNT);
  });

  test('the session request can be a function, read when connecting', async () => {
    let asked = 0;
    const w = world({ session: () => (asked++, sessionRequest()) });
    const wallet = new KamuiWallet(w.options);
    await wallet.resume();
    expect(asked).toBe(0);
    void wallet.connect();
    await Bun.sleep(0);
    expect(asked).toBe(1);
  });

  test('disconnect forgets the session and tells listeners', async () => {
    const { wallet, store, tab } = await connected();
    const seen: unknown[] = [];
    const listener = (accounts: string[]) => seen.push(accounts);
    wallet.on('accountsChanged', listener);
    wallet.disconnect();
    expect(seen).toEqual([[]]);
    expect(wallet.connection).toBeNull();
    expect(loadConnection(store)).toBeNull();
    wallet.off('accountsChanged', listener);
    wallet.disconnect();
    expect(seen).toHaveLength(1);

    // Connecting again asks the keychain again.
    void wallet.connect();
    await Bun.sleep(0);
    expect(tab.navigatedTo).toHaveLength(2);
  });

  test('without a page or storage (a server) the wallet is unavailable and stays quiet', async () => {
    const { store: _s, page: _p, ...rest } = world().options;
    const wallet = new KamuiWallet(rest);
    expect(wallet.available()).toBe(false);
    expect(await wallet.resume()).toBeNull();
  });
});

describe('sending calls', () => {
  test('a call inside the session is signed here and handed to the sponsor', async () => {
    const { wallet, relayed, node } = await connected();
    expect(await wallet.execute(move)).toEqual({ transaction_hash: TX });
    expect(relayed).toEqual([{ contractAddress: ACCOUNT, entrypoint: 'execute_from_outside_v2', nonce: node.nonce(0) }]);
  });

  test('a sponsored call is valid for ten minutes unless the wallet or the call says otherwise', async () => {
    const signed: string[][] = [];
    const sponsor = async (call: { calldata?: unknown }) => {
      signed.push(call.calldata as string[]);
      return TX;
    };
    const { wallet } = await connected({ sponsor });
    const now = Math.floor(Date.now() / 1000);
    await wallet.execute(move);
    expect(Number(BigInt(signed[0]![3]!))).toBeGreaterThanOrEqual(now + 600);
    expect(Number(BigInt(signed[0]![3]!))).toBeLessThanOrEqual(now + 601);
    expect(BigInt(signed[0]![2]!)).toBe(0n);
    // Per call: the longest window, as before this default existed.
    await wallet.execute(move, { executeBefore: FUTURE });
    expect(Number(BigInt(signed[1]![3]!))).toBe(FUTURE);
    // For every call of a wallet, with the per-call options on top.
    const bound = await connected({ sponsor, window: { validFor: 30, executeAfter: now - 10 } });
    await bound.wallet.execute(move);
    await bound.wallet.execute(move, { validFor: 60 });
    expect(Number(BigInt(signed[2]![3]!))).toBeLessThanOrEqual(now + 31);
    expect(Number(BigInt(signed[2]![2]!))).toBe(now - 10);
    expect(Number(BigInt(signed[3]![3]!))).toBeGreaterThanOrEqual(now + 60);
    expect(Number(BigInt(signed[3]![2]!))).toBe(now - 10);
  });

  test('each call takes the next reserved nonce, also when sent at the same time', async () => {
    const { wallet, relayed, node } = await connected();
    await Promise.all([wallet.execute(move), wallet.execute(move)]);
    await wallet.execute(move);
    expect(relayed.map((r) => r.nonce)).toEqual([node.nonce(0), node.nonce(1), node.nonce(2)]);
  });

  test('a nonce the sponsor refused is used by the next call', async () => {
    let refuse = true;
    const nonces: bigint[] = [];
    const { wallet, node } = await connected({
      sponsor: async (call) => {
        nonces.push(BigInt((call.calldata as string[])[1]!));
        if (refuse) throw new KamuiSponsorError('RATE_LIMITED', 429);
        return TX;
      },
    });
    await expect(wallet.execute(move)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    refuse = false;
    await wallet.execute(move);
    expect(nonces).toEqual([node.nonce(0), node.nonce(0)]);
  });

  test('a call outside the session is refused before anything is signed or sent', async () => {
    const { wallet, relayed, node } = await connected();
    const transfer = { contractAddress: TOKEN, entrypoint: 'transfer', calldata: [ACCOUNT, '0x1', '0x0'] };
    const reads = node.state.reads.length;
    const error = await refusal(() => wallet.execute([move, transfer]));
    expect(error.code).toBe('OUT_OF_SCOPE');
    expect(error.name).toBe('KamuiWalletError');
    expect(error.calls).toEqual([transfer]);
    expect(error.message).toContain(`transfer on ${TOKEN}`);
    expect(relayed).toHaveLength(0);
    expect(node.state.reads).toHaveLength(reads);
  });

  test('the same entry point on another contract is outside the session', async () => {
    const { wallet } = await connected();
    const error = await refusal(() => wallet.execute({ contractAddress: TOKEN, entrypoint: 'move', calldata: [] }));
    expect(error.code).toBe('OUT_OF_SCOPE');
  });

  test('an address is matched by value, not by spelling', async () => {
    const { wallet } = await connected();
    const padded = `0x0${GAME.slice(2).toUpperCase()}`;
    expect(await wallet.execute({ contractAddress: padded, entrypoint: 'move', calldata: [] })).toEqual({ transaction_hash: TX });
  });

  test('a session with all its calls used says so', async () => {
    const { wallet, relayed } = await connected();
    for (let i = 0; i < 3; i++) await wallet.execute(move);
    const error = await refusal(() => wallet.execute(move));
    expect(error.code).toBe('SESSION_EXHAUSTED');
    expect(error.message).toContain('used all its 3 calls');
    expect(relayed).toHaveLength(3);
  });

  test('nonces used before this page load are skipped', async () => {
    const node = fakeNode();
    node.state.used.add(node.nonce(0)).add(node.nonce(1));
    const { wallet, relayed } = await connected({}, node);
    await wallet.execute(move);
    expect(relayed.map((r) => r.nonce)).toEqual([node.nonce(2)]);
    expect((await refusal(() => wallet.execute(move))).code).toBe('SESSION_EXHAUSTED');
  });

  test('the place in the nonce range is kept in the store, so the next page load reads it once', async () => {
    const { wallet, options, store, node } = await connected({ session: sessionRequest({ maxCalls: 50 }) }, fakeNode({ maxCalls: 50 }));
    for (let i = 0; i < 5; i++) await wallet.execute(move);
    expect(loadConnection(store)!.session.nonces).toEqual({ base: '0x3e8', next: 5 });

    const reloaded = new KamuiWallet(options);
    await reloaded.resume();
    const reads = node.state.reads.length;
    await reloaded.execute(move);
    expect(node.state.reads.slice(reads)).toEqual(['get_session_nonce_base', 'is_valid_outside_execution_nonce']);
  });

  test('renew asks the keychain for the same key; the renewed session starts at its own first nonce', async () => {
    const { wallet, options, store, tab, node, relayed } = await connected();
    for (let i = 0; i < 3; i++) await wallet.execute(move);
    expect((await refusal(() => wallet.execute(move))).code).toBe('SESSION_EXHAUSTED');
    const before = loadConnection(store)!;
    expect(before.session.nonces).toMatchObject({ exhausted: true });

    // Connecting again would do nothing: the session is alive. Renewing goes to the keychain.
    expect(await isPending(wallet.renew())).toBe(true);
    expect(tab.navigatedTo).toHaveLength(2);
    const asked = new URL(tab.navigatedTo[1]!);
    expect(asked.pathname).toBe('/connect');
    expect(JSON.parse(atob(new URLSearchParams(asked.hash.slice(1)).get('kamui')!.replace(/-/g, '+').replace(/_/g, '/'))).session.publicKey).toBe(before.session.publicKey);

    // Approved: the account gives the key a new nonce base, and nothing of it is used.
    tab.fragment = keychainAnswers(tab.navigatedTo[1]!);
    node.state.base = 5000n;
    const renewed = new KamuiWallet(options);
    const connection = (await renewed.resume())!;
    expect(connection.session.publicKey).toBe(before.session.publicKey);
    expect(connection.session.nonces).toBeUndefined();
    await renewed.execute(move);
    await renewed.execute(move);
    expect(relayed.slice(3).map((r) => r.nonce)).toEqual([5000n, 5001n]);

    // The wallet object from before the renewal still remembers the old range as used up. The
    // new base makes it start over; it never signs a nonce of the old range again.
    await wallet.execute(move);
    expect(relayed.at(-1)!.nonce).toBe(5002n);
    expect(relayed.filter((r) => r.nonce < 5000n)).toHaveLength(3);
    // And it does not write its old connection over the renewed one.
    expect(loadConnection(store)!.session.nonces).toEqual({ base: '0x1388', next: 3 });
  });

  test('renew needs a session', async () => {
    const w = world();
    const error = await refusal(() => new KamuiWallet(w.options).renew());
    expect(error.code).toBe('NOT_CONNECTED');
  });

  test('an expired session is refused locally', async () => {
    const w = await connected();
    const stored = loadConnection(w.store)!;
    stored.session.validUntil = Math.floor(Date.now() / 1000) - 1;
    w.store.setItem('kamui.connection', JSON.stringify(stored));
    const later = new KamuiWallet(w.options);
    await later.resume();
    expect((await refusal(() => later.execute(move))).code).toBe('SESSION_EXPIRED');
    expect(w.relayed).toHaveLength(0);
  });

  test('nothing is sent without a session', async () => {
    const w = world();
    const wallet = new KamuiWallet(w.options);
    await wallet.resume();
    expect((await refusal(() => wallet.execute(move))).code).toBe('NOT_CONNECTED');
    expect(() => wallet.account()).toThrow(KamuiWalletError);
  });

  test('a connection stored without its scope is not checked locally', async () => {
    const w = await connected();
    const stored = loadConnection(w.store)!;
    delete stored.session.calls;
    expect(callsOutsideSession(stored, [{ contractAddress: TOKEN, entrypoint: 'transfer' }])).toEqual([]);
  });

  test('a URL sponsor posts the outside execution to that route', async () => {
    const posted: { url: string; body: any }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      posted.push({ url, body: JSON.parse(init.body as string) });
      return new Response(JSON.stringify({ transaction_hash: TX }), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const { wallet } = await connected({ sponsor: '/api/kamui/sponsor' });
      expect(await wallet.execute(move)).toEqual({ transaction_hash: TX });
      expect(posted).toHaveLength(1);
      expect(posted[0]!.url).toBe('/api/kamui/sponsor');
      expect(posted[0]!.body.account).toBe(ACCOUNT);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('the account object sends through the wallet, with the same refusals', async () => {
    const { wallet, relayed } = await connected();
    const account = wallet.account();
    expect(account.address).toBe(ACCOUNT);
    expect(await account.execute(move)).toEqual({ transaction_hash: TX });
    expect(relayed).toHaveLength(1);
    const error = await refusal(() => account.execute({ contractAddress: TOKEN, entrypoint: 'transfer', calldata: [] }));
    expect(error.code).toBe('OUT_OF_SCOPE');
  });
});

describe('one-off approvals', () => {
  const approve = { contractAddress: TOKEN, entrypoint: 'approve', calldata: [GAME, '0x1', '0x0'] };

  test('an approval the user walked away from does not lose the answer to the next request', async () => {
    const w = await connected();
    void w.wallet.approveInKeychain([approve]);
    // Back without answering, then a renewal, which the user approves.
    const again = new KamuiWallet(w.options);
    await again.resume();
    void again.renew();
    w.tab.fragment = keychainAnswers(w.tab.navigatedTo[2]!);
    const back = new KamuiWallet(w.options);
    expect((await back.resume())?.account).toBe(ACCOUNT);
    expect(back.error).toBeNull();
    expect(w.store.getItem('kamui.pending')).toBeNull();
  });

  test.each([true, false])('resume leaves the answer to a message the app asked for itself, for finishSignMessage (session alive: %p)', async (alive) => {
    const w = await connected();
    w.node.state.alive = alive;
    const url = beginSignMessage({ keychainUrl: KEYCHAIN, redirectUri: `${APP}/play`, typedData: signInMessage() }, w.store);
    const { id } = JSON.parse(w.store.getItem('kamui.pending.sign')!) as { id: string };
    expect(url).toStartWith(`${KEYCHAIN}/sign#kamui=`);
    const answer = toFragment({ v: 1, id, ok: true, account: ACCOUNT, chainId: SEPOLIA, signature: ['0x1', '0x2'] });
    w.tab.fragment = answer;
    const back = new KamuiWallet(w.options);
    expect((await back.resume())?.account).toBe(alive ? ACCOUNT : undefined);
    expect(loadConnection(w.store) !== null).toBe(alive);
    expect(back.error).toBeNull();
    expect(w.tab.fragment).toBe(answer);
    expect(finishSignMessage(w.tab.fragment, w.store)).toEqual({ account: ACCOUNT, chainId: SEPOLIA, signature: ['0x1', '0x2'] });
  });

  test('approveInKeychain leaves the page; the next load reports the transaction', async () => {
    const w = await connected();
    const leaving = w.wallet.approveInKeychain([approve], 'Example Game');
    expect(await isPending(leaving)).toBe(true);
    expect(w.tab.navigatedTo[1]).toStartWith(`${KEYCHAIN}/execute#kamui=`);

    w.tab.fragment = keychainAnswers(w.tab.navigatedTo[1]!);
    const back = new KamuiWallet(w.options);
    expect((await back.resume())?.account).toBe(ACCOUNT);
    expect(back.lastApproved).toBe(TX);
    expect(back.error).toBeNull();
    expect(w.tab.fragment).toBe('');
  });

  test('the wallet sends its language with every keychain request, and a session request may name its own', async () => {
    const w = await connected({ lang: 'es-MX' });
    expect(parseConnectRequest(new URL(w.tab.navigatedTo[0]!).hash, `${APP}/play`)!.lang).toBe('es-MX');
    void w.wallet.approveInKeychain([approve]);
    expect(parseExecuteRequest(new URL(w.tab.navigatedTo[1]!).hash, `${APP}/play`)!.lang).toBe('es-MX');
    const own = world({ lang: 'es-MX', session: { ...sessionRequest(), lang: 'vi' } });
    void new KamuiWallet(own.options).connect();
    await Bun.sleep(0);
    expect(parseConnectRequest(new URL(own.tab.navigatedTo[0]!).hash, `${APP}/play`)!.lang).toBe('vi');
    const none = world();
    void new KamuiWallet(none.options).connect();
    await Bun.sleep(0);
    expect(parseConnectRequest(new URL(none.tab.navigatedTo[0]!).hash, `${APP}/play`)!).not.toHaveProperty('lang');
  });

  test('with a sponsor, the keychain hands the transaction back and the wallet sends it', async () => {
    const w = await connected();
    void w.wallet.approveInKeychain([approve]);
    expect(parseExecuteRequest(new URL(w.tab.navigatedTo[1]!).hash, `${APP}/play`)!.send).toBe('app');
    w.tab.fragment = keychainAnswers(w.tab.navigatedTo[1]!);
    const back = new KamuiWallet(w.options);
    await back.resume();
    expect(w.relayed).toEqual([{ contractAddress: ACCOUNT, entrypoint: 'execute_from_outside_v2', nonce: HANDED_BACK_NONCE }]);
    expect(back.lastApproved).toBe(TX);
    expect(back.unsentApproval).toBeNull();
    expect(w.tab.fragment).toBe('');
  });

  test('without a sponsor, the keychain sends the transaction itself', async () => {
    const w = await connected({ sponsor: undefined });
    void w.wallet.approveInKeychain([approve]);
    expect(parseExecuteRequest(new URL(w.tab.navigatedTo[1]!).hash, `${APP}/play`)!.send).toBeUndefined();
    w.tab.fragment = keychainAnswers(w.tab.navigatedTo[1]!);
    const back = new KamuiWallet(w.options);
    await back.resume();
    expect(back.lastApproved).toBe(TX);
  });

  test('a handed-back transaction that fails to send is kept, and sent again on request', async () => {
    const w = await connected();
    void w.wallet.approveInKeychain([approve]);
    w.tab.fragment = keychainAnswers(w.tab.navigatedTo[1]!);
    w.relayer.fail = true;
    const back = new KamuiWallet(w.options);
    expect((await back.resume())?.account).toBe(ACCOUNT);
    expect(back.lastApproved).toBeNull();
    expect(back.error).toBe('kamui: could not send the approved transaction: relayer down');
    const kept = back.unsentApproval;
    expect(kept?.entrypoint).toBe('execute_from_outside_v2');
    expect(w.tab.fragment).toBe('');

    await expect(back.sendApproved()).rejects.toThrow('relayer down');
    expect(back.unsentApproval).toBe(kept);
    w.relayer.fail = false;
    expect(await back.sendApproved()).toEqual({ transactionHash: TX });
    expect(back.lastApproved).toBe(TX);
    expect(back.unsentApproval).toBeNull();
    // The same signed call both times: the account accepts it once, so a retry cannot run it twice.
    expect(w.relayed.map((r) => r.nonce)).toEqual([HANDED_BACK_NONCE]);
  });

  test('a refused approval is reported and the session stays', async () => {
    const w = await connected();
    void w.wallet.approveInKeychain([approve]);
    w.tab.fragment = keychainAnswers(w.tab.navigatedTo[1]!, { error: 'cancelled by the user' });
    const back = new KamuiWallet(w.options);
    expect((await back.resume())?.account).toBe(ACCOUNT);
    expect(back.lastApproved).toBeNull();
    expect(back.error).toBe('keychain: cancelled by the user');
  });
});

describe('wallet API', () => {
  test('silent requests never redirect', async () => {
    const w = world();
    const wallet = new KamuiWallet(w.options);
    expect(await wallet.request({ type: 'wallet_getPermissions' })).toEqual([]);
    expect(await wallet.request({ type: 'wallet_requestAccounts', params: { silent_mode: true } })).toEqual([]);
    expect(w.tab.navigatedTo).toHaveLength(0);
  });

  test('asking for accounts without a session goes to the keychain', async () => {
    const w = world();
    const { request } = new KamuiWallet(w.options); // detached, as get-starknet calls it
    expect(await isPending(request({ type: 'wallet_requestAccounts' }))).toBe(true);
    expect(w.tab.navigatedTo).toHaveLength(1);
  });

  test('with a session: accounts, permissions, chain and invoke', async () => {
    const { wallet, relayed } = await connected();
    expect(await wallet.request({ type: 'wallet_getPermissions' })).toEqual(['accounts']);
    expect(await wallet.request({ type: 'wallet_requestAccounts' })).toEqual([ACCOUNT]);
    expect(await wallet.request({ type: 'wallet_requestChainId' })).toBe(SEPOLIA);
    expect(await wallet.request({ type: 'wallet_switchStarknetChain', params: { chainId: SEPOLIA } })).toBe(true);
    const sent = await wallet.request({
      type: 'wallet_addInvokeTransaction',
      params: { calls: [{ contract_address: GAME, entry_point: 'move', calldata: [] }] },
    });
    expect(sent).toEqual({ transaction_hash: TX });
    expect(relayed).toHaveLength(1);
  });

  test('what a session cannot do is refused by name', async () => {
    const { wallet } = await connected();
    for (const type of ['wallet_addDeclareTransaction', 'wallet_watchAsset', 'wallet_deploymentData']) {
      const error = await refusal(() => wallet.request({ type }));
      expect(error.code).toBe('UNSUPPORTED');
      expect(error.message).toContain(type);
    }
    expect((await refusal(() => wallet.request({ type: 'wallet_switchStarknetChain', params: { chainId: '0x534e5f4d41494e' } }))).code).toBe('UNSUPPORTED');
    expect((await refusal(() => wallet.request({ type: 'wallet_addInvokeTransaction', params: { calls: [{ contract_address: TOKEN, entry_point: 'transfer' }] } }))).code).toBe('OUT_OF_SCOPE');
  });

  test("starknet.js's WalletAccount drives the session through the wallet API", async () => {
    const { WalletAccount } = await import('starknet');
    const { wallet, relayed, node } = await connected();
    const account = await WalletAccount.connectSilent(node.provider, wallet);
    expect(BigInt(account.address)).toBe(BigInt(ACCOUNT));
    expect(await account.execute(move)).toEqual({ transaction_hash: TX });
    expect(relayed).toHaveLength(1);
    expect(account.execute({ contractAddress: TOKEN, entrypoint: 'transfer', calldata: [] })).rejects.toMatchObject({ code: 'OUT_OF_SCOPE' });
  });

  test('injectKamuiWallet exposes it where wallet discovery looks', async () => {
    const target: Record<string, unknown> = {};
    const wallet = new KamuiWallet(world().options);
    const uninject = injectKamuiWallet(wallet, target);
    expect(target.starknet_kamui).toBe(wallet);
    expect(wallet).toMatchObject({ id: 'kamui', name: 'Kamui', version: '1' });
    expect(wallet.icon).toStartWith('data:image/svg+xml;base64,');
    // get-starknet 4 itself, scanning that object, finds a wallet it recognises.
    const { getStarknet, isWalletObj } = await import('get-starknet-core');
    expect(isWalletObj(wallet)).toBe(true);
    const found = await getStarknet({ windowObject: target as any }).getAvailableWallets();
    expect(found.map((w) => w.id)).toEqual(['kamui']);
    uninject();
    expect('starknet_kamui' in target).toBe(false);
  });

  test('injectKamuiWallet announces the wallet to pages that listen, and answers the ones that ask', () => {
    const page = new EventTarget() as EventTarget & Record<string, unknown>;
    const announced: unknown[] = [];
    page.addEventListener('starknet:announceWallet', (event) => announced.push((event as CustomEvent).detail));
    const wallet = new KamuiWallet(world().options);
    const uninject = injectKamuiWallet(wallet, page);
    expect(announced).toEqual([wallet]);
    page.dispatchEvent(new CustomEvent('starknet:requestWallets'));
    expect(announced).toEqual([wallet, wallet]);
    uninject();
    page.dispatchEvent(new CustomEvent('starknet:requestWallets'));
    expect(announced).toHaveLength(2);
    expect(page.starknet_kamui).toBeUndefined();
    // A newer wallet under the same key is not removed by an older injection's undo.
    const other = new KamuiWallet(world().options);
    const undoFirst = injectKamuiWallet(wallet, page);
    injectKamuiWallet(other, page);
    undoFirst();
    expect(page.starknet_kamui).toBe(other);
  });
});

describe('signing messages', () => {
  test('a message is signed with the session key, in the format the account accepts', async () => {
    const { wallet } = await connected();
    const signature = wallet.signTypedData(signInMessage());
    const { session } = wallet.connection!;
    expect(signature).toEqual(sessionSignTypedData(wallet.connection!, signInMessage()));
    expect(signature).toHaveLength(4);
    expect(signature[0]).toBe(session.publicKey);
    expect(BigInt(signature[3]!)).toBe(BigInt(FUTURE));
    expect(await wallet.account().signMessage(signInMessage())).toEqual(signature);
    const error = await refusal(() => wallet.request({ type: 'wallet_signTypedData', params: signInMessage() }));
    expect(error.code).toBe('UNSUPPORTED');
    expect(error.message).toContain('owner approval');
  });

  test('a message for another chain is refused', async () => {
    const { wallet } = await connected();
    const error = await refusal(async () => wallet.signTypedData(signInMessage('SN_MAIN')));
    expect(error.code).toBe('UNSUPPORTED');
    expect(error.message).toContain('SN_MAIN');
    // The chain may be written as its felt.
    expect(wallet.signTypedData(signInMessage(SEPOLIA))).toHaveLength(4);
  });

  test('a message that cannot be hashed is refused, not thrown raw', async () => {
    const { wallet } = await connected();
    const broken = { ...signInMessage(), primaryType: 'Missing' } as TypedData;
    const error = await refusal(async () => wallet.signTypedData(broken));
    expect(error.code).toBe('UNSUPPORTED');
    expect(error.message).toContain('cannot be signed');
  });

  test('nothing is signed without a session or after its deadline', async () => {
    const w = world();
    const none = new KamuiWallet(w.options);
    await none.resume();
    expect((await refusal(async () => none.signTypedData(signInMessage()))).code).toBe('NOT_CONNECTED');

    const c = await connected();
    const stored = loadConnection(c.store)!;
    stored.session.validUntil = Math.floor(Date.now() / 1000) - 1;
    c.store.setItem('kamui.connection', JSON.stringify(stored));
    c.node.state.validUntil = stored.session.validUntil;
    const later = new KamuiWallet(c.options);
    // The stored session is past its deadline, so the page load finds it dead already.
    expect(await later.resume()).toBeNull();
    expect((await refusal(async () => later.signTypedData(signInMessage()))).code).toBe('NOT_CONNECTED');
  });
});

describe('watching the session', () => {
  const revoked = (key: string, block: number) => ({ keys: [hash.getSelectorFromName('SessionKeyRevoked'), key], data: [], block_number: block });

  test('a revoked session disconnects the wallet and says why', async () => {
    const { wallet, node, store } = await connected();
    const ends: SessionEnd[] = [];
    const accounts: string[][] = [];
    wallet.on('accountsChanged', (list: string[]) => accounts.push(list));
    const stop = wallet.watch((end) => ends.push(end), { pollIntervalMs: 5 });
    await Bun.sleep(20);
    expect(ends).toEqual([]);

    node.state.events.push(revoked(wallet.connection!.session.publicKey, 101));
    node.state.block = 101;
    await Bun.sleep(30);
    expect(ends.map((end) => end.reason)).toEqual(['revoked']);
    expect(accounts).toEqual([[]]);
    expect(wallet.connection).toBeNull();
    expect(wallet.lastEnd?.reason).toBe('revoked');
    expect(loadConnection(store)).toBeNull();
    stop();
  });

  test('a session already gone when the watch starts is reported', async () => {
    const { wallet, node } = await connected();
    node.state.alive = false;
    const ends: SessionEnd[] = [];
    wallet.watch((end) => ends.push(end), { pollIntervalMs: 5 });
    await Bun.sleep(20);
    expect(ends.map((end) => end.reason)).toEqual(['gone']);
    expect(wallet.connection).toBeNull();
  });

  test('a renewal stored by another tab is carried on with, not reported', async () => {
    const { wallet, node, store } = await connected();
    const ends: SessionEnd[] = [];
    const stop = wallet.watch((end) => ends.push(end), { pollIntervalMs: 5 });
    await Bun.sleep(20);

    // Another tab renewed the session under the same key: a later deadline, on chain and in storage.
    const renewed = loadConnection(store)!;
    renewed.session.validUntil = FUTURE + 3600;
    store.setItem('kamui.connection', JSON.stringify(renewed));
    node.state.validUntil = FUTURE + 3600;
    node.state.events.push({
      keys: [hash.getSelectorFromName('SessionKeySet'), renewed.session.publicKey],
      data: [`0x${(FUTURE + 3600).toString(16)}`, '0x3', '0x0', '0x1', '0x1', '0x2'],
      block_number: 101,
    });
    node.state.block = 101;
    await Bun.sleep(30);
    expect(ends).toEqual([]);
    expect(wallet.connection?.session.validUntil).toBe(FUTURE + 3600);
    stop();
  });

  test('a stopped watch reports nothing, and disconnecting stops caring', async () => {
    const { wallet, node } = await connected();
    const ends: SessionEnd[] = [];
    const stop = wallet.watch((end) => ends.push(end), { pollIntervalMs: 5 });
    await Bun.sleep(10);
    stop();
    node.state.alive = false;
    node.state.events.push(revoked(wallet.connection!.session.publicKey, 101));
    node.state.block = 101;
    await Bun.sleep(20);
    expect(ends).toEqual([]);
    expect(wallet.connection).not.toBeNull();
    expect(() => new KamuiWallet(world().options).watch()).toThrow(KamuiWalletError);
  });
});
