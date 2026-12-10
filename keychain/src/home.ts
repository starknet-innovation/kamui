// The account page: this device's account, its owners, its sessions and the recovery file.
import {
  KamuiReader,
  MAX_OWNERS,
  OWNER_KINDS,
  addOwnerOfKindCall,
  bytesToHex,
  fromBase64Url,
  ownerKey,
  ownerKindName,
  passkeyOwnerSigner,
  webAuthnAvailable,
  registerPasskey,
  removeOwnerCall,
  presetForOrigin,
  revokeAllSessionsCall,
  revokeSessionCall,
  serializePepperFile,
  signNewOwnerWith,
  sponsor,
  toBase64Url,
  type OwnerRecord,
} from '../../sdk/src';
import type { Call } from 'starknet';
import { forget, loadGuardianCandidates, loadKnownPasskeys, loadUnrecordedSessions, saveGuardianCandidates, saveKnownPasskeys, saveLogin, saveUnrecordedSessions, type AccountRecord, type GuardianCandidate, type KnownPasskey } from './vault';
import { config, presets, provider } from './context';
import { scopeNodes } from './presets';
import { isSameOwner, rpId, type Signing } from './owner';
import { TIMELOCK_HOURS, eip191Status, ethereumProvider, ethereumWalletAcceptance, executeEip191Call, inWords, proposeEip191Call, starknetWalletAcceptance, starknetWallets } from './wallets';
import { MAX_GUARDIANS, RECOVERY_DAYS, ethereumWalletGuardian, everyWeightOne, guardianCalls, readGuardians, recoveryWords, starknetWalletGuardian, totalWeight } from './guardians';
import { loadSessions, registryFor } from './sessions';
import { limitRows, lookUpTokens, spendingLimits, tokenCell } from './tokens';
import { ask, button, code, el, sameFelt, short, show, status, table } from './ui';

// What returning without this browser's key takes. Without browser proving (mainnet today) there
// is no Google or Apple sign-in to fall back on.
const RETURN_WITHOUT_KEY = config.browserProving === false
  ? 'getting back in needs a passkey added to the account, or guardian recovery (Google and Apple sign-in are not available on this network yet)'
  : 'signing in again means proving again';

/** Shows the right page for where things stand. Passed in by main.ts, which owns routing. */
type Resume = () => Promise<void>;

/** Sends calls from the account, signed by this device's owner and sponsored, and waits for them. */
async function sendAsOwner(signing: Signing, record: AccountRecord, calls: Call[]): Promise<string> {
  const call = await signing.outside(calls, Math.floor(Date.now() / 1000) + 600);
  const transaction = await sponsor(`${config.apiUrl}/wallet/sponsor`, call);
  status('Waiting for the network…');
  await provider.waitForTransaction(transaction);
  return transaction;
}

/** The "Sessions" part of the account page. */
async function sessionsSection(signing: Signing, record: AccountRecord, reader: KamuiReader, resume: Resume): Promise<Node[]> {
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
      if (reviewed) box.append(el('p', `Reviewed preset: ${reviewed.preset.name}.`, 'note'));
      box.append(...scopeNodes(session.calls, reviewed?.chain ?? null));
    }
    if (session.scopeEntries !== session.calls.length) {
      box.append(
        el('p', `Your account holds ${session.scopeEntries} permissions for this session, and Kamui knows ${session.calls.length} of them. It may be able to call more than is shown. Revoke it if you do not recognise it.`, 'warn'),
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
        status('Revoking the session…');
        await sendAsOwner(signing, record, [revokeSessionCall(record.account, session.publicKey)]);
        if ((await reader.session(session.publicKey)).exists) throw new Error('The revocation was sent but the account still shows the session.');
        // The session is gone. Its records are tidied here if possible, and on the next visit if not.
        await saveUnrecordedSessions((await loadUnrecordedSessions()).filter((other) => !sameFelt(other.publicKey, session.publicKey))).catch(() => {});
        await registryFor(signing, record).remove(session.publicKey).catch(() => {});
        status('');
        await showHome(signing, record, resume);
      }),
    );
    nodes.push(box);
  }

  nodes.push(
    button('Revoke all sessions', async () => {
      if (!(await ask('Revoke every session on your account? Each site will have to ask you again.', 'Yes, revoke all'))) return false;
      status('Revoking every session…');
      await sendAsOwner(signing, record, [revokeAllSessionsCall(record.account)]);
      await saveUnrecordedSessions([]).catch(() => {});
      status('');
      // Drawing the page again finds the registry's records dead and removes them.
      await showHome(signing, record, resume);
    }),
  );
  return nodes;
}

