// Owner-authorized wallet maintenance only. An app's generic calls use /sponsor instead.
// The account remains authority; this service only limits which signed actions it funds.
import { RpcError, hash, typedData, type Account, type RpcProvider } from 'starknet';
import { HttpError } from '../../http';
import { errorCode, log } from '../../log';
import { metrics } from '../../metrics';
import { decodeOutsideExecution, type SponsoredPaymaster } from '../sponsor/paymaster';
import type { FundingController } from '../sponsor/funding';
import { isOwnerSignature, ownerSignatureCalldata } from '../owner-signature';
import { readServedClass } from './account-class';
import { validateManagementCall } from './management';
import { assertSweepTokens, checkSweepRecipient, parseSweepCalls, type SweepContext } from './sweep';
import { DEFAULT_SESSION_CEILINGS, type SessionCeilings } from './management/sessions';
import { CONTRACT_BOUND, bad } from './management/shapes';
import { DEFAULT_WALLET_FEE_MARGINS, maxFee, requireSignedFeeBounds, withFeeMargins, type FeeMargins } from './fees';
import { relayerRefusal, parseSponsorRequest, type SponsorRequest, type SponsorResult } from './sponsor';
import { beforeRelayerSend, nextRelayerNonce, RelayerSendAbsent, sendRelayerCall, withRelayerLock, type PoolProbe } from './transaction';
import { shortStringFelt } from '../../short-string';

export type WalletSponsorContext = {
  provider: Pick<RpcProvider, 'getClassHashAt' | 'getChainId' | 'callContract'> & Partial<Pick<RpcProvider, 'invokeSignedTx' | 'getTransactionStatus'>>;
  relayer: Pick<Account, 'estimateInvokeFee' | 'execute'> & Partial<Pick<Account, 'getNonce' | 'getSignedTransaction'>>;
  /** The class new accounts deploy with. */
  classHash: string;
  /** Every class served, current first (account-class.ts). Unset means the current class alone. */
  knownClassHashes?: readonly string[];
  /** For a sweep (sweep.ts): the audiences the recipient may be derived for, and the tokens paid for. */
  audiences?: SweepContext['audiences'];
  sweepTokens?: SweepContext['sweepTokens'];
  chainId: string;
  /** How the chain is asked about a broadcast whose answer settled nothing (tests shorten it). */
  poolProbe?: PoolProbe;
  funding?: FundingController;
  paymaster?: SponsoredPaymaster;
  assertPaidAvailable?: () => void | Promise<void>;
  /** Unix seconds; tests may inject a clock. */
  now?: () => number;
  /** Operator ceilings on the session grants this route pays for (management/sessions.ts); the defaults when absent. */
  sessionCeilings?: SessionCeilings;
  /** What the relayer signs over the node's estimate (fees.ts); the defaults when absent. */
  feeMargins?: FeeMargins;
};
export const MAX_WALLET_CALLS = 33;
export const MAX_WALLET_OUTSIDE_SECONDS = 900;
const FELT_BOUND = (1n << 251n) + 17n * (1n << 192n) + 1n;
const VALID = BigInt(shortStringFelt('VALID'));

function assertWindow(execution: ReturnType<typeof decodeOutsideExecution>, now: number): void {
  const message=execution.typedData.message as Record<string,unknown>;
  const after=BigInt(message['Execute After'] as string), before=BigInt(message['Execute Before'] as string);
  if (!Number.isSafeInteger(now) || after >= BigInt(now) || before <= BigInt(now) || before > BigInt(now+MAX_WALLET_OUTSIDE_SECONDS)) throw new HttpError(400,'WALLET_OUTSIDE_WINDOW');
}

/** Pure shape/allow-list checks happen before any RPC, signing or budget debit. */
export function parseWalletManagement(body: SponsorRequest, chainId: string, now: number, ceilings: SessionCeilings = DEFAULT_SESSION_CEILINGS) {
  const request=parseSponsorRequest(body);
  if (BigInt(request.account) === 0n || BigInt(request.account) >= CONTRACT_BOUND) throw new HttpError(400,'BAD_ACCOUNT');
  const execution=decodeOutsideExecution(request.calldata,chainId);
  // An owner's `[r, s]` or an owner envelope; never a session's four felts.
  if (!isOwnerSignature(execution.signature)) throw new HttpError(400,'WALLET_OWNER_SIGNATURE_REQUIRED');
  assertWindow(execution,now);
  const message=execution.typedData.message as Record<string,any>;
  const calls=message.Calls as {To:string;Selector:string;Calldata:string[]}[];
  if (!calls.length || calls.length>MAX_WALLET_CALLS) bad();
  // Either the account's own management calls, or a sweep of its funds to the same user's
  // account on the current class (sweep.ts); never both in one request.
  const sweep=parseSweepCalls(BigInt(request.account),calls);
  if (!sweep) for (const call of calls) {
    if (BigInt(call.To) !== BigInt(request.account)) bad();
    validateManagementCall(BigInt(request.account),call.Selector,call.Calldata,now,ceilings);
  }
  const messageHash=typedData.getMessageHash(execution.typedData,request.account);
  // One paid attempt for an account/nonce, even if a signer changes calls or signature.
  const debitId=hash.computePoseidonHashOnElements([shortStringFelt('kamui.wallet.v1'),chainId,request.account,message.Nonce]);
  return {request,execution,messageHash,debitId,nonce:message.Nonce as string,sweep};
}

