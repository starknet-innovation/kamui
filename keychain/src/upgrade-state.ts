// Where the account's upgrade stands, read from the chain alone: whether its class can be upgraded,
// which newer version is offered, and every proposal that can still be executed, with whether this
// device signed it. src/upgrades.ts shows it.
import { hash, type ProviderInterface } from 'starknet';
import {
  KamuiReader,
  OWNER_KINDS,
  UPGRADE_DELAY_SECONDS,
  UPGRADE_WINDOW_SECONDS,
  classListAddress,
  classListReadyAt,
  outsideExecutionHash,
  ownerEnvelope,
  proposeUpgradeCall,
  supportsUpgrades,
  upgradeStatus,
  type PendingOp,
  type UpgradeStatus,
} from '../../sdk/src';
import { sameFelt, shortStringFelt, toHex } from '../../sdk/src/utils';
import type { ClassUpgrade } from '@kamui/shared/class-registry';

type Proposal = { opId: string; newClass: string; data: string[]; transactionHash: string };
type ReadProposal = Proposal & { op: PendingOp; status: UpgradeStatus };
export type LiveUpgrade = ReadProposal & {
  /** When both the account's delay and the version list's are over; null when the list no longer has the version. */
  readyAt: number | null;
  ready: boolean;
  startedHere: boolean;
};
export type UpgradeState = {
  /** Whether the account can be upgraded in place. True as well when that could not be read. */
  upgradeable: boolean;
  unreadable: boolean;
  offer: ClassUpgrade | null;
  live: LiveUpgrade[];
  /** How the last upgrade to the offered version ended, when it ended by itself. */
  ended: 'expired' | 'owners-changed' | null;
};
type Device = { account: string; chainId: string; owner: { kind: string; pubkey: string[] } };

const none = { unreadable: false, offer: null, live: [], ended: null };

/** `offerFor` answers the upgrade the class table offers to accounts of a class. */
export async function readUpgrades(
  provider: ProviderInterface,
  device: Device,
  offerFor: (classHash: string) => ClassUpgrade | undefined,
): Promise<UpgradeState> {
  try {
    if (!(await supportsUpgrades(provider, device.account))) return { ...none, upgradeable: false };
    const { timestamp: now, block_number: latest } = (await provider.getBlock('latest')) as {
      timestamp: number;
      block_number: number;
    };
    const [classHash, proposals] = await Promise.all([
      provider.getClassHashAt(device.account),
      readProposals(provider, device.account, latest, now),
    ]);
    const listedAt = (to: string) => classListReadyAt(provider, classListAddress(device.chainId), classHash, to);
    const live = await Promise.all(
      proposals
        .filter(({ status }) => status === 'waiting' || status === 'ready')
        .filter((proposal) => sameFelt(proposal.op.payload, upgradePayload(classHash, proposal)))
        .map(async (proposal): Promise<LiveUpgrade> => {
          const [listed, startedHere] = await Promise.all([
            listedAt(proposal.newClass),
            signedHere(provider, device, proposal),
          ]);
          const readyAt = listed === null ? null : Math.max(listed, proposal.op.validAfter);
          return { ...proposal, readyAt, ready: readyAt !== null && now >= readyAt, startedHere };
        }),
    );
    const listed = offerFor(classHash);
    const offer = listed && !live.length && (await listedAt(listed.to)) !== null ? listed : null;
    const last = proposals.at(-1);
    const ended =
      offer &&
      last &&
      sameFelt(last.newClass, offer.to) &&
      (last.status === 'expired' || last.status === 'owners-changed')
        ? last.status
        : null;
    return { upgradeable: true, unreadable: false, offer, live, ended };
  } catch (error) {
    console.error('the account upgrades could not be read:', (error as Error).message);
    return { ...none, upgradeable: true, unreadable: true };
  }
}

/**
 * What a proposal commits to (`payload` in contracts/src/upgrade.cairo), the class the account ran
 * at that time included: one made before a finished upgrade can never be executed.
 */
const upgradePayload = (from: string, { newClass, data }: Proposal): string =>
  hash.computePoseidonHashOnElements([
    shortStringFelt('upgrade'),
    from,
    newClass,
    hash.computePoseidonHashOnElements(data),
  ]);

/**
 * Every upgrade proposed since the last one that was executed, oldest first. All of them, not the
 * latest alone: several can wait at once, and one proposed and cancelled after another must not
 * hide it.
 */
