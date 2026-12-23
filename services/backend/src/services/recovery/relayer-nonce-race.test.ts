// A block that seals between the read of the relayer's nonce and the fee estimate, on every
// route that estimates a relayer transaction. The relayer is a real starknet.js Account and only
// the node is a double, so what reaches `starknet_estimateFee` is what starknet.js sends.
import { afterAll, describe, expect, test } from 'bun:test';
import { Account, RpcError, RpcProvider } from 'starknet';
import { outsideExecutionCall } from '../../../../../sdk/src/outside';
import { revokeAllSessionsCall } from '../../../../../sdk/src/sessions';
import { OWNER_KINDS } from '../../../../../sdk/src/signers';
import type { HttpError } from '../../http';
import { setLogSink } from '../../log';
import { metrics, resetMetrics } from '../../metrics';
import { shortStringFelt } from '../../short-string';
import { sponsorGuardianRecovery } from './guardian-recovery';
import { sponsorOutsideExecution } from './sponsor';
import {
  isRelayerNonceError,
  journaledTransaction,
  RELAYER_ESTIMATE_ATTEMPTS,
  relayerSendsAt,
  signedTransactionHash,
} from './transaction';
import { sponsorWalletManagement } from './wallet-sponsor';

const previous = setLogSink(() => {});
afterAll(() => {
  setLogSink(previous);
});

const RELAYER = '0xabc123',
  ACCOUNT = '0x123',
  CLASS = '0x456',
  CHAIN_ID = '0x534e5f5345504f4c4941';
const now = 1_800_000_000;
const pad = (value: bigint | string) => '0x' + BigInt(value).toString(16).padStart(64, '0');
const DEVNET = () => 'Account transaction nonce is invalid.';
const BLOCKIFIER = (chain: bigint, got: bigint) =>
  `Invalid transaction nonce of contract at address ${pad(RELAYER)}. Account nonce: ${pad(chain)}; got: ${pad(got)}.`;

/** A node whose latest block holds the relayer at `nonce`. `seals` blocks with a relayer transaction land right before an estimate. */
function node(over: { seals?: number; wording?: (chain: bigint, got: bigint) => string; refusal?: unknown } = {}) {
  const state = {
    nonce: 7n,
    seals: over.seals ?? 0,
    estimated: [] as bigint[],
    sent: [] as bigint[],
    debits: 0,
    journaled: 0,
  };
  const price = {
    l1_gas_consumed: '0x1',
    l1_gas_price: '0x1',
    l2_gas_consumed: '0x1',
    l2_gas_price: '0x1',
    l1_data_gas_consumed: '0x1',
    l1_data_gas_price: '0x1',
    overall_fee: '0x3',
    unit: 'FRI',
  };
  const calls: Record<string, string> = {
    is_valid_outside_execution_nonce: '0x1',
    is_valid_signature: shortStringFelt('VALID'),
    get_recovery_nonce: '0x5',
  };
  const execution = (execution_error: unknown) => ({
    error: { code: 41, message: 'Transaction execution error', data: { transaction_index: 0, execution_error } },
  });
  const answer = (method: string, params: any): { result: unknown } | { error: unknown } => {
    if (method === 'starknet_chainId') return { result: CHAIN_ID };
    if (method === 'starknet_getClassHashAt') return { result: CLASS };
    if (method === 'starknet_getNonce') return { result: '0x' + state.nonce.toString(16) };
    if (method === 'starknet_estimateFee') {
      const got = BigInt(params.request[0].nonce);
      state.estimated.push(got);
      if (state.seals > 0) {
        state.seals -= 1;
        state.nonce += 1n;
      }
      if (got !== state.nonce) return execution((over.wording ?? DEVNET)(state.nonce, got));
      return over.refusal === undefined ? { result: [price] } : execution(over.refusal);
    }
    if (method === 'starknet_addInvokeTransaction') {
      state.sent.push(BigInt(params.invoke_transaction.nonce));
      return { result: { transaction_hash: '0xabc' } };
    }
    throw new Error(`unexpected ${method}`);
  };
  const provider = new RpcProvider({
    nodeUrl: 'http://node.test',
    baseFetch: (async (_url: unknown, init: RequestInit) => {
      const { id, method, params } = JSON.parse(init.body as string);
      return Response.json({ jsonrpc: '2.0', id, ...answer(method, params) });
    }) as unknown as typeof fetch,
  });
  // Contract reads are answered by entry point, which the RPC request only carries as a selector.
  provider.callContract = (async (call: { entrypoint: string }) => [
    calls[call.entrypoint]!,
  ]) as unknown as typeof provider.callContract;
  // Every send answers with the hash of what was signed, as a node does.
  const broadcast = provider.invokeSignedTx.bind(provider);
  provider.invokeSignedTx = (async (tx: Parameters<typeof broadcast>[0]) => {
    await broadcast(tx);
    return { transaction_hash: signedTransactionHash(tx as never, CHAIN_ID) };
  }) as typeof provider.invokeSignedTx;
  const relayer = new Account({ provider, address: RELAYER, signer: '0x1234', cairoVersion: '1' });
  const debit = async () => {
    state.debits += 1;
  };
  const funding = {
    durable: true,
    authorizeApp() {},
    debit,
    lastGuardianRelayAttempt: async () => null,
    debitGuardianRelayAttempt: debit,
  } as any;
  return { state, ctx: { provider, relayer, funding, classHash: CLASS, chainId: CHAIN_ID, now: () => now } };
}
type Node = ReturnType<typeof node>;