/** The metric label a request is counted under: the account's own management, or a sweep. */
export const walletBudgetLabel=(parsed:{sweep:unknown}|undefined)=>parsed?.sweep?'wallet_sweep':'wallet';

type ParsedWalletManagement = ReturnType<typeof parseWalletManagement>;
type WalletFeeEstimate = Awaited<ReturnType<WalletSponsorContext['relayer']['estimateInvokeFee']>>;

/** The account is deployed on this chain with a class this service serves; answers which (account-class.ts). */
async function assertWalletClass(ctx: WalletSponsorContext, account: string): Promise<string> {
  if (BigInt(await ctx.provider.getChainId()) !== BigInt(ctx.chainId)) throw new HttpError(503,'WALLET_CHAIN_MISMATCH');
  return readServedClass(ctx.provider,account,ctx);
}

/** The account accepts the owner's signature and the outside execution's nonce is still unused. */
async function assertOwnerApproval(ctx: WalletSponsorContext, parsed: ParsedWalletManagement): Promise<void> {
  let signature:string[];
  try {signature=await ctx.provider.callContract({contractAddress:parsed.request.account,entrypoint:'is_valid_signature',calldata:ownerSignatureCalldata(parsed.messageHash,parsed.execution.signature)});}
  catch(error) {if(error instanceof RpcError && error.isType('CONTRACT_ERROR')) throw new HttpError(401,'WALLET_BAD_OWNER_SIGNATURE'); throw error;}
  if (signature.length!==1 || !/^0x[0-9a-fA-F]+$/.test(signature[0]!) || BigInt(signature[0]!)!==VALID) throw new HttpError(401,'WALLET_BAD_OWNER_SIGNATURE');
  const nonce=await ctx.provider.callContract({contractAddress:parsed.request.account,entrypoint:'is_valid_outside_execution_nonce',calldata:[parsed.nonce]});
  if(nonce.length!==1 || !/^0x[0-9a-fA-F]+$/.test(nonce[0]!) || BigInt(nonce[0]!)!==1n) throw new HttpError(409,'WALLET_NONCE_USED');
}

async function estimateWalletFee(ctx: WalletSponsorContext, call: Parameters<WalletSponsorContext['relayer']['estimateInvokeFee']>[0]): Promise<WalletFeeEstimate> {
  try {return await ctx.relayer.estimateInvokeFee(call,{skipValidate:false,tip:0n});}
  catch(error) {
    // The account's refusal (a key already registered, an owner already gone) keeps its reason,
    // as /sponsor answers it; nothing is debited yet, so a node failure is plain RPC_ERROR.
    const refusal=error instanceof RpcError?relayerRefusal(error,'wallet'):null;
    throw refusal?refusal.error:error;
  }
}

