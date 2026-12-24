// The account page: this device's account, its owners, its sessions and the recovery file.
import {
  KamuiReader,
  MAX_OWNERS,
  OWNER_KINDS,
  ownerKey,
  ownerKindName,
  webAuthnAvailable,
  presetForOrigin,
  serializePepperFile,
  type GuardianRecord,
  type OwnerRecord,
} from '../../sdk/src';
import type { Call } from 'starknet';
import { accountActions, accountChangesPaid, guardianCandidates, readAccount, refuseGuardian, type HomeAccount } from './home-controller';
import { addPasskey } from './passkey-registration';
import { ownerSubmission } from './owner-submission';
import { confirmRecoveryFileSaved, dismissRecoveryNotice, forget, loadGuardianCandidates, loadPrevious, saveGuardianCandidates, type AccountRecord, type GuardianCandidate } from './vault';
import { config, presets, provider, signInServices } from './context';
import { classNow } from './account-classes';
import { scopeNodes } from './presets';
import { isSameOwner, signingFor, type Signing } from './owner';
import { ethereumProvider, ethereumWalletAcceptance, inWords, starknetWalletAcceptance, starknetWallets } from './wallets';
import { MAX_GUARDIANS, RECOVERY_DAYS, ethereumWalletGuardian, everyWeightOne, guardianCalls, readGuardians, starknetWalletGuardian, thresholdBeforeRemoval, totalWeight, type GuardianState } from './guardians';
import { loadSessions, registryFor } from './sessions';
import { isUnmetered, uncoveredWarning } from './token-calls';
import { limitRows, lookUpTokens, spendingLimits, tokenCell } from './tokens';
import { movingSection } from './migration';
import { loadUpgrades, upgradeNodes } from './upgrades';
import { checkRecovery, ownChange, ownersChangeShown, recoveryNotice, type RecoveryCheck } from './recovery-notice';
import { addressCode, ask, button, copyable, el, noteDone, sameFelt, short, show, status, table, takeDone } from './ui';
import { localTime, plural } from './time';

// What returning without this browser's key takes. Without browser proving (mainnet today) there
// is no Google or Apple sign-in to fall back on.
const RETURN_WITHOUT_KEY = config.browserProving === false
  ? `getting back in needs a passkey added to the account, or guardian recovery (${signInServices()} sign-in is not available on this network yet)`
  : 'signing in again means verifying your sign-in again, which takes a few minutes';

// Shown when the API says Kamui pays no fees for account changes (its wallet budget is zero).
const ACCOUNT_CHANGES_UNPAID = 'Kamui is not paying the fees of changes to your account on this network for now, so adding a passkey, a wallet or a guardian, removing an owner and revoking a session are refused. Your account and its sessions keep working.';

/** Shows the right page for where things stand. Passed in by main.ts, which owns routing. */
type Resume = () => Promise<void>;

