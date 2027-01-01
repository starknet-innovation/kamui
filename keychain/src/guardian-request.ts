// Asking guardians on other devices: the device that wants back in makes its key, saves it, shares
// a request, collects the approvals that come back as links and starts the recovery with the last
// one. Nothing is sent to a server until then, and the page can be closed at any point.
import {
  GUARDIAN_MAX_APPROVAL_VALIDITY_SECONDS,
  KamuiReader,
  newKeyPair,
  OWNER_KINDS,
  type GuardianApproval,
  type GuardianRecord,
  type KeyPair,
  type PendingGuardianRecovery,
} from '../../sdk/src';
import { provider } from './context';
import { matchesRecovery, type AskingRecovery, type PendingGuardianRecoveryRecord } from './guardian-recovery-state';
import { checkCode, guardianLink, readGuardianLinks, type GuardianLink, type LinkProblem } from './guardian-links';
import { relay, relaySentNothing, tryInitiation } from './guardian-relay';
import { presentGuardians } from './guardian-wallets';
import { everyWeightOne, totalWeight } from './guardians';
import { t } from './i18n';
import { hasShareMenu, shareText } from './share';
import { formatNumber, localTime, localTimeWithZone, relative, timeLeft } from './time';
import {
  ask,
  button,
  checkCodeBox,
  checkRow,
  clearErrors,
  el,
  errorNode,
  fold,
  guardLeaving,
  hold,
  networkName,
  ownerKindWords,
  sameFelt,
  show,
  showError,
  stacked,
  status,
  title,
  whileShown,
} from './ui';
import {
  changePendingGuardianRecovery,
  clearPendingGuardianRecovery,
  loadPendingGuardianRecovery,
  savePendingGuardianRecovery,
} from './vault';
import { ethereumProvider, starknetWallets } from './wallets';

/** The pages around this one, from recover-guardian.ts. */
export type RecoveryPages = {
  resume: () => Promise<void>;
  /** Where a recovery that was sent stands. */
  status: (record: PendingGuardianRecoveryRecord) => Promise<void>;
  /** Why the account cannot start a recovery now, and what to do about it. Empty when it can. */
  blockers: (account: string, pending: PendingGuardianRecovery, guardians: GuardianRecord[]) => Promise<Node[]>;
};

/** Under the day the contract allows, because the backend checks the same limit with its own clock. */
const REQUEST_SECONDS = GUARDIAN_MAX_APPROVAL_VALIDITY_SECONDS - 600;
/** Approvals are no longer taken this long before they end, so that the transaction can land. */
const MARGIN_SECONDS = 300;
/** The last moment to approve a request, or to start it. */
export const requestDeadline = (expiresAt: number) => expiresAt - MARGIN_SECONDS;

const localNow = () => Math.floor(Date.now() / 1000);

/** Seconds from this device's clock to the latest block's: deadlines are the chain's. */
export async function chainOffset(): Promise<number> {
  return (await provider.getBlock('latest')).timestamp - localNow();
}

/** Makes the key (or keeps `device`, asking again) and the request, saves both, and shows the page. */
export async function askGuardians(
  of: { account: string; chainId: string; classHash: string; device?: KeyPair },
  pages: RecoveryPages,
): Promise<void> {
  // Another tab may have started one meanwhile: its key is not replaced.
  const existing = await loadPendingGuardianRecovery();
  if (existing && existing.device.publicKey !== of.device?.publicKey) return openRecovery(existing, pages);
  status(t.makingKey);
  const device = of.device ?? newKeyPair();
  const reader = new KamuiReader(provider, of.account);
  const expiresAt = localNow() + (await chainOffset()) + REQUEST_SECONDS;
  const recoveryHash = await reader.guardianRecoveryHash(OWNER_KINDS.STARK, [device.publicKey], expiresAt);
  // Read after the hash, so it is at least the nonce the approvals are bound to.
  const recoveryNonce = await reader.recoveryNonce();
  const record: AskingRecovery = {
    account: of.account,
    chainId: of.chainId,
    classHash: of.classHash,
    device,
    phase: 'asking',
    expiresAt,
    recoveryNonce,
    asked: { recoveryHash, approvals: [] },
  };
  // Before the link can be shared: guardians must never approve a key that was not kept.
  try {
    await savePendingGuardianRecovery(record);
  } catch (error) {
    throw new Error(t.requestNotSaved, { cause: error });
  }
  await showRequest(record, pages);
}

