// The recoveries that could give an account a new owner, read together at one block: the one a
// sign-in through another authorized keychain queued (`override`), and the one its guardians
// approved. For the keychain's "show and cancel a pending recovery"; not exported by the package.
import { hash, type Call, type ProviderInterface } from 'starknet';
import { GUARDIAN_FINALIZE_WINDOW_SECONDS, GUARDIAN_RECOVERY_DELAY_SECONDS } from './guardians.js';
import { KamuiReader } from './reader.js';
import { sameFelt, toHex } from './utils.js';

/** Both kinds wait this long before they can be completed, and can then be completed for this long (contracts/src/social/component.cairo and guardians.cairo). */
export const RECOVERY_DELAY_SECONDS = GUARDIAN_RECOVERY_DELAY_SECONDS;
export const RECOVERY_WINDOW_SECONDS = GUARDIAN_FINALIZE_WINDOW_SECONDS;

/** How long the whole read may take. After it the answer is 'unknown'. */
export const PENDING_RECOVERY_TIMEOUT_MS = 3_000;

/**
 * SocialComponent has no getter for a pending override, so it is read as storage. The component
 * is embedded flat (`#[substorage(v0)]`): a scalar lives at `sn_keccak(name)`.
 */
type Layout = { pending: string; readyAt: string; revocationCount: string; isLogin?: string };
const SOCIAL_V1: Layout = {
  pending: 'pending_recovery',
  readyAt: 'pending_ready_at',
  revocationCount: 'pending_revocation_count',
};

/** The upgradeable class prefixes every name. Its cancel is refused when nothing waits (NO_PENDING_RECOVERY). */
const SOCIAL_V2: Layout = {
  pending: 'Social_pending_recovery',
  readyAt: 'Social_pending_ready_at',
  revocationCount: 'Social_pending_revocation_count',
};

/** Versions 2 and 3 have logins that wait in the same record, for a period the owners chose. */
const SOCIAL_V2_WITH_LOGINS: Layout = { ...SOCIAL_V2, isLogin: 'Social_pending_is_login' };

/**
 * The classes whose storage names are known, with the JWK registry compiled into each: the
 * registry's revocation count decides whether a pending override can still be completed. Add a
 * class here when it is declared, after checking its names; any other class reads as 'unknown'.
 */
export const PENDING_RECOVERY_CLASSES: Readonly<Record<string, { registry: string; layout: Layout }>> = {
  // Mainnet, the Foundation class.
  '0x3d42ef387d26be1c300c9590a17b3941ee5fe3389bd868ceb3334385401edc7': {
    registry: '0x42af5e310e393f7e83533cea62f907b8cd08eb745fef0e0243faf0b5bc1d403',
    layout: SOCIAL_V1,
  },
  // Mainnet, the proof class with the test registry.
  '0x10af11fa59a86e922eb295d89e70b49f98ef23a5afdab11ba0fa25b0e6152d0': {
    registry: '0x1c3441b8c7423ac425cb59155dd4a261ddfb7cb3ad96ff2f531c3019c5f8237',
    layout: SOCIAL_V1,
  },
  // The next, upgradeable class (contracts/next-account-classes.txt): mainnet, then Sepolia.
  '0x706fed1f6ab5400d24a70c76d6f0123a457109fd9a5fb31a896f0c0416067e7': {
    registry: '0x42af5e310e393f7e83533cea62f907b8cd08eb745fef0e0243faf0b5bc1d403',
    layout: SOCIAL_V2,
  },
  '0x67a287da0481280c175d1b20c83fd4f140054f4c327b1d00efa98d92deed849': {
    registry: '0x7cb870e570a286ecea871866723ad148693273c1227cacff1cc213415e2e8a2',
    layout: SOCIAL_V2,
  },
  // Version 2 of it (contracts/account-classes-v2.txt): mainnet, then Sepolia.
  '0x1903ad27aebecafa5e6fb377e5b5532aa9b074fde8a1c082d123df7f57f683c': {
    registry: '0x42af5e310e393f7e83533cea62f907b8cd08eb745fef0e0243faf0b5bc1d403',
    layout: SOCIAL_V2_WITH_LOGINS,
  },
  '0x6976c1714a94a14c464dfc28f6e954391e127761ecf9145ccfb6073c1c671c7': {
    registry: '0x7cb870e570a286ecea871866723ad148693273c1227cacff1cc213415e2e8a2',
    layout: SOCIAL_V2_WITH_LOGINS,
  },
  // Version 3 (contracts/account-classes-v3.txt): mainnet, then Sepolia.
  '0x3896668f96ec7de5e033e95418cc0f4d5ba5c91ec82fca5e88e55da7d349278': {
    registry: '0x42af5e310e393f7e83533cea62f907b8cd08eb745fef0e0243faf0b5bc1d403',
    layout: SOCIAL_V2_WITH_LOGINS,
  },
  '0x50a4bf1f8c4491c31e02b237d6ccadb9e727c1f98f9227e33ddd71ba2d5e2b8': {
    registry: '0x7cb870e570a286ecea871866723ad148693273c1227cacff1cc213415e2e8a2',
    layout: SOCIAL_V2_WITH_LOGINS,
  },
  // Sepolia, the hosted class.
  '0x617c76d33e18b19a99a49333a9af850dddd6e790cddaf83ec20d11840b3a2a8': {
    registry: '0x7cb870e570a286ecea871866723ad148693273c1227cacff1cc213415e2e8a2',
    layout: SOCIAL_V1,
  },
};

