import { expect, test, describe } from 'bun:test';
import { RpcError, hash, type Call } from 'starknet';
import { randomUUID } from 'node:crypto';
import { SQL } from 'bun';
import { outsideExecutionCall, outsideExecutionHash } from '../../../../../sdk/src/outside';
import { addSessionCall, setSpendingPolicyCall, revokeSessionCall, revokeAllSessionsCall } from '../../../../../sdk/src/sessions';
import { addOwnerCall, addOwnerOfKindCall, removeOwnerCall } from '../../../../../sdk/src/owners';
import { OWNER_ENVELOPE_TAG, OWNER_KINDS } from '../../../../../sdk/src/signers';
import { parseWalletManagement, sponsorWalletManagement, type WalletSponsorContext } from './wallet-sponsor';
import { ETH_TOKEN, STRK_TOKEN } from '@kamui/shared/account-classes';
import { accountAddress } from '../../social-account';
import { FUNDING_SCHEMA_SQL, FUNDING_V3_MIGRATION_SQL, MemoryFunding, PostgresFunding, disabledFundingPolicy, parseFundingPolicy, type FundingDebit, type FundingLimit } from '../sponsor/funding';
import { metrics, resetMetrics } from '../../metrics';
import { setLogSink } from '../../log';
import { shortStringFelt } from '../../short-string';
import { forgetRelayerNonce, signedTransactionHash } from './transaction';
import fixture from './fixtures/invoke-v3.json';

const now=1_800_000_000,chainId='0x534e5f5345504f4c4941' as const,account='0x123',classHash='0x456';
const window={executeBefore:now+600};
const bound:FundingLimit={periodSeconds:3600,txPerPeriod:10,perAccountPerPeriod:10,maxFeePerTx:1000n,maxFeePerPeriod:10000n,perAccountMaxFeePerPeriod:10000n};
const signed=(calls:Call[]= [revokeAllSessionsCall(account)],nonce='0x1',signature=['0x2','0x3'])=>({account,calldata:outsideExecutionCall(account,calls,nonce,window,signature).calldata as string[]});
const bounds={l1_gas:{max_amount:1n,max_price_per_unit:1n},l2_gas:{max_amount:1n,max_price_per_unit:1n},l1_data_gas:{max_amount:1n,max_price_per_unit:1n}};
function context() {
  const seen={rpc:0,estimated:0,sent:0,debits:0,appAuth:0,signatureHash:'',nonce:'',details:{} as any};
  const ctx:WalletSponsorContext={classHash,chainId,now:()=>now,provider:{getChainId:async()=>{seen.rpc++;return chainId;},getClassHashAt:async()=>{seen.rpc++;return classHash;},callContract:async(call)=>{
    seen.rpc++;if(call.entrypoint==='is_valid_signature'){seen.signatureHash=(call.calldata as string[])[0]!;return[shortStringFelt('VALID')];} seen.nonce=(call.calldata as string[])[0]!;return['0x1'];
  }},relayer:{estimateInvokeFee:async(_call,details)=>{seen.estimated++;seen.details=details;return{overall_fee:3n,resourceBounds:bounds} as any;},execute:async()=>{seen.sent++;return{transaction_hash:'0xabc'};}},funding:{authorizeApp(){seen.appAuth++;throw Error('APP_AUTH_NOT_A_WALLET_ROUTE');},debit:async(request)=>{expect(request.kind).toBe('wallet');seen.debits++;}}};
  return {ctx,seen};
}

test('wallet signed hash matches SDK and explicit self-management calls use owner validation',async()=>{
  const calls=[addSessionCall(account,{sessionPublicKey:'0x5',validUntil:now+3600,maxCalls:2,maxFeePerTx:0,scope:{kind:'contracts',calls:[{to:'0x789',entrypoint:'ping'}]}}),setSpendingPolicyCall(account,'0x5',{token:'0x987',maxPerCall:1,maxPerWindow:2,windowSeconds:3600})];
  const body=signed(calls), parsed=parseWalletManagement(body,chainId,now);
  expect(parsed.messageHash).toBe(outsideExecutionHash(chainId,account,calls,'0x1',window));
  const {ctx,seen}=context();
  expect(await sponsorWalletManagement(body,ctx)).toEqual({transaction_hash:'0xabc'});
  expect(seen.signatureHash).toBe(parsed.messageHash);expect(seen.debits).toBe(1);expect(seen.sent).toBe(1);expect(seen.appAuth).toBe(0);
  expect(seen.details.skipValidate).toBe(false);expect(seen.details.tip).toBe(0n);
  for(const call of [revokeSessionCall(account,'0x5'),removeOwnerCall(account,'0x5'),addOwnerCall(account,'0x6',['0x7','0x8']),{contractAddress:account,entrypoint:'remove_spending_policy',calldata:['0x5','0x987']}]) expect(parseWalletManagement(signed([call]),chainId,now).request.account).toBe(account);
});

test('the relayer nonce is read before the debit: a failed read debits nothing and the same signed request is paid once on retry',async()=>{
  const {ctx,seen}=context();
  let sentDetails:any;
  ctx.relayer.execute=async(_call,details)=>{seen.sent++;sentDetails=details;return{transaction_hash:'0xabc'};};
  (ctx.relayer as any).getNonce=async()=>{throw Error('nonce unavailable');};
  const body=signed(undefined,'0x9');
  await expect(sponsorWalletManagement(body,ctx)).rejects.toThrow('nonce unavailable');
  expect(seen.debits).toBe(0);expect(seen.sent).toBe(0);
  (ctx.relayer as any).getNonce=async()=>'0x5';
  expect(await sponsorWalletManagement(body,ctx)).toEqual({transaction_hash:'0xabc'});
  expect(seen.debits).toBe(1);expect(seen.sent).toBe(1);expect(sentDetails.nonce).toBe(5n);
  // A signed window that closes during the nonce read is refused by the recheck after the read, before the debit.
  let clock=now;
  const late={...ctx,now:()=>clock};
  (late.relayer as any).getNonce=async()=>{clock=now+601;return '0x6';};
  await expect(sponsorWalletManagement(signed(undefined,'0xa'),late)).rejects.toThrow('WALLET_OUTSIDE_WINDOW');
  expect(seen.debits).toBe(1);expect(seen.sent).toBe(1);
  forgetRelayerNonce(ctx.relayer);
});