/** The "Sessions" part of the account page. */
async function sessionsSection(page: HomeAccount, resume: Resume): Promise<Node[]> {
  const { signing, record, reader, actions } = page;
  const full = el('p', '', 'warn');
  full.hidden = true;
  const { sessions, registryReachable } = await loadSessions(signing, record, reader, () => {
    full.textContent = 'Kamui\'s list of your sessions is full. A session approved on this device is shown here but not on your other devices. Revoke the sessions you no longer use.';
    full.hidden = false;
  });
  const tokenOf = await lookUpTokens(sessions.flatMap((session) => [...session.limits.map((limit) => limit.token), ...session.unlimited]));

  const nodes: Node[] = [
    el('h2', `Sessions (${sessions.length})`),
    el('p', 'A session lets a site act for your account within limits, without asking you each time. The limits shown here are read from your account. The site names are what Kamui recorded when you approved each session.', 'note'),
  ];
  if (!registryReachable) {
    nodes.push(el('p', 'Kamui could not load its list of your sessions, so some may be missing here. They keep working until they expire or are revoked. "Revoke all sessions" ends every one of them, listed or not.', 'warn'));
  } else if (sessions.length === 0) {
    nodes.push(el('p', 'No site has a session on your account.'));
  }

  nodes.push(full);

  for (const session of sessions) {
    const box = el('div', '', 'session');
    box.append(el('p', session.origin, 'origin'));
    if (session.appName) box.append(el('p', `It called itself "${session.appName}".`, 'note'));
    if (session.calls.length) {
      // Named by the reviewed preset for the site, when there is one (presets/README.md).
      const reviewed = presetForOrigin(presets, session.origin, record.chainId);
      if (reviewed) box.append(el('p', `Reviewed by Kamui: ${reviewed.preset.name}.`, 'note'));
      box.append(...scopeNodes(session.calls, reviewed?.chain ?? null));
      for (const call of session.calls.filter(isUnmetered)) box.append(el('p', uncoveredWarning({ call, why: 'unmetered' }), 'warn'));
    }
    if (session.scopeEntries !== session.calls.length) {
      box.append(
        el('p', `Your account holds ${plural(session.scopeEntries, 'permission')} for this session, and Kamui knows ${session.calls.length} of them. It may be able to call more than is shown. Revoke it if you do not recognise it.`, 'warn'),
      );
    }
    box.append(table([], limitRows(session.validUntil, session.maxCalls, session.maxFeePerTx)));
    if (session.limits.length) box.append(...spendingLimits(session.limits, tokenOf));
    for (const token of session.unlimited) {
      const cell = el('p', 'This session can spend any amount of this token: ', 'warn');
      cell.append(tokenCell(tokenOf(token)));
      box.append(cell);
    }
    box.append(
      button('Revoke', async () => {
        if (!(await ask(`Revoke the session for ${session.origin}? The site will have to ask you again.`, 'Yes, revoke'))) return false;
        status('Revoking the session…');
        await actions.revoke(session.publicKey, session.origin);
        await showHome(signing, record, resume);
      }),
    );
    nodes.push(box);
  }

  // Shown even when the list is empty: the list can be incomplete (a full registry keeps sessions
  // approved on other devices out of it), and this button is the one remedy that needs no list.
  nodes.push(
    button('Revoke all sessions', async () => {
      if (!(await ask('Revoke every session on your account? Each site will have to ask you again.', 'Yes, revoke all'))) return false;
      status('Revoking every session…');
      await actions.revokeAll();
      // Drawing the page again finds the registry's records dead and removes them.
      await showHome(signing, record, resume);
    }),
  );
  return nodes;
}

/** The "Wallets" part of the account page: a Starknet or an Ethereum wallet as an owner. */
async function walletsSection(page: HomeAccount, resume: Resume): Promise<Node[]> {
  const { signing, record, reader, owners, anchor, actions, ethereumSupport } = page;
  const refuseIfGuardian = refuseGuardian(await reader.guardians());
  const nodes: Node[] = [el('h2', 'Wallets')];
  const room = owners.length < MAX_OWNERS;
  const [wallets, ethereum] = [await starknetWallets(), ethereumProvider()];
  if (!wallets.length && !ethereum) {
    nodes.push(el('p', 'No wallet extension was found in this browser. A Starknet wallet (Ready, Braavos) or an Ethereum wallet (MetaMask, Rabby) installed here can be added as an owner of your account.', 'note'));
    return nodes;
  }
  nodes.push(el('p', 'A wallet you add is an owner: it can approve sessions, sign for your account and remove other owners. Adding one ends every session on your account.', 'note'));
  if (!room) nodes.push(el('p', `Your account has ${MAX_OWNERS} owners, the most it can hold. Remove one before adding a wallet.`, 'note'));
  for (const wallet of wallets) {
    if (!room) break;
    nodes.push(
      button(`Add ${wallet.name} (Starknet wallet)`, async () => {
        if (!(await ask(`Add ${wallet.name} as an owner of your account? It will ask you to sign once. Every session on your account will end.`, 'Yes, add it'))) return false;
        status(`${wallet.name} accepts ownership…`);
        const { signer, call } = await starknetWalletAcceptance(wallet, record.chainId, record.account, owners, anchor, refuseIfGuardian);
        status('Adding the wallet to your account…');
        await actions.addWallet(signer, call, `${wallet.name} added as an owner of your account.`);
        await showHome(signing, record, resume);
      }),
    );
  }
  if (ethereumSupport === 'lookup-failed') {
    nodes.push(el('p', 'Could not check Ethereum wallet support. Reload this page to try again.', 'note'));
  } else if (ethereumSupport === 'unavailable') {
    nodes.push(el('p', 'This account has no EIP-191 verifier. To add an Ethereum wallet as an owner or guardian in the keychain, move to a new Kamui account with EIP-191 support.', 'note'));
  } else if (ethereumSupport === 'supported' && ethereum && room) {
    nodes.push(
      button('Add an Ethereum wallet', async () => {
        if (!(await ask('Add your Ethereum wallet as an owner of your account? It will ask you to sign a message once. Every session on your account will end.', 'Yes, add it'))) return false;
        status('The Ethereum wallet accepts ownership…');
        const { signer, call } = await ethereumWalletAcceptance(ethereum, record.account, owners, anchor, refuseIfGuardian);
        status('Adding the wallet to your account…');
        await actions.addWallet(signer, call, 'Ethereum wallet added as an owner of your account.');
        await showHome(signing, record, resume);
      }),
    );
  }
  return nodes;
}

