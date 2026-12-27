// Owner-authorized wallet maintenance only. An app's generic calls use /sponsor instead.
// The account remains authority; this service only limits which signed actions it funds.
import { RpcError, hash, typedData, type Account, type Call, type RpcProvider } from 'starknet';
import { HttpError } from '../../http';
import { errorCode, log } from '../../log';
import { metrics } from '../../metrics';
import { decodeOutsideExecution, type SponsoredPaymaster } from '../sponsor/paymaster';
import type { FundingController, WalletBudget } from '../sponsor/funding';
import { isOwnerSignature, ownerSignatureCalldata } from '../owner-signature';
import { readServedClass } from './account-class';
import { protectionBudget, validateManagementCall } from './management';
import type { NftCollection } from '@kamui/shared/nft-collections';
import { assertListedNft, parseNftTransfer } from './nft-transfer';
import { assertSweepTokens, checkSweepRecipient, parseSweepCalls, type SweepContext } from './sweep';
import { assertServedBirth, assertUpgradeReady, listedMoveReadyAt, parseUpgradeCall, parseUpgradeExecution, type UpgradeRequest } from './upgrade';
import { DEFAULT_SESSION_CEILINGS, type SessionCeilings } from './management/sessions';
import { CONTRACT_BOUND, bad } from './management/shapes';
import { DEFAULT_WALLET_FEE_MARGINS, maxFee, requireSignedFeeBounds, withFeeMargins, type FeeMargins } from './fees';
import { relayerRefusal, parseSponsorRequest, type SponsorRequest, type SponsorResult } from './sponsor';
import { beforeRelayerSend, estimateRelayerFee, nextRelayerNonce, RelayerSendAbsent, sendRelayerCall, withRelayerLock, type PoolProbe } from './transaction';
import { shortStringFelt } from '../../short-string';

