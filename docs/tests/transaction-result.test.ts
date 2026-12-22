// The waiting example against starknet.js itself, with a node that answers from a script.
import { expect, test } from 'bun:test';
import { RpcProvider } from 'starknet';
import { accepted, preConfirmed } from '../snippets/browser/transaction-result';

const HASH = '0xabc';
type Status = { finality_status: string; execution_status?: string };

/** A node whose transaction moves one status further at each look, and stays at the last. */
function node(...statuses: Status[]) {
  let looks = 0;
  const current = () => statuses[Math.min(looks, statuses.length) - 1]!;
  const baseFetch = (async (_url: string, init: RequestInit) => {
    const { id, method } = JSON.parse(init.body as string);
    if (method === 'starknet_getTransactionStatus') looks++;
    const reverted = current().execution_status === 'REVERTED' ? { revert_reason: 'out of moves' } : {};
    const result =
      method === 'starknet_getTransactionStatus'
        ? current()
        : { type: 'INVOKE', transaction_hash: HASH, events: [], messages_sent: [], ...current(), ...reverted };
    return Response.json({ jsonrpc: '2.0', id, result });
  }) as unknown as typeof fetch;
  const provider = new RpcProvider({
    nodeUrl: 'https://node.test',
    baseFetch,
    specVersion: '0.10.3',
    transactionRetryIntervalFallback: 1,
  });
  return { provider, looks: () => looks };
}

const received = { finality_status: 'RECEIVED' };
const played = { finality_status: 'PRE_CONFIRMED', execution_status: 'SUCCEEDED' };
const reverted = { finality_status: 'PRE_CONFIRMED', execution_status: 'REVERTED' };
const final = { finality_status: 'ACCEPTED_ON_L2', execution_status: 'SUCCEEDED' };

test('preConfirmed settles at the first pre-confirmed look', async () => {
  const { provider, looks } = node(received, played, final);
  expect((await preConfirmed(provider, HASH)).isSuccess()).toBe(true);
  expect(looks()).toBe(2);
});

test('preConfirmed also settles when the transaction is already past that state', async () => {
  expect((await preConfirmed(node(final).provider, HASH)).isSuccess()).toBe(true);
});

test('accepted waits past the pre-confirmed state', async () => {
  const { provider, looks } = node(received, played, played, final);
  await accepted(provider, HASH);
  expect(looks()).toBe(4);
});

test('a revert throws with its reason, pre-confirmed or accepted', async () => {
  await expect(preConfirmed(node(reverted).provider, HASH)).rejects.toThrow('reverted: out of moves');
  const late = { ...reverted, finality_status: 'ACCEPTED_ON_L2' };
  await expect(accepted(node(late).provider, HASH)).rejects.toThrow('reverted: out of moves');
});

test('starknet.js alone returns a pre-confirmed revert without throwing', async () => {
  const receipt = await node(reverted).provider.waitForTransaction(HASH, { successStates: ['PRE_CONFIRMED'] });
  expect(receipt.isReverted()).toBe(true);
});