/** The storage name of a SocialComponent field in `classHash`. A class not listed is taken for a later one. */
export const socialStorageName = (classHash: string, name: string): string => {
  const layout = Object.entries(PENDING_RECOVERY_CLASSES).find(([known]) => sameFelt(known, classHash))?.[1].layout;
  return layout === SOCIAL_V1 ? name : `Social_${name}`;
};

/** Times are Unix seconds on the chain's clock. `ready` means it can be completed in the next block. */
export type RecoveryPhase =
  | { state: 'none' }
  | {
      state: 'waiting' | 'ready';
      /** Null for a login that waits: its period is the owners' choice, and is not stored with it. */
      startedAt: number | null;
      readyAt: number;
      endsAt: number;
    };

export type PendingRecoveries =
  | { state: 'unknown' }
  | {
      state: 'known';
      override: RecoveryPhase;
      /** `override` is a login of the account's own app that waits, and not one through another app. */
      overrideIsLogin: boolean;
      guardians: RecoveryPhase;
      /** The kind of owner the guardians approved; '0x0' when none waits. */
      guardiansNewKind: string;
      /**
       * What the account stores of the new owner, '0x0' when none waits: `poseidon(key, anchor)`
       * for an override, `ownerCommitment(kind, key)` for the guardians. Tells whether an owner
       * found later is the one that recovery added.
       */
      overrideCommitment: string;
      guardiansCommitment: string;
      /** The owners anchor at the same block: it changes with every change of the owners. */
      anchor: string;
      block: { number: number; timestamp: number };
    };

/**
 * Where a recovery stands at `blockTime`, by the contract's own bounds: it can be completed from
 * `readyAt` to `readyAt + RECOVERY_WINDOW_SECONDS`, both included. One that can no longer be
 * completed is 'none', whatever the account still stores.
 */
export function recoveryPhase(live: boolean, readyAt: number, blockTime: number, isLogin = false): RecoveryPhase {
  const endsAt = readyAt + RECOVERY_WINDOW_SECONDS;
  if (!live || blockTime > endsAt) return { state: 'none' };
  return {
    state: blockTime >= readyAt ? 'ready' : 'waiting',
    startedAt: isLogin ? null : readyAt - RECOVERY_DELAY_SECONDS,
    readyAt,
    endsAt,
  };
}

const UNKNOWN: PendingRecoveries = { state: 'unknown' };

async function readOnce(provider: ProviderInterface, account: string, classHash: string): Promise<PendingRecoveries> {
  const known = Object.entries(PENDING_RECOVERY_CLASSES).find(([pinned]) => sameFelt(pinned, classHash))?.[1];
  if (!known) return UNKNOWN;
  const block = await provider.getBlock('latest');
  if (!('block_hash' in block) || !block.block_hash) return UNKNOWN;
  const at = block.block_hash;
  const reader = new KamuiReader(provider, account);
  const stored = async (name: string) => {
    const answer = (await provider.getStorageAt(account, toHex(hash.starknetKeccak(name)), at)) as unknown as
      | string
      | { value: string };
    return BigInt(typeof answer === 'string' ? answer : answer.value);
  };
  // Started together, so a provider that batches (`batch: 0`) sends them as one request.
  const [actualClass, pending, readyAt, storedCount, count, guardians, anchor, isLogin] = await Promise.all([
    provider.getClassHashAt(account, at),
    stored(known.layout.pending),
    stored(known.layout.readyAt),
    stored(known.layout.revocationCount),
    provider.callContract({ contractAddress: known.registry, entrypoint: 'revocation_count', calldata: [] }, at),
    reader.pendingGuardianRecovery(at),
    reader.ownersAnchor(at),
    known.layout.isLogin ? stored(known.layout.isLogin).then((flag) => flag === 1n) : false,
  ]);
  if (!sameFelt(actualClass, classHash)) return UNKNOWN;
  const live = pending !== 0n && storedCount === BigInt(count[0]!);
  return {
    state: 'known',
    override: recoveryPhase(live, Number(readyAt), block.timestamp, isLogin),
    overrideIsLogin: isLogin,
    guardians: recoveryPhase(guardians.active, guardians.readyAt, block.timestamp),
    guardiansNewKind: guardians.newKind,
    overrideCommitment: toHex(pending),
    guardiansCommitment: guardians.newCommitment,
    anchor: toHex(anchor),
    block: { number: block.block_number, timestamp: block.timestamp },
  };
}

/**
 * Both kinds of pending recovery of `account`, read at the latest accepted block. Never throws: a
 * class that is not pinned, a read that fails twice, or one that takes longer than `timeoutMs` in
 * all is 'unknown', which must never be shown as "nothing is waiting". The second try is for an
 * endpoint whose next node does not have the block yet.
 */
export async function readPendingRecoveries(
  provider: ProviderInterface,
  account: string,
  classHash: string,
  timeoutMs = PENDING_RECOVERY_TIMEOUT_MS,
): Promise<PendingRecoveries> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<PendingRecoveries>((resolve) => {
    timer = setTimeout(() => resolve(UNKNOWN), timeoutMs);
  });
  const read = () => readOnce(provider, account, classHash);
  try {
    return await Promise.race([
      read()
        .catch(read)
        .catch(() => UNKNOWN),
      late,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** `cancel_override_recovery()`, by the account. The first classes accept it with nothing pending too, so read the state again after it. */
export function cancelOverrideRecoveryCall(account: string): Call {
  return { contractAddress: account, entrypoint: 'cancel_override_recovery', calldata: [] };
}
