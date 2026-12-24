// Moving to a new Kamui account. A KamuiAccount cannot change its class: its address commits to
// the class hash, so a newer class means a new account per user. The account page of an account
// on a legacy class offers the move in three steps: create the new account with the same sign-in
// (this device's key becomes its first owner), move the funds to it (one transaction from the old
// account, paid by Kamui, which accepts only the user's own new account as recipient), and
// protect the new account again. Passkeys, guardians and sessions stay with the old account.
// See docs/guide/account-classes.md.
import type { Call } from 'starknet';
import { describeAmount, type LoginProvider } from '../../sdk/src';
import { sameFelt, u256Calldata } from '../../sdk/src/utils';
import { isLegacyClass, sweepTokenList } from './account-classes';
import { readBalances, type Balance } from './balances';
import { config, signInServices } from './context';
import type { HomeAccount } from './home-controller';
import { startMovingLogin, startPreviousLogin } from './login';
import { signingFor } from './owner';
import { ownerSubmission } from './owner-submission';
import { tokenCell } from './tokens';
import { ask, button, copyable, el, noteDone, short, status, table } from './ui';
import { finishMoving, loadPrevious, markMoved, type AccountRecord } from './vault';

type Resume = () => Promise<void>;

const HEADING = 'Move to your new Kamui account';

/** A step of the move, done or still to do, in the style of the "Protect this account" list. */
function step(done: boolean, text: string, ...more: Node[]): HTMLLIElement {
  const item = el('li', '', done ? 'checked' : 'todo');
  if (done) item.append(el('span', 'Done: ', 'visually-hidden'));
  item.append(text, ...more);
  return item;
}

const STAYS = 'Passkeys, guardians and sessions stay with the account they were added to and are not moved.';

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
  const heading = el('h2', HEADING);
  heading.id = 'move-account';
  const list = el('ul', '', 'checklist');
  const create = step(
    false,
    'Create your new account: continue with the same sign-in you used for this one. The key this device signs with becomes the first owner of the new account, and no session on this account ends.',
  );
  if (config.browserProving === false) {
    create.append(
      el(
        'p',
        `Creating the new account needs a ${signInServices()} sign-in, which is not available on this network yet.`,
        'warn',
      ),
    );
  } else {
    const start = (via: LoginProvider) => async () => {
      await startMovingLogin(
        via,
        { account: record.account, classHash: record.classAtBirth ?? record.classHash },
        resume,
      );
    };
    const actions = el('p');
    actions.append(button('Continue with Google', start('google'), true));
    if (config.appleClientId) actions.append(' ', button('Continue with Apple', start('apple'), true));
    create.append(
      actions,
      el('p', 'Signing in takes a few minutes the first time, as it did for this account.', 'note'),
    );
  }
  list.append(
    create,
    step(
      false,
      'Move your funds: STRK, ETH and the other tokens Kamui lists, from this account to the new one, in one transaction that Kamui pays for.',
    ),
    step(false, `Protect the new account: add a passkey and guardians to it again. ${STAYS}`),
  );
  return [
    heading,
    el(
      'p',
      'Kamui accounts now run a newer version. This account keeps working as it is; moving gives you an account on the new version and brings your funds over, in three steps.',
      'note',
    ),
    list,
  ];
}

