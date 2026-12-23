// Show and cancel a pending recovery, as the pages do it: the boxes above the account page and
// above the approval windows, the one click that cancels, and what is said afterwards. The rules
// are in recovery-controller.ts, the read in sdk/src/pending-recovery.ts.
import { hash } from 'starknet';
import { cancelGuardianRecoveryCall, KamuiReader, ownerKindName, sponsor } from '../../sdk/src';
import {
  cancelOverrideRecoveryCall,
  readPendingRecoveries,
  type PendingRecoveries,
} from '../../sdk/src/pending-recovery';
import { toHex } from '../../sdk/src/utils';
import { batchProvider, config, provider } from './context';
import { mayHaveBeenSent, short } from './explain';
import type { Signing } from './owner';
import {
  afterShown,
  anchorAfter,
  completedRecovery,
  followOwnChange,
  liveRecoveries,
  ownerChangesIn,
  ownersChangedSince,
  recoveryCanceller,
  wasCancelled,
  type KnownRecoveries,
  type LiveRecovery,
  type OwnChange,
  type RecoveryKind,
} from './recovery-controller';
import { accepted, acceptedReceipt } from './submissions';
import { localDay, localDayAndTime, localTime, timeLeft } from './time';
import { button, code, el, sameFelt, status, table, transactionLink } from './ui';
import { loadCancelledRecovery, saveCancelledRecovery, type AccountRecord, type CancelledRecovery } from './vault';

/** What was read for one account: its pending recoveries, and what this browser remembers of a cancel. */
export type RecoveryCheck = { state: PendingRecoveries; cancelled: CancelledRecovery | null };

/**
 * Reads both, within the reader's own limit. Never throws and changes nothing: start it beside
 * the other reads of a page.
 */
export async function checkRecovery(record: AccountRecord): Promise<RecoveryCheck> {
  const [state, cancelled] = await Promise.all([
    readPendingRecoveries(batchProvider, record.account, record.classHash),
    loadCancelledRecovery(record),
  ]);
  return { state, cancelled };
}

/** The first sentence about owners changed from elsewhere, also for the sign-in page. Null when there is nothing to say. */
export function ownersChangedSentence({ state, cancelled }: RecoveryCheck): string | null {
  if (!cancelled || !ownersChangedSince(state, cancelled)) return null;
  if (cancelled.outcome === 'completed')
    return 'The recovery finished before it could be cancelled, and an owner was added.';
  const since = cancelled.outcome === 'cancelled' ? 'Since you cancelled a recovery on' : 'Since';
  return `${since} ${localDay(cancelled.at)}, an owner was added or removed.`;
}

/** The account page showed this check: a change of the owners is said once. */
export async function ownersChangeShown(record: AccountRecord, { state, cancelled }: RecoveryCheck): Promise<void> {
  if (!cancelled) return;
  const next = afterShown(state, cancelled);
  if (next !== cancelled) await saveCancelledRecovery(record, next);
}

const pause = () => new Promise<void>((resolve) => setTimeout(resolve, config.pollMs));
const within = <T>(limitMs: number, work: Promise<T>, otherwise: T) =>
  Promise.race([work, new Promise<T>((resolve) => setTimeout(() => resolve(otherwise), limitMs))]);

/** How many times the changes of the owners were counted, at a block (its number as a decimal string) or now. */
async function ownersCounter(account: string, block?: string): Promise<bigint> {
  const key = toHex(hash.starknetKeccak('Owners_counter'));
  const stored = (await provider.getStorageAt(account, key, block)) as unknown as string | { value: string };
  return BigInt(typeof stored === 'string' ? stored : stored.value);
}

/** How often a block the node does not have yet is asked for, a pause apart. */
const BLOCK_TRIES = 5;
async function onceTheNodeHasIt<T>(read: () => Promise<T>): Promise<T> {
  for (let left = BLOCK_TRIES; ; left--) {
    try {
      return await read();
    } catch (error) {
      if (left <= 1) throw error;
      await pause();
    }
  }
}

