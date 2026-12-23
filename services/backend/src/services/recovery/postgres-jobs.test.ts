import { describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { randomUUID } from 'node:crypto';
import { PostgresRecoveryJobs, RECOVERY_POSTGRES_SCHEMA } from './postgres-store';
import { digest, type JobRequest, type RecoveryJournal, type RecoveryStatus } from './jobs';
import { forgetRelayerNonce, journaledTransaction, signedMaxFee } from './transaction';
import { makeProvider } from '../../env';
import { disabledFundingPolicy, FUNDING_SCHEMA_SQL, PostgresFunding } from '../sponsor/funding';
import { setLogSink } from '../../log';
import { RpcError } from 'starknet';
import { DROP_CONFIRM_MS } from './job-runner';
import fixture from './fixtures/invoke-v3.json';

const url = process.env.KAMUI_TEST_POSTGRES_URL;
const id = (n: number) => '0x' + n.toString(16).padStart(62, '0');
const request: JobRequest = { account:'0x1', operation:'relay', payload:{ proof:'PROOF_NOT_FOR_DATABASE', signature:['SIGNATURE_NOT_FOR_DATABASE'] } };
const result = { address:'0x1', identity:'0x7', transaction_hash:'0x8' };
const failure = () => ({ status:502, error:'UPSTREAM_UNAVAILABLE' });
const never = () => new Promise<typeof result>(() => {});
const receipt = (status = 'SUCCEEDED', finality = 'ACCEPTED_ON_L2') => ({ getTransactionReceipt:async () => ({ finality_status:finality, execution_status:status }) }) as any;
async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await Bun.sleep(5);
  }
  throw Error('TEST_JOB_TIMEOUT');
}
async function withDatabase(work:(sql:SQL, second:SQL) => Promise<void>) {
  const schema = 'kamui_recovery_' + randomUUID().replaceAll('-','');
  const admin = new SQL(url!, {max:1});
  let first:SQL|undefined, second:SQL|undefined;
  try {
    await admin.unsafe(`CREATE SCHEMA "${schema}"`);
    first = new SQL(url!,{max:5,connection:{search_path:schema}});
    second = new SQL(url!,{max:5,connection:{search_path:schema}});
    await first.unsafe(RECOVERY_POSTGRES_SCHEMA);
    await work(first,second);
  } finally {
    await first?.close(); await second?.close();
    await admin.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); await admin.close();
  }
}

test('an asynchronous intent commit finishes before broadcast and rejection prevents sending', async () => {
  let sends=0, commit!:()=>void;
  const gate = new Promise<void>(resolve=>{commit=resolve;});
  const ctx:any = { relayer:{estimateInvokeFee: async () => ({ overall_fee: 6n, resourceBounds: { l1_gas: { max_amount: 1n, max_price_per_unit: 1n }, l2_gas: { max_amount: 2n, max_price_per_unit: 2n }, l1_data_gas: { max_amount: 1n, max_price_per_unit: 1n } } }), getSignedTransaction:async()=>fixture.transaction}, provider:{getChainId:async()=>fixture.chainId,invokeSignedTx:async()=>{sends++;return {transaction_hash:fixture.transaction_hash};}} };
  const work = journaledTransaction(ctx,{contractAddress:'0x1',entrypoint:'recover'}, {}, {beforeSend:async()=>{await gate;}},'recover',result);
  await Bun.sleep(5); expect(sends).toBe(0);
  commit(); await work; expect(sends).toBe(1);
  await expect(journaledTransaction(ctx,{contractAddress:'0x1',entrypoint:'recover'},{},{beforeSend:async()=>{throw Error('COMMIT_FAILED');}},'recover',result)).rejects.toThrow('COMMIT_FAILED');
  expect(sends).toBe(1);
});

