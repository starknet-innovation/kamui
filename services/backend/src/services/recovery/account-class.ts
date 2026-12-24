// The class check every account route makes before it pays or trusts anything: the contract at
// the address must run one of the classes this deployment serves (the current class, or a
// legacy one kept for accounts deployed before a class change). Which class it is matters to
// the caller: a legacy account can move its funds but cannot be deployed or relay a proof
// through a class that is not production (relay.ts).
import { RpcError, type RpcProvider } from 'starknet';
import { isKnownClass } from '@kamui/shared/account-classes';
import { HttpError } from '../../http';
import { accountAddress } from '../../social-account';

export type ClassContext = {
  /** The class new accounts deploy with. */
  classHash: string;
  /** Every class this deployment serves, current first. Unset means the current class alone. */
  knownClassHashes?: readonly string[];
};

/** The classes `ctx` serves: the configured list, or the current class alone. */
export function knownClasses(ctx: ClassContext): readonly string[] {
  return ctx.knownClassHashes ?? [ctx.classHash];
}

/**
 * Whether `address` is where one of the classes at birth in `birthClasses` puts this identity,
 * for one of the audiences. The class an account runs now says nothing about its address.
 */
export function isServedAddress(
  address: string | bigint,
  identity: string,
  audiences: readonly string[],
  birthClasses: readonly string[],
): boolean {
  return audiences.some((aud) =>
    birthClasses.some((classHash) => BigInt(accountAddress(aud, identity, classHash)) === BigInt(address)),
  );
}

/**
 * The class deployed at `account`, when it is one this deployment serves. Answers
 * ACCOUNT_NOT_DEPLOYED for an empty address and WRONG_CLASS for another wallet or a Kamui
 * class this deployment does not serve, both before anything is signed or paid.
 */
export async function readServedClass(
  provider: Pick<RpcProvider, 'getClassHashAt'>,
  account: string,
  ctx: ClassContext,
): Promise<string> {
  let classHash: string;
  try {
    classHash = await provider.getClassHashAt(account);
  } catch (e) {
    if (e instanceof RpcError && e.isType('CONTRACT_NOT_FOUND')) throw new HttpError(400, 'ACCOUNT_NOT_DEPLOYED');
    throw e;
  }
  if (!isKnownClass(classHash, knownClasses(ctx))) throw new HttpError(400, 'WRONG_CLASS');
  return classHash;
}
