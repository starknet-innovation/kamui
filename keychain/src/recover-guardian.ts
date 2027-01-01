// Guardian recovery, from the device that wants back in: the user names the account, this
// browser finds which of its guardians are here (a Starknet wallet extension, an Ethereum
// wallet), they approve a recovery onto a fresh key made here, the backend relays the
// initiation, and seven days later this device completes it and signs in with that key.
// When the guardians here are not enough, the others are asked by link (guardian-request.ts).
import { isKnownClass } from './account-classes';
import {
  GUARDIAN_FINALIZE_WINDOW_SECONDS,
  GUARDIAN_MIN_INITIATION_INTERVAL_SECONDS,
  KamuiReader,
  OWNER_KINDS,
  guardianRecoveryExpired,
  newKeyPair,
  signGuardianApprovalWith,
  type GuardianApproval,
  type GuardianRecord,
  type PendingGuardianRecovery,
} from '../../sdk/src';
import { hash, num } from 'starknet';
import { config, provider, signInServices } from './context';
import { relay, RelayRefused } from './guardian-relay';
import { askGuardians, openRecovery, startAsked, type RecoveryPages } from './guardian-request';
import { presentGuardians, type Present } from './guardian-wallets';
import { storedStarkOwner } from './owner';
import { actions, ask, button, checkRow, clearErrors, el, errorNode, guardLeaving, hold, noteDone, ownerKindWords, ring, short, show, stacked, status, title, whileShown } from './ui';
import { askToKeepStorage, clearPendingGuardianRecovery, loadPendingGuardianRecovery, observePendingGuardianRecovery, saveLogin, savePendingGuardianRecovery } from './vault';
import { matchesRecovery, recoveryStatus, type PendingGuardianRecoveryRecord, type RecoveryStatus } from './guardian-recovery-state';
import { count, formatNumber, localTime, relative } from './time';
import { ltr } from './bidi';
import { t } from './i18n';
import { ownChange } from './recovery-notice';
import { inWords } from './wallets';

type Resume = () => Promise<void>;
const HEX = /^0x[0-9a-fA-F]{1,64}$/;

/**
 * When a recovery of the account was last started, from the account's storage: the contract has
 * no getter for it, and refuses another start for 12 hours after it. 0 when none was started.
 */
const LAST_INITIATED_KEY = num.toHex(hash.starknetKeccak('Guardians_last_initiated_at'));
async function lastInitiatedAt(account: string): Promise<number> {
  const result = (await provider.getStorageAt(account, LAST_INITIATED_KEY)) as unknown as string | { value: string };
  return Number(BigInt(typeof result === 'string' ? result : result.value));
}

/** The pages of a recovery, for the ones that ask guardians on other devices (guardian-request.ts). */
export const recoveryPages = (resume: Resume): RecoveryPages => ({
  resume,
  status: (record) => showRecoveryStatus(record, resume),
  blockers: (account, pending, guardians) => recoveryBlockers(account, pending, guardians, resume),
});

