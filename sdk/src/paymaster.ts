// Reads a signed `execute_from_outside_v2` call back into what was signed, for a SNIP-29 paymaster
// (`paymaster_executeTransaction`). The backend's `/sponsor` uses the same decoder
// (services/backend/src/services/sponsor/paymaster.ts), so there is one reading of the layout
// `outsideExecutionCall` (./outside) writes.
import { OutsideExecutionVersion, hash, outsideExecution, type Call, type ExecutableInvokeTransaction } from 'starknet';
import { ANY_CALLER } from './constants.js';
import { OWNER_ENVELOPE_MAX_LEN, OWNER_ENVELOPE_MIN_LEN, isOwnerEnvelope } from './signers/envelope.js';
import { sameFelt } from './utils.js';

const PRIME = (1n << 251n) + 17n * (1n << 192n) + 1n;
const FELT = /^0x[0-9a-fA-F]{1,64}$/;
/** The most felts of calldata one outside execution may have; the backend's `/sponsor` has the same limit. */
const MAX_CALLDATA = 600;

export type OutsideExecutionErrorCode =
  /** The call is not `execute_from_outside_v2`. */
  | 'NOT_OUTSIDE_EXECUTION'
  /** The account address is not a felt. */
  | 'BAD_ACCOUNT'
  /** The calldata is not one well-formed outside execution with a signature a Kamui account reads. */
  | 'BAD_CALLDATA'
  /** `Execute Before` does not come after `Execute After`, or one is out of range. */
  | 'BAD_OUTSIDE_WINDOW'
  /** The call names who may submit it, and that is not the paymaster. */
  | 'PAYMASTER_CALLER_MUST_BE_ANY';

/** Why a signed call cannot be decoded or handed to a paymaster, as a `code` to branch on. */
export class OutsideExecutionError extends Error {
  override readonly name = 'OutsideExecutionError';

