// Guardian recovery, from the device that wants back in: the user names the account, this
// browser finds which of its guardians are here (a Starknet wallet extension, an Ethereum
// wallet), they approve a recovery onto a fresh key made here, the backend relays the
// initiation, and seven days later this device completes it and signs in with that key.
// Approvals from guardians on other devices are not combined here yet: the guardians present
// must reach the threshold on their own.
import { isKnownClass } from './account-classes';
import {
  GUARDIAN_MIN_INITIATION_INTERVAL_SECONDS,
  KamuiReader,
  OWNER_KINDS,
  evmOwnerSigner,
  guardianRecoveryExpired,
  newKeyPair,
  ownerKey,
  ownerKindName,
  readStarkPublicKey,
  signGuardianApprovalWith,
  walletOwnerSigner,
  type GuardianApproval,
  type GuardianRecord,
  type OwnerSigner,
  type PendingGuardianRecovery,
} from '../../sdk/src';
import { hash, num, type TypedData } from 'starknet';
import { config, provider, signInServices } from './context';
import { storedStarkOwner } from './owner';
import { ask, button, code, el, errorNode, guardLeaving, noteDone, sameFelt, short, show, status } from './ui';
import { askToKeepStorage, clearPendingGuardianRecovery, loadPendingGuardianRecovery, observePendingGuardianRecovery, saveLogin, savePendingGuardianRecovery } from './vault';
import { matchesRecovery, recoveryStatus, type PendingGuardianRecoveryRecord, type RecoveryStatus } from './guardian-recovery-state';
import { ownChange } from './recovery-notice';
import { relative } from './time';
import { ethereumProvider, inWords, starknetWallets } from './wallets';

type Resume = () => Promise<void>;
type Present = { guardian: GuardianRecord; signer: OwnerSigner; label: string };
const HEX = /^0x[0-9a-fA-F]{1,64}$/;

/** The backend's own refusal of a relay. It refuses before it signs or sends anything, so nothing is on its way. */
class RelayRefused extends Error {}