test('an owner envelope is forwarded with its real length; sessions and untagged or short envelopes are refused before RPC',async()=>{
  const envelope=[OWNER_ENVELOPE_TAG,'0x1',OWNER_KINDS.WEBAUTHN_P256,...Array(40).fill('0x7')];
  const {ctx,seen}=context();
  let forwarded:string[]=[];
  ctx.provider.callContract=async(call)=>{seen.rpc++;if(call.entrypoint==='is_valid_signature'){forwarded=call.calldata as string[];return[shortStringFelt('VALID')];}return['0x1'];};
  expect(await sponsorWalletManagement(signed(undefined,'0x1',envelope),ctx)).toEqual({transaction_hash:'0xabc'});
  expect(forwarded[1]).toBe('0x'+envelope.length.toString(16));expect(forwarded.slice(2)).toEqual(envelope);expect(seen.sent).toBe(1);
  const before=seen.rpc;
  // A session's four felts, a tagged four, an untagged five, and one past the maximum: the decoder or the owner check refuses, before any RPC.
  for(const signature of [['0x5','0x2','0x3','0x4'],[OWNER_ENVELOPE_TAG,'0x1','0x2','0x3'],['0x9','0x1','0x2','0x3','0x4'],Array(129).fill(OWNER_ENVELOPE_TAG)]) {
    await expect(sponsorWalletManagement(signed(undefined,'0x2',signature),ctx)).rejects.toThrow(/WALLET_OWNER_SIGNATURE_REQUIRED|BAD_CALLDATA/);
  }
  expect(seen.rpc).toBe(before);expect(seen.sent).toBe(1);
  // add_owner_of_kind is a management call: kind, pubkey span, acceptance span, nothing else.
  const pubkey=['0x1','0x2','0x3','0x4'];
  expect(parseWalletManagement(signed([addOwnerOfKindCall(account,OWNER_KINDS.WEBAUTHN_P256,pubkey,Array(30).fill('0x9'))]),chainId,now).request.account).toBe(account);
  for(const calldata of [[OWNER_KINDS.WEBAUTHN_P256,'0x4',...pubkey],['0x0','0x4',...pubkey,'0x2','0x1','0x2'],[OWNER_KINDS.WEBAUTHN_P256,'0x0','0x2','0x1','0x2'],[OWNER_KINDS.WEBAUTHN_P256,'0x4','0x0','0x0','0x0','0x0','0x2','0x1','0x2'],[OWNER_KINDS.WEBAUTHN_P256,'0x4',...pubkey,'0x1','0x1'],[OWNER_KINDS.WEBAUTHN_P256,'0x4',...pubkey,'0x2','0x1','0x2','0x3'],[OWNER_KINDS.WEBAUTHN_P256,'0x9',...pubkey,...pubkey,'0x1','0x2','0x1','0x2']]) {
    expect(()=>parseWalletManagement(signed([{contractAddress:account,entrypoint:'add_owner_of_kind',calldata}]),chainId,now)).toThrow('WALLET_CALL_NOT_ALLOWED');
  }
});

test('invalid targets/selectors/batches/Cairo types/windows refuse before RPC or debit',async()=>{
  const badCalls:Call[][]=[[],[{contractAddress:'0x987',entrypoint:'transfer',calldata:['0x5','0x1','0x0']}],[{contractAddress:account,entrypoint:'execute_from_outside_v2',calldata:[]}],[revokeAllSessionsCall(account),{contractAddress:'0x987',entrypoint:'ping',calldata:[]}],[{contractAddress:account,entrypoint:'recover',calldata:[]}],[{contractAddress:account,entrypoint:'revoke_all_sessions',calldata:['0x1']}],[{contractAddress:account,entrypoint:'add_owner',calldata:['0x4','0x4','0x1','0x2','0x3','0x4']}],[{contractAddress:account,entrypoint:'set_spending_policy',calldata:['0x5','0x987','0x1','0x0','0x0','0x0','0x1']}],[{contractAddress:account,entrypoint:'add_or_update_session_key',calldata:['0x5','0x'+(2n**64n).toString(16),'0x1','0x0','0x0']}],[{contractAddress:account,entrypoint:'add_or_update_scoped_session_key',calldata:['0x5','0x'+BigInt(now+3600).toString(16),'0x1','0x0','0x1',account,hash.getSelectorFromName('ping')]}]];
  const {ctx,seen}=context();
  for(const calls of badCalls) await expect(sponsorWalletManagement(signed(calls),ctx)).rejects.toThrow();
  await expect(sponsorWalletManagement(signed(undefined,'0x1',['0x5','0x2','0x3','0x4']),ctx)).rejects.toThrow('WALLET_OWNER_SIGNATURE_REQUIRED');
  const expired=signed();expired.calldata[3]='0x'+BigInt(now).toString(16);
  await expect(sponsorWalletManagement(expired,ctx)).rejects.toThrow('WALLET_OUTSIDE_WINDOW');
  const future=signed();future.calldata[3]='0x'+BigInt(now+901).toString(16);
  await expect(sponsorWalletManagement(future,ctx)).rejects.toThrow('WALLET_OUTSIDE_WINDOW');
  expect(seen.rpc).toBe(0);expect(seen.debits).toBe(0);expect(seen.sent).toBe(0);
});

test('an account of a legacy class is served like one of the current class; a class outside the list is refused',async()=>{
  const {ctx,seen}=context();
  ctx.knownClassHashes=[classHash,'0x999'];
  ctx.provider.getClassHashAt=async()=>{seen.rpc++;return '0x0999';};
  expect(await sponsorWalletManagement(signed(undefined,'0x31'),ctx)).toEqual({transaction_hash:'0xabc'});
  expect(seen.sent).toBe(1);
  ctx.provider.getClassHashAt=async()=>{seen.rpc++;return '0x998';};
  await expect(sponsorWalletManagement(signed(undefined,'0x32'),ctx)).rejects.toThrow('WRONG_CLASS');
  expect(seen.sent).toBe(1);expect(seen.debits).toBe(1);
  forgetRelayerNonce(ctx.relayer);
});

