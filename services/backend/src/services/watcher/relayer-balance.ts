// The relayer's STRK balance, logged once per watcher run for a log-based low-balance alert. The
// relayer pays for every deployment, relay and wallet change; a drained relayer refuses them all.
import type { RpcProvider } from 'starknet';
import { STRK_TOKEN } from '../../scripts/mainnet-registry-plan';
import { log } from '../../log';

const HEX = /^0x[0-9a-fA-F]{1,64}$/;

/**
 * Logs `relayer_balance {chain, account, balance_fri}` (info), the balance in fri as a decimal
 * string, read the way the rotator reads its own (`rotator_balance`). Without an address it does
 * nothing. An address that is not a felt, a failed read or a malformed answer logs
 * `relayer_balance_unavailable {chain, account, error}` (warn), with a fixed code as the error, and
 * never fails the run: the watcher's exit code stays about the registry.
 */
export async function logRelayerBalance(
  provider: Pick<RpcProvider, 'callContract'>,
  chain: string,
  account: string | undefined,
): Promise<void> {
  if (!account) return;
  const unavailable = (error: 'ADDRESS_INVALID' | 'READ_FAILED' | 'ANSWER_INVALID') =>
    log('warn', 'relayer_balance_unavailable', { chain, account, error });
  if (!HEX.test(account)) return unavailable('ADDRESS_INVALID');
  let result: unknown;
  try {
    result = await provider.callContract(
      { contractAddress: STRK_TOKEN, entrypoint: 'balance_of', calldata: [account] },
      'latest',
    );
  } catch {
    return unavailable('READ_FAILED');
  }
  if (!Array.isArray(result) || result.length !== 2 || !result.every((v) => typeof v === 'string' && HEX.test(v)))
    return unavailable('ANSWER_INVALID');
  const [low, high] = result.map(BigInt) as [bigint, bigint];
  if (low >> 128n !== 0n || high >> 128n !== 0n) return unavailable('ANSWER_INVALID');
  log('info', 'relayer_balance', { chain, account, balance_fri: ((high << 128n) | low).toString() });
}
