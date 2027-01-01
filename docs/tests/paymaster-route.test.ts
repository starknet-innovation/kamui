// The paymaster route example, with a fake paymaster behind starknet.js's own PaymasterRpc.
import { expect, spyOn, test } from 'bun:test';
import {
  createSessionCalls,
  newKeyPair,
  outsideExecutionHash,
  ownerOutsideExecution,
  sessionOutsideExecution,
  sponsor,
} from '@starknetfoundation/kamui-sdk';
import { PaymasterRpc, RpcError, typedData, type Call } from 'starknet';
import { paymasterRoute, type PaymasterRouteOptions } from '../snippets/paymaster/handler';

const ACCOUNT = '0x123';
const GAME = '0x456';
const CLASS = '0x789';
const CHAIN = '0x534e5f5345504f4c4941';
const KEY = 'test-only-key';
const key = newKeyPair();
const ping = { contractAddress: GAME, entrypoint: 'ping', calldata: [] };
const executeBefore = Math.floor(Date.now() / 1000) + 600;

const signed = (calls: Call[], caller?: string) =>
  sessionOutsideExecution({
    chainId: CHAIN,
    account: ACCOUNT,
    calls,
    session: { ...key, validUntil: executeBefore },
    nonce: '0x41',
    window: { executeBefore, caller },
  });

function route(over: Partial<PaymasterRouteOptions> = {}, answer: object = { result: { transaction_hash: '0xabc' } }) {
  const sent: { headers: Record<string, string>; body: any }[] = [];
  const baseFetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    sent.push({ headers: init.headers as Record<string, string>, body });
    return Response.json({ jsonrpc: '2.0', id: body.id, ...answer });
  }) as unknown as typeof fetch;
  const handler = paymasterRoute({
    chainId: CHAIN,
    provider: { getClassHashAt: async () => CLASS },
    paymaster: new PaymasterRpc({
      nodeUrl: 'https://paymaster.test',
      headers: { 'x-paymaster-api-key': KEY },
      baseFetch,
    }),
    accountClasses: ['0x1', '0x0789'],
    paidCalls: [{ to: GAME, entrypoint: 'ping' }],
    isAllowed: async () => true,
    ...over,
  });
  // As the browser posts: through the SDK's `sponsor`, which KamuiWallet uses for a URL.
  const pay = (call: Call) =>
    sponsor('/api/paymaster', call, async (url, init) => handler(new Request(`https://game.test${url}`, init)));
  return { handler, pay, sent };
}

const codeOf = (work: Promise<unknown>) =>
  work.then(
    () => 'paid',
    (error) => error.code,
  );

test('pays for a session call: the signed typed data, in sponsored mode, with the key added here', async () => {
  const { pay, sent } = route();
  expect(await pay(signed([ping, ping]))).toBe('0xabc');
  expect(sent).toHaveLength(1);
  const { headers, body } = sent[0]!;
  expect(headers['x-paymaster-api-key']).toBe(KEY);
  expect(body.method).toBe('paymaster_executeTransaction');
  expect(body.params.parameters).toEqual({ version: '0x1', fee_mode: { mode: 'sponsored' } });
  const { user_address, typed_data, signature } = body.params.transaction.invoke;
  expect(user_address).toBe(ACCOUNT);
  expect(signature).toHaveLength(4);
  expect(typedData.getMessageHash(typed_data, ACCOUNT)).toBe(
    outsideExecutionHash(CHAIN, ACCOUNT, [ping, ping], '0x41', { executeBefore }),
  );
});

test('pays for a call an owner approved in the keychain', async () => {
  const args = { chainId: CHAIN, account: ACCOUNT, calls: [ping], window: { executeBefore } };
  expect(await route().pay(ownerOutsideExecution({ ...args, ownerPrivateKey: key.privateKey }))).toBe('0xabc');
});

