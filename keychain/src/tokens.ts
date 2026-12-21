// Tokens: what an amount means, and session limits as the approval and account pages show them.
import { describeAmount, formatTokenAmount, readTokenInfo, type TokenInfo } from '../../sdk/src';
import { provider } from './context';
import { durationWords, localTimeWithZone, relative } from './time';
import { addressCode, el, table } from './ui';

/** Looks up every token an approval screen will mention, once. */
export async function lookUpTokens(addresses: string[]): Promise<(address: string) => TokenInfo> {
  const unique = [...new Set(addresses.map((address) => BigInt(address)))];
  const infos = await Promise.all(unique.map((address) => readTokenInfo(provider, `0x${address.toString(16)}`)));
  return (address) => infos[unique.indexOf(BigInt(address))] ?? { status: 'unknown', address };
}

/** A token as a table cell: the symbol its contract gives, and always its address. */
export function tokenCell(info: TokenInfo): Node {
  const cell = el('span');
  const name = info.status === 'named' ? info.symbol : 'unidentified';
  cell.append(document.createTextNode(`${name} `), addressCode(info.address));
  return cell;
}

/** What to say about a contract that did not answer like a token. Nothing for one that did. */
export function tokenCaution(info: TokenInfo): Node | null {
  if (info.status === 'named') return null;
  return el('p', 'Kamui could not identify this token, so the amount is shown in its smallest unit and may be much larger or smaller than it looks.', 'warn');
}

export type Limit = { token: string; maxPerCall: bigint; maxPerWindow: bigint; windowSeconds: number };

/**
 * A session's expiry, transaction count and fee cap, as table rows. The transaction row agrees
 * with the fee row: when the session may not spend the account's STRK on fees, every transaction
 * is paid by Kamui, and the row says so instead of counting ones the account would pay.
 */
export function limitRows(validUntil: number, maxCalls: number, maxFeePerTx: bigint): (string | Node)[][] {
  const expiry = relative(validUntil);
  return [
    ['Until', `${localTimeWithZone(validUntil)}${expiry === 'now' ? ' (expired)' : ` (${expiry})`}`],
    ['Transactions', maxFeePerTx === 0n ? `at most ${maxCalls}, all paid by Kamui` : `at most ${maxCalls} paid by Kamui, and ${maxCalls} paid by your account`],
    ['Fees from your account', maxFeePerTx === 0n ? 'none: every transaction is paid by Kamui' : `at most ${formatTokenAmount(maxFeePerTx, 18)} STRK per transaction`],
  ];
}

/** Spending limits as a table, followed by a caution for each token Kamui could not identify. */
export function spendingLimits(limits: Limit[], tokenOf: (address: string) => TokenInfo): Node[] {
  const nodes: Node[] = [
    table(
      ['Token', 'Per call', 'Per period'],
      limits.map((limit) => {
        const info = tokenOf(limit.token);
        return [tokenCell(info), describeAmount(limit.maxPerCall, info), `${describeAmount(limit.maxPerWindow, info)} every ${durationWords(limit.windowSeconds)}`];
      }),
    ),
  ];
  for (const limit of limits) {
    const caution = tokenCaution(tokenOf(limit.token));
    if (caution) nodes.push(caution);
  }
  return nodes;
}
