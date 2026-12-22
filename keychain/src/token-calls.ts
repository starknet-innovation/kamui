// Token calls in a session's scope that a spending limit does not protect. The account meters
// four functions on a fungible token (SPENDING_ENTRYPOINTS), reading the call's second argument
// as an amount. Two kinds of entry escape that: functions it does not meter at all, and metered
// functions on a contract where that argument is not an amount, such as an NFT's `approve`.
import type { ProviderInterface } from 'starknet';
import { SPENDING_ENTRYPOINTS, STRK_ADDRESS, unmeteredSpendingEntrypoints, type ScopedCall } from '../../sdk/src';

/**
 *   fungible    it answers `decimals()` and does not say it is an NFT contract
 *   other       it says it is an NFT contract, or it has no usable `decimals()`
 *   unreadable  the reads failed, so nothing is known
 */
export type TokenKind = 'fungible' | 'other' | 'unreadable';

export type UncoveredCall = { call: ScopedCall; why: 'unmetered' | 'not-fungible' | 'unreadable' };

/** ERC-721 and ERC-1155, by their Starknet (SNIP-5) ids and by the ERC-165 ids older contracts answer to. */
const NFT_INTERFACES = [
  ['supports_interface', '0x33eb2f84c309543403fd69f0d0f363781ef06ef6faeb0131ff16ea3175bd943'],
  ['supports_interface', '0x6114a8f75559e1b39fcba08ce02961a1aa082d9256a158dd3e64964e4b1b52'],
  ['supportsInterface', '0x80ac58cd'],
  ['supportsInterface', '0xd9b67a26'],
] as const;

/** The typed check, not the message: a rate limit or a dead node must never read as "no such function". */
function lacksEntrypoint(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'isType' in error &&
    typeof error.isType === 'function' &&
    error.isType('ENTRYPOINT_NOT_FOUND') === true
  );
}

/**
 * What the contract says it is. Its own word is all there is: a contract that lies about itself
 * reads as fungible. Never throws; any failure other than a missing function is `unreadable`.
 */
export async function readTokenKind(
  provider: Pick<ProviderInterface, 'callContract'>,
  address: string,
): Promise<TokenKind> {
  if (BigInt(STRK_ADDRESS) === BigInt(address)) return 'fungible';
  const ask = async (entrypoint: string, calldata: string[]): Promise<string[] | null> => {
    try {
      return await provider.callContract({ contractAddress: address, entrypoint, calldata });
    } catch (error) {
      if (lacksEntrypoint(error)) return null;
      throw error;
    }
  };
  try {
    const [decimals, ...claims] = await Promise.all([
      ask('decimals', []),
      ...NFT_INTERFACES.map(([entrypoint, id]) => ask(entrypoint, [id])),
    ]);
    if (claims.some((claim) => claim?.length && BigInt(claim[0]!) !== 0n)) return 'other';
    return decimals?.length === 1 && BigInt(decimals[0]!) <= 36n ? 'fungible' : 'other';
  } catch {
    return 'unreadable';
  }
}

/** Whether the entry point moves or releases tokens with no limit, whatever the contract is. */
export function isUnmetered(call: ScopedCall): boolean {
  return unmeteredSpendingEntrypoints({ kind: 'contracts', calls: [call] }).length > 0;
}

/** The entries of a scope that no spending limit protects, in the order of the scope. */
export async function uncoveredTokenCalls(
  calls: ScopedCall[],
  kindOf: (address: string) => Promise<TokenKind>,
): Promise<UncoveredCall[]> {
  const kinds = new Map<bigint, Promise<TokenKind>>();
  const kind = (address: string) => {
    const key = BigInt(address);
    const known = kinds.get(key) ?? kindOf(address);
    kinds.set(key, known);
    return known;
  };
  const found = await Promise.all(
    calls.map(async (call): Promise<UncoveredCall | null> => {
      if (isUnmetered(call)) return { call, why: 'unmetered' };
      if (!(SPENDING_ENTRYPOINTS as readonly string[]).includes(call.entrypoint)) return null;
      const target = await kind(call.to);
      if (target === 'fungible') return null;
      return { call, why: target === 'other' ? 'not-fungible' : 'unreadable' };
    }),
  );
  return found.filter((entry) => entry !== null);
}

/** Why the keychain refuses such an entry outside a reviewed preset. Goes back to the site, and through `explainProblem`. */
export function uncoveredProblem({ call, why }: UncoveredCall): string {
  if (why === 'unmetered')
    return `no spending limit covers ${call.entrypoint} on ${call.to}: ask for it as a one-off approval`;
  if (why === 'not-fungible')
    return `no spending limit covers ${call.entrypoint} on ${call.to}, which is not a fungible token: ask for it as a one-off approval`;
  return `could not check that ${call.to} is a fungible token, for ${call.entrypoint}: try again`;
}

/** What a screen says about such an entry in a session the user may approve or already has. */
export function uncoveredWarning({ call, why }: UncoveredCall): string {
  if (why === 'unreadable')
    return `Kamui could not check whether a spending limit protects you when this site calls '${call.entrypoint}'. Reload this page to check again.`;
  return `This site can move or hand over your tokens or NFTs with '${call.entrypoint}' without asking you again, and no spending limit applies to it.`;
}