/** The change a transaction made, or null when it made none or its block holds another one too. */
async function changeBy(transaction: string, account: string): Promise<OwnChange | null> {
  const receipt = (await acceptedReceipt(transaction)) as {
    block_number?: number;
    events?: Parameters<typeof ownerChangesIn>[0];
  };
  const block = receipt.block_number;
  const changes = ownerChangesIn(receipt.events ?? [], account);
  if (block === undefined || changes.length === 0) return null;
  const reader = new KamuiReader(provider, account);
  // starknet.js reads a decimal string as a block number.
  const [before, counter, after] = await onceTheNodeHasIt(() =>
    Promise.all([
      reader.ownersAnchor(String(block - 1)),
      ownersCounter(account, String(block - 1)),
      reader.ownersAnchor(String(block)),
    ]),
  );
  const expected = changes.reduce(
    (anchor, change, index) => anchorAfter(anchor, change, counter + BigInt(index + 1)),
    before,
  );
  return sameFelt(expected, after) ? { before, after, block } : null;
}

/** The change that added `key` to the remembered owners, or null when that is not all that changed. */
async function changeAdding(key: string, account: string, remembered: string): Promise<OwnChange | null> {
  const reader = new KamuiReader(provider, account);
  return onceTheNodeHasIt(async () => {
    const block = await provider.getBlockNumber();
    const [counter, after] = await Promise.all([
      ownersCounter(account, String(block)),
      reader.ownersAnchor(String(block)),
    ]);
    // The key is an owner, so a node that shows the owners from before is behind.
    if (sameFelt(after, remembered)) throw new Error('The node does not have the change yet.');
    return sameFelt(anchorAfter(remembered, { what: 'added', key }, counter), after)
      ? { before: remembered, after, block }
      : null;
  });
}

/** How long a page waits for it. The login it follows is stored before. */
const OWN_CHANGE_LIMIT_MS = 10_000;

/**
 * Called after a change made in this browser that may have changed the owners, and after what the
 * change needs stored is stored, so it is not announced as somebody else's. Told by its
 * transaction, or by the key it added for a sign-in that finished while no page was open. Never
 * throws and never takes long: at worst the change is announced.
 */
export async function ownChange(
  record: Pick<AccountRecord, 'account' | 'chainId'>,
  made: { transaction: string } | { addedKey: string },
): Promise<void> {
  const following = followOwnChange(
    { load: () => loadCancelledRecovery(record), save: (next) => saveCancelledRecovery(record, next) },
    (remembered) =>
      'transaction' in made
        ? changeBy(made.transaction, record.account)
        : changeAdding(made.addedKey, record.account, remembered),
  ).catch(() => {});
  await within(OWN_CHANGE_LIMIT_MS, following, undefined);
}

/** How long the page waits to learn whether a recovery was completed. */
const COMPLETED_LIMIT_MS = 3_000;
function wasCompleted(account: string, kind: RecoveryKind, seen: KnownRecoveries, now: KnownRecoveries) {
  const read = async () => {
    const [owners, counter] = await Promise.all([
      new KamuiReader(provider, account).ownersDetailed(),
      ownersCounter(account),
    ]);
    return completedRecovery(kind, seen, now, owners, counter);
  };
  return within(
    COMPLETED_LIMIT_MS,
    read().catch(() => false),
    false,
  );
}

/** The sign-in the account was made with, as the sentences name it. A passkey sign-in does not know which. */
function signInName(record: AccountRecord): string {
  const issuer = record.pepperFile?.iss;
  if (issuer === 'https://accounts.google.com') return 'Google';
  return issuer === 'https://appleid.apple.com' ? 'Apple' : 'Google or Apple';
}

/** Under the button of a recovery that waits after an earlier one was cancelled here. */
function againSentence(record: AccountRecord): string {
  const service = signInName(record);
  return `You cancelled one before. If you did not start this one either, stop using any app where you recently signed in with ${service}, and check your ${service} account for sign-ins you do not know.`;
}

const HEADINGS: Record<RecoveryKind, string> = {
  override: 'Someone is trying to recover this account',
  guardians: 'Your guardians are recovering this account',
};

const EVENTS: Record<RecoveryKind, string> = {
  override: 'PendingOverrideRecovery',
  guardians: 'GuardianRecoveryInitiated',
};
/** Pages of events read while looking for the one that started a recovery. */
const EVENT_PAGES = 40;