/** The page a kept recovery is at: collecting approvals, or sent. */
export const openRecovery = (record: PendingGuardianRecoveryRecord, pages: RecoveryPages): Promise<void> =>
  record.phase === 'asking' ? showRequest(record, pages) : pages.status(record);

type View = {
  state: 'open' | 'ended' | 'changed' | 'started' | 'blocked';
  guardians: GuardianRecord[];
  threshold: number;
  offset: number;
  blockers: Node[];
};

async function readRequest(record: AskingRecovery, pages: RecoveryPages): Promise<View> {
  const reader = new KamuiReader(provider, record.account);
  const [offset, guardians, threshold, pending, recoveryHash] = await Promise.all([
    chainOffset(),
    reader.guardians(),
    reader.guardianThreshold(),
    reader.pendingGuardianRecovery(),
    reader.guardianRecoveryHash(OWNER_KINDS.STARK, [record.device.publicKey], record.expiresAt),
  ]);
  const view = { guardians, threshold, offset, blockers: [] };
  if (matchesRecovery(record, pending)) return { ...view, state: 'started' };
  const blockers = await pages.blockers(record.account, pending, guardians);
  if (blockers.length) return { ...view, state: 'blocked', blockers };
  if (localNow() + offset >= requestDeadline(record.expiresAt)) return { ...view, state: 'ended' };
  // The hash covers the owners, the guardians, the threshold and the nonce.
  return { ...view, state: sameFelt(recoveryHash, record.asked.recoveryHash) ? 'open' : 'changed' };
}

/** What the page says over the list: what just happened, or why the recovery was not started. */
type Said = { done?: string; failure?: unknown; retryAt?: number; start?: boolean };

/** The approvals so far, what is missing, and the ways to get it. */
async function showRequest(record: AskingRecovery, pages: RecoveryPages, said: Said = {}): Promise<void> {
  status(t.readingTheAccount);
  let view: View;
  try {
    view = await readRequest(record, pages);
  } catch (error) {
    show(
      title(t.askGuardiansTitle),
      errorNode(error),
      stacked(
        button(t.checkAgain, () => reopen(record, pages), true),
        stopButton(pages),
      ),
    );
    return;
  }
  if (view.state === 'started') return pages.status(record);
  if (view.state === 'blocked') {
    show(
      title(t.askGuardiansTitle),
      ...view.blockers,
      stacked(
        button(t.checkAgain, () => reopen(record, pages)),
        stopButton(pages),
      ),
    );
    return;
  }
  if (view.state !== 'open') {
    show(
      title(t.askGuardiansTitle),
      errorNode(new Error(view.state === 'ended' ? t.requestEnded : t.requestOutdated)),
      stacked(
        button(t.askAgain, () => askGuardians(record, pages), true),
        stopButton(pages),
      ),
    );
    return;
  }
  drawOpen(record, view, pages, said, await hasWallet());
}

const hasWallet = async () => Boolean(ethereumProvider()) || (await starknetWallets()).length > 0;

/** Draws the page again from what this browser holds now, which another tab may have changed. */
async function reopen(record: PendingGuardianRecoveryRecord, pages: RecoveryPages, said?: Said): Promise<void> {
  const current = await loadPendingGuardianRecovery();
  if (!current) return pages.resume();
  if (current.phase === 'asking') return showRequest(current, pages, said);
  return pages.status(current);
}

