// Sponsored calls of one session that are on their way at the same time: which nonce each one
// signs, and what a failure, the end of the range, a renewal and a reload do to it. The node
// reports a nonce as free until a test says it landed, as a chain does while a call is in flight.
import { describe, expect, test } from 'bun:test';
import {
  KamuiSponsorError,
  KamuiWallet,
  SPONSOR_ERRORS,
  loadConnection,
  sessionCall,
  storeConnection,
  type Connection,
  type KamuiWalletOptions,
  type KeyValueStore,
} from '../src';
import { certainlyNotSent } from '../src/keychain/sends';
import { ACCOUNT, CLASS_HASH, FUTURE, GAME, SEPOLIA, fakeNode, world } from './wallet-helpers';

const KEY = { privateKey: '0x1234567', publicKey: '0x5f513650a95ebc650404cfb1da39de4eba808aab4273f0c9a0d6d3bb09d3966' };
const connectionOf = (maxCalls: number, over: Partial<Connection['session']> = {}): Connection => ({
  account: ACCOUNT,
  chainId: SEPOLIA,
  classHash: CLASS_HASH,
  session: { ...KEY, validUntil: FUTURE, maxCalls, calls: [{ to: GAME, entrypoint: 'move' }], ...over },
});
const move = (n = 0) => ({ contractAddress: GAME, entrypoint: 'move', calldata: [`0x${n.toString(16)}`] });
const refused = () => new KamuiSponsorError('RATE_LIMITED', 429);
const lost = () => new KamuiSponsorError('NETWORK', 0);
const turn = () => Bun.sleep(5);

type Send = { offset: number; executeBefore: number; ok(): void; fail(error: unknown): void };

/** A wallet whose sends stay open until the test answers them. */
async function burst(maxCalls: number, over: Partial<KamuiWalletOptions> = {}) {
  const sends: Send[] = [];
  const node = fakeNode({ maxCalls });
  const sponsor = (call: { calldata?: unknown }) =>
    new Promise<string>((resolve, fail) => {
      const data = call.calldata as string[];
      sends.push({
        offset: Number(BigInt(data[1]!) - node.state.base),
        executeBefore: Number(BigInt(data[3]!)),
        ok: () => resolve('0xabc'),
        fail,
      });
    });
  const w = world({ sponsor, ...over }, node);
  storeConnection(connectionOf(maxCalls), w.store);
  const wallet = new KamuiWallet(w.options);
  await wallet.resume();
  const errors: any[] = [];
  /** Starts `n` calls and lets them reach the sponsor. */
  const start = async (n = 1, by = wallet) => {
    for (let i = 0; i < n; i++) by.execute(move(i)).catch((error) => errors.push(error));
    await turn();
  };
  const land = (...offsets: number[]) => offsets.forEach((offset) => node.state.used.add(node.nonce(offset)));
  const offsets = () => sends.map((send) => send.offset);
  return { ...w, wallet, sends, errors, start, land, offsets };
}

/** The page after a reload: the same data behind another storage object, and a new wallet. */
async function reload(w: { options: KamuiWalletOptions; store: KeyValueStore }) {
  const { getItem, setItem, removeItem } = w.store;
  const wallet = new KamuiWallet({ ...w.options, store: { getItem, setItem, removeItem } });
  await wallet.resume();
  return wallet;
}

