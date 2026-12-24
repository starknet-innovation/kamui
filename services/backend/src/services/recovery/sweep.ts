// A sweep: the calls of an owner-signed outside execution that move a legacy account's funds to
// the same user's account on the current class. The shape is checked here before any RPC;
// wallet-sponsor.ts then reads the chain to check who the recipient is. docs/guide/account-classes.md.
import { RpcError, hash, type RpcProvider } from 'starknet';
import { isKnownClass, sameClass } from '@kamui/shared/account-classes';
import { HttpError } from '../../http';
import { isServedAddress, knownClasses } from './account-class';
import { CONTRACT_BOUND, bad, uint } from './management/shapes';

export const TRANSFER_SELECTOR = BigInt(hash.getSelectorFromName('transfer'));

export type SweepShape = {
  /** Where every transfer goes: this user's address under the current class, checked on chain. */
  recipient: bigint;
  /** The token contracts, one transfer each. */
  tokens: bigint[];
};

type OutsideCall = { To: string; Selector: string; Calldata: string[] };

/**
 * The calls as a sweep, or null when none of them is a transfer to another contract (a
 * management request, checked by the allow-list instead). A request that mixes the two, or whose
 * transfers differ in recipient, repeat a token, or carry a zero amount, is refused as any
 * disallowed wallet call is.
 */
export function parseSweepCalls(account: bigint, calls: OutsideCall[]): SweepShape | null {
  const transfers = calls.filter((call) => BigInt(call.Selector) === TRANSFER_SELECTOR && BigInt(call.To) !== account);
  if (!transfers.length) return null;
  if (transfers.length !== calls.length) bad();
  let recipient: bigint | undefined;
  const tokens: bigint[] = [];
  for (const call of transfers) {
    const token = BigInt(call.To);
    if (!token || token >= CONTRACT_BOUND || tokens.includes(token)) bad();
    const data = call.Calldata.map(BigInt);
    // transfer(recipient: ContractAddress, amount: u256), the u256 as low then high.
    if (
      data.length !== 3 ||
      !data[0] ||
      data[0]! >= CONTRACT_BOUND ||
      data[0] === account ||
      !uint(data[1]!, 128) ||
      !uint(data[2]!, 128) ||
      (!data[1] && !data[2])
    )
      bad();
    if (recipient !== undefined && recipient !== data[0]) bad();
    recipient = data[0];
    tokens.push(token);
  }
  return { recipient: recipient!, tokens };
}

export type SweepContext = {
  /** The class new accounts deploy with: the one the recipient must run. */
  classHash: string;
  /** Every class served: the recipient may have been deployed with an older one and upgraded. */
  knownClassHashes?: readonly string[];
  /** The `aud` served per `iss`: the recipient must be this user's address for one of them. */
  audiences?: Record<string, string>;
  /** The tokens a sweep may move (account-classes.ts `sweepTokens`). Unset means none. */
  sweepTokens?: readonly string[];
  provider: Pick<RpcProvider, 'getClassHashAt' | 'callContract'>;
};

/** Every token must be one the deployment pays to move. Before any RPC. */
export function assertSweepTokens(sweep: SweepShape, ctx: Pick<SweepContext, 'sweepTokens'>): void {
  for (const token of sweep.tokens)
    if (!isKnownClass('0x' + token.toString(16), ctx.sweepTokens ?? [])) throw new HttpError(400, 'SWEEP_TOKEN');
}

/**
 * The recipient must be this user's own account on the current class, deployed. `classHash` is
 * the class the sending account runs now, already read: a sweep from the current class has nowhere
 * to go. The identity read from the sending account binds the recipient to the same user, so
 * the amounts are not checked: the user moves their own funds between their own addresses.
 */
export async function checkSweepRecipient(
  sweep: SweepShape,
  account: string,
  classHash: string,
  ctx: SweepContext,
): Promise<void> {
  if (sameClass(classHash, ctx.classHash)) throw new HttpError(400, 'SWEEP_FROM_CURRENT_CLASS');
  const [identity] = await ctx.provider.callContract({
    contractAddress: account,
    entrypoint: 'identity',
    calldata: [],
  });
  if (typeof identity !== 'string' || !/^0x[0-9a-fA-F]+$/.test(identity)) throw new HttpError(400, 'SWEEP_RECIPIENT');
  const audiences = Object.values(ctx.audiences ?? {});
  if (!isServedAddress(sweep.recipient, identity, audiences, knownClasses(ctx)))
    throw new HttpError(400, 'SWEEP_RECIPIENT');
  let recipientClass: string;
  try {
    recipientClass = await ctx.provider.getClassHashAt('0x' + sweep.recipient.toString(16));
  } catch (error) {
    if (error instanceof RpcError && error.isType('CONTRACT_NOT_FOUND'))
      throw new HttpError(400, 'SWEEP_RECIPIENT_NOT_DEPLOYED');
    throw error;
  }
  if (!sameClass(recipientClass, ctx.classHash)) throw new HttpError(400, 'SWEEP_RECIPIENT');
}