describe('moving funds to the new account (a sweep)',()=>{
  const legacyClass='0x999', identity='0x77', aud='kamui-test-aud';
  const recipient=accountAddress(aud,identity,classHash);
  const transfer=(token:string,to=recipient,amount=['0x5','0x0']):Call=>({contractAddress:token,entrypoint:'transfer',calldata:[to,...amount]});
  /** A legacy account whose user's new account is deployed with the current class. */
  function sweepContext(){
    const {ctx,seen}=context();
    ctx.knownClassHashes=[classHash,legacyClass];
    ctx.audiences={'https://accounts.google.com':aud};
    ctx.sweepTokens=[STRK_TOKEN,ETH_TOKEN,'0x1234'];
    const classes=new Map<bigint,string>([[BigInt(account),legacyClass],[BigInt(recipient),classHash]]);
    ctx.provider.getClassHashAt=async(address)=>{seen.rpc++;const found=classes.get(BigInt(address as string));if(!found)throw new RpcError({code:20,message:'Contract not found'} as any,'starknet_getClassHashAt',{});return found;};
    const inner=ctx.provider.callContract;
    ctx.provider.callContract=async(call)=>{if(call.entrypoint==='identity'){seen.rpc++;return[identity];}return inner(call);};
    return {ctx,seen,classes};
  }
  test('one transfer per listed token, to this user\'s new account, is paid like a management call and counted apart',async()=>{
    resetMetrics();
    const {ctx,seen}=sweepContext();
    const body=signed([transfer(STRK_TOKEN),transfer(ETH_TOKEN,recipient,['0x0','0x1']),transfer('0x1234')],'0x41');
    expect(parseWalletManagement(body,chainId,now).sweep).toEqual({recipient:BigInt(recipient),tokens:[BigInt(STRK_TOKEN),BigInt(ETH_TOKEN),0x1234n]});
    expect(await sponsorWalletManagement(body,ctx)).toEqual({transaction_hash:'0xabc'});
    expect(seen.sent).toBe(1);expect(seen.debits).toBe(1);
    expect(metrics.sponsor.get({budget:'wallet_sweep',decision:'sponsored'})).toBe(1);
    expect(metrics.sponsor.get({budget:'wallet',decision:'sponsored'})).toBe(0);
    forgetRelayerNonce(ctx.relayer);
  });
  test('a token outside the list is refused before any RPC; mixed, repeated, zero or two-recipient transfers are not a sweep',async()=>{
    const {ctx,seen}=sweepContext();
    await expect(sponsorWalletManagement(signed([transfer(STRK_TOKEN),transfer('0x4321')],'0x42'),ctx)).rejects.toThrow('SWEEP_TOKEN');
    expect(seen.rpc).toBe(0);
    for(const calls of [[transfer(STRK_TOKEN),revokeAllSessionsCall(account)],[transfer(STRK_TOKEN),transfer(STRK_TOKEN)],[transfer(STRK_TOKEN,recipient,['0x0','0x0'])],[transfer(STRK_TOKEN),transfer(ETH_TOKEN,'0x5')],[transfer(STRK_TOKEN,account)],[{contractAddress:STRK_TOKEN,entrypoint:'transfer',calldata:[recipient,'0x1']}]]) {
      expect(()=>parseWalletManagement(signed(calls,'0x43'),chainId,now)).toThrow('WALLET_CALL_NOT_ALLOWED');
    }
    expect(seen.rpc).toBe(0);expect(seen.debits).toBe(0);
  });
  test('the recipient may be an older account of this user upgraded to the current class, never one still on an older class',async()=>{
    const upgraded=accountAddress(aud,identity,'0x888');
    const setup=(runs:string,known=[classHash,legacyClass,'0x888'])=>{const made=sweepContext();made.ctx.knownClassHashes=known;made.classes.set(BigInt(upgraded),runs);return made;};
    const good=setup(classHash);
    expect(await sponsorWalletManagement(signed([transfer(STRK_TOKEN,upgraded)],'0x48'),good.ctx)).toEqual({transaction_hash:'0xabc'});
    forgetRelayerNonce(good.ctx.relayer);
    const stale=setup('0x888');
    await expect(sponsorWalletManagement(signed([transfer(STRK_TOKEN,upgraded)],'0x49'),stale.ctx)).rejects.toThrow('SWEEP_RECIPIENT');
    const unserved=setup(classHash,[classHash,legacyClass]);
    await expect(sponsorWalletManagement(signed([transfer(STRK_TOKEN,upgraded)],'0x4a'),unserved.ctx)).rejects.toThrow('SWEEP_RECIPIENT');
    for(const {seen} of [stale,unserved]) {expect(seen.estimated).toBe(0);expect(seen.sent).toBe(0);}
  });
  test('the recipient must be this user\'s deployed account on the current class, and the sender a legacy account',async()=>{
    const other=sweepContext();
    await expect(sponsorWalletManagement(signed([transfer(STRK_TOKEN,accountAddress(aud,'0x78',classHash))],'0x44'),other.ctx)).rejects.toThrow('SWEEP_RECIPIENT');
    const absent=sweepContext();absent.classes.delete(BigInt(recipient));
    await expect(sponsorWalletManagement(signed([transfer(STRK_TOKEN)],'0x45'),absent.ctx)).rejects.toThrow('SWEEP_RECIPIENT_NOT_DEPLOYED');
    const current=sweepContext();current.classes.set(BigInt(account),classHash);
    await expect(sponsorWalletManagement(signed([transfer(STRK_TOKEN)],'0x46'),current.ctx)).rejects.toThrow('SWEEP_FROM_CURRENT_CLASS');
    const otherAud=sweepContext();otherAud.ctx.audiences={'https://accounts.google.com':'someone-else'};
    await expect(sponsorWalletManagement(signed([transfer(STRK_TOKEN)],'0x47'),otherAud.ctx)).rejects.toThrow('SWEEP_RECIPIENT');
    for(const {seen} of [other,absent,current,otherAud]) {expect(seen.estimated).toBe(0);expect(seen.debits).toBe(0);expect(seen.sent).toBe(0);}
  });
});

test('an NFT transfer from a listed collection is paid and counted apart; any other is refused before any RPC',async()=>{
  resetMetrics();
  const {ctx,seen}=context();
  const send=(contractAddress:string):Call=>({contractAddress,entrypoint:'transfer_from',calldata:[account,'0x9','0x7','0x0']});
  // Off by default: no list, no payment.
  await expect(sponsorWalletManagement(signed([send('0x721')],'0x61'),ctx)).rejects.toThrow('NFT_COLLECTION');
  ctx.nftCollections=[{address:'0x721',standard:'erc721'}];
  await expect(sponsorWalletManagement(signed([send('0x722')],'0x62'),ctx)).rejects.toThrow('NFT_COLLECTION');
  expect(seen.rpc).toBe(0);expect(seen.debits).toBe(0);
  expect(await sponsorWalletManagement(signed([send('0x721')],'0x63'),ctx)).toEqual({transaction_hash:'0xabc'});
  expect(seen.debits).toBe(1);expect(seen.sent).toBe(1);
  expect(metrics.sponsor.get({budget:'wallet_nft',decision:'sponsored'})).toBe(1);
  expect(metrics.sponsor.get({budget:'wallet',decision:'sponsored'})).toBe(0);
  forgetRelayerNonce(ctx.relayer);
});