async function readProposals(
  provider: ProviderInterface,
  account: string,
  latest: number,
  now: number,
): Promise<ReadProposal[]> {
  // An account that never proposed anything is answered without a search through its events.
  const stored = (await provider.getStorageAt(account, toHex(hash.starknetKeccak('Pending_count')))) as unknown as
    | string
    | { value: string };
  if (BigInt(typeof stored === 'string' ? stored : stored.value) === 0n) return [];
  const reader = new KamuiReader(provider, account);
  const [proposals, generation] = await Promise.all([
    proposalEvents(provider, account, latest, now),
    reader.pendingGeneration(),
  ]);
  const read = await Promise.all(
    proposals.map(async (proposal) => {
      const op = await reader.pendingOp(proposal.opId);
      return { ...proposal, op, status: upgradeStatus(op, generation, now) };
    }),
  );
  return read.slice(read.map(({ status }) => status).lastIndexOf('executed') + 1);
}

/** The `UpgradeProposed` events of the last 16 days, the longest a proposal lives, oldest first. */
async function proposalEvents(
  provider: ProviderInterface,
  account: string,
  latest: number,
  now: number,
): Promise<Proposal[]> {
  const oldest = now - UPGRADE_DELAY_SECONDS - UPGRADE_WINDOW_SECONDS;
  let from = latest;
  for (let size = 10_000; from > 0; size *= 2) {
    from = Math.max(0, from - size);
    if ((await provider.getBlock(from)).timestamp < oldest) break;
  }
  const found: Proposal[] = [];
  let continuation_token: string | undefined;
  do {
    const page = await provider.getEvents({
      address: account,
      from_block: { block_number: from },
      to_block: 'latest',
      keys: [[hash.getSelectorFromName('UpgradeProposed')]],
      chunk_size: 100,
      ...(continuation_token ? { continuation_token } : {}),
    });
    for (const { keys, data, transaction_hash } of page.events) {
      found.push({ opId: keys[1]!, newClass: keys[2]!, data: data.slice(1), transactionHash: transaction_hash });
    }
    continuation_token = page.continuation_token;
  } while (continuation_token);
  return found;
}

const OUTSIDE = hash.getSelectorFromName('execute_from_outside_v2');

/**
 * Whether this device's owner signed the proposal. The proposing transaction carries the signature;
 * the account itself is asked whether it is this owner's, over exactly this proposal. Anything
 * that cannot be shown counts as not this device: the page then warns.
 */
async function signedHere(
  provider: ProviderInterface,
  { account, chainId, owner }: Device,
  proposal: ReadProposal,
): Promise<boolean> {
  try {
    const { calldata = [] } = (await provider.getTransactionByHash(proposal.transactionHash)) as {
      calldata?: string[];
    };
    const calls = calldata.flatMap((felt, i) =>
      sameFelt(felt, account) && sameFelt(calldata[i + 1] ?? '0x0', OUTSIDE) ? [i] : [],
    );
    // With several, an old signed call of this device could stand in for the one that proposed.
    if (calls.length !== 1) return false;
    const at = calls[0]!;
    // After the account, the selector and the length: caller, nonce, window, one call, signature
    // (`outsideExecutionCall` in sdk/src/outside.ts).
    const [caller, nonce, after, before, , , , length, ...rest] = calldata.slice(at + 3) as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      ...string[],
    ];
    // The account ran it inside its signed window, or this is not the call that proposed.
    const { proposedAt } = proposal.op;
    if (!(Number(after) < proposedAt && proposedAt < Number(before))) return false;
    const [size, ...tail] = rest.slice(Number(length));
    const signature = tail.slice(0, Number(size));
    const messageHash = outsideExecutionHash(
      chainId,
      account,
      [proposeUpgradeCall(account, proposal.newClass, proposal.data)],
      nonce,
      {
        caller,
        executeAfter: Number(after),
        executeBefore: Number(before),
      },
    );
    const slot = await new KamuiReader(provider, account).ownerSlot(owner.kind, owner.pubkey);
    if (slot === null) return false;
    // A device key signs `[r, s]`, which any device key may have made: ask about this one's slot.
    const envelope = signature.length === 2 ? ownerEnvelope(slot, OWNER_KINDS.STARK, signature) : signature;
    if (!sameFelt(envelope[1]!, toHex(slot))) return false;
    const [valid] = await provider.callContract({
      contractAddress: account,
      entrypoint: 'is_valid_signature',
      calldata: [messageHash, toHex(envelope.length), ...envelope],
    });
    return sameFelt(valid!, shortStringFelt('VALID'));
  } catch {
    return false;
  }
}