function drawOpen(record: AskingRecovery, view: View, pages: RecoveryPages, said: Said, wallet: boolean): void {
  const { guardians, threshold, offset } = view;
  const { approvals, recoveryHash } = record.asked;
  const deadline = requestDeadline(record.expiresAt);
  const approved = guardians.filter((g) => approvals.some((a) => a.guardianId === g.id));
  const weight = totalWeight(approved);
  const enough = weight >= threshold;
  const digits = [formatNumber(weight), formatNumber(threshold)] as const;
  const list = el('ul', '', 'checklist');
  list.append(
    ...guardians.map((g) => {
      const done = approved.includes(g);
      return checkRow(
        done,
        (done ? t.guardianApproved : t.guardianWaiting)(formatNumber(g.id + 1), ownerKindWords(g.kind)),
      );
    }),
  );
  const nodes: Node[] = [title(t.askGuardiansTitle)];
  if (said.failure) {
    const box = errorNode(said.failure);
    box.append(
      el(
        'p',
        said.retryAt && said.retryAt + offset >= deadline
          ? t.waitPastDeadline(relative(said.retryAt))
          : t.approvalsKept(localTime(deadline)),
      ),
    );
    nodes.push(box);
  } else if (said.done) {
    const box = el('div', '', 'done');
    box.setAttribute('role', 'status');
    box.append(el('p', said.done));
    nodes.push(box);
  } else {
    nodes.push(el('p', t.askGuardiansIntro, 'note'));
  }
  const code = checkCodeBox(checkCode(recoveryHash), t.checkCodeAsker);
  if (!approvals.length) nodes.push(code);
  nodes.push(el('h2', everyWeightOne(guardians) ? t.approvalsCount(...digits) : t.approvalsWeight(...digits)), list);
  if (enough) {
    show(...nodes, stacked(...startControls(record, pages, said, deadline - offset)));
  } else {
    const left = el('p', '', 'note');
    const count = () => {
      left.textContent = t.timeToApprove(timeLeft(deadline, localNow() + offset), localTime(deadline));
    };
    count();
    nodes.push(el('p', t.startsAlone, 'note'), left);
    if (wallet) nodes.push(button(t.approveHere, () => approveHere(record, view, pages)));
    nodes.push(pasteFold(record, pages));
    if (approvals.length)
      nodes.push(fold(t.checkCodeLabel, [checkCodeBox(checkCode(recoveryHash), t.checkCodeAsker, false)]));
    show(...nodes, stacked(shareButton(record, deadline), stopButton(pages)));
    whileShown(left, count);
  }
  const shown = `open ${approvals.length}`;
  whileShown(list, async (returned) => {
    if (localNow() + offset >= deadline) return reopen(record, pages);
    if (!returned) return;
    // Back from the chat: another tab may have added an answer, or the account may have changed.
    const current = await loadPendingGuardianRecovery();
    const now =
      current?.phase === 'asking'
        ? `${(await readRequest(current, pages)).state} ${current.asked.approvals.length}`
        : 'other';
    if (now !== shown) return reopen(record, pages);
  });
  // The last approval is in: the main button is pressed for the user, so it runs as any other click.
  if (said.start && enough) list.parentElement?.querySelector<HTMLButtonElement>('.actions > button.primary')?.click();
}

function shareButton(record: AskingRecovery, deadline: number): HTMLButtonElement {
  const label = !hasShareMenu() ? t.copyLink : record.asked.approvals.length ? t.shareRequestAgain : t.shareRequest;
  const node = button(
    label,
    async (): Promise<false> => {
      const { chainId, account, device, expiresAt, asked } = record;
      const link = guardianLink(location.origin, {
        kind: 'request',
        chainId,
        account,
        newKey: device.publicKey,
        expiresAt,
        code: checkCode(asked.recoveryHash),
      });
      const what = await shareText(`${t.requestMessage(localTimeWithZone(deadline))}\n${link}`);
      if (what === 'copied') status(t.linkCopied);
      if (what === 'shared') node.textContent = t.shareRequestAgain;
      return false;
    },
    true,
  );
  return node;
}