async function relay(body: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${config.apiUrl}/recovery/guardian`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const answer = (await res.json().catch(() => ({}))) as { transaction_hash?: string; error?: string };
  if (res.ok && answer.transaction_hash) return answer.transaction_hash;
  const message = `Kamui could not send the recovery (${answer.error ?? res.status}).`;
  // A 4xx with the API's error code is a refusal before the send; a 5xx or no answer may hide one.
  if (res.status >= 400 && res.status < 500 && typeof answer.error === 'string') throw new RelayRefused(message);
  throw new Error(message);
}

/**
 * When a recovery of the account was last started, from the account's storage: the contract has
 * no getter for it, and refuses another start for 12 hours after it. 0 when none was started.
 */
const LAST_INITIATED_KEY = num.toHex(hash.starknetKeccak('Guardians_last_initiated_at'));
async function lastInitiatedAt(account: string): Promise<number> {
  const result = (await provider.getStorageAt(account, LAST_INITIATED_KEY)) as unknown as string | { value: string };
  return Number(BigInt(typeof result === 'string' ? result : result.value));
}

/** The guardians of `account` this browser can sign for. */
async function presentGuardians(account: string, chainId: string, guardians: GuardianRecord[]): Promise<Present[]> {
  const present: Present[] = [];
  for (const wallet of await starknetWallets()) {
    try {
      const [address] = (await wallet.request({ type: 'wallet_requestAccounts' })) as string[];
      if (!address || !sameFelt((await wallet.request({ type: 'wallet_requestChainId' })) as string, chainId)) continue;
      const starkPublicKey = await readStarkPublicKey(provider, address);
      if (!starkPublicKey) continue;
      const guardian = guardians.find((g) => sameFelt(g.kind, OWNER_KINDS.STARK_SNIP12) && sameFelt(ownerKey(g.kind, g.pubkey), ownerKey(OWNER_KINDS.STARK_SNIP12, [starkPublicKey, address])));
      // Two extensions can expose the same account: one guardian is one approval and one weight.
      if (!guardian || present.some((p) => p.guardian.id === guardian.id)) continue;
      present.push({
        guardian,
        label: `${wallet.name} (Starknet wallet)`,
        signer: walletOwnerSigner({ account, chainId, starkPublicKey, walletAddress: address, signTypedData: (data: TypedData) => wallet.request({ type: 'wallet_signTypedData', params: data }) as Promise<string[]> }),
      });
    } catch { /* this wallet is not usable here */ }
  }
  const ethereum = ethereumProvider();
  if (ethereum && guardians.some((g) => sameFelt(g.kind, OWNER_KINDS.EIP191_SECP256K1))) {
    try {
      const [address] = (await ethereum.request({ method: 'eth_requestAccounts' })) as string[];
      if (address) {
        const signer = evmOwnerSigner({ provider: ethereum, address });
        // The key is only known from a signature: sign a statement bound to the account once.
        await signer.sign(account);
        const guardian = guardians.find((g) => sameFelt(g.kind, OWNER_KINDS.EIP191_SECP256K1) && sameFelt(ownerKey(g.kind, g.pubkey), ownerKey(signer.kind, signer.pubkey)));
        if (guardian && !present.some((p) => p.guardian.id === guardian.id)) present.push({ guardian, label: 'Ethereum wallet', signer });
      }
    } catch { /* no Ethereum guardian here */ }
  }
  return present;
}

/** The sign-in page's "Recover with a guardian". */
export async function showGuardianRecovery(resume: Resume): Promise<void> {
  const record = await loadPendingGuardianRecovery();
  if (record) return showRecoveryStatus(record, resume);
  const input = el('input');
  input.id = 'recover-account';
  input.placeholder = '0x…';
  const label = el('label', 'Account address');
  label.htmlFor = input.id;
  const result = el('div');
  show(
    el('h2', 'Recover with a guardian'),
    el('p', 'If every owner of your account is gone, its guardians can give you a new one. Name the account; this browser then looks for its guardians here: a Starknet wallet extension or an Ethereum wallet. When enough of them approve, a new key made on this device becomes an owner after seven days, unless a remaining owner cancels.', 'note'),
    label,
    input,
    button('Find the guardians', async (): Promise<false | void> => {
      const account = input.value.trim();
      if (!HEX.test(account) || BigInt(account) === 0n) throw new Error('That is not a Starknet address.');
      status('Reading the account…');
      let classHash: string;
      try { classHash = await provider.getClassHashAt(account); } catch { throw new Error('No account is deployed at that address on this network.'); }
      if (!isKnownClass(classHash)) throw new Error('That account runs another version of Kamui and cannot be recovered here.');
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
      status('Looking for the guardians in this browser…');
      const present = await presentGuardians(account, chainId, guardians);
      status('');
      const weight = present.reduce((n, p) => n + p.guardian.weight, 0);
      result.append(
        el('p', `${guardians.length} guardian${guardians.length === 1 ? '' : 's'}; ${threshold} must approve.`, 'note'),
        ...guardians.map((g) => {
          const here = present.find((p) => p.guardian.id === g.id);
          return el('p', `Guardian ${g.id + 1}: ${ownerKindName(g.kind)} ${here ? `(${here.label}, in this browser)` : '(not in this browser)'}`);
        }),
      );
      if (weight < threshold) {
        result.append(el('p', `The guardians in this browser cannot approve on their own: ${threshold - weight} more approval${threshold - weight === 1 ? '' : 's'} would be needed from guardians on other devices, and Kamui does not combine approvals across devices yet. Open this page where the other guardians are.`, 'warn'));
        return false;
      }
      result.append(button('Approve and start the recovery', () => startRecovery(account, chainId, classHash, reader, present, resume), true));
      return false;
    }, true),
    result,
    button('Back', () => resume()),
  );
}

async function recoveryBlockers(account: string, pending: PendingGuardianRecovery, guardians: GuardianRecord[], resume: Resume): Promise<Node[]> {
  if (guardianRecoveryExpired(pending)) {
    return [
      el('p', 'An earlier recovery of this account was never completed and can no longer be. It has to be cleared before a new one can start.', 'warn'),
      button('Clear it', async () => { await clearExpired(account); await showGuardianRecovery(resume); }, true),
    ];
  }
  if (pending.active) {
    const when = pending.readyAt <= Math.floor(Date.now() / 1000) ? 'now' : inWords(pending.readyAt);
    return [el('p', `A recovery of this account is already in flight; it can be completed ${when}. Only the device that started it holds the new key.`, 'warn')];
  }
  if (!guardians.length) {
    const alternative = config.browserProving === false
      ? 'On this site, only a passkey already added to the account can sign in.'
      : `Sign in with ${signInServices()} instead if the account was made that way.`;
    return [el('p', `This account has no guardians, so it cannot be recovered this way. ${alternative}`, 'warn')];
  }
  // An owner cancelling a recovery does not reset the initiation interval.
  const last = await lastInitiatedAt(account).catch(() => 0);
  const again = last + GUARDIAN_MIN_INITIATION_INTERVAL_SECONDS;
  if (last && again > Math.floor(Date.now() / 1000)) {
    return [el('p', `A recovery of this account was started less than 12 hours ago, and the account refuses another until then. Your guardians can approve one ${inWords(again)}.`, 'warn')];
  }
  return [];
}

async function startRecovery(account: string, chainId: string, classHash: string, reader: KamuiReader, present: Present[], resume: Resume): Promise<void> {
  status('Making a key for this device…');
  const device = newKeyPair();
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const recoveryHash = await reader.guardianRecoveryHash(OWNER_KINDS.STARK, [device.publicKey], expiresAt);
  // Read after the hash, so it is at least the nonce the approvals are bound to: once the
  // account's nonce is past it, these approvals can no longer start anything.
  const recoveryNonce = await reader.recoveryNonce();
  const approvals: GuardianApproval[] = [];
  for (const p of present) {
    status(`${p.label} approves…`);
    approvals.push({ guardianId: p.guardian.id, signature: await signGuardianApprovalWith(p.signer, recoveryHash) });
  }
  // The key is kept before the initiation is sent: once it is on chain, this key is the
  // only one that can complete it, whatever happens to this page or the network meanwhile.
  let saved: PendingGuardianRecoveryRecord = { account, chainId, classHash, device, phase: 'initiating', expiresAt, recoveryNonce };
  await savePendingGuardianRecovery(saved);
  status('Starting the recovery…');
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
  status('Clearing the expired recovery…');
  const tx = await relay({ account, action: 'clear' });
  await provider.waitForTransaction(tx, { errorStates: ['REVERTED'] });
  status('');
}

// A later nonce or timestamp paired with an earlier empty pending slot can
// incorrectly offer to discard the key for an initiation that just landed.
async function readStatus(record: PendingGuardianRecoveryRecord, reader: KamuiReader): Promise<RecoveryStatus> {
  const block = await provider.getBlock('latest');
  if (!('block_hash' in block) || !block.block_hash) throw new Error('Cannot check the recovery at an accepted block. Try again.');
  const [pending, alreadyOwner] = await Promise.all([
    reader.pendingGuardianRecovery(block.block_hash),
    reader.isOwner(record.device.publicKey, block.block_hash),
  ]);
  if (matchesRecovery(record, pending)) {
    await observePendingGuardianRecovery(record.device, pending.readyAt);
  }
  const now = Math.floor(Date.now() / 1000);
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

/** Where a recovery this device started stands, and the button that completes it. */
async function showRecoveryStatus(record: PendingGuardianRecoveryRecord, resume: Resume): Promise<void> {
  const reader = new KamuiReader(provider, record.account);
  const nodes: Node[] = [el('h2', 'Recovery in progress'), el('p', `Account ${short(record.account)}, new key for this device ${short(record.device.publicKey)}.`, 'note')];
  const check = button('Check again', async () => {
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
        ? 'The request that starts this recovery may or may not have landed. This device keeps the new key until Starknet can be read again.'
        : readyAt > now
          ? `The guardians approved. The recovery can be completed ${inWords(readyAt)}, once Starknet can be read again; keep this browser's storage until then, the new key lives only here.`
          : 'The waiting time has passed. Check again once Starknet can be read; completing the recovery then adds this device\'s key as an owner.', 'note'),
      check,
    );
    check.className = 'primary';
    show(...nodes);
    return;
  }
  const finish = async (transaction?: string) => {
    await saveLogin(storedStarkOwner(record.device), { account: record.account, chainId: record.chainId, classHash: record.classHash, recoveredAt: Math.floor(Date.now() / 1000) });
    await clearPendingGuardianRecovery();
    await ownChange(record, transaction ? { transaction } : { addedKey: record.device.publicKey });
    noteDone('Recovery complete: this device\'s key is now an owner of your account, and every session on it has ended.', transaction ? { hash: transaction, chainId: record.chainId } : undefined);
    await askToKeepStorage();
    await resume();
  };
  switch (state.phase) {
    case 'completed':
      nodes.push(el('p', 'The recovery is complete: this device\'s key is an owner of the account. The keys of lost devices are still owners too: open the account and remove them.'), button('Open the account', () => finish(), true));
      break;
    case 'ended':
      nodes.push(
        el('p', 'This recovery is not in flight: it was never started, an owner cancelled it, or it was cleared. The key made here was never added.', 'warn'),
        button('Start over', async () => { await clearPendingGuardianRecovery(); await showGuardianRecovery(resume); }),
      );
      break;
    case 'uncertain':
      // The initiation may still be on its way to the chain. If it lands, the key made here is
      // the only one that can complete it, so it is kept until the chain settles the question.
      nodes.push(
        el('p', record.phase === 'legacy'
          ? 'This older recovery record has no approval details. The account does not show the recovery, and this device cannot tell whether it can still start. Keep the key and check again later.'
          : `The account does not show this recovery yet, but the request that starts it may still be on its way. This device keeps the new key until the recovery shows up or can no longer start${state.expiresAt ? ` (${relative(state.expiresAt)} at the latest)` : ''}.`, 'warn'),
        check,
      );
      check.className = 'primary';
      break;
    case 'expired':
      nodes.push(
        el('p', 'The time to complete this recovery has run out: it can no longer add the key made here. Clear it, then the guardians can approve a new one.', 'warn'),
        button('Clear it and start over', async () => {
          await clearExpired(record.account);
          await clearPendingGuardianRecovery();
          await showGuardianRecovery(resume);
        }, true),
      );
      break;
    case 'waiting':
      nodes.push(
        el('p', `The guardians approved. The recovery can be completed ${inWords(state.readyAt)}; keep this browser's storage until then, the new key lives only here. A remaining owner of the account can still cancel it.`, 'note'),
        check,
      );
      break;
    case 'finalizable':
      nodes.push(
        el('p', 'The waiting time has passed. Completing the recovery adds this device\'s key as an owner and ends every session on the account.'),
        button('Complete the recovery', async () => {
          status('Completing the recovery…');
          const tx = await relay({ account: record.account, action: 'finalize', newKind: OWNER_KINDS.STARK, newPubkey: [record.device.publicKey] });
          await provider.waitForTransaction(tx, { errorStates: ['REVERTED'] });
          if (!(await reader.isOwner(record.device.publicKey))) throw new Error('The recovery was sent but the account does not list the new key yet. Check again in a moment.');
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
    nodes.push(button('Give up this recovery', async () => {
      if (!(await ask('Give up this recovery? The new key made here is deleted. If the recovery is in flight or still starts, nothing else can complete it, and it blocks another until an owner cancels it or it expires.', 'Yes, give it up'))) return false;
      // The recovery may have completed since this page was drawn (from another tab): read again.
      if (await reader.isOwner(record.device.publicKey)) {
        await showRecoveryStatus(record, resume);
        throw new Error('The recovery is complete: the key made here is now an owner of the account, so it is kept. Open the account to sign in with it.');
      }
      await clearPendingGuardianRecovery();
      await resume();
    }));
  }
  show(...nodes);
}
