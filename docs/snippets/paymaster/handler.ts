// A sponsor route that pays through your own SNIP-29 paymaster. It answers the same requests as the
// route that forwards to Kamui: POST { account, calldata }, { transaction_hash } or { error }.
import {
  OutsideExecutionError,
  approvedSession,
  paymasterInvoke,
  type PaymasterInvoke,
} from '@starknetfoundation/kamui-sdk';
import { RpcError, hash, type PaymasterRpc, type ProviderInterface } from 'starknet';

export type PaymasterRouteOptions = {
  chainId: string;
  /** Reads the account's class. */
  provider: Pick<ProviderInterface, 'getClassHashAt'>;
  paymaster: Pick<PaymasterRpc, 'executeTransaction'>;
  /** The Kamui account classes you pay for. */
  accountClasses: string[];
  /** The only calls you pay for. */
  paidCalls: { to: string; entrypoint: string }[];
  /**
   * Also pay when a player approves or renews a session that covers `paidCalls` and nothing else
   * (`send: 'app'` in the wallet's session request). Default: false.
   */
  paysApprovals?: boolean;
  /**
   * Who may spend your money: your login, a rate limit per user, a record of the nonces in flight
   * (`limits.ts` has all three). Answer 'in-flight' for a nonce on record, so the wallet does not
   * sign it again, and 'rate-limited' for a user who has to wait. `what` is 'approval' for a
   * session approval, which costs more and can come from an account your login has not linked yet.
   */
  isAllowed(
    request: Request,
    invoke: PaymasterInvoke,
    what: 'calls' | 'approval',
  ): Promise<boolean | 'in-flight' | 'rate-limited'>;
};

const refuse = (status: number, error: string) => Response.json({ error }, { status });
const sameFelt = (a: string, b: string) => BigInt(a) === BigInt(b);

/** The signed call out of the request's body, or the refusal. */
async function readInvoke(request: Request, chainId: string): Promise<PaymasterInvoke | Response> {
  const body = (await request.json().catch(() => null)) as { account?: unknown; calldata?: unknown } | null;
  if (typeof body?.account !== 'string' || !Array.isArray(body.calldata)) return refuse(400, 'BAD_REQUEST');
  const call = { contractAddress: body.account, entrypoint: 'execute_from_outside_v2', calldata: body.calldata };
  try {
    return paymasterInvoke(call, chainId);
  } catch (error) {
    if (error instanceof OutsideExecutionError) return refuse(400, error.code);
    throw error;
  }
}

/**
 * Null for an account of a Kamui class. Only such an account is known to run the signed calls and
 * nothing else: another contract could do what it likes in `execute_from_outside_v2`, at your expense.
 */
async function refuseAccount(account: string, { provider, accountClasses }: PaymasterRouteOptions) {
  try {
    const classHash = await provider.getClassHashAt(account);
    return accountClasses.some((known) => sameFelt(known, classHash)) ? null : refuse(400, 'WRONG_CLASS');
  } catch (error) {
    const missing = error instanceof RpcError && error.isType('CONTRACT_NOT_FOUND');
    return missing ? refuse(400, 'ACCOUNT_NOT_DEPLOYED') : refuse(502, 'RPC_ERROR');
  }
}

async function pay(paymaster: PaymasterRouteOptions['paymaster'], { transaction }: PaymasterInvoke) {
  try {
    const sent = await paymaster.executeTransaction(transaction, { version: '0x1', feeMode: { mode: 'sponsored' } });
    if (sent?.transaction_hash) return Response.json({ transaction_hash: sent.transaction_hash });
  } catch (error) {
    // The error's text repeats the request: log its code only, and send the browser neither.
    console.error('paymaster refused or did not answer', error instanceof RpcError ? error.code : '');
  }
  // It may have been sent all the same. Never retry here: the app looks at the chain first.
  return refuse(502, 'PAYMASTER_SUBMISSION_UNCERTAIN');
}

export function paymasterRoute(options: PaymasterRouteOptions): (request: Request) => Promise<Response> {
  // The signed call holds selectors, not entry point names.
  const paid = options.paidCalls.map(({ to, entrypoint }) => ({ to, selector: hash.getSelectorFromName(entrypoint) }));
  const isPaid = (call: { contractAddress: string; selector: string }) =>
    paid.some(({ to, selector }) => sameFelt(to, call.contractAddress) && sameFelt(selector, call.selector));

  return async (request) => {
    const invoke = await readInvoke(request, options.chainId);
    if (invoke instanceof Response) return invoke;
    const session = options.paysApprovals ? approvedSession(invoke) : null;
    // Every call in the transaction, or that the session may make, and at least one: you pay for
    // the whole of it.
    const calls = session?.scope ?? invoke.calls;
    if (calls.length === 0 || !calls.every(isPaid)) return refuse(403, 'CALL_NOT_SPONSORED');
    const refused = await refuseAccount(invoke.account, options);
    if (refused) return refused;
    // Last, so a nonce it records is one that is about to be sent.
    const allowed = await options.isAllowed(request, invoke, session ? 'approval' : 'calls');
    if (allowed === 'in-flight') return refuse(409, 'SPONSOR_NONCE_IN_FLIGHT');
    if (allowed === 'rate-limited') return refuse(429, 'RATE_LIMITED');
    if (!allowed) return refuse(403, 'FORBIDDEN');
    return pay(options.paymaster, invoke);
  };
}
