// Guardian recovery, from the device that wants back in: the user names the account, this
// browser finds which of its guardians are here (a Starknet wallet extension, an Ethereum
// wallet), they approve a recovery onto a fresh key made here, the backend relays the
// initiation, and seven days later this device completes it and signs in with that key.
// Approvals from guardians on other devices are not combined here yet: the guardians present
// must reach the threshold on their own.
import {
  KamuiReader,
  OWNER_KINDS,
  evmOwnerSigner,
  guardianRecoveryExpired,
  newKeyPair,
  ownerCommitment,
  ownerKey,
  ownerKindName,
  readStarkPublicKey,
  signGuardianApprovalWith,
  walletOwnerSigner,
  type GuardianApproval,
  type GuardianRecord,
  type OwnerSigner,
} from '../../sdk/src';
import type { TypedData } from 'starknet';
import { config, provider } from './context';
import { storedStarkOwner } from './owner';
import { ask, button, code, el, sameFelt, short, show, status } from './ui';
import { clearPendingGuardianRecovery, loadPendingGuardianRecovery, saveLogin, savePendingGuardianRecovery, type PendingGuardianRecoveryRecord } from './vault';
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
      if (!sameFelt(classHash, config.classHash)) throw new Error('That account runs another version of Kamui and cannot be recovered here.');
      const chainId = await provider.getChainId();
      const reader = new KamuiReader(provider, account);
      const [guardians, threshold, pending] = await Promise.all([reader.guardians(), reader.guardianThreshold(), reader.pendingGuardianRecovery()]);
      status('');
      result.replaceChildren();
      if (guardianRecoveryExpired(pending)) {
        // Nobody completed it in time; it blocks a new one until it is cleared.
        result.append(
          el('p', 'An earlier recovery of this account was never completed and can no longer be. It has to be cleared before a new one can start.', 'warn'),
          button('Clear it', async () => { await clearExpired(account); await showGuardianRecovery(resume); }, true),
        );
        return false;
      }
      if (pending.active) {
        result.append(el('p', `A recovery of this account is already in flight; it ${pending.readyAt <= Math.floor(Date.now() / 1000) ? 'can be completed now' : `can be completed ${inWords(pending.readyAt)}`}. Only the device that started it holds the new key.`, 'warn'));
        return false;
      }
      if (!guardians.length) {
        result.append(el('p', 'This account has no guardians, so it cannot be recovered this way. Sign in with Google or Apple instead if the account was made that way.', 'warn'));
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
      result.append(
        button('Approve and start the recovery', async () => {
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
          // `readyAt` is filled in once the account shows the recovery.
          let saved: PendingGuardianRecoveryRecord = { account, chainId, classHash, device, readyAt: 0, expiresAt, recoveryNonce };
          await savePendingGuardianRecovery(saved);
          status('Starting the recovery…');
          try {
            const tx = await relay({ account, action: 'initiate', newKind: OWNER_KINDS.STARK, newPubkey: [device.publicKey], expiresAt, approvals });
            saved = { ...saved, transactionHash: tx };
            await savePendingGuardianRecovery(saved);
            await provider.waitForTransaction(tx);
          } catch (error) {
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
          const started = await reader.pendingGuardianRecovery();
          if (started.active) await savePendingGuardianRecovery({ ...saved, readyAt: started.readyAt });
          status('');
          await showRecoveryStatus({ ...saved, readyAt: started.readyAt }, resume);
        }, true),
      );
      return false;
    }, true),
    result,
    button('Back', () => resume()),
  );
}

/** Clears a recovery whose finalization window closed (`clear_expired_guardian_recovery`), through the backend. */
async function clearExpired(account: string): Promise<void> {
  status('Clearing the expired recovery…');
  const tx = await relay({ account, action: 'clear' });
  await provider.waitForTransaction(tx);
  status('');
}

/**
 * Whether the initiation this device sent can no longer put its key in flight: it was seen in
 * flight before, the account's recovery nonce moved past the one its approvals were bound to, the
 * chain is past their expiry (the account refuses them in any later block), or its transaction is
 * accepted and reverted. A recovery that is not in flight right now proves none of this: the
 * transaction may still be on its way.
 */
