// Account upgrades: an owner proposes a new class, 48 hours pass, anyone executes it within 14
// days, and any owner may cancel until then. See contracts/src/upgrade.cairo. The move from the
// class the account runs now to the new one must also be on the AccountClassList, whose own 48
// hours must be over (contracts/src/class_list.cairo). An upgrade keeps the account's address.
//
// Everything read here comes from the chain. Nothing is remembered on the device.
import { hash, type Call, type ProviderInterface } from 'starknet';
import { CLASS_LIST_ADDRESSES } from './constants.js';
import { KamuiReader, type PendingOp } from './reader.js';
import { sameFelt, shortStringFelt, toHex } from './utils.js';

/** Seconds from the proposal to the first execution (`TIMELOCK_ADD`), and how long it then stays executable (`OP_EXPIRY`). */
export const UPGRADE_DELAY_SECONDS = 172_800;
export const UPGRADE_WINDOW_SECONDS = 1_209_600;

/** What `account_class_version` of every upgradeable Kamui class answers first (`ACCOUNT_CLASS_MAGIC`). */
export const ACCOUNT_CLASS_MAGIC = shortStringFelt('KAMUI_ACCOUNT_CLASS');

/** The class list of a network, by its chain id felt (as `getChainId` answers it). Throws for any other network. */
export function classListAddress(chainId: string): string {
  for (const [name, address] of Object.entries(CLASS_LIST_ADDRESSES))
    if (sameFelt(chainId, shortStringFelt(name))) return address;
  throw new Error('upgrades: no class list on this network');
}

const upgradeArgs = (newClass: string, data: readonly string[]) => [
  toHex(newClass),
  toHex(data.length),
  ...data.map((felt) => toHex(felt)),
];

/** `propose_upgrade(new_class, data)`, by the account; 48 hours. `data` goes to the new class's migration. */
export function proposeUpgradeCall(account: string, newClass: string, data: readonly string[] = []): Call {
  return { contractAddress: account, entrypoint: 'propose_upgrade', calldata: upgradeArgs(newClass, data) };
}
/** `cancel_upgrade(op_id)`, by the account: any owner. */
export function cancelUpgradeCall(account: string, opId: string): Call {
  return { contractAddress: account, entrypoint: 'cancel_upgrade', calldata: [toHex(opId)] };
}
/** `execute_upgrade(op_id, new_class, data)`: anyone, with the class and data that were proposed. */
export function executeUpgradeCall(
  account: string,
  opId: string,
  newClass: string,
  data: readonly string[] = [],
): Call {
  return {
    contractAddress: account,
    entrypoint: 'execute_upgrade',
    calldata: [toHex(opId), ...upgradeArgs(newClass, data)],
  };
}

/**
 * The version of the class `account` runs now, or null when that class cannot be upgraded: the
 * first classes have no `account_class_version` (ENTRYPOINT_NOT_FOUND). Any other failure is thrown.
 */
export async function accountClassVersion(provider: ProviderInterface, account: string): Promise<number | null> {
  let answer: string[];
  try {
    answer = await provider.callContract({
      contractAddress: account,
      entrypoint: 'account_class_version',
      calldata: [],
    });
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'isType' in error &&
      typeof error.isType === 'function' &&
      error.isType('ENTRYPOINT_NOT_FOUND')
    )
      return null;
    throw error;
  }
  return answer.length === 2 && sameFelt(answer[0]!, ACCOUNT_CLASS_MAGIC) ? Number(BigInt(answer[1]!)) : null;
}

/** Whether the class `account` runs now supports upgrades. */
export async function supportsUpgrades(provider: ProviderInterface, account: string): Promise<boolean> {
  return (await accountClassVersion(provider, account)) !== null;
}

/** When accounts running `from` may move to `to` (unix seconds), or null when the move is not listed. */
export async function classListReadyAt(
  provider: ProviderInterface,
  classList: string,
  from: string,
  to: string,
): Promise<number | null> {
  const [readyAt] = await provider.callContract({
    contractAddress: classList,
    entrypoint: 'ready_at',
    calldata: [toHex(from), toHex(to)],
  });
  if (readyAt === undefined) throw new Error('upgrades: unexpected answer from ready_at');
  return Number(BigInt(readyAt)) || null;
}