/** The sign-in page's "Recover with a guardian". */
export async function showGuardianRecovery(resume: Resume): Promise<void> {
  const record = await loadPendingGuardianRecovery();
  if (record) return openRecovery(record, recoveryPages(resume));
  const input = el('input');
  input.id = 'recover-account';
  input.placeholder = '0x…';
  // An address is read left to right whatever the page's direction; otherwise a right-to-left page
  // shows the end of a long value and hides its start.
  input.dir = 'ltr';
  const label = el('label', t.accountAddress);
  label.htmlFor = input.id;
  const result = el('div');
  const why = el('p', t.addressFirst, 'why');
  const find = button(t.findGuardians, async (): Promise<false | void> => {
      const account = input.value.trim();
      if (!HEX.test(account) || BigInt(account) === 0n) throw new Error(t.notAnAddress);
      clearErrors();
      status(t.readingTheAccount);
      let classHash: string;
      try { classHash = await provider.getClassHashAt(account); } catch { throw new Error(t.noAccountAtAddress); }
      if (!isKnownClass(classHash)) throw new Error(t.accountOtherVersion);
      const chainId = await provider.getChainId();
      const reader = new KamuiReader(provider, account);
      const [guardians, threshold, pending] = await Promise.all([reader.guardians(), reader.guardianThreshold(), reader.pendingGuardianRecovery()]);
      status('');
      result.replaceChildren();
      const blockers = await recoveryBlockers(account, pending, guardians, resume);
      if (blockers.length) {
        result.append(...blockers);
        return false;
      }
      status(t.lookingForGuardians);
      const present = await presentGuardians(account, chainId, guardians);
      status('');
      const weight = present.reduce((n, p) => n + p.guardian.weight, 0);
      if (weight < threshold) return askGuardians({ account, chainId, classHash }, recoveryPages(resume));
      result.append(
        el('p', t.guardiansMustApprove(count(guardians.length, t.guardianCount), formatNumber(threshold)), 'note'),
        ...guardians.map((g) => {
          const here = present.find((p) => p.guardian.id === g.id);
          return el('p', here ? t.guardianHere(formatNumber(g.id + 1), ownerKindWords(g.kind), here.label) : t.guardianNotHere(formatNumber(g.id + 1), ownerKindWords(g.kind)));
        }),
      );
      result.append(button(t.approveAndStart, () => startRecovery(account, chainId, classHash, reader, present, resume), true));
      return false;
    }, true);
  const check = () => {
    const empty = !input.value.trim();
    hold(find, empty);
    why.hidden = !empty;
  };
  input.addEventListener('input', check);
  check();
  show(
    title(t.recoverWithGuardian),
    el('p', t.recoverIntro, 'note'),
    label,
    input,
    result,
    stacked(why, find, button(t.back, () => resume())),
  );
}

async function recoveryBlockers(account: string, pending: PendingGuardianRecovery, guardians: GuardianRecord[], resume: Resume): Promise<Node[]> {
  if (guardianRecoveryExpired(pending)) {
    return [
      el('p', t.earlierRecoveryExpired, 'warn'),
      button(t.clearIt, async () => { await clearExpired(account); await showGuardianRecovery(resume); }, true),
    ];
  }
  if (pending.active) {
    const when = pending.readyAt <= Math.floor(Date.now() / 1000) ? t.now : inWords(pending.readyAt);
    return [el('p', t.recoveryInFlight(when), 'warn')];
  }
  if (!guardians.length) {
    const alternative = config.browserProving === false
      ? t.onlyPasskeyHere
      : t.signInInstead(signInServices());
    return [el('p', `${t.noGuardiansToRecover} ${alternative}`, 'warn')];
  }
  // An owner cancelling a recovery does not reset the initiation interval.
  const last = await lastInitiatedAt(account).catch(() => 0);
  const again = last + GUARDIAN_MIN_INITIATION_INTERVAL_SECONDS;
  if (last && again > Math.floor(Date.now() / 1000)) {
    return [el('p', t.recoveryTooSoon(inWords(again)), 'warn')];
  }
  return [];
}

async function startRecovery(account: string, chainId: string, classHash: string, reader: KamuiReader, present: Present[], resume: Resume): Promise<void> {
  status(t.makingKey);
  const device = newKeyPair();
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const recoveryHash = await reader.guardianRecoveryHash(OWNER_KINDS.STARK, [device.publicKey], expiresAt);
  // Read after the hash, so it is at least the nonce the approvals are bound to: once the
  // account's nonce is past it, these approvals can no longer start anything.
  const recoveryNonce = await reader.recoveryNonce();
  const approvals: GuardianApproval[] = [];
  for (const p of present) {
    status(t.guardianApproves(p.label));
    approvals.push({ guardianId: p.guardian.id, signature: await signGuardianApprovalWith(p.signer, recoveryHash) });
  }
  // The key is kept before the initiation is sent: once it is on chain, this key is the
  // only one that can complete it, whatever happens to this page or the network meanwhile.
  let saved: PendingGuardianRecoveryRecord = { account, chainId, classHash, device, phase: 'initiating', expiresAt, recoveryNonce };
  await savePendingGuardianRecovery(saved);
  status(t.startingRecovery);
  const unguard = guardLeaving();
  try {
    const tx = await relay({ account, action: 'initiate', newKind: OWNER_KINDS.STARK, newPubkey: [device.publicKey], expiresAt, approvals });
    saved = { ...saved, phase: 'submitted', transactionHash: tx };
    await savePendingGuardianRecovery(saved);
    unguard();
    await provider.waitForTransaction(tx, { errorStates: ['REVERTED'] });
  } catch (error) {
    unguard();
    if (error instanceof RelayRefused) {
      // Refused before anything was sent: the key was never offered to the chain.
      await clearPendingGuardianRecovery();
      status('');
      throw error;
    }
    // Whether it reached the chain is unknown: the status page reads it, and keeps the key
    // until the initiation is in flight or can no longer land.
    await showRecoveryStatus(saved, resume);
    throw error;
  }
  status('');
  await showRecoveryStatus(saved, resume);
}

