// Account upgrades the relayer pays for (contracts/src/upgrade.cairo): `propose_upgrade` and
// `cancel_upgrade`, signed by an owner and sent through /wallet/sponsor, and `execute_upgrade`,
// which anyone may send, through /wallet/upgrade/execute. Shapes and the operator's list of target
// classes are checked here before any RPC; the account's origin, the class list and the proposal
// are then read from the chain. Without a target class only cancellations are paid for.
import { hash, type Call, type RpcProvider } from 'starknet';
import { isKnownClass } from '@kamui/shared/account-classes';
import { CLASS_LIST_ADDRESSES } from '../../../../../sdk/src/constants';
import { HttpError } from '../../http';
import { shortStringFelt } from '../../short-string';
import { isServedAddress, knownClasses, type ClassContext } from './account-class';
import { CONTRACT_BOUND, bad, singleId } from './management/shapes';

const PROPOSE = BigInt(hash.getSelectorFromName('propose_upgrade'));
const CANCEL = BigInt(hash.getSelectorFromName('cancel_upgrade'));
const OP_UPGRADE = BigInt(shortStringFelt('UPGRADE'));
const HEX = /^0x[0-9a-fA-F]{1,64}$/;
/** Migration data felts an execution may carry, so that it fits what a proposal can (MAX_SPONSORED_CALLDATA). */
export const MAX_UPGRADE_DATA = 500;

/** A checked upgrade call: the class it moves to, or null for a cancellation. */
export type UpgradeShape = { newClass: string | null };
export type UpgradeRequest = { account: string; opId: string; newClass: string; data?: string[] };
export type UpgradeContext = ClassContext & {
  provider: Pick<RpcProvider, 'callContract'>;
  chainId: string;
  /** The `aud` served per `iss`: the account must be a user's address for one of them. */
  audiences?: Record<string, string>;
  /** The classes the relayer pays to upgrade to (account-classes.ts `upgradeTargets`). Unset or empty: only cancellations. */
  upgradeTargets?: readonly string[];
};
type OutsideCall = { To: string; Selector: string; Calldata: string[] };

function assertUpgradesEnabled(targets: readonly string[]): void {
  if (!targets.length) throw new HttpError(403, 'UPGRADES_DISABLED');
}

function assertUpgradeTarget(newClass: string, targets: readonly string[]): void {
  if (!isKnownClass(newClass, targets)) throw new HttpError(400, 'UPGRADE_CLASS_NOT_ALLOWED');
}

/**
 * The call as an upgrade call, or null when none of them is one (another management request).
 * `propose_upgrade` and `cancel_upgrade` are paid only alone and on the account itself.
 */
export function parseUpgradeCall(
  account: bigint,
  calls: OutsideCall[],
  targets: readonly string[],
): UpgradeShape | null {
  const call = calls.find(({ Selector }) => BigInt(Selector) === PROPOSE || BigInt(Selector) === CANCEL);
  if (!call) return null;
  if (calls.length !== 1 || BigInt(call.To) !== account) bad();
  const data = call.Calldata.map(BigInt);
  if (BigInt(call.Selector) === CANCEL) {
    // The safety action: paid for even when no target class is listed.
    singleId(data);
    return { newClass: null };
  }
  // propose_upgrade(new_class: ClassHash, data: Array<felt252>)
  if (data.length < 2 || !data[0] || data[0]! >= CONTRACT_BOUND || data[1] !== BigInt(data.length - 2)) bad();
  assertUpgradesEnabled(targets);
  const newClass = '0x' + data[0]!.toString(16);
  assertUpgradeTarget(newClass, targets);
  return { newClass };
}

/** The body of /wallet/upgrade/execute, as the one call the relayer may send for it. */
export function parseUpgradeExecution(body: UpgradeRequest, targets: readonly string[]) {
  const { account, opId, newClass, data = [] } = body;
  const felt = (value: unknown): value is string => typeof value === 'string' && HEX.test(value);
  const id = (value: unknown) => felt(value) && BigInt(value) !== 0n;
  if (!id(account) || BigInt(account) >= CONTRACT_BOUND) throw new HttpError(400, 'BAD_ACCOUNT');
  const dataOk = Array.isArray(data) && data.length <= MAX_UPGRADE_DATA && data.every(felt);
  if (!id(opId) || !id(newClass) || !dataOk) throw new HttpError(400, 'UPGRADE_BAD_REQUEST');
  assertUpgradesEnabled(targets);
  assertUpgradeTarget(newClass, targets);
  return { account, opId, newClass, call: executeUpgradeCall(account, opId, newClass, data) };
}

/** `execute_upgrade(op_id, new_class, data)`. A test checks it against the SDK's builder. */
export function executeUpgradeCall(account: string, opId: string, newClass: string, data: readonly string[]): Call {
  const calldata = [opId, newClass, data.length, ...data].map((felt) => '0x' + BigInt(felt).toString(16));
  return { contractAddress: account, entrypoint: 'execute_upgrade', calldata };
}

/** `count` felts from a view, or UPGRADE_STATE_UNREADABLE. */
async function read(ctx: UpgradeContext, call: Call, count: number): Promise<bigint[]> {
  const answer = await ctx.provider.callContract(call);
  if (answer.length !== count || !answer.every((felt) => HEX.test(felt)))
    throw new HttpError(503, 'UPGRADE_STATE_UNREADABLE');
  return answer.map(BigInt);
}

/** The account sits at the address a served class at birth gives its identity, whatever class it runs now. */
export async function assertServedBirth(account: string, ctx: UpgradeContext): Promise<void> {
  const [identity] = await read(ctx, { contractAddress: account, entrypoint: 'identity', calldata: [] }, 1);
  const audiences = Object.values(ctx.audiences ?? {});
  if (!isServedAddress(account, '0x' + identity!.toString(16), audiences, knownClasses(ctx)))
    throw new HttpError(400, 'WRONG_CLASS');
}

/** When the network's class list lets accounts move `from` -> `to` (unix seconds). Refuses a move that is not listed. */
export async function listedMoveReadyAt(from: string, to: string, ctx: UpgradeContext): Promise<bigint> {
  const pin = Object.entries(CLASS_LIST_ADDRESSES).find(
    ([chain]) => BigInt(shortStringFelt(chain)) === BigInt(ctx.chainId),
  );
  if (!pin) throw new HttpError(403, 'UPGRADES_DISABLED');
  const [readyAt] = await read(ctx, { contractAddress: pin[1], entrypoint: 'ready_at', calldata: [from, to] }, 1);
  if (!readyAt) throw new HttpError(400, 'UPGRADE_NOT_LISTED');
  return readyAt;
}

/**
 * The proposal is an upgrade, still pending and past its delay, and so is the list's own delay.
 * A change of owners since, or other data than was proposed, is refused by the fee estimate.
 */
export async function assertUpgradeReady(
  account: string,
  opId: string,
  listReadyAt: bigint,
  now: number,
  ctx: UpgradeContext,
): Promise<void> {
  const op = await read(ctx, { contractAddress: account, entrypoint: 'get_pending_op', calldata: [opId] }, 8);
  const [kind, , , validAfter, expiresAt, executed, cancelled] = op as [
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
  ];
  if (kind !== OP_UPGRADE || executed || cancelled || BigInt(now) > expiresAt)
    throw new HttpError(409, 'UPGRADE_NOT_PENDING');
  if (BigInt(now) < validAfter || BigInt(now) < listReadyAt) throw new HttpError(409, 'UPGRADE_NOT_READY');
}