/**
 * Where a proposal stands. `ready` speaks for the account's own delay only: the class list must
 * also be ready (`classListReadyAt`). `owners-changed`: the owners changed after the proposal,
 * which ends it; an owner has to propose again.
 */
export type UpgradeStatus = 'waiting' | 'ready' | 'expired' | 'cancelled' | 'executed' | 'owners-changed';

/** The status of `op` as `execute` in contracts/src/pending_ops.cairo judges it at block time `now`. */
export function upgradeStatus(op: PendingOp, generation: number, now: number): UpgradeStatus {
  if (op.executed) return 'executed';
  if (op.cancelled) return 'cancelled';
  if (op.generation !== generation) return 'owners-changed';
  if (now < op.validAfter) return 'waiting';
  return now <= op.expiresAt ? 'ready' : 'expired';
}

export type UpgradeOpState = { status: UpgradeStatus; op: PendingOp };

/** The state of upgrade proposal `opId` at the latest block's time, or null when the account has no upgrade proposal with that id. */
export async function upgradeOpState(
  provider: ProviderInterface,
  account: string,
  opId: string,
): Promise<UpgradeOpState | null> {
  const reader = new KamuiReader(provider, account);
  const [op, generation, block] = await Promise.all([
    reader.pendingOp(opId),
    reader.pendingGeneration(),
    provider.getBlock('latest'),
  ]);
  return op.kind === 'UPGRADE' ? { status: upgradeStatus(op, generation, block.timestamp), op } : null;
}

/** An `UpgradeProposed` event: what `executeUpgradeCall` and `cancelUpgradeCall` need. */
export type ProposedUpgrade = {
  opId: string;
  newClass: string;
  data: string[];
  blockNumber: number;
  transactionHash: string;
};

const UPGRADE_PROPOSED = hash.getSelectorFromName('UpgradeProposed');
const EVENTS_CHUNK = 100;
const FIRST_WINDOW_BLOCKS = 10_000;

/**
 * The account's latest upgrade proposal, or null when it made none that could still be pending.
 * Reads the account's events backwards from the latest block, in windows that double, and stops
 * at the first window with a proposal or at a block older than a proposal can live (its delay
 * plus its window, 16 days). Ask `upgradeOpState` whether it is still pending.
 */
export async function latestProposedUpgrade(
  provider: ProviderInterface,
  account: string,
): Promise<ProposedUpgrade | null> {
  const { block_number: latest, timestamp: now } = (await provider.getBlock('latest')) as {
    block_number: number;
    timestamp: number;
  };
  for (let to = latest, size = FIRST_WINDOW_BLOCKS; to >= 0; to -= size, size *= 2) {
    const from = Math.max(0, to - size + 1);
    let found: ProposedUpgrade | null = null;
    let continuation_token: string | undefined;
    do {
      const page = await provider.getEvents({
        address: account,
        from_block: { block_number: from },
        to_block: { block_number: to },
        keys: [[UPGRADE_PROPOSED]],
        chunk_size: EVENTS_CHUNK,
        ...(continuation_token ? { continuation_token } : {}),
      });
      // Oldest first, so the last one read is the latest.
      for (const event of page.events) {
        const [, opId, newClass] = event.keys;
        const [, ...data] = event.data;
        found = {
          opId: toHex(opId!),
          newClass: toHex(newClass!),
          data: data.map((felt) => toHex(felt)),
          blockNumber: event.block_number!,
          transactionHash: event.transaction_hash,
        };
      }
      continuation_token = page.continuation_token;
    } while (continuation_token);
    if (found) return found;
    if (from === 0 || (await provider.getBlock(from)).timestamp < now - UPGRADE_DELAY_SECONDS - UPGRADE_WINDOW_SECONDS)
      return null;
  }
  return null;
}
