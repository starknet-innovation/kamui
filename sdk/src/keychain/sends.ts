// Sponsored calls of one session that are on their way at the same time, for `KamuiWallet`. Not
// exported from the package.
//
// The account takes the nonces of `[base, base + maxCalls)` in any order, so only choosing one and
// signing has to happen one call at a time; the sends overlap. While a call is on its way the chain
// still reports its nonce as free, so what this page signed is remembered here (a hold) and a held
// nonce is never handed out again, whatever the hint or the gap scan says. A hold ends when:
//
//   - the sponsor refused the call for certain: the nonce is the next one to be used;
//   - the account reports the nonce used;
//   - the chain's own time has passed the call's `executeBefore`: it can no longer land.
//
// A send that succeeded or whose outcome is unknown therefore keeps its hold.
import type { Call, ProviderInterface } from 'starknet';
import { SPONSOR_ERRORS } from '../errors.js';
import { searchSessionNonce, sessionOutsideExecution, sessionWindow, type SessionWindowOptions } from '../outside.js';
import { KamuiReader } from '../reader.js';
import { KamuiSponsorError } from '../service-error.js';
import { sameFelt } from '../utils.js';
import { loadConnection, storeConnection, type Connection, type KeyValueStore } from './storage.js';

type SessionNonces = NonNullable<Connection['session']['nonces']>;
type Hold = { offset: number; executeBefore: number; state: 'sending' | 'sent' | 'unknown' };
type Found = { offset: number; nonce: string; hint: number };
/** No nonce to give: for good (`used-up`), or until a call on its way is settled (`wait`), or for now. */
type NotFound = { none: 'used-up' | 'held' } | { none: 'wait'; settled: Promise<void> };

/** A signed call holding its nonce. Call `settle` once, with the send's error if it failed. */
export type PreparedSend = { call: Call; settle(error?: unknown): void };

// An earlier send of the same nonce may have gone through, though this attempt spent nothing.
const SENT_BEFORE = new Set(['SPONSOR_NONCE_IN_FLIGHT', 'SPONSOR_NONCE_USED']);
// `spent` is not a plain `false` for these, but they are only answered when nothing reached the pool.
const REFUSED_BEFORE_POOL = new Set(['REVERTED', 'RELAYER_UNFUNDED', 'RELAYER_VALIDATION_FAILED']);

/** Whether a failed send certainly put nothing on its way. Anything unknown is not certain. */
export function certainlyNotSent(error: unknown): boolean {
  if (!(error instanceof KamuiSponsorError) || SENT_BEFORE.has(error.code)) return false;
  return REFUSED_BEFORE_POOL.has(error.code) || SPONSOR_ERRORS[error.code]?.spent === false;
}

/** What this page knows of one nonce range. A renewal gives the session another base, so another range. */
class NonceRange {
  private next: number;
  /** The `next` last put on a connection: another value there is `sessionCall`'s. */
  private placed: number;
  /** The `maxCalls` up to which every nonce was seen used on the account. */
  private usedUpTo: number;
  private readonly held = new Map<number, Hold>();
  private readonly used = new Set<number>();
  /** Counts released holds: a search that ran while one was released has to look again. */
  private releases = 0;
  private waiting: (() => void)[] = [];

  constructor(
    readonly base: string,
    maxCalls: number,
    kept?: SessionNonces,
  ) {
    this.next = this.placed = kept?.next ?? 0;
    this.usedUpTo = kept?.exhausted ? maxCalls : -1;
    // Calls that an earlier page load signed and did not see settled.
    for (const [offset, executeBefore] of kept?.unsettled ?? [])
      this.held.set(offset, { offset, executeBefore, state: 'unknown' });
  }

  /** What a connection with this `maxCalls` remembers across page loads. */
  place(maxCalls: number): SessionNonces {
    const unsettled = [...this.held.values()]
      .filter((hold) => hold.state !== 'sent')
      .map((hold): [number, number] => [hold.offset, hold.executeBefore]);
    // After a refusal `next` can be behind calls that were sent and are not on chain yet. A page
    // that starts from this place does not know them, so it starts after them.
    this.placed = Math.max(this.next, ...[...this.held.keys()].map((offset) => offset + 1));
    return {
      base: this.base,
      next: this.placed,
      ...(maxCalls <= this.usedUpTo ? { exhausted: true } : {}),
      ...(unsettled.length > 0 ? { unsettled } : {}),
    };
  }