async function initiationSettled(record: PendingGuardianRecoveryRecord, reader: KamuiReader): Promise<boolean> {
  if (record.readyAt > 0) return true;
  if (record.expiresAt === undefined || record.recoveryNonce === undefined) return false;
  const [nonce, block] = await Promise.all([reader.recoveryNonce(), provider.getBlock('latest')]);
  if (nonce > record.recoveryNonce || block.timestamp >= record.expiresAt) return true;
  if (!record.transactionHash) return false;
  try {
    const receipt = await provider.getTransactionReceipt(record.transactionHash);
    return 'finality_status' in receipt && ['ACCEPTED_ON_L2', 'ACCEPTED_ON_L1'].includes(receipt.finality_status as string)
      && 'execution_status' in receipt && receipt.execution_status === 'REVERTED';
  } catch {
    return false;
  }
}

/** Where a recovery this device started stands, and the button that completes it. */
export async function showRecoveryStatus(record: PendingGuardianRecoveryRecord, resume: Resume): Promise<void> {
  const reader = new KamuiReader(provider, record.account);
  const nodes: Node[] = [el('h2', 'Recovery in progress'), el('p', `Account ${short(record.account)}, new key for this device ${short(record.device.publicKey)}.`, 'note')];
  const [pending, alreadyOwner] = await Promise.all([reader.pendingGuardianRecovery(), reader.isOwner(record.device.publicKey)]);
  const finish = async () => {
    await saveLogin(storedStarkOwner(record.device), { account: record.account, chainId: record.chainId, classHash: record.classHash });
    await clearPendingGuardianRecovery();
    status('');
    await resume();
  };
  if (alreadyOwner) {
    nodes.push(el('p', 'The recovery is complete: this device\'s key is an owner of the account.'), button('Open the account', finish, true));
  } else if (!pending.active || !sameFelt(pending.newCommitment, ownerCommitment(OWNER_KINDS.STARK, [record.device.publicKey]))) {
    if (await initiationSettled(record, reader)) {
      nodes.push(
        el('p', 'This recovery is not in flight: it was never started, an owner cancelled it, or it was cleared. The key made here was never added.', 'warn'),
        button('Start over', async () => { await clearPendingGuardianRecovery(); await showGuardianRecovery(resume); }),
      );
    } else {
      // The initiation may still be on its way to the chain. If it lands, the key made here is
      // the only one that can complete it, so it is kept until the chain settles the question.
      nodes.push(
        el('p', `The account does not show this recovery yet, but the request that starts it may still be on its way. This device keeps the new key until the recovery shows up or can no longer start${record.expiresAt ? ` (${inWords(record.expiresAt)} at the latest)` : ''}.`, 'warn'),
        button('Check again', () => showRecoveryStatus(record, resume), true),
      );
    }
  } else if (guardianRecoveryExpired(pending)) {
    nodes.push(
      el('p', 'The time to complete this recovery has run out: it can no longer add the key made here. Clear it, then the guardians can approve a new one.', 'warn'),
      button('Clear it and start over', async () => {
        await clearExpired(record.account);
        await clearPendingGuardianRecovery();
        await showGuardianRecovery(resume);
      }, true),
    );
  } else if (pending.readyAt > Math.floor(Date.now() / 1000)) {
    nodes.push(
      el('p', `The guardians approved. The recovery can be completed ${inWords(pending.readyAt)}; keep this browser's storage until then, the new key lives only here. A remaining owner of the account can still cancel it.`, 'note'),
      button('Check again', () => showRecoveryStatus(record, resume)),
    );
  } else {
    nodes.push(
      el('p', 'The waiting time has passed. Completing the recovery adds this device\'s key as an owner and ends every session on the account.'),
      button('Complete the recovery', async () => {
        status('Completing the recovery…');
        const tx = await relay({ account: record.account, action: 'finalize', newKind: OWNER_KINDS.STARK, newPubkey: [record.device.publicKey] });
        await provider.waitForTransaction(tx);
        if (!(await reader.isOwner(record.device.publicKey))) throw new Error('The recovery was sent but the account does not list the new key yet. Check again in a moment.');
        await finish();
      }, true),
    );
  }
  // Once the key made here is an owner it is never deleted: after a guardian recovery it is
  // usually the account's only owner. The page then offers only "Open the account", which keeps it
  // as this device's login.
  if (!alreadyOwner) {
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
  void code;
}
