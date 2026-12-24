// Where a Kamui account lives. The derivation is the one in keep-starknet-strange/social-account
// (MIT), which Kamui's account keeps: see `identity` in contracts/src/jwt/types.cairo.
import { CallData, Deployer, byteArray, hash, type BigNumberish, type Call } from 'starknet';
import { isContractNotFound, toHex } from './utils.js';

/** The claims of a login token that identify the user. */
export type LoginClaims = { iss: string; aud: string; sub: string };

/** No pepper. Only for testnets: with it, anyone who knows a user's `sub` can find their account. */
export const NO_PEPPER = '0x0';

/**
 * `poseidon(iss, aud, sub, pepper)`, with the strings serialized as Cairo byte arrays.
 * The pepper comes from the pepper service and must be the same for every `aud`.
 */
export function identity(claims: LoginClaims, pepper: BigNumberish): string {
  return hash.computePoseidonHashOnElements(
    CallData.compile([
      ...[claims.iss, claims.aud, claims.sub].map(byteArray.byteArrayFromString),
      toHex(pepper),
    ]),
  );
}

/** Constructor calldata of `KamuiAccount(aud: ByteArray, identity: felt252)`. */
export function constructorCalldata(aud: string, accountIdentity: BigNumberish): string[] {
  return CallData.compile([byteArray.byteArrayFromString(aud), toHex(accountIdentity)]);
}

/**
 * The account's address: deployed through the UDC from zero, with the identity as salt.
 * It depends on the class the account is deployed with, for ever: an account that is upgraded
 * later keeps its address, so derive with the class at birth, never the class it runs now.
 */
export function accountAddress(classHash: string, aud: string, accountIdentity: BigNumberish): string {
  return hash.calculateContractAddressFromHash(
    toHex(accountIdentity),
    classHash,
    constructorCalldata(aud, accountIdentity),
    0,
  );
}

/** The account a login maps to. */
export function accountAddressFromLogin(classHash: string, claims: LoginClaims, pepper: BigNumberish): string {
  return accountAddress(classHash, claims.aud, identity(claims, pepper));
}

/** The UDC call that deploys the account. Anyone can send it; the sender is not part of the address. */
export function deployAccountCall(classHash: string, aud: string, accountIdentity: BigNumberish): Call {
  return new Deployer().buildDeployerCall(
    {
      classHash,
      salt: toHex(accountIdentity),
      unique: false,
      constructorCalldata: constructorCalldata(aud, accountIdentity),
    },
    '0x0',
  ).calls[0]!;
}

/** An account found on chain: its class at birth, its address, and the class it runs now. */
export type DeployedAccount = { classHash: string; account: string; classNow: string };

/**
 * The accounts a login maps to when a deployment serves more than one class: for each class in
 * `classHashes`, in that order, the address derived under it when that address is deployed. Only
 * "not deployed" (CONTRACT_NOT_FOUND) skips a class; any other failure to read the chain is
 * thrown, so a timeout or a rate limit never passes a user's existing account off as missing.
 * `classHash` is the class at birth, which gives the address. `classNow` is the class the account
 * runs, another one once it has been upgraded: it says what the account can do and what it proves
 * against.
 */
export async function deployedAccounts(
  classHashes: readonly string[],
  claims: LoginClaims,
  pepper: BigNumberish,
  provider: { getClassHashAt(address: string): Promise<string> },
): Promise<DeployedAccount[]> {
  const found: DeployedAccount[] = [];
  for (const classHash of classHashes) {
    const account = accountAddressFromLogin(classHash, claims, pepper);
    try {
      const classNow = await provider.getClassHashAt(account);
      found.push({ classHash, account, classNow });
    } catch (error) {
      if (!isContractNotFound(error)) throw error;
    }
  }
  return found;
}

/**
 * The account a login signs in to when a deployment serves more than one class: the first class
 * in `classHashes` whose address is deployed, or null when none is. Pass the current class first,
 * then the legacy ones, so a user with an account on both signs in to the current one.
 */
export async function findDeployedAccount(
  classHashes: readonly string[],
  claims: LoginClaims,
  pepper: BigNumberish,
  provider: { getClassHashAt(address: string): Promise<string> },
): Promise<DeployedAccount | null> {
  return (await deployedAccounts(classHashes, claims, pepper, provider))[0] ?? null;
}