test('a journaled transaction signs with the shared relayer nonce and hands it back when nothing was sent', async () => {
  const nonces: unknown[] = [];
  let reject = false;
  const relayer = { getNonce: async () => 4n, estimateInvokeFee: async () => ({ overall_fee: 6n, resourceBounds: { l1_gas: { max_amount: 1n, max_price_per_unit: 1n }, l2_gas: { max_amount: 2n, max_price_per_unit: 2n }, l1_data_gas: { max_amount: 1n, max_price_per_unit: 1n } } }), getSignedTransaction: async (_call: unknown, details: { nonce?: bigint }) => { nonces.push(details.nonce); return fixture.transaction; } };
  const ctx: any = { relayer, provider: { getChainId: async () => fixture.chainId, invokeSignedTx: async () => { if (reject) throw new RpcError({ code: 55, message: 'Account validation failed' } as any, 'starknet_addInvokeTransaction', {}); return { transaction_hash: fixture.transaction_hash }; } } };
  const journal = { beforeSend: async () => {} };
  await journaledTransaction(ctx, { contractAddress: '0x1', entrypoint: 'recover' }, {}, journal, 'recover', result);
  await journaledTransaction(ctx, { contractAddress: '0x1', entrypoint: 'recover' }, {}, journal, 'prepare', result);
  // The journal refused to record: nothing was sent, the nonce is handed back.
  await expect(journaledTransaction(ctx, { contractAddress: '0x1', entrypoint: 'recover' }, {}, { beforeSend: async () => { throw Error('COMMIT_FAILED'); } }, 'recover', result)).rejects.toThrow('COMMIT_FAILED');
  // The gateway refused the transaction: not in the pool, the nonce is handed back.
  reject = true;
  await expect(journaledTransaction(ctx, { contractAddress: '0x1', entrypoint: 'recover' }, {}, journal, 'recover', result)).rejects.toThrow('Account validation failed');
  reject = false;
  await journaledTransaction(ctx, { contractAddress: '0x1', entrypoint: 'recover' }, {}, journal, 'recover', result);
  expect(nonces).toEqual([4n, 5n, 6n, 6n, 6n]);
  forgetRelayerNonce(relayer);
});