test('once an account has used up its NFT sends, another is refused before the send and a device change is still paid',async()=>{
  const {ctx,seen}=context();const {funding,memory}=durableMemory();
  ctx.funding=funding;ctx.nftCollections=[{address:'0x721',standard:'erc721'}];
  const transfer:Call={contractAddress:'0x721',entrypoint:'transfer_from',calldata:[account,'0x9','0x7','0x0']};
  for(const nonce of ['0x71','0x72','0x73']) await sponsorWalletManagement(signed([transfer],nonce),ctx);
  expect(await rejects(sponsorWalletManagement(signed([transfer],'0x74'),ctx))).toBe('429 ACCOUNT_NFT_FUNDING_CAP');
  expect(seen.sent).toBe(3);
  await sponsorWalletManagement(signed(undefined,'0x75'),ctx);
  expect(seen.sent).toBe(4);
  expect(memory.used('wallet',3_600_000)).toBe(4);
  forgetRelayerNonce(ctx.relayer);
});

test('the budget a request is paid from: removals and revocations have their own, and any other call in it goes to the wallet one',()=>{
  const own=(entrypoint:string,...calldata:string[]):Call=>({contractAddress:account,entrypoint,calldata});
  const budget=(...calls:Call[])=>parseWalletManagement(signed(calls),chainId,now).budget;
  const session=addSessionCall(account,{sessionPublicKey:'0x5',validUntil:now+3600,maxCalls:2,maxFeePerTx:0,scope:{kind:'contracts',calls:[{to:'0x789',entrypoint:'ping'}]}});
  expect(budget(removeOwnerCall(account,'0x5'))).toBe('removal');
  expect(budget(removeOwnerCall(account,'0x5'),removeOwnerCall(account,'0x6'))).toBe('removal');
  for(const call of [revokeSessionCall(account,'0x5'),revokeAllSessionsCall(account),own('cancel_registry_op','0x5'),own('cancel_guardians_op','0x5'),own('cancel_guardian_recovery'),own('cancel_override_recovery'),own('cancel_upgrade','0x5')]) expect(budget(call)).toBe('revocation');
  for(const calls of [[session],[addOwnerCall(account,'0x6',['0x7','0x8'])],[own('remove_spending_policy','0x5','0x987')],[removeOwnerCall(account,'0x5'),session],[revokeAllSessionsCall(account),session],[removeOwnerCall(account,'0x5'),revokeAllSessionsCall(account)]]) expect(budget(...calls)).toBeUndefined();
});

test('once session approvals have used up the account\'s changes, a device is still removed and the sessions are still revoked',async()=>{
  resetMetrics();
  const {ctx,seen}=context();
  const p=disabledFundingPolicy();p.global={...bound};p.operations.wallet={...bound,perAccountPerPeriod:2};
  const memory=new MemoryFunding(p);
  ctx.funding={durable:true,authorizeApp(){},debit:(r)=>memory.debit(r)};
  const approval=()=>[addSessionCall(account,{sessionPublicKey:'0x5',validUntil:now+3600,maxCalls:2,maxFeePerTx:0,scope:{kind:'contracts',calls:[{to:'0x789',entrypoint:'ping'}]}})];
  for(const nonce of ['0x81','0x82']) await sponsorWalletManagement(signed(approval(),nonce),ctx);
  expect(await rejects(sponsorWalletManagement(signed(approval(),'0x83'),ctx))).toBe('429 ACCOUNT_FUNDING_CAP');
  await sponsorWalletManagement(signed([removeOwnerCall(account,'0x5')],'0x84'),ctx);
  await sponsorWalletManagement(signed([revokeAllSessionsCall(account)],'0x85'),ctx);
  expect(seen.sent).toBe(4);
  for(const label of ['wallet_removal','wallet_revocation']) expect(metrics.sponsor.get({budget:label,decision:'sponsored'})).toBe(1);
  forgetRelayerNonce(ctx.relayer);
});

test('wrong chain/class, non-owner signature and used nonce never reach fee estimation',async()=>{
  for(const kind of ['chain','class','signature','nonce'] as const){
    const {ctx,seen}=context();
    if(kind==='chain')ctx.provider.getChainId=async()=> '0x534e5f4d41494e';
    if(kind==='class')ctx.provider.getClassHashAt=async()=> '0x999';
    if(kind==='signature')ctx.provider.callContract=async()=>['0x0'];
    if(kind==='nonce')ctx.provider.callContract=async(call)=>call.entrypoint==='is_valid_signature'?[shortStringFelt('VALID')]:['0x0'];
    await expect(sponsorWalletManagement(signed(),ctx)).rejects.toThrow();expect(seen.estimated).toBe(0);expect(seen.debits).toBe(0);expect(seen.sent).toBe(0);
  }
});

test('durable funding/restore guards and complete fee bounds are mandatory',async()=>{
  const {ctx,seen}=context();ctx.funding=undefined;
  await expect(sponsorWalletManagement(signed(),ctx)).rejects.toThrow('DURABLE_FUNDING_REQUIRED');expect(seen.rpc).toBe(0);
  ctx.funding=new MemoryFunding(disabledFundingPolicy());
  await expect(sponsorWalletManagement(signed(),ctx)).rejects.toThrow('DURABLE_FUNDING_REQUIRED');expect(seen.rpc).toBe(0);
  const guarded=context();guarded.ctx.assertPaidAvailable=()=>{throw Error('RESTORE_RECONCILIATION_REQUIRED');};
  await expect(sponsorWalletManagement(signed(),guarded.ctx)).rejects.toThrow('RESTORE_RECONCILIATION_REQUIRED');expect(guarded.seen.rpc).toBe(0);
  const partial=context();partial.ctx.relayer.estimateInvokeFee=async()=>({overall_fee:3n,resourceBounds:{l2_gas:bounds.l2_gas}} as any);
  await expect(sponsorWalletManagement(signed(),partial.ctx)).rejects.toThrow('SIGNED_FEE_BOUNDS_REQUIRED');expect(partial.seen.debits).toBe(0);expect(partial.seen.sent).toBe(0);
});