  constructor(
    readonly code: OutsideExecutionErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const badCalldata = (why: string) => new OutsideExecutionError('BAD_CALLDATA', `outside execution: ${why}`);

/** One call of a signed outside execution. The signed payload holds the selector, not the entry point's name. */
export type OutsideExecutionInnerCall = { contractAddress: string; selector: string; calldata: string[] };

/** The fields of an `execute_from_outside_v2` payload, as the account reads them. */
export type ParsedOutsideExecution = {
  caller: string;
  /** The SNIP-9 nonce: an owner's random felt, or one of a session's reserved nonces. */
  nonce: string;
  /** Unix seconds; the account accepts the call strictly after this. */
  executeAfter: number;
  /** Unix seconds; the account accepts the call strictly before this. */
  executeBefore: number;
  calls: OutsideExecutionInnerCall[];
  /** An owner's `[r, s]`, a session's four felts, or an owner envelope. */
  signature: string[];
};

export type ParseOutsideExecutionOptions = {
  /** Refuse a call that names its caller (default true): a paymaster's relayer can never send one. */
  anyCaller?: boolean;
};

const isSignature = (signature: string[]) =>
  signature.length === 2 ||
  signature.length === 4 ||
  (signature.length >= OWNER_ENVELOPE_MIN_LEN &&
    signature.length <= OWNER_ENVELOPE_MAX_LEN &&
    isOwnerEnvelope(signature));

/**
 * The fields of a signed `execute_from_outside_v2` payload, unchanged. Checks the shape only: the
 * signature is not verified. Throws an `OutsideExecutionError`.
 */
export function parseOutsideExecution(
  calldata: readonly string[],
  { anyCaller = true }: ParseOutsideExecutionOptions = {},
): ParsedOutsideExecution {
  if (!Array.isArray(calldata) || calldata.length > MAX_CALLDATA) {
    throw badCalldata(`the calldata must be an array of at most ${MAX_CALLDATA} felts`);
  }
  if (!calldata.every((felt) => typeof felt === 'string' && FELT.test(felt) && BigInt(felt) < PRIME)) {
    throw badCalldata('the calldata must be hex felts');
  }
  let offset = 0;
  const take = (): string => {
    const value = calldata[offset++];
    if (value === undefined) throw badCalldata('the calldata is cut short');
    return value;
  };
  const count = (): number => {
    const value = BigInt(take());
    if (value > BigInt(calldata.length - offset)) throw badCalldata('a length is larger than what follows it');
    return Number(value);
  };
  const takeMany = (): string[] => Array.from({ length: count() }, take);

  const caller = take();
  if (anyCaller && !sameFelt(caller, ANY_CALLER)) {
    throw new OutsideExecutionError(
      'PAYMASTER_CALLER_MUST_BE_ANY',
      `outside execution: only ${caller} may submit this call, so a paymaster cannot. Sign it without \`caller\``,
    );
  }
  const nonce = take();
  const executeAfter = Number(BigInt(take()));
  const executeBefore = Number(BigInt(take()));
  if (!Number.isSafeInteger(executeAfter) || !Number.isSafeInteger(executeBefore) || executeBefore <= executeAfter) {
    throw new OutsideExecutionError(
      'BAD_OUTSIDE_WINDOW',
      'outside execution: `Execute Before` must come after `Execute After`, both in unix seconds',
    );
  }
  const calls = Array.from({ length: count() }, () => ({
    contractAddress: take(),
    selector: take(),
    calldata: takeMany(),
  }));
  const signature = takeMany();
  if (offset !== calldata.length) throw badCalldata('there are felts after the signature');
  if (!isSignature(signature)) {
    throw badCalldata('the signature is not `[r, s]`, a session signature or an owner envelope');
  }
  return { caller, nonce, executeAfter, executeBefore, calls, signature };
}

/** What a session approval puts on the account. The signed payload holds selectors, not names. */
export type ApprovedSession = {
  publicKey: string;
  /** Unix seconds. */
  validUntil: number;
  maxCalls: number;
  maxFeePerTx: bigint;
  /** Everything the session may call. */
  scope: { contractAddress: string; selector: string }[];
};

const ADD_SESSION = hash.getSelectorFromName('add_or_update_scoped_session_key');
const SET_POLICY = hash.getSelectorFromName('set_spending_policy');

/**
 * The session a signed call approves, for a server that pays for its app's session approvals
 * (`send: 'app'` on a connect request). Null unless the transaction does that and nothing else: one
 * session, for listed calls only, with its spending limits. Check `scope` against what your app asks
 * for before you pay.
 */
export function approvedSession({
  account,
  calls,
}: {
  account: string;
  calls: OutsideExecutionInnerCall[];
}): ApprovedSession | null {
  const [add, ...policies] = calls;
  const own = (call: OutsideExecutionInnerCall, selector: string) =>
    sameFelt(call.contractAddress, account) && sameFelt(call.selector, selector);
  if (!add || !own(add, ADD_SESSION)) return null;
  const [publicKey, validUntil, maxCalls, maxFeePerTx, length, ...entries] = add.calldata;
  if (length === undefined || entries.length === 0 || BigInt(entries.length) !== 2n * BigInt(length)) return null;
  if (
    !policies.every(
      (call) => own(call, SET_POLICY) && call.calldata.length === 7 && sameFelt(call.calldata[0]!, publicKey!),
    )
  )
    return null;
  return {
    publicKey: publicKey!,
    validUntil: Number(BigInt(validUntil!)),
    maxCalls: Number(BigInt(maxCalls!)),
    maxFeePerTx: BigInt(maxFeePerTx!),
    scope: Array.from({ length: entries.length / 2 }, (_, i) => ({
      contractAddress: entries[2 * i]!,
      selector: entries[2 * i + 1]!,
    })),
  };
}

/** The typed data a paymaster is sent, as starknet.js types it. */
export type OutsideExecutionTypedData = ExecutableInvokeTransaction['invoke']['typedData'];

/** `parseOutsideExecution`, with the SNIP-12 typed data that hashes to what the owner or session signed. */
export function decodeOutsideExecution(
  calldata: readonly string[],
  chainId: string,
  options: ParseOutsideExecutionOptions = {},
): ParsedOutsideExecution & { typedData: OutsideExecutionTypedData } {
  const parsed = parseOutsideExecution(calldata, options);
  const typedData = outsideExecution.getTypedData(
    chainId as Parameters<typeof outsideExecution.getTypedData>[0],
    { caller: parsed.caller, execute_after: parsed.executeAfter, execute_before: parsed.executeBefore },
    parsed.nonce,
    parsed.calls.map(({ selector, ...call }) => ({ ...call, entrypoint: selector })),
    OutsideExecutionVersion.V2,
  );
  const message = typedData.message as Record<string, unknown> & { Calls: { Selector: string; Calldata: string[] }[] };
  // getTypedData hashes entry point names. The payload already holds selectors: put them back
  // instead of the hash of their hexadecimal spelling. It also writes the arguments in decimal,
  // which AVNU's felt decoder reads as hexadecimal: put those back as they were signed too.
  message.Calls.forEach((call, index) => {
    call.Selector = parsed.calls[index]!.selector;
    call.Calldata = parsed.calls[index]!.calldata;
  });
  // AVNU's felt decoder refuses JSON numbers. This changes how the bounds are written, not the
  // values that were signed.
  message['Execute After'] = `0x${parsed.executeAfter.toString(16)}`;
  message['Execute Before'] = `0x${parsed.executeBefore.toString(16)}`;
  return { ...parsed, typedData: typedData as OutsideExecutionTypedData };
}

export type PaymasterInvoke = Omit<ParsedOutsideExecution, 'caller'> & {
  /** The Kamui account the call runs on. */
  account: string;
  typedData: OutsideExecutionTypedData;
  /** The first argument of starknet.js's `PaymasterRpc.executeTransaction`. */
  transaction: ExecutableInvokeTransaction;
};

/**
 * What a SNIP-29 paymaster's execute request needs, out of the signed call `KamuiWallet` hands to
 * its `sponsor` (or `sessionCall` and `finishExecute` return). Works for session calls and for
 * calls an owner approved. Hand `transaction` to `PaymasterRpc.executeTransaction` as it is, and
 * never call `buildTransaction` first: the paymaster would pick a nonce outside the session's
 * reserved ones, and nothing signed its typed data.
 *
 * This checks the shape, not who sent the call or what it does: `account`, `calls` and the window
 * are there for your server to check before it pays. Throws an `OutsideExecutionError`.
 */
export function paymasterInvoke(call: Call, chainId: string): PaymasterInvoke {
  if (call.entrypoint !== 'execute_from_outside_v2') {
    throw new OutsideExecutionError(
      'NOT_OUTSIDE_EXECUTION',
      `outside execution: a paymaster sends execute_from_outside_v2 calls, not ${call.entrypoint}`,
    );
  }
  const account = call.contractAddress;
  if (typeof account !== 'string' || !FELT.test(account) || BigInt(account) >= PRIME) {
    throw new OutsideExecutionError('BAD_ACCOUNT', 'outside execution: the account address is not a hex felt');
  }
  const { caller: _anyCaller, ...execution } = decodeOutsideExecution(call.calldata as string[], chainId);
  const { typedData, signature } = execution;
  return {
    account,
    ...execution,
    transaction: { type: 'invoke', invoke: { userAddress: account, typedData, signature } },
  };
}
