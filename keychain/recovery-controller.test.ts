// Show and cancel a pending recovery: when a cancel counts as done, and whose change of the owners it was.
import { expect, test } from 'bun:test';
import { hash, type Call } from 'starknet';
import { OWNER_KINDS, ownerCommitment, ownerKey } from '../sdk/src';
import { recoveryPhase } from '../sdk/src/pending-recovery';
import {
  CANCEL_UNCERTAIN,
  CANCEL_UNREAD,
  afterShown,
  anchorAfter,
  completedRecovery,
  followOwnChange,
  liveRecoveries,
  ownerChangesIn,
  ownersChangedSince,
  recoveryCanceller,
  wasCancelled,
  type CancelPorts,
  type KnownRecoveries,
} from './src/recovery-controller';
import { timeLeft } from './src/time';
import type { CancelledRecovery } from './src/vault';

const NOW = 2_000_000_000;
const DAY = 86_400;
const live = recoveryPhase(true, NOW + 6 * DAY, NOW);
const none = recoveryPhase(false, 0, NOW);

function account(changes: Partial<KnownRecoveries> = {}): KnownRecoveries {
  return {
    state: 'known',
    override: live,
    guardians: none,
    guardiansNewKind: '0x0',
    overrideCommitment: '0x0',
    guardiansCommitment: '0x0',
    anchor: '0xa',
    block: { number: 10, timestamp: NOW },
    ...changes,
  };
}

/** Ports over a script of reads; the last one repeats. */
function world(reads: (KnownRecoveries | { state: 'unknown' })[], changes: Partial<CancelPorts> = {}) {
  const log = { signed: 0, sent: [] as Call[], saved: [] as (CancelledRecovery | null)[] };
  let stored: CancelledRecovery | null = null;
  const ports: CancelPorts = {
    read: async () => (reads.length > 1 ? reads.shift()! : reads[0]!),
    sign: async () => {
      log.signed++;
      const before = Math.floor(Date.now() / 1000) + 600;
      return {
        contractAddress: '0x1',
        entrypoint: 'execute',
        calldata: ['0x0', `0x${log.signed}`, '0x0', String(before)],
      };
    },
    send: async (call) => {
      log.sent.push(call);
      return '0xbbb';
    },
    settledIn: async () => 11,
    mayHaveBeenSent: (error) => (error as Error).message === 'lost',
    completed: async () => false,
    pause: async () => {},
    load: async () => stored,
    save: async (record) => {
      stored = record;
      log.saved.push(record);
    },
    ...changes,
  };
  return { ports, log, store: (record: CancelledRecovery) => (stored = record), stored: () => stored };
}
const at11 = { number: 11, timestamp: NOW + 5 };
const at9 = { number: 9, timestamp: NOW - 5 };
const seenRecord = { at: NOW, anchor: '0xa', block: 10 };

test('a cancel is done once a block that has it shows nothing waiting and the same owners', async () => {
  const { ports, log, stored } = world([
    account(),
    account(),
    { state: 'unknown' },
    account({ override: none, block: at11 }),
  ]);
  const outcome = await recoveryCanceller(ports)('override', account());
  expect(outcome.cancelled).toBe(true);
  expect(outcome.state.block.number).toBe(11);
  expect(log.sent).toHaveLength(1);
  expect(stored()).toEqual({ at: NOW + 5, anchor: '0xa', block: 11, override: true, outcome: 'cancelled' });
});

test('an earlier block that shows nothing waiting is not enough after a receipt', async () => {
  const { ports } = world([
    account(),
    account({ override: none }),
    account({ override: none, anchor: '0xb', block: at11 }),
  ]);
  const outcome = await recoveryCanceller(ports)('override', account());
  expect(outcome.cancelled).toBe(false);
});

test('completed just before the cancel: not cancelled, and the owners before are what is remembered', async () => {
  for (const completed of [true, false]) {
    const reads = [account(), account({ override: none, anchor: '0xb', block: at11 })];
    const { ports, stored } = world(reads, { completed: async () => completed });
    const outcome = await recoveryCanceller(ports)('override', account());
    expect(outcome.cancelled).toBe(false);
    expect(ownersChangedSince(outcome.state, stored())).toBe(true);
    expect(wasCancelled(outcome.state, stored()!)).toBe(false);
    expect(stored()).toEqual({ ...seenRecord, override: false, outcome: completed ? 'completed' : undefined });
  }
});

test('already gone when the button is pressed: nothing is signed or sent', async () => {
  const { ports, log } = world([account({ override: none })]);
  expect((await recoveryCanceller(ports)('override', account())).cancelled).toBe(true);
  expect(log.signed).toBe(0);
});