test('paid nonce identity binds chain/account/nonce despite changed calls/signature',()=>{
  const first=parseWalletManagement(signed(),chainId,now);
  expect(parseWalletManagement(signed([revokeSessionCall(account,'0x5')],'0x1',['0x7','0x8']),chainId,now).debitId).toBe(first.debitId);
  expect(parseWalletManagement(signed(undefined,'0x2'),chainId,now).debitId).not.toBe(first.debitId);
  expect(parseWalletManagement(signed(),shortStringFelt('SN_MAIN'),now).debitId).not.toBe(first.debitId);
});

const rpcError=(code:number,data?:unknown)=>new RpcError({code,message:'gateway',...(data===undefined?{}:{data})} as any,'starknet_addInvokeTransaction',{});
const rejects=(p:Promise<unknown>)=>p.then(()=>'ok',(e:{status?:number;message:string})=>`${e.status ?? ''} ${e.message}`.trim());
/** A durable-looking controller over MemoryFunding, so release and the paid nonce reservation are real. */
function durableMemory(){
  const p=disabledFundingPolicy();p.global={...bound};p.operations.wallet={...bound};
  const memory=new MemoryFunding(p);const released:Pick<FundingDebit,'kind'|'id'>[]=[];
  return {released,memory,funding:{durable:true,authorizeApp(){},debit:(r:FundingDebit)=>memory.debit(r),release:async(r:Pick<FundingDebit,'kind'|'id'>)=>{released.push(r);await memory.release(r);}}};
}

test('the account\'s refusal at the estimate is REVERTED with its reason, and nothing is debited',async()=>{
  const {ctx,seen}=context();
  ctx.relayer.estimateInvokeFee=async()=>{seen.estimated++;throw rpcError(41,"Transaction execution error: 0x1 ('Owners: already an owner')");};
  expect(await rejects(sponsorWalletManagement(signed(),ctx))).toBe('400 REVERTED: Owners: already an owner');
  ctx.relayer.estimateInvokeFee=async()=>{seen.estimated++;throw rpcError(52);};
  expect(await rejects(sponsorWalletManagement(signed(),ctx))).toBe('503 RELAYER_BUSY');
  const previous=setLogSink(()=>{});
  try {
    ctx.relayer.estimateInvokeFee=async()=>{seen.estimated++;throw rpcError(54);};
    expect(await rejects(sponsorWalletManagement(signed(),ctx))).toBe('503 RELAYER_UNFUNDED');
  } finally {setLogSink(previous);}
  // The node's own failure is left to the route wrapper (RPC_ERROR).
  ctx.relayer.estimateInvokeFee=async()=>{seen.estimated++;throw rpcError(63);};
  await expect(sponsorWalletManagement(signed(),ctx)).rejects.toBeInstanceOf(RpcError);
  expect(seen.estimated).toBe(4);expect(seen.debits).toBe(0);expect(seen.sent).toBe(0);
});

test('after the debit, only a relayer nonce the gateway refused releases the paid nonce reservation',async()=>{
  resetMetrics();
  const {ctx,seen}=context();const {funding,memory,released}=durableMemory();ctx.funding=funding;
  const parsed=parseWalletManagement(signed(),chainId,now);
  ctx.relayer.execute=async()=>{seen.sent++;throw rpcError(52);};
  expect(await rejects(sponsorWalletManagement(signed(),ctx))).toBe('503 RELAYER_BUSY');
  expect(released).toEqual([{kind:'wallet',id:parsed.debitId}]);
  expect(memory.used('wallet',3_600_000)).toBe(0);
  expect(metrics.sponsor.get({budget:'wallet_revocation',decision:'relayer_busy'})).toBe(1);
  // The same signed payload can be paid again, and now goes through.
  ctx.relayer.execute=async()=>{seen.sent++;return{transaction_hash:'0xabc'};};
  expect(await sponsorWalletManagement(signed(),ctx)).toEqual({transaction_hash:'0xabc'});
  expect(memory.used('wallet',3_600_000)).toBe(1);
  expect(seen.sent).toBe(2);
});

test('after the debit, a gateway UNEXPECTED_ERROR the chain does not know releases the debit and the nonce',async()=>{
  resetMetrics();
  const {ctx}=context();const {funding,memory,released}=durableMemory();ctx.funding=funding;
  const parsed=parseWalletManagement(signed(),chainId,now);
  ctx.poolProbe={attempts:2,intervalMs:0,sleep:async()=>{}};
  const signedNonces:unknown[]=[];
  (ctx.relayer as any).getNonce=async()=>7n;
  (ctx.relayer as any).getSignedTransaction=async(_call:unknown,details:{nonce?:bigint})=>{signedNonces.push(details.nonce);return{...fixture.transaction};};
  let broadcastError:Error|null=rpcError(63,'upstream_write_rejected');
  ctx.provider.invokeSignedTx=async(tx:any)=>{if(broadcastError)throw broadcastError;return{transaction_hash:signedTransactionHash(tx,chainId)};};
  ctx.provider.getTransactionStatus=async()=>{throw rpcError(29);};
  const previous=setLogSink(()=>{});
  try {expect(await rejects(sponsorWalletManagement(signed(),ctx))).toBe('503 RELAYER_BUSY');} finally {setLogSink(previous);}
  expect(released).toEqual([{kind:'wallet',id:parsed.debitId}]);
  expect(memory.used('wallet',3_600_000)).toBe(0);
  expect(metrics.sponsor.get({budget:'wallet_revocation',decision:'relayer_busy'})).toBe(1);
  broadcastError=null;
  expect(await sponsorWalletManagement(signed(),ctx)).toEqual({transaction_hash:fixture.transaction_hash});
  expect(signedNonces).toEqual([7n,7n]);
  forgetRelayerNonce(ctx.relayer);
});