let nonces = 0;
const outside = (calls: Parameters<typeof outsideExecutionCall>[1], signature: string[]) => ({
  account: ACCOUNT,
  calldata: outsideExecutionCall(
    ACCOUNT,
    calls,
    `0x${(++nonces).toString(16)}`,
    { executeBefore: now + 600 },
    signature,
  ).calldata as string[],
});
const journaled =
  (kind: 'prepare' | 'recover') =>
  ({ ctx, state }: Node) =>
    journaledTransaction(
      ctx,
      { contractAddress: ACCOUNT, entrypoint: 'recover', calldata: [] },
      {},
      {
        beforeSend: () => {
          state.journaled += 1;
        },
      },
      kind,
      { address: ACCOUNT, identity: '0x1' },
    );
const ROUTES: [string, (n: Node) => Promise<unknown>, string][] = [
  [
    '/sponsor',
    ({ ctx }) =>
      sponsorOutsideExecution(
        outside([{ contractAddress: '0x789', entrypoint: 'ping', calldata: [] }], ['0x1', '0x2', '0x3', '0x4']),
        null,
        ctx,
      ),
    '400 REVERTED: Kamui: invalid session',
  ],
  [
    '/wallet/sponsor',
    ({ ctx }) => sponsorWalletManagement(outside([revokeAllSessionsCall(ACCOUNT)], ['0x2', '0x3']), ctx),
    '400 REVERTED: Kamui: invalid session',
  ],
  [
    '/recovery/guardian',
    ({ ctx }) =>
      sponsorGuardianRecovery(
        { account: ACCOUNT, action: 'finalize', newKind: OWNER_KINDS.STARK, newPubkey: ['0xabc'] },
        ctx,
      ),
    '400 GUARDIAN_REFUSED',
  ],
  ['deployment', journaled('prepare'), 'RPC 41'],
  ['recovery', journaled('recover'), 'RPC 41'],
];
const outcome = (work: Promise<unknown>) =>
  work.then(
    () => 'ok',
    (e: HttpError | RpcError) => (e instanceof RpcError ? `RPC ${e.code}` : `${(e as HttpError).status} ${e.message}`),
  );