/** Clears a recovery whose finalization window closed (`clear_expired_guardian_recovery`), through the backend. */
async function clearExpired(account: string): Promise<void> {
  status(t.clearingExpired);
  const tx = await relay({ account, action: 'clear' });
  await provider.waitForTransaction(tx, { errorStates: ['REVERTED'] });
  status('');
}

// A later nonce or timestamp paired with an earlier empty pending slot can
// incorrectly offer to discard the key for an initiation that just landed.
async function readStatus(record: PendingGuardianRecoveryRecord, reader: KamuiReader): Promise<RecoveryStatus> {
  const block = await provider.getBlock('latest');
  if (!('block_hash' in block) || !block.block_hash) throw new Error(t.recoveryUncheckable);
  const [pending, alreadyOwner] = await Promise.all([
    reader.pendingGuardianRecovery(block.block_hash),
    reader.isOwner(record.device.publicKey, block.block_hash),
  ]);
  if (matchesRecovery(record, pending)) {
    await observePendingGuardianRecovery(record.device, pending.readyAt);
  }
  // The account compares its times with the block's, so this device's clock does not decide.
  const now = block.timestamp;
  const initial = recoveryStatus(record, pending, alreadyOwner, now);
  if (initial.phase !== 'uncertain' || (record.phase !== 'initiating' && record.phase !== 'submitted')) return initial;
  const nonce = await reader.recoveryNonce(block.block_hash);
  const evidence = { nonce, timestamp: block.timestamp };
  const state = recoveryStatus(record, pending, alreadyOwner, now, evidence);
  if (state.phase !== 'uncertain' || record.phase !== 'submitted') return state;
  try {
    const receipt = await provider.getTransactionReceipt(record.transactionHash);
    const acceptedRevert = 'finality_status' in receipt && ['ACCEPTED_ON_L2', 'ACCEPTED_ON_L1'].includes(receipt.finality_status as string)
      && 'execution_status' in receipt && receipt.execution_status === 'REVERTED';
    return recoveryStatus(record, pending, alreadyOwner, now, { ...evidence, acceptedRevert });
  } catch {
    return state;
  }
}

/** The three steps of a recovery that was started, with the days the second and the third end. */
function recoverySteps(readyAt: number, waited: boolean): HTMLElement {
  const list = el('ul', '', 'checklist');
  list.append(
    checkRow(true, t.stepApproved),
    checkRow(waited, t.stepWait(localTime(readyAt))),
    checkRow(false, t.stepComplete(localTime(readyAt + GUARDIAN_FINALIZE_WINDOW_SECONDS))),
  );
  return list;
}

