// Token balances of an account, for the move to a new account.
import { uint256 } from 'starknet';
import { readTokenInfo, type TokenInfo } from '../../sdk/src';
import { provider } from './context';

export type Balance = {
  token: string;
  info: TokenInfo;
  balance: bigint;
  /** The token contract did not answer `balance_of`: the balance is unknown, not zero. */
  unreadable?: boolean;
};

/** The balance of `account` in each of `tokens`, read in parallel. A token that cannot be read is listed as unreadable. */
export async function readBalances(account: string, tokens: string[]): Promise<Balance[]> {
  return Promise.all(
    tokens.map(async (token): Promise<Balance> => {
      const info = await readTokenInfo(provider, token);
      try {
        const [low, high] = await provider.callContract({
          contractAddress: token,
          entrypoint: 'balance_of',
          calldata: [account],
        });
        return { token, info, balance: uint256.uint256ToBN({ low: low!, high: high! }) };
      } catch {
        return { token, info, balance: 0n, unreadable: true };
      }
    }),
  );
}