function stopButton(pages: RecoveryPages): HTMLButtonElement {
  return button(t.stopAsking, async () => {
    if (!(await ask(t.stopAskingQuestion, t.yesStopAsking))) return false;
    // Started from another tab meanwhile: the key may be the only one that can complete it.
    const current = await loadPendingGuardianRecovery();
    if (current && current.phase !== 'asking') return pages.status(current);
    await clearPendingGuardianRecovery();
    await pages.resume();
  });
}

function pasteFold(record: AskingRecovery, pages: RecoveryPages): HTMLElement {
  // More than one line: a field of one would join the messages of a copied chat.
  const input = el('textarea');
  input.rows = 2;
  input.id = 'guardian-answer';
  input.dir = 'ltr';
  input.autocomplete = 'off';
  input.setAttribute('aria-label', t.pasteAnswer);
  const add = button(t.addAnswer, () => addAnswers(record, input.value, pages), true);
  const check = () => hold(add, !input.value.trim());
  input.addEventListener('input', check);
  check();
  return fold(t.pasteAnswer, [input, add]);
}

/** Starts, or starts again after a refusal, once every approval is here. `deadline` is in this device's time. */
function startControls(
  record: AskingRecovery,
  pages: RecoveryPages,
  { failure, retryAt }: Said,
  deadline: number,
): Node[] {
  if (retryAt && retryAt >= deadline) return [stopButton(pages)];
  const start = button(failure ? t.tryAgain : t.startRecovery, () => startAsked(record, pages), true);
  if (!retryAt) return [start, stopButton(pages)];
  const why = el('p', '', 'why');
  whileShown(
    why,
    () => {
      const wait = retryAt > localNow();
      hold(start, wait);
      why.hidden = !wait;
      why.textContent = wait ? t.worksWhen(relative(retryAt)) : '';
    },
    true,
  );
  return [why, start, stopButton(pages)];
}

/**
 * Adds the answers in `text` (a link, a message, or several) to the request, each once the account
 * itself takes its signature. The last one needed starts the recovery.
 */
export async function addAnswers(record: AskingRecovery, text: string, pages: RecoveryPages): Promise<false | void> {
  clearErrors();
  status(t.readingTheAccount);
  const links = readGuardianLinks(text);
  let [added, known] = [0, 0];
  const problems: string[] = [];
  for (const link of links) {
    const problem = answerProblem(record, link);
    if (problem) {
      problems.push(problem);
    } else if (link.kind === 'approval') {
      const result = await addApproval(record, link);
      if (result === 'refused') problems.push(t.answerRefused);
      else if (result === 'known') known++;
      else if (result === 'added') added++;
      // The request itself can no longer be used: the page says why.
      else return reopen(record, pages);
    }
  }
  status('');
  if (!added && problems.length) throw new Error(problems[0]);
  if (!added && known) {
    status(t.answerKnown);
    return false;
  }
  await afterAdding(record, pages);
  // Next to what was added, unless it was only the request in the same pasted chat.
  const other = problems.find((problem) => problem !== t.notAnAnswer);
  if (other) showError(new Error(other));
}

function answerProblem(record: AskingRecovery, link: GuardianLink | LinkProblem): string | null {
  if (link.kind === 'unreadable') return t.linkUnreadable;
  if (link.kind === 'newer') return t.linkNewer;
  if (link.kind !== 'approval') return t.notAnAnswer;
  if (!sameFelt(link.chainId, record.chainId)) return t.linkOtherNetwork(networkName(link.chainId));
  const same = sameFelt(link.account, record.account) && link.code === checkCode(record.asked.recoveryHash);
  return same ? null : t.answerToAnother;
}

