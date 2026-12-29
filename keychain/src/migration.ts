// Moving to a new Kamui account. A KamuiAccount cannot change its class: its address commits to
// the class hash, so a newer class means a new account per user. The account page of an account
// on a legacy class offers the move in three steps: create the new account with the same sign-in
// (this device's key becomes its first owner), move the funds to it (one transaction from the old
// account, paid by Kamui, which accepts only the user's own new account as recipient), and
// protect the new account again. Passkeys, guardians and sessions stay with the old account.
// See docs/guide/account-classes.md.
import type { Call } from 'starknet';
import { sponsor, type LoginProvider } from '../../sdk/src';
import { sameFelt, u256Calldata } from '../../sdk/src/utils';
import { isLegacyClass, sweepTokenList } from './account-classes';
import { readBalances, type Balance } from './balances';
import { config, signInServices } from './context';
import type { HomeAccount } from './home-controller';
import { startMovingLogin, startPreviousLogin } from './login';
import { signingFor } from './owner';
import { ownerSubmission } from './owner-submission';
import { amountText, tokenCell } from './tokens';
import { ask, button, copyable, el, noteDone, short, signInButton, status, table } from './ui';
import { finishMoving, loadPrevious, markMoved, type AccountRecord } from './vault';
import { ltr, textNodes } from './bidi';
import { t } from './i18n';

type Resume = () => Promise<void>;

/** A step of the move, done or still to do, in the style of the "Protect this account" list. */
function step(done: boolean, text: string, ...more: Node[]): HTMLLIElement {
  const item = el('li', '', done ? 'checked' : 'todo');
  if (done) item.append(el('span', t.doneMark, 'visually-hidden'));
  item.append(...textNodes(text), ...more);
  return item;
}

/**
 * The "Move to your new Kamui account" part of the account page: for an account on a legacy
 * class, the three steps with the first one to take; for the new account of a move in progress,
 * what is done and the funds still to move. Nothing for everyone else, nor for an account whose
 * class can be upgraded in place (`upgradeable`, src/upgrades.ts): it keeps its address.
 */
export async function movingSection(
  page: HomeAccount,
  resume: Resume,
  protectDone: boolean,
  upgradeable: boolean,
): Promise<Node[]> {
  const { record } = page;
  if (record.movingFrom) return newAccountSteps(record, resume, protectDone);
  if (isLegacyClass(record.classHash) && !upgradeable) return legacyAccountSteps(record, resume);
  return [];
}

function legacyAccountSteps(record: AccountRecord, resume: Resume): Node[] {
  const heading = el('h2', t.moveHeading);
  heading.id = 'move-account';
  const list = el('ul', '', 'checklist');
  const create = step(false, t.moveCreate);
  if (config.browserProving === false) {
    create.append(el('p', t.moveCreateNoProving(signInServices()), 'warn'));
  } else {
    const start = (via: LoginProvider) => async () => {
      await startMovingLogin(
        via,
        { account: record.account, classHash: record.classAtBirth ?? record.classHash },
        resume,
      );
    };
    const actions = el('p');
    actions.append(button(t.continueWithGoogle, start('google'), true));
    if (config.appleClientId) actions.append(' ', signInButton('apple', t.continueWithApple, start('apple')));
    create.append(actions, el('p', t.moveSignInTakes, 'note'));
  }
  list.append(create, step(false, t.moveFunds), step(false, `${t.moveProtect} ${t.movePartsStay}`));
  return [heading, el('p', t.moveIntro, 'note'), list];
}