test('another recovery started since is shown, not taken for the cancelled one', async () => {
  const next = recoveryPhase(true, NOW + 7 * DAY, NOW + 5);
  const { ports, log, stored } = world([account(), account({ override: next, block: at11 })]);
  const outcome = await recoveryCanceller(ports)('override', account());
  expect(outcome.cancelled).toBe(false);
  expect(outcome.state.override).toEqual(next);
  expect(log.sent).toHaveLength(1);
  expect(stored()).toMatchObject({ override: true, outcome: 'cancelled' });
});

test('a refusal is passed on, and nothing is remembered', async () => {
  const { ports, stored } = world([account()], {
    send: async () => {
      throw new Error('refused');
    },
  });
  await expect(recoveryCanceller(ports)('override', account())).rejects.toThrow('refused');
  expect(stored()).toBeNull();
});

test('a guardian cancel refused because the recovery is gone counts what the account shows', async () => {
  const waiting = account({ override: none, guardians: live });
  const { ports, stored } = world([waiting, account({ override: none })], {
    send: async () => {
      throw new Error('refused');
    },
  });
  expect((await recoveryCanceller(ports)('guardians', waiting)).cancelled).toBe(true);
  expect(stored()!.override).toBe(false);
});

test('an uncertain send is kept and sent again as it is, never signed twice', async () => {
  let lost = 0;
  const { ports, log } = world([account()]);
  const cancel = recoveryCanceller({
    ...ports,
    send: async (call) => {
      log.sent.push(call);
      if (lost++ === 0) throw new Error('lost');
      throw new Error('duplicated nonce');
    },
  });
  await expect(cancel('override', account())).rejects.toThrow(CANCEL_UNCERTAIN);
  await expect(cancel('override', account())).rejects.toThrow(CANCEL_UNCERTAIN);
  expect(log.signed).toBe(1);
  expect(log.sent[1]).toEqual(log.sent[0]!);
});

test('an uncertain send that landed is found by reading the account', async () => {
  const { ports } = world([account(), account(), account({ override: none, block: at11 })], {
    send: async () => {
      throw new Error('lost');
    },
  });
  expect((await recoveryCanceller(ports)('override', account())).cancelled).toBe(true);
});

test('a dismissed passkey prompt sends nothing', async () => {
  const { ports, log } = world([account()], {
    sign: async () => {
      throw Object.assign(new Error('dismissed'), { name: 'NotAllowedError' });
    },
  });
  await expect(recoveryCanceller(ports)('override', account())).rejects.toThrow('dismissed');
  expect(log.sent).toEqual([]);
});

test('an account that cannot be read again is not reported as cancelled', async () => {
  const { ports, log, stored } = world([{ state: 'unknown' }]);
  await expect(recoveryCanceller(ports)('override', account())).rejects.toThrow(CANCEL_UNREAD);
  expect(log.sent).toHaveLength(1);
  // It landed, so it is remembered: as a cancel only once the account shows the same owners after it.
  const record = stored()!;
  expect(record).toEqual({ ...seenRecord, override: true, landedIn: 11 });
  expect(wasCancelled(account({ override: none }), record)).toBe(false);
  expect(wasCancelled(account({ override: none, block: at11 }), record)).toBe(true);
  const changed = account({ override: none, anchor: '0xb', block: at11 });
  expect(wasCancelled(changed, record)).toBe(false);
  expect(ownersChangedSince(changed, record)).toBe(true);
});

test('a second cancel does not hide a change of owners that was not shown yet', async () => {
  const { ports, stored, store } = world([account({ override: none })]);
  store({ at: 1, anchor: '0x9', override: false, outcome: 'cancelled' });
  await recoveryCanceller(ports)('override', account());
  expect(stored()).toEqual({ at: 1, anchor: '0x9', override: true, outcome: 'cancelled' });
});

test('a node behind the page the user saw never counts as cancelled', async () => {
  const behind = account({ override: none, block: at9 });
  // Read before the cancel: it is sent all the same.
  const first = world([behind, account({ override: none, block: at11 })]);
  expect((await recoveryCanceller(first.ports)('override', account())).cancelled).toBe(true);
  expect(first.log.sent).toHaveLength(1);
  // After a refusal, and after a send whose answer was lost.
  for (const [message, expected] of [
    ['refused', 'refused'],
    ['lost', CANCEL_UNCERTAIN],
  ] as const) {
    const { ports } = world([behind], {
      send: async () => {
        throw new Error(message);
      },
    });
    await expect(recoveryCanceller(ports)('override', account())).rejects.toThrow(expected);
  }
  // After a receipt from a block the page already had.
  const last = world([behind], { settledIn: async () => 9 });
  await expect(recoveryCanceller(last.ports)('override', account())).rejects.toThrow(CANCEL_UNREAD);
});

