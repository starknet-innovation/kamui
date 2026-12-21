import { expect, test } from 'bun:test';
import { setLogSink } from '../../log';
import { logRelayerBalance } from './relayer-balance';

const STRK_TOKEN = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const RELAYER = '0x7867e99dd8d7675ea74bb90ae13e41b5a95ee7dd9ad698a8430bc1834dfdfa4';
const STRK = 10n ** 18n;

async function logged(work: () => Promise<unknown>): Promise<any[]> {
  const lines: any[] = [];
  const previous = setLogSink((line) => lines.push(JSON.parse(line)));
  try {
    await work();
  } finally {
    setLogSink(previous);
  }
  return lines;
}
const reader = (answer: () => unknown, calls: unknown[] = []) =>
  ({
    callContract: async (call: any) => {
      calls.push(call);
      expect(BigInt(call.contractAddress)).toBe(BigInt(STRK_TOKEN));
      expect(call.entrypoint).toBe('balance_of');
      expect(call.calldata).toEqual([RELAYER]);
      return answer();
    },
  }) as never;

test('logs relayer_balance with chain, account and the balance in fri (u256 low and high)', async () => {
  const lines = await logged(() =>
    logRelayerBalance(
      reader(() => ['0x1bc16d674ec80000', '0x1']),
      'SN_MAIN',
      RELAYER,
    ),
  );
  expect(lines).toEqual([
    expect.objectContaining({
      level: 'info',
      event: 'relayer_balance',
      chain: 'SN_MAIN',
      account: RELAYER,
      balance_fri: ((1n << 128n) + 2n * STRK).toString(),
    }),
  ]);
});

test('without an address it reads and logs nothing', async () => {
  const calls: unknown[] = [];
  expect(
    await logged(() =>
      logRelayerBalance(
        reader(() => ['0x0', '0x0'], calls),
        'SN_MAIN',
        undefined,
      ),
    ),
  ).toEqual([]);
  expect(
    await logged(() =>
      logRelayerBalance(
        reader(() => ['0x0', '0x0'], calls),
        'SN_MAIN',
        '',
      ),
    ),
  ).toEqual([]);
  expect(calls).toEqual([]);
});

test('a bad address, a failed read or a malformed answer logs relayer_balance_unavailable with a fixed code and does not throw', async () => {
  const cases: [string, () => unknown, string][] = [
    ['not-an-address', () => ['0x0', '0x0'], 'ADDRESS_INVALID'],
    [
      RELAYER,
      () => {
        throw new Error('rpc https://secret.example down');
      },
      'READ_FAILED',
    ],
    [RELAYER, () => ['0x1'], 'ANSWER_INVALID'],
    [RELAYER, () => ['0x1', 'nope'], 'ANSWER_INVALID'],
    [RELAYER, () => ['0x' + (1n << 128n).toString(16), '0x0'], 'ANSWER_INVALID'],
  ];
  for (const [account, answer, error] of cases) {
    const lines = await logged(() =>
      logRelayerBalance({ callContract: async () => answer() } as never, 'SN_SEPOLIA', account),
    );
    expect(lines).toEqual([
      { ...lines[0], level: 'warn', event: 'relayer_balance_unavailable', chain: 'SN_SEPOLIA', account, error },
    ]);
  }
});