async function newAccountSteps(record: AccountRecord, resume: Resume, protectDone: boolean): Promise<Node[]> {
  const from = record.movingFrom!;
  const heading = el('h2', HEADING);
  heading.id = 'move-account';
  const previous = await loadPrevious();
  const finish = (label: string, question: string) =>
    button(label, async (): Promise<false | void> => {
      if (!(await ask(question, 'Yes, finish'))) return false;
      if (!(await finishMoving(record))) throw new Error('The account changed in another tab. Reload this page.');
      await resume();
    });
  status('Reading the balances of your previous account…');
  const balances = await readBalances(from.account, sweepTokenList());
  status('');
  const toMove = balances.filter((entry) => entry.balance > 0n);
  const unreadable = balances.filter((entry) => entry.unreadable);
  const inWords = (entries: Balance[]) => entries.map((entry) => describeAmount(entry.balance, entry.info)).join(', ');

  // The previous login is not on this device (another device, or site data cleared): with funds
  // still there, the user signs in to the previous account from here first; with none, there is
  // nothing to sign in for.
  const previousHere = !!previous && sameFelt(previous.account.account, from.account);
  if (!previousHere && toMove.length) {
    const nodes: Node[] = [
      heading,
      el(
        'p',
        `This account replaces ${short(from.account)}, which still holds ${inWords(toMove)}, but this device is not signed in to that account, so its funds cannot be moved from here yet.`,
        'warn',
      ),
    ];
    if (config.browserProving === false) {
      nodes.push(
        el(
          'p',
          `Moving them needs a ${signInServices()} sign-in to the previous account, which is not available on this network yet. A device that is still signed in to it can move them.`,
          'warn',
        ),
      );
    } else {
      const start = (via: LoginProvider) => async () => {
        await startPreviousLogin(via, resume);
      };
      const actions = el('p');
      actions.append(button('Continue with Google', start('google'), true));
      if (config.appleClientId) actions.append(' ', button('Continue with Apple', start('apple'), true));
      nodes.push(
        el(
          'p',
          'Sign in to the previous account with the same sign-in you used for it. The key this device signs with is added to that account, this account stays signed in, and the funds can then be moved from this page.',
          'note',
        ),
        actions,
      );
    }
    nodes.push(
      table(
        ['Token', 'In the previous account'],
        balances.map((entry) => [
          tokenCell(entry.info),
          entry.unreadable ? 'could not be read' : describeAmount(entry.balance, entry.info),
        ]),
      ),
      finish(
        'Finish without moving',
        `Finish the move without moving ${inWords(toMove)}? They stay in ${short(from.account)}, and this page then shows only the new account.`,
      ),
    );
    return nodes;
  }

  const list = el('ul', '', 'checklist');
  // A balance that could not be read is not a zero balance: the step stays open until every
  // balance is read, so "Finish moving" never leaves funds behind on a failed read.
  const move = toMove.length
    ? step(false, `Move your funds: ${inWords(toMove)} are still in the previous account.`)
    : unreadable.length
      ? step(false, 'Move your funds: some balances of the previous account could not be read yet.')
      : step(
          true,
          from.movedAt
            ? 'Your funds were moved to this account.'
            : 'Nothing to move: the previous account holds none of the tokens Kamui moves.',
        );
  list.append(
    step(true, 'Your new account exists, and this device is one of its owners.'),
    move,
    step(protectDone, `Protect the new account: the list under "Protect this account" below. ${STAYS}`),
  );

  const nodes: Node[] = [
    heading,
    el('p', `This account replaces ${short(from.account)}, which runs an older version of Kamui.`, 'note'),
    list,
    table(
      ['', ''],
      [
        ['Previous account', copyable(from.account)],
        ['This account', copyable(record.account)],
      ],
    ),
  ];
  if (balances.length) {
    nodes.push(
      table(
        ['Token', 'In the previous account'],
        balances.map((entry) => [
          tokenCell(entry.info),
          entry.unreadable ? 'could not be read' : describeAmount(entry.balance, entry.info),
        ]),
      ),
    );
  }
  if (unreadable.length)
    nodes.push(el('p', 'A token that could not be read is left where it is. Reload the page to try again.', 'warn'));
  if (toMove.length) {
    nodes.push(
      el(
        'p',
        'Everything listed moves in one transaction from the previous account to this one. Kamui pays for it, and accepts only your own new account as the destination.',
        'note',
      ),
      button(
        'Move everything to the new account',
        async (): Promise<false | void> => {
          if (
            !(await ask(
              `Move ${inWords(toMove)} from ${short(from.account)} to this account? Kamui pays for the transaction.`,
              'Yes, move it',
            ))
          )
            return false;
          status('Moving your funds…');
          const submit = ownerSubmission(signingFor(previous!.owner, previous!.account), () =>
            status('Waiting for Starknet…'),
          );
          const calls: Call[] = toMove.map((entry) => ({
            contractAddress: entry.token,
            entrypoint: 'transfer',
            calldata: [record.account, ...u256Calldata(entry.balance)],
          }));
          const hash = await submit(calls, '/wallet/sponsor');
          await markMoved(record).catch(() => {});
          noteDone(`Moved ${inWords(toMove)} to this account.`, { hash, chainId: record.chainId });
          await resume();
        },
        true,
      ),
    );
  } else if (!unreadable.length) {
    nodes.push(
      el(
        'p',
        'The previous account stays on Starknet with its owners, guardians and sessions, and the owner this device signed in with there stays an owner of it. Finishing only makes this page show your new account alone.',
        'note',
      ),
      finish(
        'Finish moving',
        'Finish the move? This page then shows only the new account; the previous one stays on Starknet as it is.',
      ),
    );
  }
  return nodes;
}