  /** The app may have used `sessionCall` on the wallet's connection in between. */
  catchUp(next: number): void {
    if (next !== this.placed) this.next = Math.max(this.next, next);
  }

  /** A nonce the account reports free and no call of this page holds. One search at a time. */
  async find(reader: KamuiReader, provider: ProviderInterface, maxCalls: number): Promise<Found | NotFound> {
    if (maxCalls <= this.usedUpTo) return { none: 'used-up' };
    for (;;) {
      const { releases, next: hint } = this;
      const found = await searchSessionNonce(this.withoutHeld(reader), BigInt(this.base), maxCalls, 0, { hint });
      if (found) return { ...found, hint };
      if (this.releases !== releases) continue;
      if (this.held.size === 0) {
        // A used nonce stays used: this range is full until a renewal changes the base.
        this.usedUpTo = maxCalls;
        return { none: 'used-up' };
      }
      await this.releaseExpired(provider);
      if (this.releases !== releases) continue;
      return this.sending()
        ? { none: 'wait', settled: new Promise((resolve) => this.waiting.push(resolve)) }
        : { none: 'held' };
    }
  }

  hold({ offset, hint }: Found, executeBefore: number): Hold {
    const hold: Hold = { offset, executeBefore, state: 'sending' };
    this.held.set(offset, hold);
    // A refusal during the search may have moved `next` back; that nonce is then the next one.
    if (this.next === hint) this.next = offset + 1;
    return hold;
  }

  settle(hold: Hold, outcome: 'sent' | 'unknown' | 'refused'): void {
    if (outcome === 'refused') this.release(hold);
    else hold.state = outcome;
    if (!this.sending()) this.wake();
  }

  private withoutHeld(reader: KamuiReader): Pick<KamuiReader, 'isOutsideNonceAvailable'> {
    return {
      isOutsideNonceAvailable: async (nonce) => {
        const offset = Number(BigInt(nonce) - BigInt(this.base));
        if (this.used.has(offset)) return false;
        if (await reader.isOutsideNonceAvailable(nonce)) return !this.held.has(offset);
        this.used.add(offset);
        this.held.delete(offset);
        return false;
      },
    };
  }

  /** The account wants block time before `executeBefore`, and block time never goes back. */
  private async releaseExpired(provider: ProviderInterface): Promise<void> {
    let now: number;
    try {
      now = (await provider.getBlock('latest')).timestamp;
    } catch {
      return; // Without the chain's time nothing is known to have expired.
    }
    for (const hold of [...this.held.values()]) if (hold.executeBefore <= now) this.release(hold);
  }

  private release(hold: Hold): void {
    // The hold may be gone (used on chain, expired) and the nonce held by a later call.
    if (this.held.get(hold.offset) !== hold) return;
    this.held.delete(hold.offset);
    this.next = Math.min(this.next, hold.offset);
    this.releases++;
    this.wake();
  }

  private sending(): boolean {
    return [...this.held.values()].some((hold) => hold.state === 'sending');
  }

  private wake(): void {
    for (const resolve of this.waiting.splice(0)) resolve();
  }
}

/** The calls of one session key: nonce choice and signing in order, one at a time. */
export class SessionSends {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly ranges = new Map<bigint, NonceRange>();

  constructor(private readonly store: KeyValueStore) {}