describe.skipIf(!url)('PostgreSQL recovery jobs (explicit disposable database)',()=>{
  test('retries execute once, concurrent account/quota admission is atomic, and payloads/capabilities are absent',async()=>{
    await withDatabase(async(sql,second)=>{
      const jobs=await PostgresRecoveryJobs.create(sql,{binding:'test-chain:class',maxActive:1});
      let runs=0;
      await Promise.all(Array.from({length:12},()=>jobs.submit(id(1),request,async()=>{runs++;return never();},failure)));
      await Bun.sleep(10); expect(runs).toBe(1);
      await expect(jobs.submit(id(1),{...request,payload:{}},never,failure)).rejects.toThrow('JOB_CONFLICT');
      await expect(jobs.submit(id(2),{...request,account:'0x2'},never,failure)).rejects.toThrow('RECOVERY_JOBS_FULL');
      const alternate=await PostgresRecoveryJobs.create(second,{binding:'test-chain:class'});
      await expect(alternate.submit(id(2),request,never,failure)).rejects.toThrow('IN_PROGRESS');
      const rows=await sql`SELECT * FROM recovery_jobs`;
      const bytes=JSON.stringify(rows);
      expect(rows[0].id).toBe(digest(id(1)));
      for(const privateValue of [id(1),'PROOF_NOT_FOR_DATABASE','SIGNATURE_NOT_FOR_DATABASE']) expect(bytes).not.toContain(privateValue);
      expect(await jobs.hasSubmission(id(1),request)).toBe(true);
      await expect(jobs.status(id(99))).rejects.toThrow('RECOVERY_JOB_NOT_FOUND');
    });
  });

  test('independent connection admissions cannot exceed global limits or duplicate an account',async()=>{
    await withDatabase(async(sql,second)=>{
      const a=await PostgresRecoveryJobs.create(sql,{binding:'chain:class',maxActive:1});
      const b=await PostgresRecoveryJobs.create(second,{binding:'chain:class',maxActive:1});
      const attempts=await Promise.allSettled(Array.from({length:12},(_,n)=>(n%2?a:b).submit(id(n+1),{...request,account:'0x'+(n+1).toString(16)},never,failure)));
      expect(attempts.filter(x=>x.status==='fulfilled')).toHaveLength(1);
      expect(Number((await sql`SELECT COUNT(*) AS n FROM recovery_jobs WHERE finished_at IS NULL`)[0].n)).toBe(1);
    });
  });

  test('terminal results survive a new store and retention never expires uncertain intents',async()=>{
    await withDatabase(async(sql,second)=>{
      let now=100;
      const jobs=await PostgresRecoveryJobs.create(sql,{binding:'chain:class',now:()=>now,retentionMs:10});
      await jobs.submit(id(1),request,async()=>result,failure);
      await until(async () => (await jobs.status(id(1))).status === 'succeeded');
      const reopened=await PostgresRecoveryJobs.create(second,{binding:'chain:class',now:()=>now,retentionMs:10});
      expect(await reopened.status(id(1))).toEqual({status:'succeeded',result});
      now=110; await expect(reopened.status(id(1))).rejects.toThrow('RECOVERY_JOB_NOT_FOUND');
      let committed!:()=>void;
      const intentCommitted=new Promise<void>(resolve=>{committed=resolve;});
      await jobs.submit(id(2),request,async journal=>{await journal.beforeSend({...result,kind:'recover',sender_address:'0xa',nonce:'0x4'});committed();return never();},failure);
      await intentCommitted; now=999999999;
      await reopened.reconcile({getTransactionReceipt:async()=>{throw Error('unavailable');}} as any);
      expect(await reopened.status(id(2))).toEqual({status:'running',phase:'reconciling',transaction_hash:result.transaction_hash});
      await expect(reopened.assertAccountAvailable(request.account)).rejects.toThrow('IN_PROGRESS');
      await reopened.reconcile(receipt());
      expect(await reopened.status(id(2))).toEqual({status:'succeeded',result});
    });
  });

  test('orphaned pre-intent work fails safely; only accepted receipts settle journaled recovery',async()=>{
    await withDatabase(async(sql,second)=>{
      const jobs=await PostgresRecoveryJobs.create(sql,{binding:'chain:class'});
      await jobs.submit(id(1),request,never,failure);
      const restart=await PostgresRecoveryJobs.create(second,{binding:'chain:class'});
      await restart.reconcile(receipt());
      expect(await restart.status(id(1))).toEqual({status:'failed',error:'RECOVERY_INTERRUPTED',httpStatus:409});
      for(const kind of ['recover','prepare','deploy'] as const) {
        const n={recover:2,prepare:3,deploy:4}[kind];
        let ready!:()=>void; const persisted=new Promise<void>(resolve=>{ready=resolve;});
        await jobs.submit(id(n),request,async journal=>{await journal.beforeSend({...result,kind});ready();return never();},failure);
        await persisted;
        await restart.reconcile(receipt('SUCCEEDED','PRE_CONFIRMED'),id(n));
        expect((await restart.status(id(n))).status).toBe('running');
        await restart.reconcile(receipt(),id(n));
        expect((await restart.status(id(n))).status).toBe(kind==='deploy'?'failed':'succeeded');
      }
      let ready!:()=>void;const persisted=new Promise<void>(resolve=>{ready=resolve;});
      await jobs.submit(id(5),request,async journal=>{await journal.beforeSend({...result,kind:'recover'});ready();return never();},failure);await persisted;
      await restart.reconcile(receipt('REVERTED'),id(5));
      expect(await restart.status(id(5))).toEqual({status:'failed',error:'RECOVERY_REVERTED',httpStatus:400,transaction_hash:result.transaction_hash});
    });
  });

  test.each(['refused', 'transport failure', 'debit release failure'] as const)(
    'single-attempt invoke through starknet.js preserves the journal and funding invariants (%s)',
    async outcome => {
      await withDatabase(async (sql, second) => {
        await sql.unsafe(FUNDING_SCHEMA_SQL);
        const fee = signedMaxFee(fixture.transaction as Parameters<typeof signedMaxFee>[0]);
        const policy = disabledFundingPolicy();
        policy.global = policy.operations.recovery = {
          periodSeconds: 3600, txPerPeriod: 2, perAccountPerPeriod: 2,
          maxFeePerTx: fee, maxFeePerPeriod: 2n * fee, perAccountMaxFeePerPeriod: 2n * fee,
        };
        const funding = new PostgresFunding(sql, policy);
        await funding.setPaused(false);
        const jobs = await PostgresRecoveryJobs.create(sql, { binding: 'chain:class' });
        if (outcome === 'debit release failure') {
          await sql.unsafe(`CREATE FUNCTION deny_debit_release() RETURNS trigger LANGUAGE plpgsql
            AS $$ BEGIN RAISE EXCEPTION 'TEST_DEBIT_RELEASE_FAILURE'; END $$`);
          await sql.unsafe(`CREATE TRIGGER deny_debit_release BEFORE DELETE ON funding_debits
            FOR EACH ROW EXECUTE FUNCTION deny_debit_release()`);
        }

        const primary = 'https://primary.invalid/rpc';
        const prevRpc = process.env.RPC_URL;
        const prevFallback = process.env.RPC_FALLBACK_URL;
        const fetch = globalThis.fetch;
        const calls: { url: string; redirect?: RequestRedirect; method: string }[] = [];
        const receipts: string[] = [];
        const receiptProvider = {
          getTransactionReceipt: async (hash: string) => { receipts.push(hash); throw Error('Test receipt unavailable'); },
        };
        const transactionHash = fixture.transaction_hash;
        const debitId = 'tx:' + BigInt(transactionHash).toString(16);
        const logs: string[] = [];
        const previousSink = setLogSink(line => logs.push(line));
        let ordinarySends = 0;
        try {
          process.env.RPC_URL = primary;
          process.env.RPC_FALLBACK_URL = 'https://fallback.invalid/rpc';
          globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body));
            calls.push({ url: String(input), redirect: init?.redirect, method: body.method });
            if (outcome === 'transport failure') throw new TypeError('Test network failure');
            return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: 69, message: 'Invalid proof' } });
          }) as typeof globalThis.fetch;
          const proof = 'Zml4dHVyZQ==';
          const ctx = {
            relayer: {
              estimateInvokeFee: async () => ({ overall_fee: fee, resourceBounds: fixture.transaction.resource_bounds }),
              getSignedTransaction: async () => ({ ...fixture.transaction, proof }),
            },
            provider: {
              getChainId: async () => fixture.chainId,
              invokeSignedTx: async () => { ordinarySends++; throw Error('Unexpected ordinary broadcast'); },
            },
            proofBroadcast: makeProvider({ singleAttempt: true }),
            funding,
          } as unknown as Parameters<typeof journaledTransaction>[0];
          await jobs.submit(id(1), request, async journal => {
            await journaledTransaction(ctx, { contractAddress: request.account, entrypoint: 'recover' }, { proof }, journal, 'recover', result);
            return result;
          }, failure);

          if (outcome === 'transport failure') {
            await until(async () => {
              const value = await jobs.status(id(1));
              return value.status === 'running' && value.phase === 'reconciling';
            });
          } else if (outcome === 'debit release failure') {
            await until(() => logs.some(line => line.includes('recovery_journal_write_failed')));
          } else {
            await until(async () => (await jobs.status(id(1))).status === 'failed');
          }
          const reopened = await PostgresRecoveryJobs.create(second, { binding: 'chain:class' });
          if (outcome === 'transport failure') {
            const pending: RecoveryStatus = { status: 'running', phase: 'reconciling', transaction_hash: transactionHash };
            await reopened.reconcile(receiptProvider, id(1));
            expect(await reopened.status(id(1))).toEqual(pending);
            expect(receipts).toEqual([transactionHash]);
            const [row] = await second`SELECT intent FROM recovery_jobs WHERE id = ${digest(id(1))}`;
            const intent = JSON.parse(row.intent);
            expect(intent).toMatchObject({ transaction_hash: transactionHash });
            expect(intent.verdict).toBeUndefined();
            expect([...(await second<{ id: string }[]>`SELECT id FROM funding_debits`)]).toEqual([{ id: debitId }]);
            await expect(reopened.assertAccountAvailable(request.account)).rejects.toThrow('IN_PROGRESS');
          } else {
            if (outcome === 'debit release failure') {
              const [row] = await second`SELECT intent, finished_at FROM recovery_jobs WHERE id = ${digest(id(1))}`;
              expect(row.finished_at).toBeNull();
              expect(JSON.parse(row.intent)).toMatchObject({ transaction_hash: transactionHash, verdict: 'invalid_proof' });
              expect([...(await second<{ id: string }[]>`SELECT id FROM funding_debits`)]).toEqual([{ id: debitId }]);
              await expect(reopened.assertAccountAvailable(request.account)).rejects.toThrow('IN_PROGRESS');
              await sql`DROP TRIGGER deny_debit_release ON funding_debits`;
              await reopened.reconcile(receiptProvider, id(1));
            }
            expect(await reopened.status(id(1))).toEqual({
              status: 'failed', error: 'RECOVERY_INVALID_PROOF', httpStatus: 400, transaction_hash: transactionHash,
            });
            expect([...(await second<{ id: string }[]>`SELECT id FROM funding_debits`)]).toEqual([]);
            await reopened.assertAccountAvailable(request.account);
            expect(receipts).toEqual([]);
          }
          expect(ordinarySends).toBe(0);
          expect(calls).toEqual([{ url: primary, redirect: 'error', method: 'starknet_addInvokeTransaction' }]);
        } finally {
          globalThis.fetch = fetch;
          if (prevRpc === undefined) delete process.env.RPC_URL;
          else process.env.RPC_URL = prevRpc;
          if (prevFallback === undefined) delete process.env.RPC_FALLBACK_URL;
          else process.env.RPC_FALLBACK_URL = prevFallback;
          setLogSink(previousSink);
        }
      });
    },
  );

  test('a stale receipt callback cannot settle an intent changed while its RPC was pending',async()=>{
    await withDatabase(async(sql,second)=>{
      const jobs=await PostgresRecoveryJobs.create(sql,{binding:'chain:class'});
      let ready!:()=>void;const persisted=new Promise<void>(resolve=>{ready=resolve;});
      await jobs.submit(id(1),request,async journal=>{await journal.beforeSend({...result,kind:'recover'});ready();return never();},failure);await persisted;
      const restart=await PostgresRecoveryJobs.create(second,{binding:'chain:class'});
      let answer!:(r:any)=>void,queried!:()=>void;
      const requested=new Promise<void>(resolve=>{queried=resolve;});
      const pending=restart.reconcile({getTransactionReceipt:async()=>{queried();return new Promise(resolve=>{answer=resolve;});}} as any);
      await requested;
      await sql`UPDATE recovery_jobs SET intent = ${JSON.stringify({...result,transaction_hash:'0x9',kind:'recover'})} WHERE id = ${digest(id(1))}`;
      answer({finality_status:'ACCEPTED_ON_L2',execution_status:'SUCCEEDED'});await pending;
      expect((await restart.status(id(1))).status).toBe('running');
      await restart.reconcile(receipt());
      expect(await restart.status(id(1))).toEqual({status:'succeeded',result:{...result,transaction_hash:'0x9'}});
    });
  });

  test.each([['recover','recovery'],['prepare','deployment']] as const)('a %s transaction dropped for the whole window finishes the job and releases its %s debit only',async(kind,debit)=>{
    await withDatabase(async(sql,second)=>{
      await sql.unsafe(FUNDING_SCHEMA_SQL);
      let clock=1_000_000;
      const jobs=await PostgresRecoveryJobs.create(sql,{binding:'chain:class',now:()=>clock});
      let ready!:()=>void;const persisted=new Promise<void>(resolve=>{ready=resolve;});
      await jobs.submit(id(1),request,async journal=>{await journal.beforeSend({...result,kind,sender_address:'0xa',nonce:'0x4'});ready();return never();},failure);await persisted;
      await second`INSERT INTO funding_debits (id, kind, account, app, fee, created_at, external) VALUES ('tx:8', ${debit}, '0x1', NULL, 5, 0, false),
        ('tx:9', ${debit}, '0x1', NULL, 5, 0, false), ('wallet:8', 'wallet', '0x1', NULL, 5, 0, false)`;
      // A fresh store stands in for the restarted API: the original work is no longer active.
      const restarted=await PostgresRecoveryJobs.create(second,{binding:'chain:class',now:()=>clock});
      const notFound=()=>new RpcError({code:29,message:'Transaction hash not found'} as never,'starknet_getTransactionReceipt',{});
      const lagging={getTransactionReceipt:async()=>{throw notFound();}} as any;
      const single={getNonceForAddress:async()=>'0x5',getTransactionReceipt:async()=>{throw notFound();}} as any;
      await restarted.reconcile(lagging,undefined,single);
      expect((await restarted.status(id(1))).status).toBe('running');
      expect(await second`SELECT id FROM funding_debits`).toHaveLength(3);
      await expect(restarted.assertAccountAvailable('0x1')).rejects.toThrow('IN_PROGRESS');
      clock+=DROP_CONFIRM_MS;
      await restarted.reconcile(lagging,undefined,single);
      expect(await restarted.status(id(1))).toEqual({status:'failed',error:'RECOVERY_INTERRUPTED',httpStatus:409,transaction_hash:'0x8'});
      await restarted.assertAccountAvailable('0x1');
      expect([...await second<{ id: string }[]>`SELECT id FROM funding_debits ORDER BY id`]).toEqual([{id:'tx:9'},{id:'wallet:8'}]);
    });
  });

  test('operator supersession requires the exact sender/nonce and L1 finality',async()=>{
    await withDatabase(async(sql,second)=>{
      const jobs=await PostgresRecoveryJobs.create(sql,{binding:'chain:class'});
      let ready!:()=>void;const persisted=new Promise<void>(resolve=>{ready=resolve;});
      await jobs.submit(id(1),request,async journal=>{await journal.beforeSend({...result,kind:'recover',sender_address:'0xa',nonce:'0x4'});ready();return never();},failure);await persisted;
      const operator=await PostgresRecoveryJobs.create(second,{binding:'chain:class'});
      const provider=(sender:string,nonce:string,finality='ACCEPTED_ON_L1')=>({getTransactionReceipt:async()=>({finality_status:finality}),getTransactionByHash:async()=>({sender_address:sender,nonce})}) as any;
      await expect(operator.resolveSuperseded('0x8','0x9',provider('0xa','0x4','ACCEPTED_ON_L2'))).rejects.toThrow('REPLACEMENT_NOT_FINAL');
      await expect(operator.resolveSuperseded('0x8','0x9',provider('0xb','0x4'))).rejects.toThrow('REPLACEMENT_NONCE_MISMATCH');
      await expect(operator.assertAccountAvailable('0x1')).rejects.toThrow('IN_PROGRESS');
      await operator.resolveSuperseded('0x8','0x9',provider('0xa','0x4'));
      expect(await operator.status(id(1))).toEqual({status:'failed',error:'RECOVERY_SUPERSEDED',httpStatus:409,transaction_hash:'0x8'});
    });
  });

  test('binding is immutable and concurrent compare-and-swap intent writes admit exactly one',async()=>{
    await withDatabase(async(sql)=>{
      const jobs=await PostgresRecoveryJobs.create(sql,{binding:'chain:class'});
      await expect(PostgresRecoveryJobs.create(sql,{binding:'other-chain:class'})).rejects.toThrow('RECOVERY_DB_NETWORK_MISMATCH');
      let journal!:RecoveryJournal,ready!:()=>void; const available=new Promise<void>(resolve=>{ready=resolve;});
      await jobs.submit(id(1),request,async j=>{journal=j;ready();return never();},failure);await available;
      const changes=await Promise.allSettled([journal.beforeSend({...result,kind:'recover'}),journal.beforeSend({...result,kind:'recover',transaction_hash:'0x9'})]);
      expect(changes.filter(x=>x.status==='fulfilled')).toHaveLength(1);
      await sql`UPDATE recovery_jobs SET finished_at = 100 WHERE id = ${digest(id(1))}`;
      await expect(Promise.resolve().then(()=>journal.beforeSend({...result,kind:'recover'}))).rejects.toThrow('RECOVERY_INTENT_CHANGED');
    });
  });

  test('a completion persistence error is logged without an unhandled rejection and leaves the journal locked',async()=>{
    await withDatabase(async(sql)=>{
      const jobs=await PostgresRecoveryJobs.create(sql,{binding:'chain:class'});
      let journal!:RecoveryJournal,finish!:(r:typeof result)=>void,ready!:()=>void;
      const available=new Promise<void>(resolve=>{ready=resolve;});
      await jobs.submit(id(1),request,async j=>{journal=j;ready();return new Promise(resolve=>{finish=resolve;});},failure);await available;
      await journal.beforeSend({...result,kind:'recover'});
      // Deny only terminal updates, retaining queries/reconciliation and the committed intent.
      await sql.unsafe(`CREATE FUNCTION deny_finish() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.finished_at IS NOT NULL THEN RAISE EXCEPTION 'PRIVATE_DRIVER_PAYLOAD'; END IF; RETURN NEW; END $$`);
      await sql.unsafe(`CREATE TRIGGER deny_finish BEFORE UPDATE ON recovery_jobs FOR EACH ROW EXECUTE FUNCTION deny_finish()`);
      const logs:string[]=[];const previous=setLogSink(line=>logs.push(line));
      try {finish(result);await Bun.sleep(40);}finally{setLogSink(previous);}
      expect(logs.some(line=>line.includes('recovery_journal_write_failed'))).toBe(true);
      expect(logs.join('')).not.toContain('PRIVATE_DRIVER_PAYLOAD');
      await expect(jobs.assertAccountAvailable(request.account)).rejects.toThrow('IN_PROGRESS');
      expect((await jobs.status(id(1))).status).toBe('running');
    });
  });
});