test('after a lost answer, another recovery is shown, and gets a cancel of its own', async () => {
  const next = recoveryPhase(true, NOW + 7 * DAY, NOW + 5);
  const reads: KnownRecoveries[] = [account()];
  let lost = true;
  const { ports, log, stored } = world(reads);
  const cancel = recoveryCanceller({
    ...ports,
    send: async (call) => {
      log.sent.push(call);
      if (lost) throw new Error('lost');
      reads[0] = account({ override: none, block: { number: 12, timestamp: NOW + 9 } });
      return '0xbbb';
    },
  });
  await expect(cancel('override', account())).rejects.toThrow(CANCEL_UNCERTAIN);
  lost = false;
  const other = account({ override: next, block: at11 });
  reads[0] = other;
  const outcome = await cancel('override', account());
  expect(outcome).toEqual({ state: other, cancelled: false });
  expect(log.sent).toHaveLength(1);
  // A new one can take the place of one that waits: that proves no cancel.
  expect(wasCancelled(other, stored()!)).toBe(false);
  expect(stored()!.override).toBe(false);
  expect((await cancel('override', other)).cancelled).toBe(true);
  expect(log.signed).toBe(2);
});

test('a kept cancel is not sent for another recovery the page shows meanwhile', async () => {
  const other = account({ override: recoveryPhase(true, NOW + 7 * DAY, NOW + 5), block: at11 });
  const reads: KnownRecoveries[] = [account()];
  const { ports, log } = world(reads, {
    send: async (call) => {
      log.sent.push(call);
      throw new Error('lost');
    },
  });
  const cancel = recoveryCanceller(ports);
  await expect(cancel('override', account())).rejects.toThrow(CANCEL_UNCERTAIN);
  reads[0] = other;
  await expect(cancel('override', other)).rejects.toThrow(CANCEL_UNCERTAIN);
  expect(log.sent[1]).not.toEqual(log.sent[0]!);
});

test('before a send, the owners are remembered, and nothing says that the user cancelled', async () => {
  let atSend: CancelledRecovery | null = null;
  const { ports, stored } = world([account()]);
  const send = async () => {
    atSend = stored();
    throw new Error('lost');
  };
  await expect(recoveryCanceller({ ...ports, send })('override', account())).rejects.toThrow(CANCEL_UNCERTAIN);
  expect(atSend!).toEqual({ ...seenRecord, override: false });
  expect(stored()).toEqual(atSend);
  expect(wasCancelled(account({ override: none, block: at11 }), stored()!)).toBe(false);
  expect(ownersChangedSince(account({ anchor: '0xb', block: at11 }), stored())).toBe(true);
});

test('a cancel is remembered at its receipt, before the account is read again', async () => {
  let atReread: CancelledRecovery | null = null;
  const { ports, stored } = world([]);
  let reads = 0;
  const read = async () => {
    if (reads++ === 0) return account();
    atReread ??= stored();
    return account({ override: none, block: at11 });
  };
  await recoveryCanceller({ ...ports, read })('override', account());
  expect(atReread!).toEqual({ ...seenRecord, override: true, landedIn: 11 });
});

test('a state from before the record is no change of the owners, and is not saved', async () => {
  const record: CancelledRecovery = { at: 1, anchor: '0xb', block: 11, override: true, outcome: 'cancelled' };
  expect(ownersChangedSince(account(), record)).toBe(false);
  expect(afterShown(account(), record)).toBe(record);
  expect(ownersChangedSince(account({ block: at11 }), record)).toBe(true);
  expect(afterShown(account({ block: at11 }), record)).toEqual({ ...record, anchor: '0xa' });
  // A record without a block, as they were first kept.
  const { block: _, ...old } = record;
  expect(ownersChangedSince(account(), old)).toBe(true);
  // A page drawn from a node that is behind does not take the record back.
  const { ports, store, stored } = world([account({ override: none, anchor: '0xb', block: at11 })]);
  store(record);
  await recoveryCanceller(ports)('override', account());
  expect(stored()).toMatchObject({ anchor: '0xb', block: 11 });
});

test('once shown, a completed recovery is not named again for the next change', () => {
  const record: CancelledRecovery = { ...seenRecord, override: false, outcome: 'completed' };
  const shown = afterShown(account({ override: none, anchor: '0xb', block: at11 }), record);
  expect(shown).toEqual({ at: NOW, anchor: '0xb', block: 11, override: false });
  const landed: CancelledRecovery = { ...seenRecord, override: true, landedIn: 11 };
  expect(afterShown(account({ override: none, block: at11 }), landed)).toEqual({
    at: NOW,
    anchor: '0xa',
    block: 11,
    override: true,
    outcome: 'cancelled',
  });
});

