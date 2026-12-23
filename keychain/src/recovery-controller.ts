// Show and cancel a pending recovery: the rules, without the page. What a cancel does and when it
// counts as done, and how a change of the owners made in this browser is told from one made
// elsewhere. recovery-notice.ts draws it and supplies the network and the vault.
import { hash, type Call } from 'starknet';
import { ownerCommitment, ownerKey } from '../../sdk/src';
import type { PendingRecoveries, RecoveryPhase } from '../../sdk/src/pending-recovery';
import { sameFelt, shortStringFelt } from '../../sdk/src/utils';
import type { CancelledRecovery } from './vault';

/** `override`: started by a sign-in in another app. `guardians`: approved by the guardians. */
export type RecoveryKind = 'override' | 'guardians';
export type KnownRecoveries = Extract<PendingRecoveries, { state: 'known' }>;
export type LiveRecovery = { kind: RecoveryKind; phase: Exclude<RecoveryPhase, { state: 'none' }> };

/** What waits, the earlier date first. */
export function liveRecoveries(state: KnownRecoveries): LiveRecovery[] {
  const live: LiveRecovery[] = [];
  for (const kind of ['override', 'guardians'] as const) {
    const phase = state[kind];
    if (phase.state !== 'none') live.push({ kind, phase });
  }
  return live.sort((a, b) => a.phase.readyAt - b.phase.readyAt);
}

/**
 * Whether the owners changed, from elsewhere, since the record. A state from an earlier block than
 * the record's comes from a node that is behind, and says nothing.
 */
export const ownersChangedSince = (state: PendingRecoveries, record: CancelledRecovery | null): boolean =>
  state.state === 'known' &&
  record !== null &&
  state.block.number >= (record.block ?? 0) &&
  !sameFelt(state.anchor, record.anchor);

/**
 * Whether the record is of a recovery that was cancelled. A receipt alone does not say so: the
 * account must have the same owners at a block that has the cancel.
 */
export const wasCancelled = (state: PendingRecoveries, record: CancelledRecovery): boolean =>
  record.outcome === 'cancelled' ||
  (record.landedIn !== undefined &&
    state.state === 'known' &&
    state.block.number >= record.landedIn &&
    sameFelt(state.anchor, record.anchor));

/** The record once the account page showed `state`: a change of the owners is said once. */
export function afterShown(state: PendingRecoveries, record: CancelledRecovery): CancelledRecovery {
  if (state.state !== 'known') return record;
  const { landedIn, ...rest } = record;
  if (ownersChangedSince(state, record)) {
    // Whoever added that owner, the next change is another one.
    const outcome = record.outcome === 'completed' ? undefined : record.outcome;
    return { ...rest, outcome, anchor: state.anchor, block: state.block.number };
  }
  if (landedIn === undefined || !wasCancelled(state, record)) return record;
  return { ...rest, outcome: 'cancelled', block: state.block.number };
}

export type OwnerChange = { what: 'added' | 'removed'; key: string };

/** The owners anchor after `change`, the `counter`-th of the account (`_changed` in contracts/src/owners.cairo). */
export const anchorAfter = (anchor: string, { what, key }: OwnerChange, counter: bigint): string =>
  hash.computePoseidonHashOnElements([
    shortStringFelt('kamui.owners'),
    anchor,
    shortStringFelt(what),
    key,
    `0x${counter.toString(16)}`,
  ]);

type AccountEvent = { from_address: string; keys: string[] };

/** The changes of the account's owners in one transaction, in order, from its events. */
export function ownerChangesIn(events: readonly AccountEvent[], account: string): OwnerChange[] {
  const own = events.filter((event) => sameFelt(event.from_address, account));
  const is = (event: AccountEvent | undefined, name: string) =>
    event !== undefined && BigInt(event.keys[0] ?? 0) === hash.starknetKeccak(name);
  return own.flatMap((event, index): OwnerChange[] => {
    if (is(event, 'OwnerAdded')) return [{ what: 'added', key: event.keys[1]! }];
    // An owner replaced by a new one is announced right before it, and is no change of its own.
    if (!is(event, 'OwnerRemoved') || is(own[index + 1], 'OwnerAdded')) return [];
    return [{ what: 'removed', key: event.keys[1]! }];
  });
}

/**
 * Whether the recovery the user saw was completed, and is all that changed the owners since:
 * `owners` and `counter` are the account's now. False when it cannot be told.
 */