/** The event that started a recovery: its transaction and its data. Null when the node does not have it. */
async function startEvent(record: AccountRecord, { kind, phase }: LiveRecovery, block: KnownRecoveries['block']) {
  // Starknet makes less than one block a second, so this is before the start.
  const from = Math.max(0, block.number - (block.timestamp - phase.startedAt) - 100);
  let token: string | undefined;
  for (let page = 0; page < EVENT_PAGES; page++) {
    const answer = await provider.getEvents({
      address: record.account,
      from_block: { block_number: from },
      to_block: { block_number: block.number },
      keys: [[hash.getSelectorFromName(EVENTS[kind])]],
      chunk_size: 100,
      continuation_token: token,
    });
    const found = answer.events.find((event) => Number(BigInt(event.data.at(-1) ?? '0x0')) === phase.readyAt);
    if (found) return found;
    token = answer.continuation_token;
    if (!token) return null;
  }
  return null;
}

/** "Details": the new key, both times and the transaction. The event is looked up only when it is opened. */
function details(record: AccountRecord, live: LiveRecovery, state: KnownRecoveries): HTMLElement {
  const node = el('details');
  const newKey = el('span', 'Looking it up…');
  const transaction = el('span', 'Looking it up…');
  node.append(
    el('summary', 'Details'),
    table(
      [],
      [
        [live.kind === 'override' ? 'New key' : 'New owner', newKey],
        ['Started', localTime(live.phase.startedAt)],
        ['Gets control', localTime(live.phase.readyAt)],
        ['Transaction', transaction],
      ],
    ),
  );
  // The guardians' approval is for a kind of owner and a commitment to its key, not the key.
  if (live.kind === 'guardians') newKey.textContent = ownerKindName(state.guardiansNewKind);
  let asked = false;
  node.addEventListener('toggle', async () => {
    if (!node.open || asked) return;
    asked = true;
    const event = await startEvent(record, live, state.block).catch(() => null);
    if (event) transaction.replaceChildren(transactionLink(record.chainId, event.transaction_hash));
    else transaction.textContent = 'Kamui could not find it. Close and open Details to try again.';
    if (live.kind === 'override') {
      if (event) newKey.replaceChildren(code(event.data[0]!));
      else newKey.textContent = 'Kamui could not find it.';
    }
    asked = event !== null;
  });
  return node;
}

export type NoticeOptions = {
  signing: Signing;
  record: AccountRecord;
  check: RecoveryCheck;
  /** The top of the account page, the same for the account it replaced, or above a site's request. */
  place: 'account' | 'previous' | 'window';
  /** Draws the page again from the chain, once the owners turn out to have changed. */
  resume: () => Promise<void>;
};

/** The account page in a new tab, so the request in this window stays as it is. */
function seeDetails(): HTMLAnchorElement {
  const link = el('a', 'See details', 'back');
  link.href = '/';
  link.target = '_blank';
  link.rel = 'noopener';
  return link;
}

function box(heading: string, sentences: string[], className = 'recovery'): HTMLElement {
  const node = el('div', '', className);
  node.setAttribute('role', 'alert');
  node.append(el('p', heading, 'recovery-title'), ...sentences.map((sentence) => el('p', sentence)));
  return node;
}

/**
 * Everything the pages say about a pending recovery, in one element that is empty when there is
 * nothing to say. It redraws itself after a cancel or a new check, and leaves the rest of the
 * page alone: a site's request stays exactly as it was.
 */