export type WalletSponsorContext = {
  provider: Pick<RpcProvider, 'getClassHashAt' | 'getChainId' | 'callContract'> & Partial<Pick<RpcProvider, 'invokeSignedTx' | 'getTransactionStatus'>>;
  relayer: Pick<Account, 'estimateInvokeFee' | 'execute'> & Partial<Pick<Account, 'address' | 'getNonce' | 'getSignedTransaction'>>;
  /** The class new accounts deploy with. */
  classHash: string;
  /** Every class served, current first (account-class.ts). Unset means the current class alone. */
  knownClassHashes?: readonly string[];
  /** For a sweep (sweep.ts): the audiences the recipient may be derived for, and the tokens paid for. */
  audiences?: SweepContext['audiences'];
  sweepTokens?: SweepContext['sweepTokens'];
  /** The collections whose NFTs the relayer pays to send (nft-transfer.ts). Unset or empty: none. */
  nftCollections?: readonly NftCollection[];
  /** The classes the relayer pays to upgrade to (upgrade.ts). Unset or empty: only cancellations. */
  upgradeTargets?: readonly string[];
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
export function parseWalletManagement(body: SponsorRequest, chainId: string, now: number, ceilings: SessionCeilings = DEFAULT_SESSION_CEILINGS, upgradeTargets: readonly string[] = []) {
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
  // account on the current class (sweep.ts); never both in one request. An upgrade call
  // (upgrade.ts) and an NFT transfer (nft-transfer.ts) each come alone.
  const sweep=parseSweepCalls(BigInt(request.account),calls);
  const nft=sweep?null:parseNftTransfer(BigInt(request.account),calls);
  const upgrade=sweep||nft?null:parseUpgradeCall(BigInt(request.account),calls,upgradeTargets);
  if (!sweep && !nft && !upgrade) for (const call of calls) {
    if (BigInt(call.To) !== BigInt(request.account)) bad();
    validateManagementCall(BigInt(request.account),call.Selector,call.Calldata,now,ceilings);
  }
  const budget:WalletBudget|undefined=sweep?undefined:nft?'nft':protectionBudget(calls.map((call)=>call.Selector));
  const messageHash=typedData.getMessageHash(execution.typedData,request.account);
  // One paid attempt for an account/nonce, even if a signer changes calls or signature.
  const debitId=hash.computePoseidonHashOnElements([shortStringFelt('kamui.wallet.v1'),chainId,request.account,message.Nonce]);
  return {request,execution,messageHash,debitId,nonce:message.Nonce as string,sweep,nft,upgrade,budget};
}

/** The metric label a request is counted under: a sweep, the budget of its own that pays for it, or the account's other management. */
export const walletBudgetLabel=(parsed:{sweep:unknown;budget?:WalletBudget}|undefined)=>parsed?.sweep?'wallet_sweep':parsed?.budget?`wallet_${parsed.budget}`:'wallet';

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

async function estimateWalletFee(ctx: WalletSponsorContext, call: Call): Promise<WalletFeeEstimate> {
  try {return await estimateRelayerFee(ctx.relayer,call);}
  catch(error) {
    // The account's refusal (a key already registered, an owner already gone) keeps its reason,
    // as /sponsor answers it; nothing is debited yet, so a node failure is plain RPC_ERROR.
    const refusal=error instanceof RpcError?relayerRefusal(error,'wallet'):null;
    throw refusal?refusal.error:error;
  }
}

/** One call the relayer pays for from the wallet budget. */
type PaidWalletCall = {
  account: string;
  call: Call;
  /** One paid attempt per id. */
  debitId: string;
  /** The external service that sends it instead of the relayer, when one is configured. */
  external?: () => Promise<SponsorResult>;
  /** The budget of its own that pays for it (sponsor/funding.ts); the `wallet` one when absent. */
  budget?: WalletBudget;
  /** Pure and repeated up to the send: the request may still be sent now. */
  assertOpen: () => void;
  /** Everything read from the chain before the estimate. */
  check: () => Promise<void>;
};

async function payWalletCall(ctx: WalletSponsorContext, {account,call,debitId,external,budget,assertOpen,check}: PaidWalletCall): Promise<SponsorResult> {
  if (!ctx.funding || ctx.funding.durable === false) throw new HttpError(503,'DURABLE_FUNDING_REQUIRED');
  let debited=false;
  try {
  return await withRelayerLock(ctx.relayer as Account,async()=>{
    assertOpen();
    await ctx.assertPaidAvailable?.();
    await check();
    const estimated=await estimateWalletFee(ctx,call);
    requireSignedFeeBounds(estimated);
    // The node's estimate carries starknet.js's 50 percent margins; the relayer signs, the ceiling
    // is checked and the budget is debited with the wallet route's own (fees.ts).
    const estimate=withFeeMargins(estimated,ctx.feeMargins ?? DEFAULT_WALLET_FEE_MARGINS);
    requireSignedFeeBounds(estimate);
    assertOpen();
    await ctx.assertPaidAvailable?.();
    // The relayer's nonce is read before the debit: a read that fails must not leave the attempt
    // paid with nothing sent, since the same signed request would then be refused as already
    // debited. The signed window is checked again after the read, which took network time.
    const relayerNonce=external?undefined:await nextRelayerNonce(ctx.relayer);
    await beforeRelayerSend(ctx.relayer,relayerNonce,async()=>{
      assertOpen();
      await ctx.funding!.debit({kind:'wallet',account,maxFee:maxFee(estimate),id:debitId,external:Boolean(external),budget});
      debited=true;
      await ctx.assertPaidAvailable?.();
      assertOpen();
    });
    // No refund after this boundary: an error can conceal a paid submission.
    if (external) return external();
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
    if (refusal.decision==='relayer_busy' && !external) {
      // A failed release leaves the debit, the safe side; the client still hears RELAYER_BUSY.
      try {await ctx.funding!.release?.({kind:'wallet',id:debitId});}
      catch(releaseError) {log('error','funding_release_failed',{kind:'wallet',code:errorCode(releaseError)});}
    }
    throw refusal.error;
  }
}

const clock=(ctx: WalletSponsorContext)=>ctx.now ?? (()=>Math.floor(Date.now()/1000));

async function fundWalletManagement(body: SponsorRequest, ctx: WalletSponsorContext, onParsed:(parsed:ParsedWalletManagement)=>void): Promise<SponsorResult> {
  const now=clock(ctx);
  const parsed=parseWalletManagement(body,ctx.chainId,now(),ctx.sessionCeilings,ctx.upgradeTargets);
  onParsed(parsed);
  if (parsed.sweep) assertSweepTokens(parsed.sweep,ctx);
  if (parsed.nft) assertListedNft(parsed.nft,ctx.nftCollections);
  const {account,calldata}=parsed.request, paymaster=ctx.paymaster;
  return payWalletCall(ctx,{
    account,debitId:parsed.debitId,budget:parsed.budget,
    call:{contractAddress:account,entrypoint:'execute_from_outside_v2',calldata},
    ...(paymaster?{external:()=>paymaster.execute(account,parsed.execution)}:{}),
    assertOpen:()=>assertWindow(parsed.execution,now()),
    check:async()=>{
      const classHash=await assertWalletClass(ctx,account);
      if (parsed.sweep) await checkSweepRecipient(parsed.sweep,account,classHash,ctx);
      if (parsed.upgrade) await assertServedBirth(account,ctx);
      // The list's own delay may still run: the proposal waits as long, and execution checks both.
      if (parsed.upgrade?.newClass) await listedMoveReadyAt(classHash,parsed.upgrade.newClass,ctx);
      await assertOwnerApproval(ctx,parsed);
    },
  });
}

/** A failed or lost execution can be paid for again after this long; until then the same proposal is refused. */
export const UPGRADE_ATTEMPT_SECONDS = 3600;

/** `execute_upgrade` as the relayer's own transaction: the account accepts it from anyone, so no signature is asked for. */
async function fundUpgradeExecution(body: UpgradeRequest, ctx: WalletSponsorContext): Promise<SponsorResult> {
  const now=clock(ctx);
  const {account,opId,newClass,call}=parseUpgradeExecution(body,ctx.upgradeTargets ?? []);
  // Nothing signed carries a nonce here: one paid attempt per proposal in each clock hour.
  const attempt='0x'+Math.floor(now()/UPGRADE_ATTEMPT_SECONDS).toString(16);
  const debitId=hash.computePoseidonHashOnElements([shortStringFelt('kamui.upgrade.v1'),ctx.chainId,account,opId,attempt]);
  return payWalletCall(ctx,{account,debitId,call,assertOpen:()=>{},check:async()=>{
    const classHash=await assertWalletClass(ctx,account);
    await assertServedBirth(account,ctx);
    await assertUpgradeReady(account,opId,await listedMoveReadyAt(classHash,newClass,ctx),now(),ctx);
  }});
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
async function counted(ctx: WalletSponsorContext, budget: () => string, event: () => string, run: () => Promise<SponsorResult>, external = Boolean(ctx.paymaster)): Promise<SponsorResult> {
  try {
    const result=await run();
    if (typeof result?.transaction_hash !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(result.transaction_hash) || BigInt(result.transaction_hash) === 0n || BigInt(result.transaction_hash) >= FELT_BOUND) throw new HttpError(502,'WALLET_SUBMISSION_UNCERTAIN');
    metrics.sponsor.inc({budget:budget(),decision:'sponsored'});
    if (!external) metrics.relayerTransactions.inc({kind:'wallet'});
    log('info',event(),{tx:result.transaction_hash});
    return result;
  } catch(error) {
    const code=error instanceof HttpError?error.message:'';
    const relayerFailure = code === 'RELAYER_BUSY' || code === 'RELAYER_UNFUNDED' || code === 'RELAYER_VALIDATION_FAILED';
    const decision = relayerFailure ? code.toLowerCase() : error instanceof HttpError && error.status < 500 ? 'refused' : 'failed';
    metrics.sponsor.inc({ budget: budget(), decision });
    throw error;
  }
}

export async function sponsorWalletManagement(body: SponsorRequest, ctx: WalletSponsorContext): Promise<SponsorResult> {
  let parsed:ReturnType<typeof parseWalletManagement>|undefined;
  return counted(ctx,()=>walletBudgetLabel(parsed),()=>`${walletBudgetLabel(parsed)}_sponsored`,()=>fundWalletManagement(body,ctx,(p)=>{parsed=p;}));
}

/** POST /wallet/upgrade/execute. Always sent by the local relayer: an external paymaster only sends outside executions. */
export async function sponsorUpgradeExecution(body: UpgradeRequest, ctx: WalletSponsorContext): Promise<SponsorResult> {
  return counted(ctx,()=>'wallet',()=>'wallet_upgrade_sponsored',()=>fundUpgradeExecution(body,ctx),false);
}