/** The "Guardians" part of the account page. */
async function guardiansSection(page: HomeAccount, resume: Resume, proposed: GuardianCandidate[], state: GuardianState): Promise<Node[]> {
  const { signing, record, owners, actions } = page;
  const guardiansHeading = el('h2', 'Guardians');
  guardiansHeading.id = 'guardians';
  const nodes: Node[] = [guardiansHeading];
  // The Starknet wallet extensions, found without asking them anything: drawing this page must
  // never open a wallet's unlock or connection prompt (that would hold the whole page until it is
  // answered). A wallet is asked for its account only when the user chooses to add it.
  const wallets = await starknetWallets();
  const candidates = await guardianCandidates(state, owners, proposed, saveGuardianCandidates);
  const propose = async (c: GuardianCandidate) => {
    await candidates.remember(c, () => status('Proposing the guardian…'));
    await send([guardianCalls.proposeAdd(record.account, c)], 'Guardian proposed. Come back in 48 hours to finish adding it.');
  };
  const send = async (calls: Call[], done: string) => {
    await actions.send(calls, done);
    await showHome(signing, record, resume);
  };

  nodes.push(el('p', `Guardians can recover this account together if you lose every owner: when enough of them approve, a new owner is added after ${RECOVERY_DAYS} days, unless you cancel. A guardian never signs for your account. Adding one takes 48 hours.`, 'note'));
  nodes.push(...guardianListNodes(state, record.account, send));
  nodes.push(...pendingGuardianNodes(state, send));
  if (state.guardians.length < MAX_GUARDIANS) nodes.push(...addGuardianButtons(page, wallets, candidates.alreadyListed, propose));
  return nodes;
}

type SendCalls = (calls: Call[], done: string) => Promise<void>;

/** What removing a guardian does, with `left` others and the threshold it has to be lowered to, if any. */
function removalEffect(left: number, lower: number | undefined, counted: boolean): string {
  if (lower !== undefined) {
    const needed = counted ? `${lower} of the ${left} left` : `a total weight of ${lower}`;
    return `Without it your other guardians could not reach the number who must approve, so this also proposes to require ${needed}, which takes 48 hours. Come back then and finish both together: with only the first one done, this guardian could start a recovery with fewer approvals.`;
  }
  return left ? 'The removal takes 24 hours.' : 'It is your last one, so the removal takes 48 hours. After that no guardian can recover your account.';
}

/**
 * Proposes the removal of `g`, with the lower threshold it needs. A change that is already proposed
 * is not proposed twice, because the account refuses it: when another guardian went first, a
 * removal that is already waiting can need a lower threshold than the one proposed with it.
 */
function removeGuardianButton(state: GuardianState, account: string, g: GuardianRecord, send: SendCalls): Node {
  const lower = thresholdBeforeRemoval(state.guardians, state.threshold, g);
  const lowering = lower !== undefined && !state.pending.some((p) => p.kind === 'threshold' && p.threshold === lower);
  const removing = state.pending.some((p) => p.kind === 'remove' && p.guardianId === g.id);
  if (removing && !lowering) return el('span', '', 'note');
  return button('Remove', async () => {
    const kind = ownerKindName(g.kind);
    const question = removing ? `The removal of this ${kind} is already proposed.` : `Remove this ${kind} as a guardian?`;
    const left = state.guardians.length - 1;
    if (!(await ask(`${question} ${removalEffect(left, lower, everyWeightOne(state.guardians))}`, 'Yes, remove it'))) return false;
    status('Proposing the removal…');
    await send(
      [...(lowering ? [guardianCalls.proposeThreshold(account, lower)] : []), ...(removing ? [] : [guardianCalls.proposeRemove(account, g.id)])],
      `Removal proposed. Come back in ${lower !== undefined || !left ? 48 : 24} hours to finish it.`,
    );
  });
}