export function completedRecovery(
  kind: RecoveryKind,
  seen: KnownRecoveries,
  now: KnownRecoveries,
  owners: readonly { kind: string; pubkey: string[] }[],
  counter: bigint,
): boolean {
  return owners.some((owner) => {
    const key = ownerKey(owner.kind, owner.pubkey);
    const added =
      kind === 'override'
        ? sameFelt(hash.computePoseidonHashOnElements([key, seen.anchor]), seen.overrideCommitment)
        : sameFelt(ownerCommitment(owner.kind, owner.pubkey), seen.guardiansCommitment);
    return added && sameFelt(anchorAfter(seen.anchor, { what: 'added', key }, counter), now.anchor);
  });
}

export type CancelPorts = {
  read(): Promise<PendingRecoveries>;
  sign(kind: RecoveryKind): Promise<Call>;
  /** Sends the signed call and answers with the transaction hash. */
  send(call: Call): Promise<string>;
  /** The block that holds the transaction, once it was accepted and succeeded. */
  settledIn(transaction: string): Promise<number>;
  mayHaveBeenSent(error: unknown): boolean;
  /** `completedRecovery`, with what it needs read from the account. False when that cannot be read. */
  completed(kind: RecoveryKind, seen: KnownRecoveries, now: KnownRecoveries): Promise<boolean>;
  pause(): Promise<void>;
  load(): Promise<CancelledRecovery | null>;
  /** Null removes the record. */
  save(record: CancelledRecovery | null): Promise<void>;
};

/** How often the account is read again after a cancel, a pause apart. */
const REREADS = 10;
/** How often after a send whose outcome is not known. */
const UNCERTAIN_REREADS = 5;

export const CANCEL_UNCERTAIN =
  'Kamui could not confirm the cancellation, so it may or may not have gone through. Wait a minute, then press "Cancel this recovery" again: Kamui checks first.';
export const CANCEL_UNREAD =
  'The cancellation went through, but Kamui could not read your account again to check it. Reload this page in a minute.';

const readyAtOf = (state: KnownRecoveries, kind: RecoveryKind): number | null => {
  const phase = state[kind];
  return phase.state === 'none' ? null : phase.readyAt;
};

/**
 * What to remember of a cancel, on top of an `earlier` record. A change of the owners that was not
 * shown yet stays to be shown, and a record made after the page the user saw keeps its owners.
 */
function nextRecord(
  seen: KnownRecoveries,
  earlier: CancelledRecovery | null,
  about: Omit<CancelledRecovery, 'anchor'> & { block: number },
): CancelledRecovery {
  const override = about.override || earlier?.override === true;
  const newer = (earlier?.block ?? 0) > seen.block.number;
  if (earlier && (ownersChangedSince(seen, earlier) || (newer && !sameFelt(earlier.anchor, seen.anchor))))
    return { ...earlier, override };
  return { ...about, override, anchor: seen.anchor, block: Math.max(about.block, earlier?.block ?? 0) };
}

/**
 * Cancels recoveries of one account. A signed cancel whose outcome is not known is kept while its
 * window is open and sent again as it is: the account takes its nonce once.
 */