describe.each(ROUTES)('a block sealed between the nonce read and the estimate: %s', (_name, run, refused) => {
  test.each([
    ['devnet', DEVNET],
    ['blockifier', BLOCKIFIER],
  ] as const)('is estimated again with the new nonce and sent once (%s wording)', async (_node, wording) => {
    const n = node({ seals: 1, wording });
    expect(await outcome(run(n))).toBe('ok');
    expect(n.state).toMatchObject({ estimated: [7n, 8n], sent: [8n], debits: 1 });
  });

  test('is RELAYER_BUSY when it keeps happening: nothing is paid, journaled or sent, and no nonce is held', async () => {
    const n = node({ seals: RELAYER_ESTIMATE_ATTEMPTS });
    expect(await outcome(run(n))).toBe('503 RELAYER_BUSY');
    expect(n.state).toMatchObject({ estimated: [7n, 8n, 9n], sent: [], debits: 0, journaled: 0 });
    // The next request takes the chain's nonce: no gap before it.
    expect(await outcome(run(n))).toBe('ok');
    expect(n.state.sent).toEqual([10n]);
  });

  test('the broadcast is remembered by its hash and nonce', async () => {
    const n = node();
    const hashes: string[] = [];
    const broadcast = n.ctx.provider.invokeSignedTx;
    n.ctx.provider.invokeSignedTx = (async (tx: Parameters<typeof broadcast>[0]) => {
      // Already remembered when it goes out: the answer may never come.
      hashes.push(...(relayerSendsAt(n.ctx.relayer, 7n) as string[]));
      return broadcast(tx);
    }) as typeof broadcast;
    expect(await outcome(run(n))).toBe('ok');
    expect(hashes).toHaveLength(1);
    expect(hashes[0]).toStartWith('0x');
    expect(relayerSendsAt(n.ctx.relayer, 7n)).toStrictEqual(hashes);
  });

  test('a refusal by the account is answered as one, after a single estimate', async () => {
    const n = node({
      refusal: { contract_address: RELAYER, class_hash: '0x1', selector: '0x1', error: "('Kamui: invalid session')" },
    });
    expect(await outcome(run(n))).toBe(refused);
    expect(n.state).toMatchObject({ estimated: [7n], sent: [], debits: 0 });
  });
});

test("an earlier send still in the pool: the estimate keeps the latest block's nonce, the send takes the next free one", async () => {
  const n = node();
  const send = ROUTES[0]![1];
  await send(n);
  await send(n);
  expect(n.state).toMatchObject({ estimated: [7n, 7n], sent: [7n, 8n] });
  // An estimate that runs out of attempts leaves the reservations of the sends in the pool alone.
  n.state.seals = RELAYER_ESTIMATE_ATTEMPTS;
  n.state.nonce = 5n;
  expect(await outcome(send(n))).toBe('503 RELAYER_BUSY');
  await send(n);
  expect(n.state.sent).toEqual([7n, 8n, 9n]);
});

test('/sponsor counts an exhausted estimate as relayer_busy, not reverted', async () => {
  resetMetrics();
  await outcome(ROUTES[0]![1](node({ seals: RELAYER_ESTIMATE_ATTEMPTS })));
  expect(metrics.sponsor.get({ budget: 'sponsor', decision: 'relayer_busy' })).toBe(1);
  expect(metrics.sponsor.get({ budget: 'sponsor', decision: 'reverted' })).toBe(0);
});

test("a contract that panics with the node's own words is still a refusal, estimated once", async () => {
  const frame = (error: string) => ({
    contract_address: RELAYER,
    class_hash: '0x1',
    selector: '0x1',
    error: { contract_address: '0x789', class_hash: '0x2', selector: '0x3', error },
  });
  const forged = [DEVNET(), BLOCKIFIER(8n, 7n)];
  const refusals = [
    ...forged.map(frame),
    // Older nodes flatten the trace into one string: the words are in it, but are not all of it.
    ...forged.map(
      (text) =>
        `Transaction execution has failed:\n0: Error in the called contract (contract address: ${RELAYER}):\n${text}\n`,
    ),
    ...forged.map((text) => `${text}\n`),
    // Another account's nonce, or a nonce the estimate did not carry.
    BLOCKIFIER(8n, 7n).replace(pad(RELAYER), pad(ACCOUNT)),
    BLOCKIFIER(8n, 6n),
    'Kamui: invalid outside nonce',
  ];
  for (const refusal of refusals) {
    const n = node({ refusal });
    expect(await outcome(ROUTES[0]![1](n))).toStartWith('400 REVERTED: ');
    expect(n.state).toMatchObject({ estimated: [7n], sent: [], debits: 0 });
  }
});

test('a relayer nonce error is known by its code, or by the whole execution_error of code 41', () => {
  const error = (code: number, data?: unknown) =>
    new RpcError({ code, message: 'Account transaction nonce is invalid.', data } as any, 'starknet_estimateFee', {});
  const is = (e: unknown) => isRelayerNonceError(e, { address: RELAYER }, 7n);
  expect(
    [error(52), error(41, { execution_error: DEVNET() }), error(41, { execution_error: BLOCKIFIER(8n, 7n) })].map(is),
  ).toEqual([true, true, true]);
  expect(
    [
      error(41),
      error(41, DEVNET()),
      error(40, { revert_error: DEVNET() }),
      error(55, DEVNET()),
      new Error(DEVNET()),
    ].map(is),
  ).toEqual([false, false, false, false, false]);
});