/** The guardians table, the threshold, and the buttons that change it. */
function guardianListNodes(state: GuardianState, account: string, send: SendCalls): Node[] {
  if (!state.guardians.length) return [el('p', 'Your account has no guardians.', 'note')];
  const counted = everyWeightOne(state.guardians);
  const nodes: Node[] = [
    table(['', 'Key', ...(counted ? [] : ['Weight']), ''], state.guardians.map((g) => [ownerKindName(g.kind), addressCode(ownerKey(g.kind, g.pubkey)), ...(counted ? [] : [String(g.weight)]), removeGuardianButton(state, account, g, send)])),
    counted
      ? el('p', `${state.threshold} of ${state.guardians.length} guardian${state.guardians.length === 1 ? '' : 's'} must approve a recovery.`, 'note')
      : el('p', `Your guardians do not all count the same: a recovery needs approvals whose weights add up to ${state.threshold}, out of ${totalWeight(state.guardians)} for all of them. This page changes the threshold only when every guardian has weight 1.`, 'note'),
  ];
  // On chain the threshold is a summed weight. It is offered as "N of M guardians" only when
  // every guardian weighs 1, where the two are the same thing.
  for (let t = 1; counted && t <= state.guardians.length; t++) {
    if (t === state.threshold || state.pending.some((p) => p.kind === 'threshold')) continue;
    nodes.push(button(`Require ${t} of ${state.guardians.length}`, async () => {
      if (!(await ask(`Require ${t} of ${state.guardians.length} guardians to approve a recovery? The change takes 48 hours and cancels any recovery in flight.`, 'Yes, change it'))) return false;
      status('Proposing the threshold…');
      await send([guardianCalls.proposeThreshold(account, t)], 'Change proposed. Come back in 48 hours to finish it.');
    }));
  }
  return nodes;
}

/** A guardian change that is proposed: a button once it can be completed, a note until then. */
function pendingGuardianNodes(state: GuardianState, send: SendCalls): Node[] {
  /** The threshold change `p` waits for, when both can be completed. */
  const lowering = (p: GuardianState['pending'][number]) =>
    p.needsThreshold !== undefined && p.ready
      ? state.pending.find((other) => other.kind === 'threshold' && other.ready && other.threshold! <= p.needsThreshold!)
      : undefined;
  const joined = new Set(state.pending.map(lowering));
  return state.pending.filter((p) => !joined.has(p)).map((p) => {
    const what = p.kind === 'add' ? `Adding ${p.label} as a guardian` : p.kind === 'remove' ? `Removing ${p.label}` : `Requiring ${p.label}`;
    if (p.needsThreshold !== undefined && p.ready) {
      // Sent together with the change it waits for, so that no time passes between the two.
      const lower = lowering(p);
      if (lower) {
        return button(`Finish: ${what[0]!.toLowerCase()}${what.slice(1)} and requiring ${lower.threshold} to recover`, async () => {
          status('Completing both changes…');
          await send([lower.execute, p.execute], 'Both changes completed.');
        });
      }
      return el('p', `${what} is proposed. It can be completed once a recovery needs no more than ${p.needsThreshold}${everyWeightOne(state.guardians) ? (p.needsThreshold === 1 ? ' guardian' : ' guardians') : ' in total weight'}: change that first.`, 'note');
    }
    return p.ready
      ? button(`Finish: ${what[0]!.toLowerCase()}${what.slice(1)}`, async () => {
          status('Completing the change…');
          await send([p.execute], 'Change completed.');
        })
      : el('p', `${what} is proposed; it can be completed ${inWords(p.readyAt)}.`, 'note');
  });
}