/**
 * Registers a passkey on this device's authenticator and adds it to the account as an owner.
 * The passkey signs its own acceptance; the device's current owner sends the call. Nothing is
 * stored until the account shows the new owner.
 */
/**
 * Adds a passkey as an owner. With `retire`, the device key given (this device's own) leaves the
 * account in the same transaction, and this device signs as the passkey from then on: an account
 * created with a Google or Apple sign-in ends up owned by the passkey alone, with no private key
 * in browser storage. The transaction is one outside execution, so the account is never left
 * without an owner, and nothing is written to the vault until the account shows the change.
 */
async function addPasskey(signing: Signing, record: AccountRecord, reader: KamuiReader, owners: OwnerRecord[], anchor: string, retire?: string): Promise<void> {
  const known = await loadKnownPasskeys();
  // The authenticator first, straight from the click: some browsers want the gesture.
  const passkey = await registerPasskey({
    rpId: rpId(),
    rpName: 'Kamui',
    account: record.account,
    label: `Kamui ${short(record.account)}`,
    excludeCredentialIds: passkeysToExclude(signing, record, owners, known).map(fromBase64Url),
  });
  const signer = passkeyOwnerSigner({ credentialId: passkey.credentialId, publicKey: passkey.publicKey, rpId: rpId(), origin: location.origin });
  const key = ownerKey(signer.kind, signer.pubkey);
  if (owners.some((owner) => sameFelt(ownerKey(owner.kind, owner.pubkey), key))) throw new Error('This passkey is already an owner of your account.');
  if (passkey.discoverable === false) {
    status('');
    throw new Error('Your authenticator made a passkey that cannot sign you in on another device. Nothing was added. Try another authenticator, or a password manager that syncs passkeys.');
  }
  status('The passkey accepts ownership…');
  const acceptance = await signNewOwnerWith(signer, record.account, anchor);
  status(retire ? 'Adding the passkey and retiring this device key…' : 'Adding the passkey to your account…');
  const calls = [addOwnerOfKindCall(record.account, signer.kind, signer.pubkey, acceptance)];
  if (retire) calls.push(removeOwnerCall(record.account, retire));
  await sendAsOwner(signing, record, calls);
  if ((await reader.ownerSlot(signer.kind, signer.pubkey)) === null) throw new Error('The passkey was sent but the account does not show it. If another device changed your account meanwhile, try again.');
  const publicKey = { x: bytesToHex(passkey.publicKey.x), y: bytesToHex(passkey.publicKey.y) };
  if (retire) {
    // The two calls were one transaction, so the device key is gone if the passkey is there. Keep
    // the account and its recovery file; only who signs changes.
    await saveLogin({ kind: 'WEBAUTHN_P256', credentialId: toBase64Url(passkey.credentialId), publicKey, signCount: 0 }, record);
  }
  const credentialId = toBase64Url(passkey.credentialId);
  await saveKnownPasskeys([...known.filter((entry) => entry.credentialId !== credentialId), { account: record.account, credentialId, publicKey }]).catch(() => {});
}

/**
 * The credentials a new registration for `record.account` must not create over: an authenticator
 * that keeps one passkey per site and user would replace them. Always the passkey this device
 * signs as (a device that signed in with a synced passkey has no record of it), and the passkeys
 * this device added to this account. Passkeys it added to other accounts are left out: they have
 * another user handle, and excluding them would refuse the registration. A record from before the
 * account was kept counts if the account lists its key as an owner.
 */