export function recoveryNotice({ signing, record, check, place, resume }: NoticeOptions): HTMLElement {
  const container = el('div', '', 'recovery-notice');
  const which = place === 'previous' ? [`This is your previous account, ${short(record.account)}.`] : [];

  const cancel = recoveryCanceller({
    read: () => readPendingRecoveries(batchProvider, record.account, record.classHash),
    sign: (kind) =>
      signing.outside(
        [kind === 'override' ? cancelOverrideRecoveryCall(record.account) : cancelGuardianRecoveryCall(record.account)],
        Math.floor(Date.now() / 1000) + 600,
      ),
    send: (call) => sponsor(`${config.apiUrl}/wallet/sponsor`, call),
    async settledIn(transaction) {
      status('Waiting for Starknet…');
      const receipt = await acceptedReceipt(transaction);
      if (!accepted(receipt) || !('block_number' in receipt))
        throw new Error('The receipt does not yet show an accepted transaction.');
      return receipt.block_number;
    },
    mayHaveBeenSent,
    completed: (kind, seen, now) => wasCompleted(record.account, kind, seen, now),
    pause,
    load: () => loadCancelledRecovery(record),
    save: (next) => saveCancelledRecovery(record, next),
  });

  function liveBox(live: LiveRecovery, state: KnownRecoveries, cancelled: CancelledRecovery | null): HTMLElement {
    const { kind, phase } = live;
    const cancelButton = button(
      'Cancel this recovery',
      async (): Promise<false | void> => {
        status('Cancelling the recovery…');
        const outcome = await cancel(kind, state);
        // The owners changed: what this page lists is out of date.
        if (!sameFelt(outcome.state.anchor, state.anchor)) return resume();
        status('');
        draw({ state: outcome.state, cancelled: await loadCancelledRecovery(record) }, outcome.cancelled ? kind : null);
        (container.querySelector<HTMLElement>('.done') ?? container.querySelector<HTMLElement>('.recovery'))?.focus();
        return false;
      },
      true,
    );
    const left = timeLeft(phase.readyAt, state.block.timestamp);
    if (place === 'window') {
      const node = box(HEADINGS[kind], [
        phase.state === 'ready' ? 'It can get control at any moment.' : `It gets control in ${left}.`,
      ]);
      node.append(cancelButton, seeDetails());
      return node;
    }
    const control =
      phase.state === 'ready'
        ? `It can get control at any moment, until ${localTime(phase.endsAt)}.`
        : `It gets control in ${left} (${localTime(phase.readyAt)}) unless you cancel.`;
    const started = localDayAndTime(phase.startedAt);
    const sentences =
      kind === 'override'
        ? [
            `On ${started}, a sign-in with your ${signInName(record)} account in another app was used to add a new device to this account. ${control}`,
            'If this is not you, cancel it now. If you started one yourself, check that this time matches.',
          ]
        : [`On ${started} they approved a new owner. ${control}`, 'If you did not ask for this, cancel it now.'];
    const node = box(HEADINGS[kind], [...which, ...sentences]);
    node.append(cancelButton);
    if (kind === 'override' && cancelled?.override && wasCancelled(state, cancelled))
      node.append(el('p', againSentence(record)));
    node.append(details(record, live, state));
    return node;
  }

  function cancelledBox(kind: RecoveryKind): HTMLElement {
    const node = el('div', '', 'done');
    node.setAttribute('role', 'status');
    const first = el('p');
    first.append(el('strong', 'Recovery cancelled.'), ' The new device was not added. Your apps stay connected.');
    node.append(first);
    const service = signInName(record);
    const next =
      kind === 'guardians'
        ? [
            'They may be able to start another one right away. Remove a guardian you no longer trust: it takes 24 hours.',
          ]
        : [
            'Open this page again within seven days. It may be started again, and a new one also waits seven days.',
            `If you did not start it, stop using any app where you recently signed in with ${service}, and check your ${service} account for sign-ins you do not know.`,
          ];
    node.append(...next.map((sentence) => el('p', sentence)));
    return node;
  }

  function unknownBox(): HTMLElement {
    const text =
      place === 'previous'
        ? `Kamui could not check whether someone is recovering your previous account, ${short(record.account)}.`
        : 'Kamui could not check whether someone is recovering this account.';
    if (place === 'window') return el('p', text, 'warn');
    const node = el('div', '', 'warn');
    node.append(
      el('p', text),
      button('Check again', async (): Promise<false | void> => {
        status('Checking…');
        const next = await checkRecovery(record);
        // The owners listed on this page are then out of date too.
        if (ownersChangedSentence(next)) return resume();
        status('');
        draw(next);
        return false;
      }),
    );
    return node;
  }

  function draw(next: RecoveryCheck, justCancelled: RecoveryKind | null = null) {
    const { state, cancelled } = next;
    const nodes: HTMLElement[] = [];
    if (state.state === 'unknown') nodes.push(unknownBox());
    else nodes.push(...liveRecoveries(state).map((live) => liveBox(live, state, cancelled)));
    const changed = ownersChangedSentence(next);
    if (changed) {
      const list = place === 'account' ? ' Check the list below and remove any you do not know.' : '';
      const node = box('The owners of this account changed', [...which, changed + list]);
      if (place === 'window') node.append(seeDetails());
      nodes.push(node);
    }
    if (justCancelled) nodes.push(cancelledBox(justCancelled));
    for (const node of nodes) node.tabIndex = -1;
    container.replaceChildren(...nodes);
  }

  draw(check);
  return container;
}