/** The buttons that propose a Starknet or an Ethereum wallet as a guardian. */
function addGuardianButtons(page: HomeAccount, wallets: Awaited<ReturnType<typeof starknetWallets>>, alreadyListed: (label: string) => boolean, propose: (c: GuardianCandidate) => Promise<void>): Node[] {
  const { record, ethereumSupport } = page;
  const nodes: Node[] = [];
  for (const wallet of wallets) {
    const label = `${wallet.name} (Starknet wallet)`;
    if (alreadyListed(label)) continue;
    nodes.push(button(`Add ${label} as a guardian`, async () => {
      if (!(await ask(`Add ${label} as a guardian? It signs one message now to show it can approve a recovery, and will be able to recover your account together with the other guardians, after 48 hours. It does not sign for your account.`, 'Yes, add it'))) return false;
      status(`${wallet.name} shares its account…`);
      await propose(await starknetWalletGuardian(wallet, record.chainId, record.account));
    }));
  }
  if (ethereumSupport === 'supported') {
    nodes.push(button('Add an Ethereum wallet as a guardian', async () => {
      if (!(await ask('Add your Ethereum wallet as a guardian? It signs one message now so its key is known, and can then recover your account together with the other guardians, after 48 hours.', 'Yes, add it'))) return false;
      status('The Ethereum wallet reveals its key…');
      const c = await ethereumWalletGuardian(record.account);
      if (!c) throw new Error('No Ethereum wallet was found.');
      await propose(c);
    }));
  }
  return nodes;
}

/** The row label for an owner: what it is, and whether it is the one signing here. */
function ownerLabel(owner: OwnerRecord, signing: Signing): string {
  const mine = isSameOwner(signing.owner, owner.kind, owner.pubkey);
  const name = ownerKindName(owner.kind);
  if (!mine) return name;
  return sameFelt(owner.kind, OWNER_KINDS.WEBAUTHN_P256) ? 'this passkey' : 'this device';
}

/**
 * "Protect this account": the three things a new account is missing, each with where to do it
 * on this page, and how many are done. A row that cannot apply here (the recovery file on a
 * device that signed in with a passkey) is left out of the count rather than shown undone.
 */
function checklist(record: AccountRecord, owners: OwnerRecord[], guardians: GuardianState, canAddPasskey: boolean): { nodes: Node[]; refresh: () => void; allDone: () => boolean } {
  const heading = el('h2', 'Protect this account');
  const progress = el('p', '', 'note');
  const list = el('ul', '', 'checklist');
  const row = (done: boolean, text: string, link?: { label: string; href: string }) => {
    const item = el('li', '', done ? 'checked' : 'todo');
    if (done) item.append(el('span', 'Done: ', 'visually-hidden'));
    item.append(text);
    if (!done && link) {
      const a = el('a', link.label);
      a.href = link.href;
      item.append(' ', a);
    }
    return item;
  };
  const refresh = () => {
    const hasPasskey = owners.some((owner) => sameFelt(owner.kind, OWNER_KINDS.WEBAUTHN_P256));
    const rows = [
      hasPasskey
        ? row(true, 'A passkey is an owner of this account. It signs you in on another device, and a lost browser key does not lock you out.')
        : row(false, 'Add a passkey, so a cleared or lost browser does not lock you out. A passkey your password manager syncs, such as iCloud Keychain or Google Password Manager, also signs you in on your phone.', canAddPasskey ? { label: 'Add a passkey', href: '#add-passkey' } : undefined),
      guardians.guardians.length
        ? row(true, `${plural(guardians.guardians.length, 'guardian')} can recover this account if you lose every owner.`)
        : row(false, 'Name a guardian: a wallet, or someone you trust, that can get you back in if you lose every owner.', { label: 'Add a guardian', href: '#guardians' }),
      ...(record.pepperFile
        ? [record.recoveryFileConfirmedAt
          ? row(true, `Recovery file marked as saved on ${localTime(record.recoveryFileConfirmedAt)}.`)
          : row(false, 'Download the recovery file and keep it outside the browser.', { label: 'Download recovery file', href: '#recovery-file-section' })]
        : []),
    ];
    const done = rows.filter((item) => item.classList.contains('checked')).length;
    progress.textContent = done === rows.length ? 'All done.' : `${done} of ${rows.length} done.`;
    list.replaceChildren(...rows);
    allDone = done === rows.length;
  };
  let allDone = false;
  refresh();
  return { nodes: [heading, progress, list], refresh, allDone: () => allDone };
}

