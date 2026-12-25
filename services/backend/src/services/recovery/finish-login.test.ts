import { expect, test } from 'bun:test';
import { RpcError, hash } from 'starknet';
import { finishLoginCall } from '../../../../../sdk/src/login-delay';
import type { FundingDebit, GuardianRelayAttempt } from '../sponsor/funding';
import { parseFinishLogin, sponsorFinishLogin } from './finish-login';
import fixture from './fixtures/invoke-v3.json';
import type { GuardianRecoveryContext } from './guardian-recovery';
import { signedTransactionHash } from './transaction';

const account = '0x123',
  newPubkey = '0xabc',
  signature: [string, string] = ['0x1', '0x2'];
const body = { account, newPubkey, signature };
const NOW = 1_800_000_000;
const one = { max_amount: 1n, max_price_per_unit: 1n };

type State = {
  newPubkey: string;
  early?: true;
  isLogin?: string;
  live?: string;
  missingView?: true;
  classHash?: string;
};

/** An account on which the login of `state.newPubkey` waits, and a relayer that counts what it does. */
function context(state: State) {
  const debits: FundingDebit[] = [];
  const attempts = new Map<string, GuardianRelayAttempt[]>();
  const sent: string[] = [];
  let signatures = 0;
  const chain = { readyAt: BigInt(state.early ? NOW + 1 : NOW) };
  const views: Record<string, () => string[]> = {
    get_login_delay: () => ['0x15180', '0x0', '0x0', state.isLogin ?? '0x1'],
    get_pending_override_recovery: () => [
      '0x' + chain.readyAt.toString(16),
      hash.computePoseidonHashOnElements([state.newPubkey, '0xa']),
      state.live ?? '0x1',
    ],
    get_owners_anchor: () => ['0xa'],
  };
  const ctx = {
    classHash: '0x456',
    chainId: fixture.chainId,
    now: () => NOW,
    provider: {
      getChainId: async () => fixture.chainId,
      getClassHashAt: async () => state.classHash ?? '0x456',
      async callContract({ entrypoint }: { entrypoint: string }) {
        if (state.missingView)
          throw new RpcError({ code: 21, message: 'Entry point not found' } as any, 'starknet_call', {});
        return views[entrypoint]!();
      },
      async getTransactionReceipt() {
        throw new RpcError(
          { code: 29, message: 'Transaction hash not found' } as any,
          'starknet_getTransactionReceipt',
          {},
        );
      },
      getBlock: async () => ({ timestamp: NOW }),
      async invokeSignedTx(tx: any) {
        const transaction_hash = signedTransactionHash(tx, fixture.chainId);
        sent.push(transaction_hash);
        return { transaction_hash };
      },
    },
    relayer: {
      estimateInvokeFee: async () => ({
        overall_fee: 3n,
        resourceBounds: { l1_gas: one, l2_gas: one, l1_data_gas: one },
      }),
      getSignedTransaction: async () => ({
        ...fixture.transaction,
        nonce: '0x' + (0x1000 + signatures++).toString(16),
      }),
    },
    funding: {
      lastGuardianRelayAttempt: async (base: string) => attempts.get(base)?.at(-1) ?? null,
      async debitGuardianRelayAttempt(debit: FundingDebit, attempt: GuardianRelayAttempt) {
        debits.push(debit);
        attempts.set(attempt.base, [...(attempts.get(attempt.base) ?? []), attempt]);
      },
    },
  } as unknown as GuardianRecoveryContext;
  return { ctx, sent, debits, chain, signed: () => signatures };
}

test('the call is the SDK builder call', () => {
  expect(parseFinishLogin(body).call).toEqual(finishLoginCall(account, newPubkey, signature));
});

test('a login whose time is up is sent once, funded as recovery', async () => {
  const { ctx, sent, debits } = context({ newPubkey });
  const { transaction_hash } = await sponsorFinishLogin(body, ctx);
  expect(sent).toEqual([transaction_hash]);
  expect(debits).toHaveLength(1);
  expect(debits[0]!.kind).toBe('recovery');
  await expect(sponsorFinishLogin(body, ctx)).rejects.toThrow('LOGIN_RELAY_PENDING');
  expect(debits).toHaveLength(1);
});

test('a later login of the same key is another step', async () => {
  const { ctx, sent, chain } = context({ newPubkey });
  await sponsorFinishLogin(body, ctx);
  chain.readyAt -= 1n;
  await sponsorFinishLogin(body, ctx);
  expect(sent).toHaveLength(2);
});

test('nothing is signed or paid for what the account would refuse', async () => {
  const cases: [Parameters<typeof context>[0], string][] = [
    [{ newPubkey, early: true }, 'LOGIN_NOT_READY'],
    // A recovery through another app is in the same record.
    [{ newPubkey, isLogin: '0x0' }, 'LOGIN_NOT_WAITING'],
    [{ newPubkey, live: '0x0' }, 'LOGIN_NOT_WAITING'],
    [{ newPubkey: '0xdef' }, 'LOGIN_NOT_WAITING'],
    [{ newPubkey, missingView: true }, 'LOGIN_NOT_WAITING'],
    [{ newPubkey, classHash: '0x999' }, 'WRONG_CLASS'],
  ];
  for (const [state, code] of cases) {
    const { ctx, sent, debits, signed } = context(state);
    await expect(sponsorFinishLogin(body, ctx)).rejects.toThrow(code);
    expect([sent.length, debits.length, signed()]).toEqual([0, 0, 0]);
  }
});

test('malformed requests stop before any read', async () => {
  const { ctx } = context({ newPubkey });
  ctx.provider.callContract = async () => {
    throw new Error('read');
  };
  for (const bad of [
    { ...body, account: '0x0' },
    { ...body, account: 'x' },
    { ...body, newPubkey: '0x0' },
    { ...body, signature: ['0x1'] as unknown as [string, string] },
    { ...body, signature: ['0x1', '0x0'] as [string, string] },
  ])
    await expect(sponsorFinishLogin(bad, ctx)).rejects.toThrow(/BAD_ACCOUNT|LOGIN_BAD_REQUEST/);
});

test('a refusal by the account names no guardian', async () => {
  const { ctx, debits } = context({ newPubkey });
  ctx.relayer.estimateInvokeFee = async () => {
    throw new RpcError(
      { code: 41, message: 'Transaction execution error', data: { transaction_index: 0, execution_error: 'x' } } as any,
      'starknet_estimateFee',
      {},
    );
  };
  await expect(sponsorFinishLogin(body, ctx)).rejects.toThrow('LOGIN_REFUSED');
  expect(debits).toHaveLength(0);
});

test('without a durable ledger nothing is paid', async () => {
  const { ctx } = context({ newPubkey });
  ctx.funding = undefined as any;
  await expect(sponsorFinishLogin(body, ctx)).rejects.toThrow('DURABLE_FUNDING_REQUIRED');
});