test('pays for the approval of a session for its own calls, where the app asked for it', async () => {
  const approval = (...entrypoints: string[]) =>
    ownerOutsideExecution({
      chainId: CHAIN,
      account: ACCOUNT,
      calls: createSessionCalls(
        ACCOUNT,
        {
          sessionPublicKey: key.publicKey,
          validUntil: executeBefore,
          maxCalls: 5,
          maxFeePerTx: 0n,
          scope: { kind: 'contracts', calls: entrypoints.map((entrypoint) => ({ to: GAME, entrypoint })) },
        },
        [],
      ),
      window: { executeBefore },
      ownerPrivateKey: key.privateKey,
    });
  const seen: string[] = [];
  const isAllowed: PaymasterRouteOptions['isAllowed'] = async (_request, _invoke, what) => seen.push(what) > 0;
  expect(await route({ paysApprovals: true, isAllowed }).pay(approval('ping'))).toBe('0xabc');
  await route({ paysApprovals: true, isAllowed }).pay(signed([ping]));
  expect(seen).toEqual(['approval', 'calls']);
  // A session that may do more than the app pays for, and any approval where it was not turned on.
  expect(await codeOf(route({ paysApprovals: true }).pay(approval('ping', 'stop')))).toBe('CALL_NOT_SPONSORED');
  expect(await codeOf(route().pay(approval('ping')))).toBe('CALL_NOT_SPONSORED');
});

test('refuses what the app does not mean to pay for, before the paymaster hears of it', async () => {
  const notFound = new RpcError({ code: 20, message: 'Contract not found' }, 'starknet_getClassHashAt', {});
  const failing = (error: Error) => ({ getClassHashAt: () => Promise.reject(error) });
  const cases: [string, Call, Partial<PaymasterRouteOptions>?][] = [
    ['CALL_NOT_SPONSORED', signed([ping, { ...ping, entrypoint: 'transfer' }])],
    ['CALL_NOT_SPONSORED', signed([{ ...ping, contractAddress: '0x457' }])],
    ['CALL_NOT_SPONSORED', signed([])],
    ['PAYMASTER_CALLER_MUST_BE_ANY', signed([ping], '0x999')],
    ['BAD_CALLDATA', { ...signed([ping]), calldata: (signed([ping]).calldata as string[]).slice(0, -1) }],
    ['FORBIDDEN', signed([ping]), { isAllowed: async () => false }],
    ['SPONSOR_NONCE_IN_FLIGHT', signed([ping]), { isAllowed: async () => 'in-flight' }],
    ['RATE_LIMITED', signed([ping]), { isAllowed: async () => 'rate-limited' }],
    ['WRONG_CLASS', signed([ping]), { accountClasses: ['0x1'] }],
    ['ACCOUNT_NOT_DEPLOYED', signed([ping]), { provider: failing(notFound) }],
    ['RPC_ERROR', signed([ping]), { provider: failing(new Error('node down')) }],
  ];
  for (const [code, call, over] of cases) {
    const { pay, sent } = route(over);
    expect(await codeOf(pay(call))).toBe(code);
    expect(sent).toHaveLength(0);
  }
  const { handler } = route();
  for (const body of ['not json', 'null', '{}', '{"account":"0x1","calldata":"0x1"}']) {
    const answer = await handler(new Request('https://game.test/api/paymaster', { method: 'POST', body }));
    expect([answer.status, await answer.json()]).toEqual([400, { error: 'BAD_REQUEST' }]);
  }
});

test('isAllowed sees the decoded call, and only one the route would otherwise pay for', async () => {
  const seen: string[] = [];
  const isAllowed: PaymasterRouteOptions['isAllowed'] = async (_request, { account, nonce }) => {
    seen.push(`${account}:${nonce}`);
    return true;
  };
  expect(await codeOf(route({ isAllowed, accountClasses: ['0x1'] }).pay(signed([ping])))).toBe('WRONG_CLASS');
  expect(seen).toEqual([]);
  await route({ isAllowed }).pay(signed([ping]));
  expect(seen).toEqual([`${ACCOUNT}:0x41`]);
});

test('a paymaster error is uncertain, sent once, and its text goes nowhere', async () => {
  const log = spyOn(console, 'error').mockImplementation(() => {});
  try {
    for (const answer of [{ error: { code: 163, message: 'secret text' } }, { result: {} }]) {
      const { pay, sent } = route({}, answer);
      const error = await pay(signed([ping])).then(
        () => null,
        (e) => e,
      );
      expect(error.code).toBe('PAYMASTER_SUBMISSION_UNCERTAIN');
      expect(sent).toHaveLength(1);
    }
    expect(log.mock.calls).toEqual([['paymaster refused or did not answer', 163]]);
  } finally {
    log.mockRestore();
  }
});