async function newAccountSteps(record: AccountRecord, resume: Resume, protectDone: boolean): Promise<Node[]> {
  const from = record.movingFrom!;
  const heading = el('h2', t.moveHeading);
  heading.id = 'move-account';
  const previous = await loadPrevious();
  const finish = (label: string, question: string) =>
    button(label, async (): Promise<false | void> => {
      if (!(await ask(question, t.yesFinish))) return false;
      if (!(await finishMoving(record))) throw new Error(t.accountChangedElsewhere);
      await resume();
    });
  status(t.readingPreviousBalances);
  const balances = await readBalances(from.account, sweepTokenList());
  status('');
  const toMove = balances.filter((entry) => entry.balance > 0n);
  const unreadable = balances.filter((entry) => entry.unreadable);
  const inWords = (entries: Balance[]) =>
    entries.map((entry) => amountText(entry.balance, entry.info)).join(t.listSeparator);

  // The previous login is not on this device (another device, or site data cleared): with funds
  // still there, the user signs in to the previous account from here first; with none, there is
  // nothing to sign in for.
  const previousHere = !!previous && sameFelt(previous.account.account, from.account);
  if (!previousHere && toMove.length) {
    const nodes: Node[] = [heading, el('p', t.previousNotHere(ltr(short(from.account)), inWords(toMove)), 'warn')];
    if (config.browserProving === false) {
      nodes.push(el('p', t.previousNeedsSignIn(signInServices()), 'warn'));
    } else {
      const start = (via: LoginProvider) => async () => {
        await startPreviousLogin(via, resume);
      };
      const actions = el('p');
      actions.append(button(t.continueWithGoogle, start('google'), true));
      if (config.appleClientId) actions.append(' ', signInButton('apple', t.continueWithApple, start('apple')));
      nodes.push(el('p', t.signInToPrevious, 'note'), actions);
    }
    nodes.push(
      table(
        [t.columnToken, t.columnInPrevious],
        balances.map((entry) => [
          tokenCell(entry.info),
          entry.unreadable ? t.couldNotBeRead : amountText(entry.balance, entry.info),
        ]),
      ),
      finish(t.finishWithoutMoving, t.finishWithoutMovingQuestion(inWords(toMove), ltr(short(from.account)))),
    );
    return nodes;
  }

  const list = el('ul', '', 'checklist');
  // A balance that could not be read is not a zero balance: the step stays open until every
  // balance is read, so "Finish moving" never leaves funds behind on a failed read.
  const move = toMove.length
    ? step(false, t.fundsStillThere(inWords(toMove)))
    : unreadable.length
      ? step(false, t.balancesUnreadable)
      : step(true, from.movedAt ? t.fundsMoved : t.nothingToMove);
  list.append(step(true, t.newAccountExists), move, step(protectDone, `${t.protectBelow} ${t.movePartsStay}`));

  const nodes: Node[] = [
    heading,
    el('p', t.replacesOlder(ltr(short(from.account))), 'note'),
    list,
    table(
      ['', ''],
      [
        [t.previousAccount, copyable(from.account)],
        [t.thisAccount, copyable(record.account)],
      ],
    ),
  ];
  if (balances.length) {
    nodes.push(
      table(
        [t.columnToken, t.columnInPrevious],
        balances.map((entry) => [
          tokenCell(entry.info),
          entry.unreadable ? t.couldNotBeRead : amountText(entry.balance, entry.info),
        ]),
      ),
    );
  }
  if (unreadable.length) nodes.push(el('p', t.tokenLeftWhereItIs, 'warn'));
  if (toMove.length) {
    nodes.push(
      el('p', t.moveOneTransaction, 'note'),
      button(
        t.moveEverything,
        async (): Promise<false | void> => {
          if (!(await ask(t.moveQuestion(inWords(toMove), ltr(short(from.account))), t.yesMoveIt))) return false;
          status(t.movingFunds);
          // Only Kamui pays for this one: it moves the whole STRK balance, so nothing is left for a fee.
          const submit = ownerSubmission(
            signingFor(previous!.owner, previous!.account),
            () => status(t.waitingForStarknet),
            (url, call) => sponsor(url, call),
          );
          const calls: Call[] = toMove.map((entry) => ({
            contractAddress: entry.token,
            entrypoint: 'transfer',
            calldata: [record.account, ...u256Calldata(entry.balance)],
          }));
          const hash = await submit(calls, '/wallet/sponsor');
          await markMoved(record).catch(() => {});
          noteDone(t.movedFunds(inWords(toMove)), { hash, chainId: record.chainId });
          await resume();
        },
        true,
      ),
    );
  } else if (!unreadable.length) {
    nodes.push(el('p', t.previousStays, 'note'), finish(t.finishMoving, t.finishMovingQuestion));
  }
  return nodes;
}