async function fundWalletManagement(body: SponsorRequest, ctx: WalletSponsorContext, onParsed:(parsed:ParsedWalletManagement)=>void): Promise<SponsorResult> {
  const now=ctx.now ?? (()=>Math.floor(Date.now()/1000));
  const parsed=parseWalletManagement(body,ctx.chainId,now(),ctx.sessionCeilings);
  onParsed(parsed);
  if (parsed.sweep) assertSweepTokens(parsed.sweep,ctx);
  if (!ctx.funding || ctx.funding.durable === false) throw new HttpError(503,'DURABLE_FUNDING_REQUIRED');
  await ctx.assertPaidAvailable?.();
  let debited=false;
  try {
  return await withRelayerLock(ctx.relayer as Account,async()=>{
    assertWindow(parsed.execution,now());
    await ctx.assertPaidAvailable?.();
    const classHash=await assertWalletClass(ctx,parsed.request.account);
    if (parsed.sweep) await checkSweepRecipient(parsed.sweep,parsed.request.account,classHash,ctx);
    await assertOwnerApproval(ctx,parsed);
    const call={contractAddress:parsed.request.account,entrypoint:'execute_from_outside_v2',calldata:parsed.request.calldata};
    const estimated=await estimateWalletFee(ctx,call);
    requireSignedFeeBounds(estimated);
    // The node's estimate carries starknet.js's 50 percent margins; the relayer signs, the ceiling
    // is checked and the budget is debited with the wallet route's own (fees.ts).
    const estimate=withFeeMargins(estimated,ctx.feeMargins ?? DEFAULT_WALLET_FEE_MARGINS);
    requireSignedFeeBounds(estimate);
    assertWindow(parsed.execution,now());
    await ctx.assertPaidAvailable?.();
    // The relayer's nonce is read before the debit: a read that fails must not leave the attempt
    // paid with nothing sent, since the same signed request would then be refused as already
    // debited. The signed window is checked again after the read, which took network time.
    const relayerNonce=ctx.paymaster?undefined:await nextRelayerNonce(ctx.relayer);
    await beforeRelayerSend(ctx.relayer,relayerNonce,async()=>{
      assertWindow(parsed.execution,now());
      await ctx.funding!.debit({kind:'wallet',account:parsed.request.account,maxFee:maxFee(estimate),id:parsed.debitId,external:Boolean(ctx.paymaster)});
      debited=true;
      await ctx.assertPaidAvailable?.();
      assertWindow(parsed.execution,now());
    });
    // No refund after this boundary: an error can conceal a paid submission.
    if (ctx.paymaster) return ctx.paymaster.execute(parsed.request.account,parsed.execution);
    return sendRelayerCall(ctx.relayer,ctx.provider,ctx.chainId,relayerNonce,call,sendDetails(estimate.resourceBounds,relayerNonce),ctx.poolProbe);
  });
  } catch(error) {
    if (!debited || !isRelayerAnswer(error)) throw error;
    // Past the debit only the relayer's send is left. A contract refusal keeps the account's
    // reason; a relayer nonce the gateway refused, or a broadcast the chain does not know, sent
    // nothing, so its paid nonce reservation is released for the retry; any other RPC failure may
    // conceal a paid submission and stays debited.
    const refusal=walletSendRefusal(error);
    if (!refusal) throw new HttpError(502,'WALLET_SUBMISSION_UNCERTAIN');
    if (refusal.decision==='relayer_busy' && !ctx.paymaster) {
      // A failed release leaves the debit, the safe side; the client still hears RELAYER_BUSY.
      try {await ctx.funding!.release?.({kind:'wallet',id:parsed.debitId});}
      catch(releaseError) {log('error','funding_release_failed',{kind:'wallet',code:errorCode(releaseError)});}
    }
    throw refusal.error;
  }
}

/** The relayer's send details, with the reserved nonce when there is one. */
type InvokeDetails = NonNullable<Parameters<Account['execute']>[1]>;
function sendDetails(resourceBounds: InvokeDetails['resourceBounds'], nonce: bigint | undefined): InvokeDetails {
  return { resourceBounds, tip: 0n, ...(nonce === undefined ? {} : { nonce }) };
}

/** The relayer's own answer to a send: an RPC error, or a broadcast the chain does not know. */
function isRelayerAnswer(error: unknown): error is RpcError | RelayerSendAbsent {
  return error instanceof RpcError || error instanceof RelayerSendAbsent;
}

/** A broadcast the chain does not know sent nothing, like a refused relayer nonce. */
function walletSendRefusal(error: RpcError | RelayerSendAbsent) {
  return error instanceof RelayerSendAbsent ? { error, decision: 'relayer_busy' as const } : relayerRefusal(error, 'wallet');
}

/** Fixed-label telemetry only; no owner signature, calldata, nonce or account is logged. */
export async function sponsorWalletManagement(body: SponsorRequest, ctx: WalletSponsorContext): Promise<SponsorResult> {
  let parsed:ReturnType<typeof parseWalletManagement>|undefined;
  try {
    const result=await fundWalletManagement(body,ctx,(p)=>{parsed=p;});
    if (typeof result?.transaction_hash !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(result.transaction_hash) || BigInt(result.transaction_hash) === 0n || BigInt(result.transaction_hash) >= FELT_BOUND) throw new HttpError(502,'WALLET_SUBMISSION_UNCERTAIN');
    metrics.sponsor.inc({budget:walletBudgetLabel(parsed),decision:'sponsored'});
    if (!ctx.paymaster) metrics.relayerTransactions.inc({kind:'wallet'});
    log('info',parsed?.sweep?'wallet_sweep_sponsored':'wallet_sponsored',{tx:result.transaction_hash});
    return result;
  } catch(error) {
    const code=error instanceof HttpError?error.message:'';
    const relayerFailure = code === 'RELAYER_BUSY' || code === 'RELAYER_UNFUNDED' || code === 'RELAYER_VALIDATION_FAILED';
    const decision = relayerFailure ? code.toLowerCase() : error instanceof HttpError && error.status < 500 ? 'refused' : 'failed';
    metrics.sponsor.inc({ budget: walletBudgetLabel(parsed), decision });
    throw error;
  }
}