function recoveryFileSection(record: AccountRecord, refreshChecklist: () => void): Node[] {
  const heading = el('h2', 'Recovery file');
  heading.id = 'recovery-file-section';
  const pepperFile = record.pepperFile;
  if (!pepperFile) {
    return [heading, el('p', `You signed in with a passkey, so this device holds no recovery file. The file is made at a ${signInServices()} sign-in; download it from a device that signed in that way.`, 'note')];
  }

  const nodes: Node[] = [
    heading,
    el('p', 'Keep this file outside the browser. Browser storage can be cleared, including by Safari after inactivity. Losing this device’s key requires another sign-in, which ends every session; a lost key may remain in the device list until you remove it.', 'warn'),
    el('p', 'Keep a copy. Together with your sign-in, it lets you reach your account even if Kamui\'s own account lookup is ever lost: choose the file on the sign-in page. Anyone who has the file can see which account is yours, but cannot use it.', 'note'),
    button('Download recovery file', () => {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([serializePepperFile(pepperFile)], { type: 'application/json' }));
      link.download = 'kamui-recovery.json';
      link.click();
      return false;
    }),
  ];
  if (!record.recoveryFileConfirmedAt) {
    const confirmFile = button('I saved a copy outside the browser', async (): Promise<false> => {
      if (await confirmRecoveryFileSaved(record)) {
        refreshChecklist();
        confirmFile.remove();
        status('Recovery file marked as saved.');
      } else {
        status('The account changed in another tab. Reload this page before marking the recovery file as saved.');
      }
      return false;
    });
    nodes.push(confirmFile);
  }
  return nodes;
}

/**
 * For the sign-out question during a move: the previous account's login goes with it
 * (src/migration.ts offers to sign in to it again). Empty when no previous login is held here.
 */
async function previousAccountWarning(record: AccountRecord): Promise<string> {
  if (!record.movingFrom) return '';
  const previous = await loadPrevious();
  if (!previous || !sameFelt(previous.account.account, record.movingFrom.account)) return '';
  return ` This device is also signed in to the account this one replaces, ${short(record.movingFrom.account)}; signing out forgets that key here too, and you can sign in to it again from this page.`;
}

/** The notice about a pending recovery of the account this one replaced, while this device can still sign for it. */
async function previousAccountNotice(record: AccountRecord, resume: Resume): Promise<{ node: Node; shown: () => Promise<void> } | null> {
  const previous = await loadPrevious().catch(() => null);
  if (!previous || sameFelt(previous.account.account, record.account)) return null;
  // It may have been upgraded since its class was stored.
  const classHash = await classNow(previous.account.account, previous.account.classHash).catch(() => previous.account.classHash);
  const running = { ...previous.account, classHash };
  const check = await checkRecovery(running);
  return {
    node: recoveryNotice({ signing: signingFor(previous.owner, running), record: running, check, place: 'previous', resume }),
    shown: () => ownersChangeShown(running, check),
  };
}

