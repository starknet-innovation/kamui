// Upgrading the account in place, from the account page: a newer version is offered, an owner
// starts, 48 hours pass, any device finishes or cancels. The address stays the same. Accounts of
// the first classes cannot do this and move to a new account instead (src/migration.ts).
import { KamuiSponsorError, cancelUpgradeCall, proposeUpgradeCall } from '../../sdk/src';
import { sameFelt } from '../../sdk/src/utils';
import { isKnownClass } from './account-classes';
import { config, provider } from './context';
import type { HomeAccount } from './home-controller';
import { ownerIdentity, type Signing } from './owner';
import { inWords, localTime } from './time';
import { ask, button, el, noteDone, status } from './ui';
import { readUpgrades, type LiveUpgrade, type UpgradeState } from './upgrade-state';
import type { AccountRecord } from './vault';

type Resume = () => Promise<void>;

const SAME_ACCOUNT = 'Your address, tokens and NFTs stay the same. There is nothing to move.';

/** The upgrade the class table offers to accounts of `classHash`, if this site serves the new class. */
const offerFor = (classHash: string) =>
  config.upgrades?.find(({ from, to }) => sameFelt(from, classHash) && isKnownClass(to));

export const loadUpgrades = (signing: Signing, record: AccountRecord): Promise<UpgradeState> =>
  readUpgrades(
    provider,
    { account: record.account, chainId: record.chainId, owner: ownerIdentity(signing.owner) },
    offerFor,
  );

/** `warning` goes to the top of the page: an upgrade this device did not start. `section` is the rest. */
export function upgradeNodes(
  page: HomeAccount,
  state: UpgradeState,
  resume: Resume,
): { warning: Node[]; section: Node[] } {
  const section = state.live
    .filter(({ startedHere }) => startedHere)
    .flatMap((upgrade) => ownUpgrade(page, upgrade, resume));
  if (state.offer) section.push(...offerNodes(page, state.offer, state.ended, resume));
  const warning = state.live
    .filter(({ startedHere }) => !startedHere)
    .map((upgrade) => foreignUpgrade(page, upgrade, resume));
  if (state.unreadable)
    warning.push(
      el(
        'p',
        'Kamui could not check whether an upgrade of your account is waiting. Reload the page to try again.',
        'warn',
      ),
    );
  return { warning, section };
}

function offerNodes(
  page: HomeAccount,
  offer: NonNullable<UpgradeState['offer']>,
  ended: UpgradeState['ended'],
  resume: Resume,
): Node[] {
  const { record, actions } = page;
  const nodes: Node[] = [el('h2', 'A new version of Kamui is available')];
  if (ended === 'expired')
    nodes.push(el('p', 'Your last upgrade was not finished in time and has expired. You can start it again.', 'warn'));
  if (ended === 'owners-changed')
    nodes.push(
      el(
        'p',
        'Your last upgrade was cancelled because the owners of your account changed. You can start it again.',
        'warn',
      ),
    );
  nodes.push(
    el('p', offer.changes),
    el('p', SAME_ACCOUNT),
    el(
      'p',
      'The upgrade takes 48 hours. Until it is finished your account works as before, and any device signed in to it can cancel. Signing in on a new device, or adding or removing an owner, cancels it too.',
      'note',
    ),
    button(
      'Start the upgrade',
      async () => {
        if (
          !(await ask(
            'Start the upgrade to the new version? You can finish it in 48 hours, and any of your devices can cancel it until then.',
            'Yes, start it',
          ))
        )
          return false;
        status('Starting the upgrade…');
        await actions.send(
          [proposeUpgradeCall(record.account, offer.to)],
          'Upgrade started. Come back in 48 hours to finish it.',
        );
        await resume();
      },
      true,
    ),
  );
  return nodes;
}

/** What can be said about when it can be finished, as a sentence. */
function whenWords({ ready, readyAt, op }: LiveUpgrade): string {
  if (readyAt === null) return 'Kamui has withdrawn this version, so it cannot be finished now.';
  return ready
    ? `It can be finished now, until ${localTime(op.expiresAt)}.`
    : `It can be finished ${inWords(readyAt)}.`;
}

function ownUpgrade(page: HomeAccount, upgrade: LiveUpgrade, resume: Resume): Node[] {
  return [
    el('h2', upgrade.ready ? 'Your upgrade is ready' : 'Your upgrade is waiting'),
    el('p', `You started an upgrade to the new version of Kamui from this device. ${whenWords(upgrade)}`),
    el('p', SAME_ACCOUNT),
    el(
      'p',
      'Your account works as before until the upgrade is finished. Any device signed in to it can cancel. Signing in on a new device, or adding or removing an owner, cancels it too.',
      'note',
    ),
    ...finishButton(page, upgrade, resume, true),
    cancelButton(page, upgrade, resume, false),
  ];
}

function foreignUpgrade(page: HomeAccount, upgrade: LiveUpgrade, resume: Resume): Node {
  const box = el('div', '', 'warn');
  box.setAttribute('role', 'alert');
  box.append(
    el(
      'p',
      `An upgrade of your account is waiting, and as far as Kamui can tell this device did not start it. ${whenWords(upgrade)}${isKnownClass(upgrade.newClass) ? '' : ' It is to a version this site does not know.'}`,
    ),
    el('p', 'If you did not start it on another device, cancel it now, then remove every owner you do not recognise.'),
    cancelButton(page, upgrade, resume, true),
    ...finishButton(page, upgrade, resume, false),
  );
  return box;
}

const cancelButton = ({ record, actions }: HomeAccount, { opId }: LiveUpgrade, resume: Resume, primary: boolean) =>
  button(
    'Cancel the upgrade',
    async () => {
      if (!(await ask('Cancel the upgrade? Your account stays on the version it runs now.', 'Yes, cancel it')))
        return false;
      status('Cancelling the upgrade…');
      await actions.send(
        [cancelUpgradeCall(record.account, opId)],
        'Upgrade cancelled. Your account stays on the version it runs now.',
      );
      await resume();
    },
    primary,
  );

/** Only once it is ready, and only to a class this site serves: it could not open the account afterwards. */
function finishButton({ record }: HomeAccount, upgrade: LiveUpgrade, resume: Resume, primary: boolean): Node[] {
  if (!upgrade.ready || !isKnownClass(upgrade.newClass)) return [];
  return [
    button(
      'Finish the upgrade',
      async () => {
        status('Finishing the upgrade…');
        const transaction = await sendExecution(record.account, upgrade);
        status('Waiting for Starknet…');
        await provider.waitForTransaction(transaction, { errorStates: ['REVERTED'] });
        noteDone('Upgrade finished. Your account runs the new version of Kamui.', {
          hash: transaction,
          chainId: record.chainId,
        });
        await resume(); // main.ts reads the account's class again.
      },
      primary,
    ),
  ];
}

/** `/wallet/upgrade/execute`: anyone may finish an upgrade, so nothing is signed. */
async function sendExecution(account: string, { opId, newClass, data }: LiveUpgrade): Promise<string> {
  let response: Response;
  try {
    response = await fetch(`${config.apiUrl}/wallet/upgrade/execute`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account, opId, newClass, data }),
    });
  } catch (cause) {
    throw new KamuiSponsorError('NETWORK', 0, { cause });
  }
  const body = (await response.json().catch(() => ({}))) as { transaction_hash?: string; error?: string };
  if (response.ok && body.transaction_hash) return body.transaction_hash;
  throw new KamuiSponsorError(body.error ?? 'NO_TRANSACTION_HASH', response.status);
}