/** Joins by guardian under one lock, so two tabs never drop each other's approval. */
async function addApproval(
  record: AskingRecovery,
  approval: GuardianApproval,
): Promise<'added' | 'known' | 'refused' | 'closed'> {
  const { guardianId, signature } = approval;
  const has = (current: PendingGuardianRecoveryRecord) =>
    current.phase === 'asking' && current.asked.approvals.some((a) => a.guardianId === guardianId);
  if (has(record)) return 'known';
  const reason = await tryInitiation(record, [{ guardianId, signature }]);
  if (reason === 'bad approval' || reason === 'unknown guardian') return 'refused';
  if (reason !== null && reason !== 'below threshold') return 'closed';
  let result: 'added' | 'known' | 'closed' = 'closed';
  await changePendingGuardianRecovery(record.device, (current) => {
    result = 'closed';
    if (current.phase !== 'asking' || !sameFelt(current.asked.recoveryHash, record.asked.recoveryHash)) return current;
    result = has(current) ? 'known' : 'added';
    return result === 'known'
      ? current
      : { ...current, asked: { ...current.asked, approvals: [...current.asked.approvals, { guardianId, signature }] } };
  });
  return result;
}

const afterAdding = (record: AskingRecovery, pages: RecoveryPages) =>
  reopen(record, pages, { done: t.answerAdded, start: true });

async function approveHere(record: AskingRecovery, view: View, pages: RecoveryPages): Promise<void> {
  status(t.lookingForGuardians);
  const missing = view.guardians.filter((g) => !record.asked.approvals.some((a) => a.guardianId === g.id));
  const present = await presentGuardians(record.account, record.chainId, missing);
  if (!present.length) throw new Error(t.noGuardianHere);
  for (const { guardian, signer, label } of present) {
    status(t.guardianApproves(label));
    await addApproval(record, { guardianId: guardian.id, signature: await signer.sign(record.asked.recoveryHash) });
  }
  await afterAdding(record, pages);
}

/**
 * Sends the initiation with the approvals collected. They came from other people, so whatever
 * Kamui answers they are kept until they end: a refusal comes back to this page, and an answer
 * that was lost goes to the status page, which can send them again.
 */
export async function startAsked(
  record: AskingRecovery | (PendingGuardianRecoveryRecord & { phase: 'initiating' }),
  pages: RecoveryPages,
): Promise<void> {
  const { account, device, expiresAt, asked } = record;
  if (!asked) return pages.status(record);
  status(t.startingRecovery);
  // The backend only says that the account refused. Asked first, the account says why, and the
  // page read again shows it: time ran out, something changed, or it was started already.
  if ((await tryInitiation(record, asked.approvals)) !== null) return reopen(record, pages);
  let mine = false;
  const claimed = await changePendingGuardianRecovery(device, (current) => {
    mine = current.phase === record.phase;
    return mine && current.phase === 'asking' ? { ...current, phase: 'initiating' } : current;
  });
  if (!claimed) return pages.resume();
  if (!mine) return openRecovery(claimed, pages);
  const unguard = guardLeaving();
  try {
    const transactionHash = await relay({
      account,
      action: 'initiate',
      newKind: OWNER_KINDS.STARK,
      newPubkey: [device.publicKey],
      expiresAt,
      approvals: asked.approvals,
    });
    const sent = await changePendingGuardianRecovery(device, (current) =>
      current.phase === 'initiating' ? { ...current, phase: 'submitted', transactionHash } : current,
    );
    unguard();
    await provider.waitForTransaction(transactionHash, { errorStates: ['REVERTED'] });
    await pages.status(sent ?? claimed);
  } catch (error) {
    unguard();
    // Sent once already, an earlier answer may still be on its way: that one stays on the status page.
    if (record.phase === 'asking' && relaySentNothing(error)) {
      await changePendingGuardianRecovery(device, (current) =>
        current.phase === 'initiating' ? { ...current, phase: 'asking', asked } : current,
      );
      const wait = (error as { retryAfterMs?: number }).retryAfterMs;
      return reopen(record, pages, {
        failure: error,
        ...(wait === undefined ? {} : { retryAt: localNow() + Math.ceil(wait / 1000) }),
      });
    }
    await reopen(record, pages);
    showError(error);
  }
}