export async function showHome(signing: Signing, record: AccountRecord, resume: Resume, checking: Promise<RecoveryCheck> = checkRecovery(record)) {
  // The page before this one stays visible while the account is read; the status line says so.
  status('Reading your account…');
  const readingPrevious = previousAccountNotice(record, resume);
  const reader = new KamuiReader(provider, record.account);
  // Guardians proposed from here, kept with the key they were proposed with so their proposal is
  // still found, and can be finished, after a reload, and so a wallet that is already a guardian
  // is not offered again; dropped once neither pending nor a guardian. Read once, here, for both
  // the checklist and the guardians section.
  const proposed = await loadGuardianCandidates();
  const [account, guardianState, changesPaid, upgrades] = await Promise.all([
    readAccount(reader, Boolean(ethereumProvider())),
    readGuardians(reader, record.account, proposed),
    accountChangesPaid(config.apiUrl),
    loadUpgrades(signing, record),
  ]);
  const { owners } = account;
  const actions = accountActions(
    record.account, reader,
    ownerSubmission(signing, () => status('Waiting for Starknet…')),
    (done, hash) => noteDone(done, { hash, chainId: record.chainId }),
    (key) => registryFor(signing, record).remove(key),
    (transaction) => ownChange(record, { transaction }),
  );
  const page: HomeAccount = { ...account, signing, record, reader, actions };
  const register = (retire?: string) => addPasskey(page, status, retire);
  // Any WebAuthn browser can register a passkey: on this device, a security key, a phone or a
  // password manager, which a platform-authenticator check does not see.
  const canAddPasskey = webAuthnAvailable();

  /** The button that removes `owner` from the account, for the owners table and the note after a recovery. */
  const removeButton = (owner: OwnerRecord) => button('Remove', async () => {
    const what = sameFelt(owner.kind, OWNER_KINDS.WEBAUTHN_P256) ? 'this passkey' : sameFelt(owner.kind, OWNER_KINDS.STARK) ? 'this device\'s key' : `this ${ownerKindName(owner.kind)}`;
    if (!(await ask(`Remove ${what} from your account? Every session on your account will end.`, 'Yes, remove it'))) return false;
    status('Removing the owner…');
    await actions.removeOwner(ownerKey(owner.kind, owner.pubkey));
    await showHome(signing, record, resume);
  });
  const ownerRows = owners.map((owner): (string | Node)[] => {
    const mine = isSameOwner(signing.owner, owner.kind, owner.pubkey);
    const action = mine || owners.length === 1 ? el('span', '', 'note') : removeButton(owner);
    return [mine ? ownerLabel(owner, signing) : ownerKindName(owner.kind), addressCode(ownerKey(owner.kind, owner.pubkey)), action];
  });

  // After a guardian recovery, the owners from before are still listed: finalizing adds a key, it
  // removes none. They are pointed at, each with its Remove, until they are gone or the user
  // dismisses the note. Nothing is said once none is left.
  const others = owners.filter((owner) => !isSameOwner(signing.owner, owner.kind, owner.pubkey));
  const recovered: Node[] = [];
  if (record.recoveredAt && others.length) {
    const forgetNote = async () => {
      await dismissRecoveryNotice(record);
      await resume();
    };
    const note = el('div', '', 'warn');
    note.append(
      el('p', `This device got into your account through a guardian recovery (${localTime(record.recoveredAt)}). ${others.length === 1 ? 'The owner from before is' : `The ${others.length} owners from before are`} still listed and can still sign for your account: remove the ones you no longer hold.`),
      table(['', 'Key', ''], others.map((owner) => [ownerKindName(owner.kind), addressCode(ownerKey(owner.kind, owner.pubkey)), removeButton(owner)])),
      button('Dismiss, I still hold them', forgetNote),
    );
    recovered.push(note);
  } else if (record.recoveredAt) {
    await dismissRecoveryNotice(record).catch(() => {});
  }

  // What the action before this draw achieved, if there was one.
  const done = takeDone();
  const protect = checklist(record, owners, guardianState, canAddPasskey && owners.length < MAX_OWNERS);
  const upgrade = upgradeNodes(page, upgrades, resume);
  // A pending recovery comes before everything else, what was just done included.
  const recoveryCheck = await checking;
  const previousNotice = await readingPrevious;
  const nodes: Node[] = [
    recoveryNotice({ signing, record, check: recoveryCheck, place: 'account', resume }),
    ...(previousNotice ? [previousNotice.node] : []),
    ...(done ? [done] : []),
    ...upgrade.warning,
    ...recovered,
    ...(changesPaid ? [] : [el('p', ACCOUNT_CHANGES_UNPAID, 'warn')]),
    el('h2', 'Your account'),
    table([], [['Address', copyable(record.account)]]),
    ...upgrade.section,
    // An account on a legacy class, or the new account of a move in progress: the move's steps.
    ...(await movingSection(page, resume, protect.allDone(), upgrades.upgradeable)),
    ...protect.nodes,
    el('h2', `Owners (${owners.length} of ${MAX_OWNERS})`),
    table(['', 'Key', ''], ownerRows),
    el('p', 'Each device you sign in on has its own key. A passkey or a wallet you add is an owner too. Removing any owner ends every session on your account.', 'note'),
  ];
  if (canAddPasskey && owners.length < MAX_OWNERS) {
    const device = signing.owner;
    const hasPasskey = owners.some((owner) => sameFelt(owner.kind, OWNER_KINDS.WEBAUTHN_P256));
    if (device.kind === 'STARK' && !hasPasskey) {
      // A fresh account: the key this browser made at sign-in is its only kind of owner. Offer to
      // make the passkey the owner instead, so nothing secret stays in browser storage.
      nodes.push(
        el('h2', 'Protect this account with a passkey'),
        el('p', `This device signs with a key kept in this browser. Clearing site data loses it, and ${RETURN_WITHOUT_KEY}. A passkey lives on this device, a security key, your phone or in your password manager, often syncs with your other devices, and signs you in there without the wait. Replacing the key ends every session on your account.`, 'note'),
        Object.assign(button('Replace this device\'s key with a passkey', async () => {
          if (!(await ask('Replace this device\'s key with a passkey? The key in this browser stops being an owner, and every session on your account will end.', 'Yes, use a passkey'))) return false;
          await register(device.publicKey);
          await resume(); // This device now signs as the passkey; main.ts reads the vault again.
        }, true), { id: 'add-passkey' }),
        button('Add a passkey and keep this device\'s key', async () => {
          if (!(await ask('Add a passkey to your account? Every session on your account will end.', 'Yes, add a passkey'))) return false;
          await register();
          await showHome(signing, record, resume);
        }),
      );
    } else {
      nodes.push(
        el('p', 'A passkey lives on this device, a security key, your phone or in your password manager, and signs you in on another device at once. Adding one ends every session on your account.', 'note'),
        Object.assign(button('Add a passkey', async () => {
          if (!(await ask('Add a passkey to your account? Every session on your account will end.', 'Yes, add a passkey'))) return false;
          await register();
          await showHome(signing, record, resume);
        }), { id: 'add-passkey' }),
      );
    }
  }
  nodes.push(...(await walletsSection(page, resume)));
  nodes.push(...(await guardiansSection(page, resume, proposed, guardianState)));
  nodes.push(...(await sessionsSection(page, resume)));
  nodes.push(...recoveryFileSection(record, protect.refresh));

  const passkeyHere = signing.owner.kind === 'WEBAUTHN_P256';
  // Without browser proving (mainnet today) Google and Apple sign-in are not offered, so a lost
  // device key comes back only through a passkey owner or guardian recovery.
  const otherOwners = owners.filter((owner) => !isSameOwner(signing.owner, owner.kind, owner.pubkey)).length;
  const keyOnlyWarning = config.browserProving === false
    ? otherOwners > 0
      ? ` ${signInServices()} sign-in is not available on this network yet: to sign in here again, use a passkey added to this account, or ask your guardians for recovery. Another device that is still signed in keeps working.`
      : ` This key is your account's only owner, and ${signInServices()} sign-in is not available on this network yet: without it, only guardian recovery gets you back in. Add a passkey first.`
    : '';
  // Forgetting removes the account record, and with it the recovery file this device holds.
  const fileWarning = record.pepperFile ? ' The recovery file stored on this device is deleted too; download it first if you have no copy.' : '';
  const previousWarning = await previousAccountWarning(record);
  nodes.push(
    el('h2', 'Sign out'),
    el('p', passkeyHere
      ? 'Signing out forgets your account on this device. The passkey stays where it was made and stays an owner of your account.'
      : 'Signing out forgets this device\'s key here. The key stays an owner of your account on Starknet until you remove it from a device that is still signed in.', 'note'),
    button('Sign out', async () => {
      const question = passkeyHere
        ? 'Sign out on this device? Kamui forgets your account here; the passkey stays where it was made and stays an owner of your account, and can be removed from the owners list on a device that is still signed in.' + fileWarning
        : 'Sign out on this device? Kamui forgets this device\'s key here; the key stays an owner of your account until you remove it from another device.' + fileWarning + keyOnlyWarning + previousWarning;
      if (!(await ask(question, 'Yes, sign out'))) return false;
      await forget();
      await resume();
    }),
  );
  show(...nodes);
  await ownersChangeShown(record, recoveryCheck);
  await previousNotice?.shown();
}
