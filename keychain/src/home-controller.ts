// Account reads and mutations. The account page supplies the network and registry
// adapters and owns navigation, progress text and confirmation prompts.
import {
  OWNER_KINDS,
  ownerKey,
  removeOwnerCall,
  revokeSessionCall,
  revokeAllSessionsCall,
  type KamuiReader,
  type OwnerRecord,
} from '../../sdk/src';
import { sameFelt } from '../../sdk/src/utils';
import type { Call } from 'starknet';
import type { Submit } from './owner-submission';
import type { GuardianState } from './guardians';
import type { Signing } from './owner';
import type { AccountRecord, GuardianCandidate } from './vault';

type EthereumSupport = 'supported' | 'unavailable' | 'lookup-failed';

export async function readAccount(
  reader: Pick<KamuiReader, 'ownersDetailed' | 'ownersAnchor' | 'verifierClass'>,
  hasEthereum: boolean,
) {
  // A failed lookup on an older account must leave the rest of the page usable.
  const [owners, anchor, ethereumSupport] = await Promise.all([
    reader.ownersDetailed(),
    reader.ownersAnchor(),
    hasEthereum
      ? reader
          .verifierClass(OWNER_KINDS.EIP191_SECP256K1)
          .then((classHash): EthereumSupport => (BigInt(classHash) === 0n ? 'unavailable' : 'supported'))
          .catch((): EthereumSupport => 'lookup-failed')
      : undefined,
  ]);
  return { owners, anchor, ethereumSupport };
}

/**
 * Whether Kamui pays the fees of this page's changes (`/wallet/sponsor`). Only the API saying
 * `wallet: false` counts as no: a failed or slow lookup, or an API from before the field, leaves
 * the page as it was, and the change itself is then refused with its own message.
 */
export async function accountChangesPaid(apiUrl: string, get: typeof fetch = fetch): Promise<boolean> {
  try {
    const response = await get(`${apiUrl}/health/api`, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) return true;
    const body = (await response.json()) as { wallet?: unknown } | null;
    return body?.wallet !== false;
  } catch {
    return true;
  }
}

export function accountActions(
  account: string,
  reader: Pick<KamuiReader, 'ownerSlot'> & { session(key: string): Promise<{ exists: boolean }> },
  submit: Submit,
  completed: (message: string, hash: string) => void,
  removeFromRegistry: (key: string) => Promise<unknown>,
  /** After a confirmed change and what `confirm` stores, before it is announced. */
  landed: (hash: string) => Promise<void> = async () => {},
) {
  // Report success only after any required read-back has confirmed the change.
  async function send(calls: Call[], done: string, confirm?: () => Promise<void>) {
    const hash = await submit(calls, '/wallet/sponsor');
    await confirm?.();
    await landed(hash);
    completed(done, hash);
  }

  async function revoke(key: string, origin: string) {
    await send([revokeSessionCall(account, key)], `Session for ${origin} revoked.`, async () => {
      if ((await reader.session(key)).exists)
        throw new Error('The revocation was sent but the account still shows the session.');
    });
    // The refreshed account page also prunes the revisions it observes dead.
    await removeFromRegistry(key).catch(() => {});
  }

  function addWallet(signer: Identity, call: Call, done: string) {
    return send([call], done, async () => {
      if ((await reader.ownerSlot(signer.kind, signer.pubkey)) === null) {
        throw new Error(
          'The wallet was sent but the account does not show it. If another device changed your account meanwhile, try again.',
        );
      }
    });
  }

  return {
    send,
    revoke,
    addWallet,
    revokeAll: () => send([revokeAllSessionsCall(account)], 'Every session on your account revoked.'),
    removeOwner: (key: string) =>
      send([removeOwnerCall(account, key)], 'Owner removed. Every session on your account has ended.'),
  };
}

// All sections of a page share the same owner snapshot and signing device.
export type HomeAccount = Awaited<ReturnType<typeof readAccount>> & {
  signing: Signing;
  record: AccountRecord;
  reader: KamuiReader;
  actions: ReturnType<typeof accountActions>;
};

type Identity = Pick<OwnerRecord, 'kind' | 'pubkey'>;
const matches = (a: Identity, b: Identity) => sameFelt(ownerKey(a.kind, a.pubkey), ownerKey(b.kind, b.pubkey));

export function refuseGuardian(guardians: Identity[]) {
  return (signer: Identity) => {
    if (guardians.some((g) => matches(g, signer))) {
      throw new Error(
        'This wallet is a guardian of your account. A guardian cannot also be an owner: choose another wallet.',
      );
    }
  };
}

// A stored candidate identifies a pending proposal after reload. Retain the key
// while the proposal is pending or the account still lists it as a guardian.
export async function guardianCandidates(
  state: Pick<GuardianState, 'guardians' | 'pending'>,
  owners: Identity[],
  proposed: GuardianCandidate[],
  save: (candidates: GuardianCandidate[]) => Promise<void>,
) {
  const isGuardian = (candidate: GuardianCandidate) => state.guardians.some((g) => matches(g, candidate));
  const isPending = (label: string) => state.pending.some((p) => p.kind === 'add' && p.label === label);
  const remembered = proposed.filter((c) => isPending(c.label) || isGuardian(c));
  if (remembered.length !== proposed.length) await save(remembered);
  return {
    alreadyListed: (label: string) => isPending(label) || remembered.some((c) => c.label === label && isGuardian(c)),
    async remember(candidate: GuardianCandidate, onProposing: () => void) {
      if (isGuardian(candidate)) throw new Error(`This ${candidate.label} is already a guardian.`);
      if (owners.some((o) => matches(o, candidate))) {
        throw new Error(
          `This ${candidate.label} is an owner of your account. An owner cannot also be a guardian: choose another wallet.`,
        );
      }
      onProposing();
      await save([...remembered.filter((p) => !matches(p, candidate)), candidate]);
    },
  };
}