  /**
   * Signs `calls` with a nonce of its own, in the order of the calls to this function. When the
   * only nonces left are on their way, waits for those sends: a refused one gives its nonce back.
   * `used-up` is for good, `held` until the calls still on their way have landed or expired.
   */
  async prepare(
    connection: Connection,
    calls: Call[],
    provider: ProviderInterface,
    window: SessionWindowOptions,
  ): Promise<PreparedSend | 'used-up' | 'held'> {
    for (;;) {
      const turn = () => this.sign(connection, calls, provider, window);
      const signed = this.queue.then(turn);
      // A failure (a node that is down, a window that cannot be signed) is this call's own.
      this.queue = signed.catch(() => {});
      const result = await signed;
      if (!('none' in result)) return result;
      if (result.none !== 'wait') return result.none;
      // Outside the queue: a call on a renewed session has nonces and does not wait for these.
      await result.settled;
    }
  }

  private async sign(
    connection: Connection,
    calls: Call[],
    provider: ProviderInterface,
    options: SessionWindowOptions,
  ): Promise<PreparedSend | NotFound> {
    const { session, account, chainId } = connection;
    const before = this.stored(connection);
    const reader = new KamuiReader(provider, account);
    const base = await reader.sessionNonceBase(session.publicKey);
    const range = this.range(base, connection);
    const found = await range.find(reader, provider, session.maxCalls);
    if ('none' in found) {
      this.remember(connection, range, before);
      return found;
    }
    const window = sessionWindow(session, options);
    const call = sessionOutsideExecution({ chainId, account, calls, session, nonce: found.nonce, window });
    const hold = range.hold(found, window.executeBefore);
    // Before the send: a page that goes away now must not sign this nonce again when it is back.
    this.remember(connection, range, before);
    return {
      call,
      settle: (error) => {
        range.settle(hold, error === undefined ? 'sent' : certainlyNotSent(error) ? 'refused' : 'unknown');
        this.remember(connection, range);
      },
    };
  }

  private range(base: string, { session }: Connection): NonceRange {
    const kept = session.nonces && sameFelt(session.nonces.base, base) ? session.nonces : undefined;
    let range = this.ranges.get(BigInt(base));
    if (!range) this.ranges.set(BigInt(base), (range = new NonceRange(base, session.maxCalls, kept)));
    if (kept) range.catchUp(kept.next);
    return range;
  }

  /** The stored connection for the same session key and deadline, as `saveConnection` compares them. */
  private stored({ session }: Connection): Connection | null {
    const stored = loadConnection(this.store);
    return stored &&
      sameFelt(stored.session.publicKey, session.publicKey) &&
      stored.session.validUntil === session.validUntil
      ? stored
      : null;
  }

  /**
   * Puts the range's place on `connection` and in the store. Only the place is written, never the
   * connection: a renewal can keep the key and the deadline, and the stored one is then newer.
   * After signing (`before` given) the base was just read, so it replaces another base unless the
   * store changed meanwhile. A send that settles late only updates a place on its own base.
   */
  private remember(connection: Connection, range: NonceRange, before?: Connection | null): void {
    const onBase = ({ session }: Connection) =>
      session.nonces !== undefined && sameFelt(session.nonces.base, range.base);
    if (before !== undefined || onBase(connection))
      connection.session.nonces = range.place(connection.session.maxCalls);
    try {
      const stored = this.stored(connection);
      if (!stored || !(onBase(stored) || (before && sameTerms(before, stored)))) return;
      stored.session.nonces = range.place(stored.session.maxCalls);
      storeConnection(stored, this.store);
    } catch {
      // A full or blocked store loses the place, which costs a search on the next page load. The call goes on.
    }
  }
}

const sameTerms = (a: Connection, b: Connection): boolean => {
  const terms = ({ session }: Connection) => JSON.stringify([session.maxCalls, session.calls, session.nonces?.base]);
  return terms(a) === terms(b);
};

// Per store, which is per page: every wallet of a page on the same session takes its nonces here.
const pages = new WeakMap<KeyValueStore, Map<string, SessionSends>>();

export function sessionSends(connection: Connection, store: KeyValueStore): SessionSends {
  let sessions = pages.get(store);
  if (!sessions) pages.set(store, (sessions = new Map()));
  const key = [connection.chainId, connection.account, connection.session.publicKey].map(BigInt).join(':');
  let sends = sessions.get(key);
  if (!sends) sessions.set(key, (sends = new SessionSends(store)));
  return sends;
}