function passkeysToExclude(signing: Signing, record: AccountRecord, owners: OwnerRecord[], known: KnownPasskey[]): string[] {
  const listed = (entry: KnownPasskey) => {
    try {
      return owners.some((owner) => isSameOwner({ kind: 'WEBAUTHN_P256', credentialId: entry.credentialId, publicKey: entry.publicKey, signCount: 0 }, owner.kind, owner.pubkey));
    } catch {
      return false;
    }
  };
  const ids = known.filter((entry) => (entry.account === undefined ? listed(entry) : sameFelt(entry.account, record.account))).map((entry) => entry.credentialId);
  if (signing.owner.kind === 'WEBAUTHN_P256') ids.push(signing.owner.credentialId);
  return [...new Set(ids)];
}

/** The "Wallets" part of the account page: a Starknet or an Ethereum wallet as an owner. */
async function walletsSection(signing: Signing, record: AccountRecord, reader: KamuiReader, owners: OwnerRecord[], anchor: string, resume: Resume): Promise<Node[]> {
  const nodes: Node[] = [el('h2', 'Wallets')];
  const room = owners.length < MAX_OWNERS;
  const [wallets, ethereum] = [await starknetWallets(), ethereumProvider()];
  if (!wallets.length && !ethereum) {
    nodes.push(el('p', 'No wallet extension was found in this browser. A Starknet wallet (Ready, Braavos) or an Ethereum wallet (MetaMask, Rabby) installed here can be added as an owner of your account.', 'note'));
    return nodes;
  }
  nodes.push(el('p', 'A wallet you add is an owner: it can approve sessions, sign for your account and remove other owners. Adding one ends every session on your account.', 'note'));
  if (!room) nodes.push(el('p', `Your account has ${MAX_OWNERS} owners, the most it can hold. Remove one before adding a wallet.`, 'note'));
  const added = async (kind: string, pubkey: string[]) => {
    if ((await reader.ownerSlot(kind, pubkey)) === null) throw new Error('The wallet was sent but the account does not show it. If another device changed your account meanwhile, try again.');
    status('');
    await showHome(signing, record, resume);
  };
  for (const wallet of wallets) {
    if (!room) break;
    nodes.push(
      button(`Add ${wallet.name} (Starknet wallet)`, async () => {
        if (!(await ask(`Add ${wallet.name} as an owner of your account? It will ask you to sign once. Every session on your account will end.`, 'Yes, add it'))) return false;
        status(`${wallet.name} accepts ownership…`);
        const { signer, call } = await starknetWalletAcceptance(wallet, record.chainId, record.account, owners, anchor);
        status('Adding the wallet to your account…');
        await sendAsOwner(signing, record, [call]);
        await added(signer.kind, signer.pubkey);
      }),
    );
  }
  if (ethereum) {
    const eip = await eip191Status(reader);
    if (eip.state === 'unconfigured') {
      nodes.push(el('p', 'Ethereum wallets are not available on this network yet: no verifier class for them is configured.', 'note'));
    } else if (eip.state === 'accepted') {
      if (room) {
        nodes.push(
          button('Add an Ethereum wallet', async () => {
            if (!(await ask('Add your Ethereum wallet as an owner of your account? It will ask you to sign a message once. Every session on your account will end.', 'Yes, add it'))) return false;
            status('The Ethereum wallet accepts ownership…');
            const { signer, call } = await ethereumWalletAcceptance(ethereum, record.account, owners, anchor);
            status('Adding the wallet to your account…');
            await sendAsOwner(signing, record, [call]);
            await added(signer.kind, signer.pubkey);
          }),
        );
      }
    } else if (eip.state === 'none') {
      nodes.push(
        el('p', `An Ethereum wallet signs differently from a Starknet one, so your account first adopts the verifier for it. That takes ${TIMELOCK_HOURS} hours: a change to what your account accepts always waits, so a stolen device cannot add a new kind of owner at once.`, 'note'),
        button(`Enable Ethereum wallets (${TIMELOCK_HOURS} hours)`, async () => {
          if (!(await ask(`Enable Ethereum wallets on your account? The change completes in ${TIMELOCK_HOURS} hours; nothing else changes now.`, 'Yes, enable them'))) return false;
          status('Proposing the change to your account…');
          await sendAsOwner(signing, record, [proposeEip191Call(record.account)]);
          status('');
          await showHome(signing, record, resume);
        }),
      );
    } else if (!eip.ready) {
      nodes.push(el('p', `Ethereum wallets are being enabled on your account; the change can be completed ${inWords(eip.op.validAfter)}.`, 'note'));
    } else {
      nodes.push(
        el('p', 'Ethereum wallets were enabled on your account and the waiting time has passed. Complete the change, then add your wallet.', 'note'),
        button('Finish enabling Ethereum wallets', async () => {
          status('Completing the change…');
          await sendAsOwner(signing, record, [executeEip191Call(record.account, eip.opId)]);
          status('');
          await showHome(signing, record, resume);
        }),
      );
    }
  }
  return nodes;
}