export function recoveryCanceller(ports: CancelPorts) {
  /** With the date of the recovery each was signed for: another one needs a call of its own. */
  const unsettled = new Map<RecoveryKind, { call: Call; readyAt: number | null }>();

  /**
   * The state once the recovery the user saw is not in it, or null. Only a block from `from` on
   * counts, never one before the page the user saw: a node that is behind does not know the
   * recovery yet. Another one, started since, is not the one the user saw.
   */
  async function gone(
    kind: RecoveryKind,
    seen: KnownRecoveries,
    tries: number,
    from = 0,
  ): Promise<KnownRecoveries | null> {
    for (let left = tries; left > 0; left--) {
      const state = await ports.read();
      if (state.state === 'known' && state.block.number >= Math.max(from, seen.block.number)) {
        const readyAt = readyAtOf(state, kind);
        if (readyAt === null || readyAt !== readyAtOf(seen, kind)) return state;
      }
      if (left > 1) await ports.pause();
    }
    return null;
  }

  async function submit(kind: RecoveryKind, seen: KnownRecoveries, earlier: CancelledRecovery | null): Promise<number> {
    const kept = unsettled.get(kind)?.call;
    // Outside execution calldata: caller, nonce, execute_after, execute_before, calls.
    const open = kept && Number(BigInt((kept.calldata as string[])[3]!)) > Date.now() / 1000;
    // A dismissed passkey prompt throws here: nothing was sent, and the box stays.
    const call = open ? kept : await ports.sign(kind);
    if (!open) unsettled.delete(kind);
    // The page may be closed before the outcome is known: the owners are remembered from here on.
    if (!earlier)
      await ports.save({
        at: seen.block.timestamp,
        anchor: seen.anchor,
        block: seen.block.number,
        override: false,
      });
    try {
      return await ports.settledIn(await ports.send(call));
    } catch (error) {
      if (ports.mayHaveBeenSent(error)) unsettled.set(kind, { call, readyAt: readyAtOf(seen, kind) });
      throw error;
    }
  }

  /** Nothing was sent, so nothing is remembered: takes back what `submit` saved. */
  async function takeBack(earlier: CancelledRecovery | null): Promise<void> {
    if (earlier) return;
    const record = await ports.load();
    if (record && !record.outcome && record.landedIn === undefined) await ports.save(null);
  }

  /** Sends the cancel, and answers with the account once the recovery is gone from it, and whether the cancel went through. */
  async function carryOut(
    kind: RecoveryKind,
    seen: KnownRecoveries,
    earlier: CancelledRecovery | null,
  ): Promise<{ state: KnownRecoveries; landed: boolean }> {
    let block: number;
    try {
      block = await submit(kind, seen, earlier);
    } catch (error) {
      // Refused because it is no longer there, or sent although the answer was lost.
      const uncertain = unsettled.has(kind);
      const state = await gone(kind, seen, uncertain ? UNCERTAIN_REREADS : 1);
      if (state) return { state, landed: false };
      if (!uncertain) await takeBack(earlier);
      throw uncertain ? new Error(CANCEL_UNCERTAIN, { cause: error }) : error;
    }
    unsettled.delete(kind);
    // The page may be closed before the account is read again.
    await ports.save(
      nextRecord(seen, earlier, {
        at: seen.block.timestamp,
        block: seen.block.number,
        override: kind === 'override',
        landedIn: block,
      }),
    );
    const state = await gone(kind, seen, REREADS, block);
    if (!state) throw new Error(CANCEL_UNREAD);
    return { state, landed: true };
  }

  /**
   * Cancels the recovery the user saw, and answers with the account as it is afterwards. The
   * recovery is cancelled only if that state shows none of its kind and the owners it had before
   * (`cancelled`): the account accepts a cancel that finds nothing, so a receipt proves nothing.
   */
  return async function cancel(
    kind: RecoveryKind,
    seen: KnownRecoveries,
  ): Promise<{ state: KnownRecoveries; cancelled: boolean }> {
    if (unsettled.has(kind) && unsettled.get(kind)!.readyAt !== readyAtOf(seen, kind)) unsettled.delete(kind);
    const earlier = await ports.load();
    // It may have been cancelled or completed since the page was drawn: from another tab or
    // device, or by an earlier attempt from here. An unreadable account does not stop a cancel.
    const already = await gone(kind, seen, 1);
    const { state, landed } = already ? { state: already, landed: false } : await carryOut(kind, seen, earlier);
    unsettled.delete(kind);
    const sameOwners = sameFelt(state.anchor, seen.anchor);
    const none = state[kind].state === 'none';
    // A new recovery takes the place of one that waits, so without a receipt it proves no cancel.
    const done = sameOwners && (none || landed);
    const completed = !sameOwners && (await ports.completed(kind, seen, state));
    const { timestamp, number } = done ? state.block : seen.block;
    await ports.save(
      nextRecord(seen, earlier, {
        at: timestamp,
        block: number,
        override: done && kind === 'override',
        outcome: done ? 'cancelled' : completed ? 'completed' : undefined,
      }),
    );
    return { state, cancelled: sameOwners && none };
  };
}

/** The owners anchor right before and right after a change made in this browser, and the block that has it. */
export type OwnChange = { before: string; after: string; block: number };

/**
 * After a change made in this browser, moves the remembered anchor along with it, so the change
 * is not announced as somebody else's. `change` is null when it cannot be told from another one.
 * A remembered anchor that is not the one before means another change came first, and is left for
 * the page to announce; a record from that block or a later one knows the change already.
 */
export async function followOwnChange(
  ports: Pick<CancelPorts, 'load' | 'save'>,
  change: (remembered: string) => Promise<OwnChange | null>,
): Promise<void> {
  const remembered = await ports.load();
  if (!remembered) return;
  const made = await change(remembered.anchor);
  // Read again: the account may have been shown, or another tab may have cancelled, meanwhile.
  const record = await ports.load();
  if (!made || !record || (record.block ?? 0) >= made.block) return;
  if (sameFelt(made.before, made.after) || !sameFelt(made.before, record.anchor)) return;
  await ports.save({ ...record, anchor: made.after, block: made.block });
}