test('after the debit, relayer validation and funding failures and uncertain submissions stay debited',async()=>{
  resetMetrics();
  for(const [error,expected,decision] of [
    [rpcError(55,"Transaction validation error: ('Kamui: invalid signature')"),'503 RELAYER_VALIDATION_FAILED','relayer_validation_failed'],
    [rpcError(59),'502 WALLET_SUBMISSION_UNCERTAIN','failed'],
    [rpcError(63),'502 WALLET_SUBMISSION_UNCERTAIN','failed'],
    [rpcError(54),'503 RELAYER_UNFUNDED','relayer_unfunded'],
  ] as const){
    const {ctx}=context();const {funding,memory,released}=durableMemory();ctx.funding=funding;
    ctx.relayer.execute=async()=>{throw error;};
    const previous=setLogSink(()=>{});
    try {expect(await rejects(sponsorWalletManagement(signed(),ctx))).toBe(expected);} finally {setLogSink(previous);}
    expect(released).toEqual([]);
    expect(memory.used('wallet',3_600_000)).toBe(1);
    expect(await rejects(sponsorWalletManagement(signed(),ctx))).toBe('409 FUNDING_ALREADY_DEBITED');
    expect(metrics.sponsor.get({budget:'wallet_revocation',decision})).toBeGreaterThanOrEqual(1);
  }
});

const url=process.env.KAMUI_TEST_POSTGRES_URL;
describe.skipIf(!url)('PostgreSQL wallet accounting',()=>{
  async function withDatabase(work:(sql:SQL,second:SQL)=>Promise<void>){
    const schema='kamui_wallet_'+randomUUID().replaceAll('-','');const admin=new SQL(url!);let sql:SQL|undefined,second:SQL|undefined;
    try{await admin.unsafe(`CREATE SCHEMA ${schema}`);sql=new SQL(url!,{max:3,connection:{search_path:schema}});second=new SQL(url!,{max:3,connection:{search_path:schema}});await sql.unsafe(FUNDING_SCHEMA_SQL);await sql`UPDATE funding_control SET paused=false WHERE key='global'`;await work(sql,second);}
    finally{await sql?.close();await second?.close();await admin.unsafe(`DROP SCHEMA ${schema} CASCADE`);await admin.close();}
  }
  test('old policies disable wallet; lost submission remains spent across a new store',async()=>{
    await withDatabase(async(sql,second)=>{
      const p=disabledFundingPolicy();p.global={...bound};p.operations.sponsor={...bound};p.operations.deployment={...bound};p.operations.recovery={...bound};
      const old=JSON.parse(JSON.stringify(p,(_,v)=>typeof v==='bigint'?v.toString():v));delete old.operations.wallet;
      expect(parseFundingPolicy(old).operations.wallet!.txPerPeriod).toBe(0);
      const a=context();a.ctx.funding=new PostgresFunding(sql,parseFundingPolicy(old));
      await expect(sponsorWalletManagement(signed(),a.ctx)).rejects.toThrow('FUNDING_DISABLED');expect(a.seen.sent).toBe(0);
      p.operations.wallet={...bound};a.ctx.funding=new PostgresFunding(sql,p);a.ctx.relayer.execute=async()=>{a.seen.sent++;throw Error('LOST_RESPONSE');};
      await expect(sponsorWalletManagement(signed(),a.ctx)).rejects.toThrow('LOST_RESPONSE');
      const b=context();b.ctx.funding=new PostgresFunding(second,p);
      await expect(sponsorWalletManagement(signed([revokeSessionCall(account,'0x5')]),b.ctx)).rejects.toThrow('FUNDING_ALREADY_DEBITED');
      expect(a.seen.sent).toBe(1);expect(b.seen.sent).toBe(0);
      const rows:{kind:string;app:string}[]=await sql`SELECT kind,app FROM funding_debits`;
      expect(rows).toEqual([{kind:'wallet',app:'revocation'}]);
    });
  });
  test('concurrent changed payloads with one nonce can cause only one paid attempt',async()=>{
    await withDatabase(async(sql,second)=>{
      const p=disabledFundingPolicy();p.global={...bound};p.operations.wallet={...bound};
      const a=context(),b=context();a.ctx.funding=new PostgresFunding(sql,p);b.ctx.funding=new PostgresFunding(second,p);
      const attempts=await Promise.allSettled(Array.from({length:12},(_,i)=>sponsorWalletManagement(signed([revokeSessionCall(account,'0x'+(i+1).toString(16))]),i%2?a.ctx:b.ctx)));
      expect(attempts.filter(r=>r.status==='fulfilled')).toHaveLength(1);
      expect(a.seen.sent+b.seen.sent).toBe(1);
      expect(Number((await sql`SELECT COUNT(*) AS n FROM funding_debits`)[0].n)).toBe(1);
    });
  });
  test('external wallet spending requires opt-in and never falls back after uncertainty',async()=>{
    await withDatabase(async(sql,second)=>{
      const p=disabledFundingPolicy();p.global={...bound};p.operations.wallet={...bound};
      const a=context();a.ctx.funding=new PostgresFunding(sql,p);let externalSends=0;
      a.ctx.relayer.execute=async()=>{throw Error('LOCAL_FALLBACK_FORBIDDEN');};
      a.ctx.paymaster={prepare(){throw Error('SIGNED_PAYLOAD_ALREADY_DECODED');},execute:async()=>{externalSends++;throw Error('EXTERNAL_RESPONSE_LOST');}};
      await expect(sponsorWalletManagement(signed(),a.ctx)).rejects.toThrow('EXTERNAL_SPENDING_CONTROLS_REQUIRED');
      expect(externalSends).toBe(0);
      p.allowExternalPaymaster=true;
      await expect(sponsorWalletManagement(signed(),a.ctx)).rejects.toThrow('EXTERNAL_RESPONSE_LOST');
      a.ctx.funding=new PostgresFunding(second,p);
      await expect(sponsorWalletManagement(signed(),a.ctx)).rejects.toThrow('FUNDING_ALREADY_DEBITED');
      expect(externalSends).toBe(1);
      expect((await sql`SELECT external FROM funding_debits`)[0].external).toBe(true);
    });
  });
  test('a restore block after debit prevents sending and retains conservative accounting',async()=>{
    await withDatabase(async sql=>{
      const p=disabledFundingPolicy();p.global={...bound};p.operations.wallet={...bound};
      const a=context();let blocked=false;const funding=new PostgresFunding(sql,p);
      a.ctx.assertPaidAvailable=()=>{if(blocked)throw Error('RESTORE_RECONCILIATION_REQUIRED');};
      a.ctx.funding={authorizeApp(){throw Error('NOT_APP');},debit:async request=>{await funding.debit(request);blocked=true;}};
      await expect(sponsorWalletManagement(signed(),a.ctx)).rejects.toThrow('RESTORE_RECONCILIATION_REQUIRED');
      expect(a.seen.sent).toBe(0);
      expect(Number((await sql`SELECT COUNT(*) AS n FROM funding_debits`)[0].n)).toBe(1);
    });
  });
  test('a malformed submission answer is uncertain and keeps its paid nonce reservation',async()=>{
    await withDatabase(async sql=>{
      const p=disabledFundingPolicy();p.global={...bound};p.operations.wallet={...bound};
      const a=context();a.ctx.funding=new PostgresFunding(sql,p);
      a.ctx.relayer.execute=async()=>({transaction_hash:'NOT_A_HASH_PRIVATE_FIXTURE'});
      await expect(sponsorWalletManagement(signed(),a.ctx)).rejects.toThrow('WALLET_SUBMISSION_UNCERTAIN');
      await expect(sponsorWalletManagement(signed(),a.ctx)).rejects.toThrow('FUNDING_ALREADY_DEBITED');
      expect(Number((await sql`SELECT COUNT(*) AS n FROM funding_debits`)[0].n)).toBe(1);
    });
  });
  test('CHECK migration retains old rows and operator pause state',async()=>{
    await withDatabase(async(sql)=>{
      await sql.unsafe("ALTER TABLE funding_debits DROP CONSTRAINT funding_debits_kind_check;ALTER TABLE funding_debits ADD CONSTRAINT funding_debits_kind_check CHECK(kind IN ('sponsor','deployment','recovery'))");
      await sql`INSERT INTO funding_debits(id,kind,account,fee,created_at,external) VALUES ('old','recovery','0x1',1,1,false)`;
      await sql.unsafe(FUNDING_V3_MIGRATION_SQL);
      await sql`INSERT INTO funding_debits(id,kind,account,fee,created_at,external) VALUES ('wallet-fixture','wallet','0x1',1,1,false)`;
      expect((await sql`SELECT COUNT(*)::int AS n FROM funding_debits`)[0].n).toBe(2);
      expect((await sql`SELECT paused FROM funding_control WHERE key='global'`)[0].paused).toBe(false);
    });
  });
});

