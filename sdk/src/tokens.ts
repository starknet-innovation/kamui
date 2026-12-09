// What a token is called and how its amounts read, for approval screens.
//
// A token's symbol and decimals are read from the token contract. This SDK keeps no list of
// tokens and vouches for none: the name shown is the one the contract gives itself, so the
// address is what identifies a token. STRK is the one exception. It is built in, because fees
// are paid in it and its amounts must read correctly without a node.
//
//   named     the contract answered `symbol()` and `decimals()` (or it is STRK)
//   unknown   the contract did not answer like a token; only raw amounts can be shown
import type { ProviderInterface } from 'starknet';
import { sameFelt } from './utils.js';

export type TokenInfo =
  | { status: 'named'; address: string; symbol: string; decimals: number }
  | { status: 'unknown'; address: string };

/** STRK, at the same address on Starknet mainnet and Sepolia. The only token built in. */
export const STRK_ADDRESS = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';

/** Largest values an "unlimited" allowance is usually written as. */
const MAX_U256 = (1n << 256n) - 1n;
const MAX_U128 = (1n << 128n) - 1n;

/** Whether an amount is one of the conventional "no limit" values. */
export function isUnlimitedAmount(amount: bigint): boolean {
  return amount === MAX_U256 || amount === MAX_U128;
}

/**
 * An amount in a token's smallest unit, written in whole units. Exact: no floating point, no
 * rounding. `formatTokenAmount(1500000000000000000n, 18)` is "1.5".
 */
export function formatTokenAmount(amount: bigint, decimals: number): string {
  if (amount < 0n) throw new Error('token amount: negative');
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 77) throw new Error('token amount: bad decimals');
  const digits = amount.toString().padStart(decimals + 1, '0');
  const whole = groupThousands(digits.slice(0, digits.length - decimals));
  // Trailing zeros are trimmed by scanning, not with a regex: /0+$/ backtracks quadratically
  // on long runs of zeros, and the amount comes from outside.
  let end = digits.length;
  while (end > digits.length - decimals && digits[end - 1] === '0') end--;
  const fraction = digits.slice(digits.length - decimals, end);
  return fraction ? `${whole}.${fraction}` : whole;
}

/** "1234567" -> "1,234,567". Linear in the length of the input. */
function groupThousands(digits: string): string {
  const head = digits.length % 3 || 3;
  let out = digits.slice(0, head);
  for (let i = head; i < digits.length; i += 3) out += ',' + digits.slice(i, i + 3);
  return out;
}

/** A symbol fit to show: 1 to 12 letters, digits, dots, dashes or underscores. Anything else is dropped. */
function cleanSymbol(text: string): string | null {
  return /^[A-Za-z0-9._-]{1,12}$/.test(text) ? text : null;
}

/**
 * The bytes of a felt as text, most significant byte first. Done here and not with
 * starknet.js's `decodeShortString`, which returns "0" for the felt 0.
 */
function feltToText(felt: string): string {
  let value = BigInt(felt);
  let text = '';
  while (value > 0n) {
    text = String.fromCharCode(Number(value & 0xffn)) + text;
    value >>= 8n;
  }
  return text;
}

/** `symbol()` answers either one short-string felt or a Cairo byte array. */
function decodeSymbol(result: string[]): string | null {
  try {
    if (result.length === 1) return cleanSymbol(feltToText(result[0]!));
    // ByteArray: [number of 31-byte words, ...words, pending word, pending length]
    const words = Number(BigInt(result[0]!));
    if (words > 1 || result.length !== words + 3) return null;
    const pendingLength = Number(BigInt(result[words + 2]!));
    let text = '';
    for (let i = 1; i <= words; i++) text += feltToText(result[i]!);
    if (pendingLength > 0) text += feltToText(result[words + 1]!);
    return cleanSymbol(text);
  } catch {
    return null;
  }
}

/** Looks a token up by asking its contract for `symbol()` and `decimals()`. STRK is answered without asking. Never throws. */
export async function readTokenInfo(provider: ProviderInterface, address: string): Promise<TokenInfo> {
  if (sameFelt(STRK_ADDRESS, address)) return { status: 'named', address, symbol: 'STRK', decimals: 18 };
  try {
    const [symbolResult, decimalsResult] = await Promise.all([
      provider.callContract({ contractAddress: address, entrypoint: 'symbol', calldata: [] }),
      provider.callContract({ contractAddress: address, entrypoint: 'decimals', calldata: [] }),
    ]);
    const symbol = decodeSymbol(symbolResult);
    const decimals = decimalsResult.length === 1 ? Number(BigInt(decimalsResult[0]!)) : NaN;
    if (!symbol || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) return { status: 'unknown', address };
    return { status: 'named', address, symbol, decimals };
  } catch {
    return { status: 'unknown', address };
  }
}

/**
 * An amount as an approval screen should say it: "1.5 STRK" for a token that gave a symbol and
 * decimals, the raw number of units for one that did not.
 */
export function describeAmount(amount: bigint, token: TokenInfo): string {
  if (isUnlimitedAmount(amount)) return token.status === 'unknown' ? 'an unlimited amount' : `an unlimited amount of ${token.symbol}`;
  if (token.status === 'unknown') return `${amount.toString()} units`;
  return `${formatTokenAmount(amount, token.decimals)} ${token.symbol}`;
}