describe('sends overlap', () => {
  test('every call of a burst is sent before the first answer, each on its own nonce, in order', async () => {
    const w = await burst(20);
    await w.start(10);
    expect(w.offsets()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  test('the place is stored before the send', async () => {
    const w = await burst(20);
    await w.start(2);
    expect(loadConnection(w.store)!.session.nonces).toEqual({
      base: '0x3e8',
      next: 2,
      unsettled: w.sends.map((s) => [s.offset, s.executeBefore]) as [number, number][],
    });
    w.sends.forEach((s) => s.ok());
    await turn();
    expect(loadConnection(w.store)!.session.nonces).toEqual({ base: '0x3e8', next: 2 });
  });

  test('two wallets of one page on one session do not sign the same nonce', async () => {
    const w = await burst(20);
    const other = new KamuiWallet(w.options);
    await other.resume();
    await Promise.all([w.start(3), w.start(3, other)]);
    expect(w.offsets().sort()).toEqual([0, 1, 2, 3, 4, 5]);
  });

  test("sessionCall on the wallet's connection in between is seen", async () => {
    const w = await burst(20);
    await w.start(1);
    expect((await sessionCall(w.wallet.connection!, [move()], w.node.provider))!.offset).toBe(1);
    await w.start(1);
    expect(w.offsets()).toEqual([0, 2]);
  });

  test('a store that cannot be written does not stop a call', async () => {
    const w = await burst(20);
    w.store.setItem = () => {
      throw new Error('quota');
    };
    await w.start(2);
    expect(w.offsets()).toEqual([0, 1]);
    expect(w.errors).toEqual([]);
  });
});

describe('a send fails while others are in flight', () => {
  test('a refused nonce is signed again by the next call, and the ones in flight never are', async () => {
    const w = await burst(20);
    await w.start(5);
    w.sends[1]!.fail(refused());
    await turn();
    await w.start(3);
    expect(w.offsets()).toEqual([0, 1, 2, 3, 4, 1, 5, 6]);
  });

  test('the last one refused: the next call starts on it, the others stay reserved', async () => {
    const w = await burst(20);
    await w.start(3);
    w.sends[2]!.fail(refused());
    w.sends[1]!.fail(refused());
    await turn();
    await w.start(3);
    expect(w.offsets()).toEqual([0, 1, 2, 1, 2, 3]);
  });

  test('sent calls the chain does not show yet are not signed again after an earlier one is refused', async () => {
    const w = await burst(20);
    await w.start(4);
    w.sends.slice(1).forEach((s) => s.ok());
    w.sends[0]!.fail(refused());
    await turn();
    await w.start(2);
    expect(w.offsets()).toEqual([0, 1, 2, 3, 0, 4]);
    // Nor by the page after a reload.
    await w.start(1, await reload(w));
    expect(w.offsets().at(-1)).toBe(5);
  });

  test('an unknown outcome keeps its nonce reserved, whatever the error', async () => {
    for (const error of [
      lost(),
      new KamuiSponsorError('PAYMASTER_SUBMISSION_UNCERTAIN', 502),
      new KamuiSponsorError('RPC_ERROR', 502),
      new KamuiSponsorError('MY_ROUTE', 400),
      new Error('timeout'),
      undefined,
    ]) {
      const w = await burst(20);
      await w.start(1);
      w.sends[0]!.fail(error);
      await turn();
      await w.start(1);
      expect(w.offsets()).toEqual([0, 1]);
      expect(loadConnection(w.store)!.session.nonces!.unsettled!.map(([offset]) => offset)).toEqual([0, 1]);
    }
  });

  test('which sponsor answers are certain', () => {
    const certain = Object.keys(SPONSOR_ERRORS).filter((code) => certainlyNotSent(new KamuiSponsorError(code, 400)));
    for (const code of [
      'RATE_LIMITED',
      'FUNDING_CAP',
      'FORBIDDEN',
      'REVERTED',
      'RELAYER_BUSY',
      'RELAYER_UNFUNDED',
      'RELAYER_VALIDATION_FAILED',
    ])
      expect(certain).toContain(code);
    for (const [code, { retry }] of Object.entries(SPONSOR_ERRORS))
      if (retry === 'check-chain') expect(certain).not.toContain(code);
    for (const code of ['SPONSOR_NONCE_IN_FLIGHT', 'SPONSOR_NONCE_USED', 'INTERNAL'])
      expect(certain).not.toContain(code);
  });
});

describe('the last calls of a session', () => {
  test('one call too many waits for the sends, and takes the nonce of a refused one', async () => {
    const w = await burst(3);
    await w.start(4);
    expect(w.offsets()).toEqual([0, 1, 2]);
    w.sends[1]!.fail(refused());
    await turn();
    expect(w.offsets()).toEqual([0, 1, 2, 1]);
    expect(w.errors.map((e) => e.code)).toEqual(['RATE_LIMITED']);
  });

  test('one call too many is refused once all have landed, and for good', async () => {
    const w = await burst(3);
    await w.start(4);
    w.land(0, 1, 2);
    w.sends.forEach((s) => s.ok());
    await turn();
    expect(w.errors.map((e) => e.code)).toEqual(['SESSION_EXHAUSTED']);
    expect(w.errors[0].message).toContain('used all its 3 calls');
    expect(loadConnection(w.store)!.session.nonces).toMatchObject({ exhausted: true });
  });

  test('sent but not on chain yet: refused for now, nothing signed twice, not for good', async () => {
    const w = await burst(2);
    await w.start(2);
    w.sends.forEach((s) => s.ok());
    await turn();
    await w.start(1);
    expect(w.offsets()).toEqual([0, 1]);
    expect(w.errors.map((e) => e.code)).toEqual(['SESSION_EXHAUSTED']);
    expect(w.errors[0].message).toContain('may still land');
    expect(loadConnection(w.store)!.session.nonces!.exhausted).toBeUndefined();
  });

  test('a nonce with an unknown outcome is used again only once its call has expired on chain', async () => {
    const w = await burst(2);
    await w.start(2);
    w.land(1);
    w.sends[1]!.ok();
    w.sends[0]!.fail(lost());
    await turn();
    w.node.state.time = w.sends[0]!.executeBefore - 1;
    await w.start(1);
    expect(w.errors.map((e) => e.code)).toEqual(['NETWORK', 'SESSION_EXHAUSTED']);
    w.node.state.time++;
    await w.start(1);
    expect(w.offsets()).toEqual([0, 1, 0]);
  });

  test('after a reload the gap scan skips a call that was in flight, until it expires', async () => {
    const w = await burst(2);
    await w.start(2);
    w.land(1);
    const again = await reload(w);
    await w.start(1, again);
    expect(w.offsets()).toEqual([0, 1]);
    expect(w.errors.map((e) => e.code)).toEqual(['SESSION_EXHAUSTED']);
    w.node.state.time = w.sends[0]!.executeBefore;
    await w.start(1, again);
    expect(w.offsets()).toEqual([0, 1, 0]);
  });

  test('a refusal that arrives during the last search is not read as a used-up session', async () => {
    const w = await burst(1);
    await w.start(1);
    // The account's answer about nonce 0 is on its way when the refusal comes in.
    const { provider } = w.node;
    const read = provider.callContract.bind(provider);
    provider.callContract = (async (...args: Parameters<typeof read>) => {
      const answer = await read(...args);
      if (args[0].entrypoint === 'is_valid_outside_execution_nonce') await Bun.sleep(10);
      return answer;
    }) as typeof read;
    void w.start(1);
    await turn();
    w.sends[0]!.fail(refused());
    await Bun.sleep(40);
    expect(w.offsets()).toEqual([0, 0]);
    expect(w.errors.map((e) => e.code)).toEqual(['RATE_LIMITED']);
  });

  test('random answers: no nonce is signed while another call holds it, and every call lands', async () => {
    let seed = 11;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let round = 0; round < 15; round++) {
      const maxCalls = 1 + Math.floor(random() * 12);
      const holding = new Set<bigint>();
      const node = fakeNode({ maxCalls });
      let landed = 0;
      const w = await burst(maxCalls, {
        provider: node.provider,
        sponsor: async (call) => {
          const nonce = BigInt((call.calldata as string[])[1]!);
          expect(holding.has(nonce)).toBe(false);
          holding.add(nonce);
          const refuse = random() < 0.4;
          await Bun.sleep(random() * 3);
          if (refuse) {
            holding.delete(nonce);
            throw refused();
          }
          node.state.used.add(nonce);
          landed++;
          return '0xabc';
        },
      });
      const untilSent = async (): Promise<unknown> =>
        w.wallet.execute(move()).catch((e) => (e.code === 'RATE_LIMITED' ? untilSent() : Promise.reject(e)));
      await Promise.all(Array.from({ length: maxCalls }, untilSent));
      expect(landed).toBe(maxCalls);
      await expect(w.wallet.execute(move())).rejects.toMatchObject({ code: 'SESSION_EXHAUSTED' });
    }
  });
});

describe('the connection changes during a burst', () => {
  test('a renewal under the same key and deadline: late answers leave the renewed place and terms alone', async () => {
    const w = await burst(5);
    await w.start(3);
    // The renewal another page of the app stored, and its new range on the account.
    storeConnection(connectionOf(500), w.store);
    w.node.state.base = 5000n;
    w.sends[2]!.fail(refused());
    w.sends[0]!.fail(lost());
    await turn();
    expect(loadConnection(w.store)).toEqual(connectionOf(500));

    // The wallet still holds the old connection. It signs on the new range and keeps the new terms.
    await w.start(1);
    expect(w.sends.at(-1)!.offset).toBe(0);
    expect(loadConnection(w.store)!.session).toMatchObject({ maxCalls: 500, nonces: { base: '0x1388', next: 1 } });
    w.sends[1]!.fail(refused());
    await turn();
    expect(loadConnection(w.store)!.session.nonces).toMatchObject({ base: '0x1388', next: 1 });
    await w.start(1);
    expect(w.sends.at(-1)!.offset).toBe(1);
  });

  test('a renewal stored while a call is being prepared on the old base is not overwritten', async () => {
    const w = await burst(5);
    const { provider } = w.node;
    const read = provider.callContract.bind(provider);
    provider.callContract = (async (...args: Parameters<typeof read>) => {
      if (args[0].entrypoint === 'is_valid_outside_execution_nonce') storeConnection(connectionOf(500), w.store);
      return read(...args);
    }) as typeof read;
    storeConnection(connectionOf(5), w.store);
    await w.start(1);
    expect(w.offsets()).toEqual([0]);
    expect(loadConnection(w.store)).toEqual(connectionOf(500));
  });

  test('a smaller old session that is used up on the new range does not mark the renewed one', async () => {
    const w = await burst(1);
    storeConnection(connectionOf(500), w.store);
    w.node.state.base = 5000n;
    w.land(0);
    await w.start(1);
    expect(w.errors.map((e) => e.code)).toEqual(['SESSION_EXHAUSTED']);
    expect(loadConnection(w.store)!.session.nonces?.exhausted).toBeUndefined();
    const renewed = new KamuiWallet(w.options);
    await renewed.resume();
    await w.start(1, renewed);
    expect(w.offsets()).toEqual([1]);
  });

  test('calls of a renewed session do not wait for the last sends of the old one', async () => {
    const w = await burst(1);
    await w.start(2);
    expect(w.sends).toHaveLength(1);
    storeConnection(connectionOf(5, { validUntil: FUTURE + 60 }), w.store);
    w.node.state.base = 5000n;
    const renewed = new KamuiWallet(w.options);
    await renewed.resume();
    await w.start(2, renewed);
    expect(w.offsets().slice(1)).toEqual([0, 1]);
  });

  test('disconnected or connected anew: a late answer does not bring the old session back', async () => {
    const w = await burst(5);
    await w.start(3);
    w.wallet.disconnect();
    w.sends[0]!.ok();
    w.sends[1]!.fail(refused());
    await turn();
    expect(loadConnection(w.store)).toBeNull();
    const fresh = connectionOf(5, { publicKey: '0x99', privateKey: '0x98' });
    storeConnection(fresh, w.store);
    w.sends[2]!.fail(lost());
    await turn();
    expect(loadConnection(w.store)).toEqual(fresh);
  });
});

describe('a call that cannot be prepared', () => {
  test('fails alone: a bad window takes no nonce and the calls after it go out', async () => {
    const w = await burst(5);
    const bad = w.wallet.execute(move(), { validFor: -1 });
    const good = w.start(2);
    await expect(bad).rejects.toThrow('validFor must be a positive number');
    await good;
    expect(w.offsets()).toEqual([0, 1]);
  });

  test('a node that is down fails the calls of that moment only', async () => {
    const w = await burst(5);
    await w.start(1);
    w.node.state.down = true;
    await w.start(2);
    expect(w.errors.map((e) => e.message)).toEqual(['node unreachable', 'node unreachable']);
    w.node.state.down = false;
    await w.start(1);
    expect(w.offsets()).toEqual([0, 1]);
  });
});