test('the verifier registry calls are management calls: propose, execute and cancel with exact shapes',()=>{
  const kind=OWNER_KINDS.EIP191_SECP256K1, classHash='0x4d2', opId='0x77';
  const ok:Call[]=[
    {contractAddress:account,entrypoint:'propose_verifier_class',calldata:[kind,classHash]},
    {contractAddress:account,entrypoint:'execute_verifier_class',calldata:[opId,kind,classHash]},
    {contractAddress:account,entrypoint:'cancel_registry_op',calldata:[opId]},
  ];
  expect(parseWalletManagement(signed(ok),chainId,now).request.account).toBe(account);
  const badCalldata:[string,string[]][]=[
    ['propose_verifier_class',[kind]],['propose_verifier_class',['0x0',classHash]],['propose_verifier_class',[kind,'0x0']],['propose_verifier_class',[kind,'0x'+(1n<<251n).toString(16)]],
    ['execute_verifier_class',[kind,classHash]],['execute_verifier_class',['0x0',kind,classHash]],['execute_verifier_class',[opId,kind,classHash,'0x1']],
    ['cancel_registry_op',[]],['cancel_registry_op',['0x0']],['cancel_registry_op',[opId,opId]],
    ['propose_remove_verifier_class',[kind]],['execute_remove_verifier_class',[opId,kind]],
  ];
  for(const [entrypoint,calldata] of badCalldata) expect(()=>parseWalletManagement(signed([{contractAddress:account,entrypoint,calldata}]),chainId,now)).toThrow('WALLET_CALL_NOT_ALLOWED');
  // A proposal aimed at another contract is refused like any other management call.
  expect(()=>parseWalletManagement(signed([{contractAddress:'0x999',entrypoint:'propose_verifier_class',calldata:[kind,classHash]}]),chainId,now)).toThrow('WALLET_CALL_NOT_ALLOWED');
});

test('the guardian set and the veto are management calls; recovery initiation and finalization are not',()=>{
  const kind=OWNER_KINDS.STARK_SNIP12, pubkey=['0x11','0x22'], opId='0x77';
  const ok:Call[]=[
    {contractAddress:account,entrypoint:'propose_add_guardian',calldata:[kind,'0x2',...pubkey,'0x1']},
    {contractAddress:account,entrypoint:'execute_add_guardian',calldata:[opId,kind,'0x2',...pubkey,'0x1']},
    {contractAddress:account,entrypoint:'propose_remove_guardian',calldata:['0x0']},
    {contractAddress:account,entrypoint:'execute_remove_guardian',calldata:[opId,'0x3']},
    {contractAddress:account,entrypoint:'propose_guardian_threshold',calldata:['0x2']},
    {contractAddress:account,entrypoint:'execute_guardian_threshold',calldata:[opId,'0x2']},
    {contractAddress:account,entrypoint:'cancel_guardians_op',calldata:[opId]},
    {contractAddress:account,entrypoint:'cancel_guardian_recovery',calldata:[]},
  ];
  expect(parseWalletManagement(signed(ok),chainId,now).request.account).toBe(account);
  const badCalldata:[string,string[]][]=[
    ['propose_add_guardian',[kind,'0x2',...pubkey]],['propose_add_guardian',[kind,'0x2',...pubkey,'0x0']],['propose_add_guardian',[kind,'0x2','0x0','0x0','0x1']],['propose_add_guardian',['0x0','0x2',...pubkey,'0x1']],['propose_add_guardian',[kind,'0x9',...pubkey,'0x1']],['propose_add_guardian',[kind,'0x2',...pubkey,'0x100']],
    ['execute_add_guardian',[kind,'0x2',...pubkey,'0x1']],['execute_add_guardian',['0x0',kind,'0x2',...pubkey,'0x1']],
    ['propose_remove_guardian',[]],['propose_remove_guardian',['0x1','0x2']],['execute_remove_guardian',['0x0','0x1']],['execute_remove_guardian',[opId]],
    ['propose_guardian_threshold',['0x0']],['propose_guardian_threshold',['0x100']],['execute_guardian_threshold',[opId,'0x0']],['execute_guardian_threshold',['0x0','0x2']],
    ['cancel_guardians_op',[]],['cancel_guardians_op',['0x0']],['cancel_guardian_recovery',['0x1']],
    ['initiate_guardian_recovery',[kind,'0x1','0x5','0x6a4f','0x0']],['finalize_guardian_recovery',[kind,'0x1','0x5']],['clear_expired_guardian_recovery',[]],
  ];
  for(const [entrypoint,calldata] of badCalldata) expect(()=>parseWalletManagement(signed([{contractAddress:account,entrypoint,calldata}]),chainId,now)).toThrow('WALLET_CALL_NOT_ALLOWED');
});