/** Where a recovery this device started stands, and the button that completes it. */
async function showRecoveryStatus(record: PendingGuardianRecoveryRecord, resume: Resume): Promise<void> {
  const reader = new KamuiReader(provider, record.account);
  const nodes: Node[] = [ring('clock'), title(t.recoveryInProgress), el('p', t.recoveryAccountAndKey(ltr(short(record.account)), ltr(short(record.device.publicKey))), 'note')];
  const controls: Node[] = [];
  const check = button(t.checkAgain, async () => {
    const current = await loadPendingGuardianRecovery();
    return current ? showRecoveryStatus(current, resume) : resume();
  });
  let state: RecoveryStatus;
  try {
    state = await readStatus(record, reader);
  } catch (error) {
    // Starknet could not be read. What this device knows on its own still stands: the key is
    // kept, and the waiting time it saw when the recovery started is shown from here.
    const now = Math.floor(Date.now() / 1000);
    const readyAt = record.phase === 'observed' ? record.readyAt : 0;
    nodes.push(
      errorNode(error),
      el('p', readyAt === 0
        ? t.initiationUnknown
        : readyAt > now
          ? t.approvedOnceReadable(inWords(readyAt))
          : t.waitPassedUnreadable, 'note'),
      actions(check),
    );
    check.className = 'primary';
    show(...nodes);
    return;
  }
  const finish = async (transaction?: string) => {
    await saveLogin(storedStarkOwner(record.device), { account: record.account, chainId: record.chainId, classHash: record.classHash, recoveredAt: Math.floor(Date.now() / 1000) });
    await clearPendingGuardianRecovery();
    await ownChange(record, transaction ? { transaction } : { addedKey: record.device.publicKey });
    noteDone(t.recoveryComplete, transaction ? { hash: transaction, chainId: record.chainId } : undefined);
    askToKeepStorage();
    await resume();
  };
  switch (state.phase) {
    case 'completed':
      nodes.push(el('p', t.recoveryIsComplete));
      controls.push(button(t.openAccount, () => finish(), true));
      break;
    case 'ended':
      nodes.push(el('p', t.recoveryNotInFlight, 'warn'));
      controls.push(button(t.startOver, async () => { await clearPendingGuardianRecovery(); await showGuardianRecovery(resume); }));
      break;
    case 'uncertain':
      // The initiation may still be on its way to the chain. If it lands, the key made here is
      // the only one that can complete it, so it is kept until the chain settles the question.
      nodes.push(
        el('p', record.phase === 'legacy'
          ? t.legacyRecordUncertain
          : t.recoveryNotShownYet(state.expiresAt ? relative(state.expiresAt) : undefined), 'warn'),
      );
      controls.push(check);
      check.className = 'primary';
      // Approvals that came from other people are not lost with an answer. Sending them again is
      // safe: the account starts one recovery, and Kamui pays one attempt at a time.
      if (record.phase === 'initiating' && record.asked) {
        controls.push(button(t.sendAgain, () => startAsked(record, recoveryPages(resume))));
      }
      break;
    case 'expired':
      nodes.push(el('p', t.recoveryTimeRanOut, 'warn'));
      controls.push(
        button(t.clearAndStartOver, async () => {
          await clearExpired(record.account);
          await clearPendingGuardianRecovery();
          await showGuardianRecovery(resume);
        }, true),
      );
      break;
    case 'waiting': {
      const complete = button(t.completeRecovery, () => showRecoveryStatus(record, resume), true);
      hold(complete, true);
      nodes.push(recoverySteps(state.readyAt, false), el('p', t.keepNewKey, 'note'));
      // The browsers on Apple's engine drop a site's storage after seven days of use without a visit.
      if (navigator.vendor.startsWith('Apple')) nodes.push(el('p', t.visitAgainBefore(localTime(Math.floor(Date.now() / 1000) + 6 * 86_400)), 'warn'));
      // Not in the bar: on a small phone three buttons there would cover the steps.
      nodes.push(check);
      controls.push(el('p', t.worksAfterWait, 'why'), complete);
      whileShown(complete, () => (state.readyAt <= Math.floor(Date.now() / 1000) ? showRecoveryStatus(record, resume) : undefined));
      break;
    }
    case 'finalizable':
      nodes.push(recoverySteps(state.readyAt, true), el('p', t.waitPassed, 'note'));
      controls.push(
        button(t.completeRecovery, async () => {
          status(t.completingRecovery);
          const tx = await relay({ account: record.account, action: 'finalize', newKind: OWNER_KINDS.STARK, newPubkey: [record.device.publicKey] });
          await provider.waitForTransaction(tx, { errorStates: ['REVERTED'] });
          if (!(await reader.isOwner(record.device.publicKey))) throw new Error(t.recoverySentNotListed);
          await finish(tx);
        }, true),
        // A completion whose answer was lost, or that the account does not show yet, is found here.
        check,
      );
      break;
    default:
      state satisfies never;
  }
  // Once the key made here is an owner it is never deleted: after a guardian recovery it is
  // usually the account's only owner. The page then offers only "Open the account", which keeps it
  // as this device's login.
  if (state.phase !== 'completed') {
    controls.push(button(t.giveUpRecovery, async () => {
      if (!(await ask(t.giveUpQuestion, t.yesGiveUp))) return false;
      // The recovery may have completed since this page was drawn (from another tab): read again.
      if (await reader.isOwner(record.device.publicKey)) {
        await showRecoveryStatus(record, resume);
        throw new Error(t.recoveryCompletedKept);
      }
      await clearPendingGuardianRecovery();
      await resume();
    }));
  }
  show(...nodes, stacked(...controls));
}