/** The "Guardians" part of the account page. */
async function guardiansSection(signing: Signing, record: AccountRecord, reader: KamuiReader, resume: Resume): Promise<Node[]> {
  const nodes: Node[] = [el('h2', 'Guardians')];
  // The Starknet wallet extensions, found without asking them anything: drawing this page must
  // never open a wallet's unlock or connection prompt (that would hold the whole page until it is
  // answered). A wallet is asked for its account only when the user chooses to add it.
  const wallets = await starknetWallets();
  // Guardians proposed from here, kept with the key they were proposed with so their proposal is
  // still found, and can be finished, after a reload, and so a wallet that is already a guardian
  // is not offered again; dropped once neither pending nor a guardian.
  const proposed = await loadGuardianCandidates();
  const state = await readGuardians(reader, record.account, proposed);
  const isGuardian = (c: GuardianCandidate) => state.guardians.some((g) => sameFelt(ownerKey(g.kind, g.pubkey), ownerKey(c.kind, c.pubkey)));
  const isPending = (label: string) => state.pending.some((p) => p.kind === 'add' && p.label === label);
  const remembered = proposed.filter((c) => isPending(c.label) || isGuardian(c));
  if (remembered.length !== proposed.length) await saveGuardianCandidates(remembered);
  const propose = async (c: GuardianCandidate) => {
    if (isGuardian(c)) throw new Error(`This ${c.label} is already a guardian.`);
    status('Proposing the guardian…');
    await saveGuardianCandidates([...remembered.filter((p) => !sameFelt(ownerKey(p.kind, p.pubkey), ownerKey(c.kind, c.pubkey))), c]);
    await send([guardianCalls.proposeAdd(record.account, c)]);
  };
  const send = async (calls: Call[]) => {
    await sendAsOwner(signing, record, calls);
    status('');
    await showHome(signing, record, resume);
  };

  if (state.recovery.active) {
    nodes.push(
      el('p', `Your guardians started a recovery of this account onto a new ${ownerKindName(state.recovery.newKind)}. It ${recoveryWords(state.recovery)}. If this is not you, cancel it: the new owner is then never added and every approval becomes worthless.`, 'warn'),
      button('Cancel this recovery', async () => {
        if (!(await ask('Cancel the recovery your guardians started? They can start another one after twelve hours.', 'Yes, cancel it'))) return false;
        status('Cancelling the recovery…');
        await send([guardianCalls.veto(record.account)]);
      }, true),
    );
  }

  nodes.push(el('p', `Guardians can recover this account together if you lose every owner: when enough of them approve, a new owner is added after ${RECOVERY_DAYS} days, unless you cancel. A guardian never signs for your account. Adding one takes 48 hours.`, 'note'));
  if (state.guardians.length) {
    const counted = everyWeightOne(state.guardians);
    nodes.push(
      table(['', 'Key', ...(counted ? [] : ['Weight']), ''], state.guardians.map((g) => [ownerKindName(g.kind), code(short(ownerKey(g.kind, g.pubkey))), ...(counted ? [] : [String(g.weight)]), button('Remove', async () => {
        if (!(await ask(`Remove this ${ownerKindName(g.kind)} as a guardian? The removal takes 24 hours.`, 'Yes, remove it'))) return false;
        status('Proposing the removal…');
        await send([guardianCalls.proposeRemove(record.account, g.id)]);
      })])),
      counted
        ? el('p', `${state.threshold} of ${state.guardians.length} guardian${state.guardians.length === 1 ? '' : 's'} must approve a recovery.`, 'note')
        : el('p', `Your guardians do not all count the same: a recovery needs approvals whose weights add up to ${state.threshold}, out of ${totalWeight(state.guardians)} for all of them. This page changes the threshold only when every guardian has weight 1.`, 'note'),
    );
    // On chain the threshold is a summed weight. It is offered as "N of M guardians" only when
    // every guardian weighs 1, where the two are the same thing.
    for (let t = 1; counted && t <= state.guardians.length; t++) {
      if (t === state.threshold || state.pending.some((p) => p.kind === 'threshold')) continue;
      nodes.push(button(`Require ${t} of ${state.guardians.length}`, async () => {
        if (!(await ask(`Require ${t} of ${state.guardians.length} guardians to approve a recovery? The change takes 48 hours and cancels any recovery in flight.`, 'Yes, change it'))) return false;
        status('Proposing the threshold…');
        await send([guardianCalls.proposeThreshold(record.account, t)]);
      }));
    }
  } else {
    nodes.push(el('p', 'Your account has no guardians.', 'note'));
  }

  for (const p of state.pending) {
    const what = p.kind === 'add' ? `Adding ${p.label} as a guardian` : p.kind === 'remove' ? `Removing ${p.label}` : `Requiring ${p.label}`;
    nodes.push(
      p.ready
        ? button(`Finish: ${what.toLowerCase()}`, async () => {
            status('Completing the change…');
            await send([p.execute]);
          })
        : el('p', `${what} is proposed; it can be completed ${inWords(p.op.validAfter)}.`, 'note'),
    );
  }

  if (state.guardians.length < MAX_GUARDIANS) {
    for (const wallet of wallets) {
      const label = `${wallet.name} (Starknet wallet)`;
      if (isPending(label) || remembered.some((c) => c.label === label && isGuardian(c))) continue;
      nodes.push(button(`Add ${label} as a guardian`, async () => {
        if (!(await ask(`Add ${label} as a guardian? It signs one message now to show it can approve a recovery, and will be able to recover your account together with the other guardians, after 48 hours. It does not sign for your account.`, 'Yes, add it'))) return false;
        status(`${wallet.name} shares its account…`);
        await propose(await starknetWalletGuardian(wallet, record.chainId, record.account));
      }));
    }
    if (ethereumProvider() && (await eip191Status(reader)).state === 'accepted') {
      nodes.push(button('Add an Ethereum wallet as a guardian', async () => {
        if (!(await ask('Add your Ethereum wallet as a guardian? It signs one message now so its key is known, and can then recover your account together with the other guardians, after 48 hours.', 'Yes, add it'))) return false;
        status('The Ethereum wallet reveals its key…');
        const c = await ethereumWalletGuardian(record.account);
        if (!c) throw new Error('No Ethereum wallet was found.');
        await propose(c);
      }));
    }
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

export async function showHome(signing: Signing, record: AccountRecord, resume: Resume) {
  const reader = new KamuiReader(provider, record.account);
  const [owners, anchor] = await Promise.all([reader.ownersDetailed(), reader.ownersAnchor()]);
  // Any WebAuthn browser can register a passkey: on this device, a security key, a phone or a
  // password manager, which a platform-authenticator check does not see.
  const canAddPasskey = webAuthnAvailable();

  const ownerRows = owners.map((owner): (string | Node)[] => {
    const mine = isSameOwner(signing.owner, owner.kind, owner.pubkey);
    const key = ownerKey(owner.kind, owner.pubkey);
    const action = mine || owners.length === 1
      ? el('span', '', 'note')
      : button('Remove', async () => {
          const what = sameFelt(owner.kind, OWNER_KINDS.WEBAUTHN_P256) ? 'this passkey' : sameFelt(owner.kind, OWNER_KINDS.STARK) ? 'this device key' : `this ${ownerKindName(owner.kind)}`;
          if (!(await ask(`Remove ${what} from your account? Every session on your account will end.`, 'Yes, remove it'))) return false;
          status('Removing the owner…');
          await sendAsOwner(signing, record, [removeOwnerCall(record.account, key)]);
          status('');
          await showHome(signing, record, resume);
        });
    return [mine ? ownerLabel(owner, signing) : ownerKindName(owner.kind), code(short(key)), action];
  });

  const nodes: Node[] = [
    el('h2', 'Your account'),
    table([], [['Address', code(record.account)]]),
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
        el('p', `This device signs with a key kept in this browser. Clearing site data loses it, and ${RETURN_WITHOUT_KEY}. A passkey lives in an authenticator (this device's, a security key, your phone or your password manager), often syncs with your other devices, and signs you in there without proving. Replacing the key ends every session on your account.`, 'note'),
        button('Replace this device key with a passkey', async () => {
          if (!(await ask('Replace this device\'s key with a passkey? The key in this browser stops being an owner, and every session on your account will end.', 'Yes, use a passkey'))) return false;
          await addPasskey(signing, record, reader, owners, anchor, device.publicKey);
          status('');
          await resume(); // This device now signs as the passkey; main.ts reads the vault again.
        }, true),
        button('Add a passkey and keep this device key', async () => {
          if (!(await ask('Add a passkey to your account? Every session on your account will end.', 'Yes, add a passkey'))) return false;
          await addPasskey(signing, record, reader, owners, anchor);
          status('');
          await showHome(signing, record, resume);
        }),
      );
    } else {
      nodes.push(
        el('p', 'A passkey lives in this device\'s authenticator, a security key, your phone or your password manager and can sign you in on another device without proving again. Adding one ends every session on your account.', 'note'),
        button('Add a passkey', async () => {
          if (!(await ask('Add a passkey to your account? Every session on your account will end.', 'Yes, add a passkey'))) return false;
          await addPasskey(signing, record, reader, owners, anchor);
          status('');
          await showHome(signing, record, resume);
        }),
      );
    }
  }
  nodes.push(...(await walletsSection(signing, record, reader, owners, anchor, resume)));
  nodes.push(...(await guardiansSection(signing, record, reader, resume)));
  nodes.push(...(await sessionsSection(signing, record, reader, resume)));

  nodes.push(el('h2', 'Recovery file'));
  if (record.pepperFile) {
    const pepperFile = record.pepperFile;
    nodes.push(
      el('p', 'Keep this file outside the browser. Browser storage can be cleared, including by Safari after inactivity. Losing this device’s key requires another sign-in, which ends every session; a lost key may remain in the device list until you remove it.', 'warn'),
      el('p', 'Keep a copy. Together with your sign-in, it lets you reach your account even if Kamui\'s own lookup service is ever lost: choose the file on the sign-in page. Anyone who has the file can see which account is yours, but cannot use it.', 'note'),
      button('Download recovery file', () => {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([serializePepperFile(pepperFile)], { type: 'application/json' }));
        link.download = 'kamui-recovery.json';
        link.click();
        return false;
      }),
    );
  } else {
    nodes.push(el('p', 'You signed in with a passkey, so this device holds no recovery file. The file is made at a Google or Apple sign-in; download it from a device that signed in that way.', 'note'));
  }

  const passkeyHere = signing.owner.kind === 'WEBAUTHN_P256';
  // Without browser proving (mainnet today) Google and Apple sign-in are not offered, so a lost
  // device key comes back only through a passkey owner or guardian recovery.
  const otherOwners = owners.filter((owner) => !isSameOwner(signing.owner, owner.kind, owner.pubkey)).length;
  const keyOnlyWarning = config.browserProving === false
    ? otherOwners > 0
      ? ' Google and Apple sign-in are not available on this network yet: to sign in here again, use a passkey added to this account, or ask your guardians for recovery. Another device that is still signed in keeps working.'
      : ' This key is your account\'s only owner, and Google and Apple sign-in are not available on this network yet: without it, only guardian recovery gets you back in. Add a passkey first.'
    : '';
  nodes.push(
    el('h2', 'This device'),
    button('Forget this device', async () => {
      const question = passkeyHere
        ? 'Forget this account on this device? The passkey stays in your authenticator and stays an owner of your account until you remove it from the owners list.'
        : 'Forget the key on this device? Its key stays on your account until you remove it from another device.' + keyOnlyWarning;
      if (!(await ask(question, 'Yes, forget it'))) return false;
      await forget();
      await resume();
    }),
  );
  show(...nodes);
}