test('only a change that starts from the remembered owners, in a later block, is followed', async () => {
  const { ports, log, store } = world([]);
  await followOwnChange(ports, async () => {
    throw new Error('nothing is read without a record');
  });
  store({ at: 1, anchor: '0xa', block: 10, override: true });
  await followOwnChange(ports, async () => null);
  await followOwnChange(ports, async () => ({ before: '0xb', after: '0xc', block: 11 }));
  await followOwnChange(ports, async () => ({ before: '0xa', after: '0xa', block: 11 }));
  await followOwnChange(ports, async () => ({ before: '0xa', after: '0xb', block: 10 }));
  expect(log.saved).toEqual([]);
  await followOwnChange(ports, async () => ({ before: '0x0a', after: '0xb', block: 11 }));
  expect(log.saved).toEqual([{ at: 1, anchor: '0xb', block: 11, override: true }]);
});

test('what another tab saved while the change was read is not overwritten', async () => {
  const { ports, store, stored } = world([]);
  store({ at: 1, anchor: '0xa', block: 10, override: true });
  await followOwnChange(ports, async () => {
    store({ at: 2, anchor: '0xc', block: 12, override: true });
    return { before: '0xa', after: '0xb', block: 11 };
  });
  expect(stored()).toEqual({ at: 2, anchor: '0xc', block: 12, override: true });
});

test('the owner changes of a transaction, from its events', () => {
  const event = (name: string, key: string, from_address = '0x1') => ({
    from_address,
    keys: [`0x${hash.starknetKeccak(name).toString(16)}`, key],
  });
  const added = { what: 'added', key: '0x7' } as const;
  const removed = { what: 'removed', key: '0x8' } as const;
  // A passkey added and the device key removed, then an owner replaced by a new one.
  expect(
    ownerChangesIn([event('OwnerAdded', '0x7'), event('OwnerKind', '0x7'), event('OwnerRemoved', '0x8')], '0x01'),
  ).toEqual([added, removed]);
  expect(ownerChangesIn([event('OwnerRemoved', '0x8'), event('OwnerAdded', '0x7')], '0x1')).toEqual([added]);
  expect(ownerChangesIn([event('OwnerAdded', '0x7', '0x2'), event('SessionRevoked', '0x7')], '0x1')).toEqual([]);
});

test('a recovery was completed only if its own key is all that was added', () => {
  const owner = { kind: OWNER_KINDS.STARK, pubkey: ['0x777'] };
  const key = ownerKey(owner.kind, owner.pubkey);
  const seen = account({
    guardians: live,
    overrideCommitment: hash.computePoseidonHashOnElements([key, '0xa']),
    guardiansCommitment: ownerCommitment(owner.kind, owner.pubkey),
  });
  const after = anchorAfter('0xa', { what: 'added', key }, 4n);
  const now = account({ override: none, anchor: after, block: at11 });
  for (const kind of ['override', 'guardians'] as const) {
    expect(completedRecovery(kind, seen, now, [owner], 4n)).toBe(true);
    expect(completedRecovery(kind, seen, now, [], 4n)).toBe(false);
    expect(completedRecovery(kind, seen, { ...now, anchor: '0xb' }, [owner], 4n)).toBe(false);
    // Another key than the one the recovery was for.
    const other = { ...seen, overrideCommitment: '0x1', guardiansCommitment: '0x1' };
    expect(completedRecovery(kind, other, now, [owner], 4n)).toBe(false);
  }
});

test('both kinds are listed, the earlier date first', () => {
  const later = recoveryPhase(true, NOW + 7 * DAY, NOW);
  expect(liveRecoveries(account({ override: later, guardians: live })).map(({ kind }) => kind)).toEqual([
    'guardians',
    'override',
  ]);
  expect(liveRecoveries(account({ override: none }))).toEqual([]);
});

test('the time left is rounded down', () => {
  expect(timeLeft(NOW + 7 * DAY, NOW)).toBe('7 days');
  expect(timeLeft(NOW + 7 * DAY - 1, NOW)).toBe('6 days');
  expect(timeLeft(NOW + 3 * DAY, NOW)).toBe('3 days');
  expect(timeLeft(NOW + 3 * DAY - 1, NOW)).toBe('71 hours');
  expect(timeLeft(NOW + 3600, NOW)).toBe('1 hour');
  expect(timeLeft(NOW + 3599, NOW)).toBe('59 minutes');
  expect(timeLeft(NOW + 5, NOW)).toBe('1 minute');
});