test('cancelling a pending recovery is paid for the account itself, with no data', async () => {
  const cancel = (to: string, calldata: string[] = []) => signed([{ contractAddress: to, entrypoint: 'cancel_override_recovery', calldata }]);
  const { ctx, seen } = context();
  for (const refused of [cancel(account, ['0x1']), cancel('0x999')]) {
    await expect(sponsorWalletManagement(refused, ctx)).rejects.toThrow('WALLET_CALL_NOT_ALLOWED');
  }
  expect(seen.rpc).toBe(0); expect(seen.debits).toBe(0); expect(seen.sent).toBe(0);
  expect(await sponsorWalletManagement(cancel(account), ctx)).toEqual({ transaction_hash: '0xabc' });
  expect(seen.debits).toBe(1); expect(seen.sent).toBe(1);
});

test('the relayer signs, checks against the ceiling and debits the wallet margins, not starknet.js\'s 50 percent',async()=>{
  // The node consumed 100 units at a unit price of 200 for each resource; starknet.js hands back 150 and 300.
  const {ctx,seen}=context();
  let sentDetails:any;const debits:bigint[]=[];
  const node={max_amount:150n,max_price_per_unit:300n};
  ctx.relayer.estimateInvokeFee=async(_call,details)=>{seen.estimated++;seen.details=details;return{overall_fee:3n*150n*300n,resourceBounds:{l1_gas:node,l2_gas:node,l1_data_gas:node}} as any;};
  ctx.relayer.execute=async(_call,details)=>{seen.sent++;sentDetails=details;return{transaction_hash:'0xabc'};};
  ctx.funding={authorizeApp(){throw Error('NOT_APP');},debit:async(request)=>{debits.push(request.maxFee);}};
  expect(await sponsorWalletManagement(signed(),ctx)).toEqual({transaction_hash:'0xabc'});
  // 15 percent on amounts (115) and 25 percent on prices (250), for every resource; still a zero tip.
  const wallet={max_amount:115n,max_price_per_unit:250n};
  expect(sentDetails.resourceBounds).toEqual({l1_gas:wallet,l2_gas:wallet,l1_data_gas:wallet});
  expect(sentDetails.tip).toBe(0n);
  expect(debits).toEqual([3n*115n*250n]);
  // The operator's margins replace the defaults.
  ctx.feeMargins={amountPercent:0,pricePercent:50};
  expect(await sponsorWalletManagement(signed(undefined,'0x2'),ctx)).toEqual({transaction_hash:'0xabc'});
  expect(sentDetails.resourceBounds.l2_gas).toEqual({max_amount:100n,max_price_per_unit:300n});
  expect(debits[1]).toBe(3n*100n*300n);
  // The per-transaction ceiling sees the re-margined worst case: 86,250 fits under 90,000 where starknet.js's 135,000 would not.
  ctx.feeMargins=undefined;
  const p=disabledFundingPolicy();p.global={...bound,maxFeePerTx:90_000n,maxFeePerPeriod:900_000n,perAccountMaxFeePerPeriod:900_000n};p.operations.wallet={...p.global};
  const memory=new MemoryFunding(p);ctx.funding={durable:true,authorizeApp(){},debit:(r:FundingDebit)=>memory.debit(r)};
  expect(await sponsorWalletManagement(signed(undefined,'0x3'),ctx)).toEqual({transaction_hash:'0xabc'});
  p.operations.wallet={...p.global,maxFeePerTx:86_249n};
  expect(await rejects(sponsorWalletManagement(signed(undefined,'0x4'),ctx))).toBe('402 FUNDING_FEE_CEILING');
  expect(seen.sent).toBe(3);
});

test('session grants above the operator ceilings are refused before RPC or debit; the keychain\'s zero-fee grant passes',async()=>{
  const {ctx,seen}=context();
  const grant=(validUntil:number,maxCalls:number,maxFeePerTx:bigint)=>[addSessionCall(account,{sessionPublicKey:'0x5',validUntil,maxCalls,maxFeePerTx,scope:{kind:'contracts',calls:[{to:'0x789',entrypoint:'ping'}]}})];
  const month=30*24*3600,strk=10n**18n;
  for(const [calls,code] of [
    [grant(now+month+1,200,0n),'WALLET_SESSION_TOO_LONG'],
    [grant(now+3600,10_001,0n),'WALLET_SESSION_TOO_MANY_CALLS'],
    [grant(now+3600,200,5n*strk+1n),'WALLET_SESSION_FEE_TOO_HIGH'],
  ] as const) expect(await rejects(sponsorWalletManagement(signed(calls),ctx))).toBe(`400 ${code}`);
  expect(seen.rpc).toBe(0);expect(seen.debits).toBe(0);expect(seen.sent).toBe(0);
  expect(await sponsorWalletManagement(signed(grant(now+month,10_000,5n*strk)),ctx)).toEqual({transaction_hash:'0xabc'});
  // The operator's ceilings replace the defaults; a zero fee passes even a zero fee ceiling.
  ctx.sessionCeilings={maxLifetimeSeconds:3600,maxFeeFri:0n,maxCalls:200};
  expect(await rejects(sponsorWalletManagement(signed(grant(now+3601,200,0n),'0x2'),ctx))).toBe('400 WALLET_SESSION_TOO_LONG');
  expect(await rejects(sponsorWalletManagement(signed(grant(now+3600,201,0n),'0x3'),ctx))).toBe('400 WALLET_SESSION_TOO_MANY_CALLS');
  expect(await rejects(sponsorWalletManagement(signed(grant(now+3600,200,1n),'0x4'),ctx))).toBe('400 WALLET_SESSION_FEE_TOO_HIGH');
  expect(await sponsorWalletManagement(signed(grant(now+3600,200,0n),'0x5'),ctx)).toEqual({transaction_hash:'0xabc'});
  expect(seen.sent).toBe(2);
});
