import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RpcError } from 'starknet';
import { HttpError } from '../../http';
import { extractJwt, type Jwk } from '../../jwk/verification';
import { MemoryLimiter } from '../../limiter';
import { accountAddress, expectedNonce, extractIdentity, recoverMessageHash } from '../../social-account';
import { buildApp } from '../api/app';
import { prepareDeployment } from './authenticated-deploy';
import { RecoveryJobs } from './jobs';
import { assertAnyProofProfileAvailable, assertProofProfileAvailable, parseRelayRequest, checkRelay, relayProof, type RelayRequest } from './relay';
import { signedTransactionHash } from './transaction';
import type { RecoverContext, RecoverRequest } from './recover';
import fixture from './fixtures/invoke-v3.json';
import { shortStringFelt } from '../../short-string';

const AUD = 'kamui-client-proving-test';
const ISS = 'https://accounts.google.com';
const CLASS = '0x1234';
const IDENTITY = '0x9876';
const ACCOUNT = accountAddress(AUD, IDENTITY, CLASS);
const NEW_KEY = '0x5678';
const ANCHOR = '0x8765';
const PROGRAM = '0x1c7be3225dfb33359b3ba9ffbe1542b7da27879b6d89f47b967e512463fd324';
const HEADER = '020400098446bd35fd2272efe19bf43aac7037b3b7e25e86d94170d95198245bbb8dc7';
const id = (n: number) => '0x' + n.toString(16).padStart(62, '0');
const tick = () => new Promise(resolve => setTimeout(resolve, 5));
const accepted = { execution_status: 'SUCCEEDED', finality_status: 'ACCEPTED_ON_L2' };
const SEPOLIA_CONFIG = '0x57ed4d5e20d617d8cc087a5882eae4f71d005172326be6439b2e1fd8b4dc57';
const MAINNET_CONFIG = '0x5b3bc83b3a47231aa5f15e73309ef7e09e087bd4ace767656fe5d713f6e2d7a';
function relay(config = SEPOLIA_CONFIG): RelayRequest {
  return { account: ACCOUNT, newPubkey: NEW_KEY, signature: ['0x1', '0x2'], proof: Buffer.from(HEADER + '00', 'hex').toString('base64'), proofFacts: [
    shortStringFelt('PROOF2'), shortStringFelt('VIRTUAL_SNOS'), PROGRAM,
    shortStringFelt('VIRTUAL_SNOS0'), '0x50', '0x123', config, '0x1',
    '0x' + recoverMessageHash(ACCOUNT, IDENTITY, NEW_KEY, ANCHOR, false).toString(16),
  ], override: false };
}
function temp() { const dir = mkdtempSync(join(tmpdir(), 'kamui-client-proof-')); return { path: join(dir, 'jobs.sqlite'), cleanup: () => rmSync(dir, { force: true, recursive: true }) }; }
function context() {
  const seen = { reads: 0, signed: 0, broadcasts: 0, lastHash: '', deployed: true, lostResponse: false, reject: false };
  const ctx = {
    provider: {
      getBlockNumber: async () => (seen.reads++, 100),
      getClassHashAt: async () => { seen.reads++; if (!seen.deployed) throw new RpcError({ code: 20, message: 'Contract not found' }, 'starknet_getClassHashAt', {}); return CLASS; },
      callContract: async ({ entrypoint }: { entrypoint: string }) => (seen.reads++, [entrypoint === 'identity' ? IDENTITY : ANCHOR]),
      getChainId: async () => fixture.chainId,
      waitForTransaction: async () => accepted,
      getTransactionReceipt: async () => accepted,
      invokeSignedTx: async (tx: any) => { seen.broadcasts++; seen.lastHash = signedTransactionHash(tx, fixture.chainId); if (seen.lostResponse) throw Error('socket lost'); return { transaction_hash: seen.lastHash }; },
    },
    relayer: { estimateInvokeFee: async () => ({ overall_fee: 6n, resourceBounds: { l1_gas: { max_amount: 1n, max_price_per_unit: 1n }, l2_gas: { max_amount: 2n, max_price_per_unit: 2n }, l1_data_gas: { max_amount: 1n, max_price_per_unit: 1n } } }), getSignedTransaction: async (_call: unknown, details: any) => {
      seen.signed++;
      if (seen.reject) throw new HttpError(400, 'REVERTED: SECRET_PROOF_ECHO_MUST_NOT_PERSIST');
      return { ...fixture.transaction, proof: details.proof, proof_facts: details.proofFacts };
    } },
    chain: 'SN_SEPOLIA', classHash: CLASS, audiences: { [ISS]: AUD }, pepper: { mainnet: false }, deploysPerHour: 10,
    limiter: new MemoryLimiter(), jwks: { keys: async () => [] },
  } as unknown as RecoverContext;
  return { ctx, seen };
}
function app(ctx: RecoverContext, jobs: RecoveryJobs, chain = 'SN_SEPOLIA') {
  const built = buildApp({ chain, ctx, limiter: ctx.limiter, recoveryJobs: jobs } as any);
  return (path: string, body: unknown) => built.handle(new Request(`http://api.test${path}`, { method: 'POST', body: JSON.stringify(body) }), '192.0.2.1');
}

describe('client proof validation', () => {
  test('the pinned V2 profile binds the deployed class, audience, key and owners anchor', () => {
    const request = parseRelayRequest(relay(), 'SN_SEPOLIA');
    const chain = { head: 100, classHash: CLASS, identity: IDENTITY, currentPubkey: ANCHOR };
    const ctx = { classHash: CLASS, audiences: { [ISS]: AUD } };
    expect(checkRelay(request, chain, ctx)).toBe(IDENTITY);
    expect(() => checkRelay(request, { ...chain, currentPubkey: '0x99' }, ctx)).toThrow('PROOF_MISMATCH');
    expect(() => checkRelay({ ...request, newPubkey: '0x99' }, chain, ctx)).toThrow('PROOF_MISMATCH');
    expect(() => checkRelay(request, { ...chain, classHash: '0x99' }, ctx)).toThrow('WRONG_CLASS');
    expect(() => checkRelay(request, chain, { ...ctx, audiences: { [ISS]: 'another-client' } })).toThrow('WRONG_AUDIENCE');
    expect(() => checkRelay(request, { ...chain, head: 85 }, ctx)).toThrow('PROOF_TOO_RECENT');
  });
  test('an account of a legacy class relays with its own address derivation, not the current class\'s', () => {
    const request = parseRelayRequest(relay(), 'SN_SEPOLIA');
    // The deployment moved to class 0x99; this account was deployed with CLASS, now legacy.
    const chain = { head: 100, classHash: CLASS, identity: IDENTITY, currentPubkey: ANCHOR };
    const ctx = { classHash: '0x99', knownClassHashes: ['0x99', CLASS], audiences: { [ISS]: AUD } };
    expect(checkRelay(request, chain, ctx)).toBe(IDENTITY);
    expect(() => checkRelay(request, chain, { ...ctx, knownClassHashes: ['0x99'] })).toThrow('WRONG_CLASS');
    // An address derived with the current class for this identity is not this account's.
    expect(() => checkRelay({ ...request, account: accountAddress(AUD, IDENTITY, '0x99') }, chain, ctx)).toThrow('PROOF_MISMATCH');
  });
  test('an upgraded account relays: its address comes from its class at birth, its checks from the class it runs', () => {
    const request = parseRelayRequest(relay(), 'SN_SEPOLIA');
    // Deployed with CLASS, upgraded in place to 0x99, the class new accounts deploy with.
    const chain = { head: 100, classHash: '0x99', identity: IDENTITY, currentPubkey: ANCHOR };
    const ctx = { classHash: '0x99', knownClassHashes: ['0x99', CLASS], audiences: { [ISS]: AUD } };
    expect(checkRelay(request, chain, ctx)).toBe(IDENTITY);
    // A class at birth this API does not serve gives an address it does not relay for.
    expect(() => checkRelay(request, chain, { ...ctx, knownClassHashes: ['0x99'] })).toThrow('WRONG_AUDIENCE');
    expect(() => checkRelay(request, chain, { ...ctx, audiences: { [ISS]: 'another-client' } })).toThrow('WRONG_AUDIENCE');
    // Upgraded to a class this API does not serve.
    expect(() => checkRelay(request, { ...chain, classHash: '0x98' }, ctx)).toThrow('WRONG_CLASS');
  });
  test('relaying needs one served class that may relay proofs; a legacy class that may not is refused once read', async () => {
    const table = { '0xc1': { registry: '0xabc', production: true, executor: '0xe1', note: 'test' }, '0xc2': { registry: '0xdef', production: false, note: 'test' } };
    expect(() => assertAnyProofProfileAvailable('SN_MAIN', ['0xc2', '0xc1'], table)).not.toThrow();
    expect(() => assertAnyProofProfileAvailable('SN_MAIN', ['0xc2', '0xc3'], table)).toThrow('PROOF_PROFILE_UNAVAILABLE');
    expect(() => assertAnyProofProfileAvailable('SN_MAIN', [], table)).toThrow('PROOF_PROFILE_UNAVAILABLE');
    // The Foundation class is production; Carlos's proof class, kept as legacy, is not. An
    // account of the proof class is refused after its class is read, before any signature.
    const FOUNDATION = '0x3d42ef387d26be1c300c9590a17b3941ee5fe3389bd868ceb3334385401edc7';
    const PROOF = '0x10af11fa59a86e922eb295d89e70b49f98ef23a5afdab11ba0fa25b0e6152d0';
    const { ctx, seen } = context();
    ctx.provider.getClassHashAt = async () => (seen.reads++, PROOF);
    await expect(relayProof(relay(MAINNET_CONFIG), { ...ctx, chain: 'SN_MAIN', classHash: FOUNDATION, knownClassHashes: [FOUNDATION, PROOF] }, { beforeSend() {} })).rejects.toThrow('PROOF_PROFILE_UNAVAILABLE');
    expect(seen.reads).toBe(2);
    expect(seen.signed).toBe(0);
  });
  test('old/tampered circuits, invalid facts, noncanonical base64, oversized inputs and non-boolean overrides fail before admission', () => {
    for (const index of [0, 1, 2, 3, 6, 7]) {
      const r = relay(); r.proofFacts[index] = '0x2'; expect(() => parseRelayRequest(r, 'SN_SEPOLIA')).toThrow('BAD_PROOF_FACTS');
    }
    for (const proof of [Buffer.from('wrong circuit').toString('base64'), Buffer.from(HEADER, 'hex').toString('base64')]) expect(() => parseRelayRequest({ ...relay(), proof }, 'SN_SEPOLIA')).toThrow('BAD_PROOF_PROFILE');
    expect(() => parseRelayRequest({ ...relay(), proof: Buffer.from(HEADER + '0000', 'hex').toString('base64').replace(/A==$/, 'B==') }, 'SN_SEPOLIA')).toThrow('BAD_PROOF');
    expect(() => parseRelayRequest({ ...relay(), proof: 'A'.repeat(640_004) }, 'SN_SEPOLIA')).toThrow('BAD_PROOF');
    expect(() => parseRelayRequest({ ...relay(), signature: [1, 2] as any }, 'SN_SEPOLIA')).toThrow('BAD_SIGNATURE_FORMAT');
    expect(() => parseRelayRequest({ ...relay(), account: '0x' + 'f'.repeat(1000) }, 'SN_SEPOLIA')).toThrow('BAD_ACCOUNT');
    expect(() => parseRelayRequest({ ...relay(), override: 'true' as any }, 'SN_SEPOLIA')).toThrow('BAD_OVERRIDE');
    expect(() => parseRelayRequest({ ...relay(), override: true }, 'SN_SEPOLIA')).toThrow('OVERRIDE_NOT_SUPPORTED');
  });
  test('proofs of both circuits a network may use are relayed, on either chain; any other root is refused', () => {
    const next = '0204006052890aece04a870f0e959ad885e4bbe66150fc6fbd45393f37aee6a77caf82';
    for (const [chain, config] of [['SN_SEPOLIA', SEPOLIA_CONFIG], ['SN_MAIN', MAINNET_CONFIG]] as const) {
      for (const header of [HEADER, next]) {
        const proof = Buffer.from(header + '00', 'hex').toString('base64');
        expect(parseRelayRequest({ ...relay(config), proof }, chain).proofBytes).toBe(36);
        const bare = Buffer.from(header, 'hex');
        expect(() => parseRelayRequest({ ...relay(config), proof: bare.toString('base64') }, chain)).toThrow('BAD_PROOF_PROFILE');
        const changed = Buffer.from(header + '00', 'hex');
        changed[34]! ^= 1;
        expect(() => parseRelayRequest({ ...relay(config), proof: changed.toString('base64') }, chain)).toThrow('BAD_PROOF_PROFILE');
      }
    }
  });
  test('the proof profile is selected by the configured chain: each network takes only its own OS config', () => {
    expect(parseRelayRequest(relay(), 'SN_SEPOLIA').account).toBe(relay().account);
    expect(parseRelayRequest(relay(MAINNET_CONFIG), 'SN_MAIN').account).toBe(relay().account);
    expect(() => parseRelayRequest(relay(), 'SN_MAIN')).toThrow('BAD_PROOF_FACTS');
    expect(() => parseRelayRequest(relay(MAINNET_CONFIG), 'SN_SEPOLIA')).toThrow('BAD_PROOF_FACTS');
    expect(() => parseRelayRequest(relay(), 'SN_GOERLI')).toThrow('PROOF_PROFILE_UNAVAILABLE');
  });
  test('relayProof on SN_MAIN relays only for a production class, refusing before any read or signature', async () => {
    const { ctx, seen } = context();
    // The test class is not in the table; Carlos's proof class is, but not as production.
    for (const classHash of [ctx.classHash, '0x10af11fa59a86e922eb295d89e70b49f98ef23a5afdab11ba0fa25b0e6152d0']) {
      await expect(relayProof(relay(MAINNET_CONFIG), { ...ctx, chain: 'SN_MAIN', classHash }, { beforeSend() {} })).rejects.toThrow('PROOF_PROFILE_UNAVAILABLE');
    }
    expect(seen.reads).toBe(0);
    expect(seen.signed).toBe(0);
    expect(seen.broadcasts).toBe(0);
  });

  test('the proof profile is available on Sepolia, and on SN_MAIN only for a production class', () => {
    const table = { '0xc1': { registry: '0xabc', production: true, executor: '0xe1', note: 'test' }, '0xc2': { registry: '0xdef', production: false, note: 'test' } };
    expect(() => assertProofProfileAvailable('SN_SEPOLIA', '0x123', table)).not.toThrow();
    expect(() => assertProofProfileAvailable('SN_MAIN', '0xc1', table)).not.toThrow();
    for (const classHash of ['0xc2', '0xc3']) expect(() => assertProofProfileAvailable('SN_MAIN', classHash, table)).toThrow('PROOF_PROFILE_UNAVAILABLE');
    expect(() => assertProofProfileAvailable('SN_GOERLI', '0xc1', table)).toThrow('PROOF_PROFILE_UNAVAILABLE');
  });
});

test('on SN_MAIN, /relay and /deploy/authenticated refuse a class that is not production before any job, chain read or spending', async () => {
  const PROOF_CLASS = '0x10af11fa59a86e922eb295d89e70b49f98ef23a5afdab11ba0fa25b0e6152d0';
  const deployment = { jwt: 'a.b.c', account: ACCOUNT, newPubkey: '0x5', blinding: '0x6', pepper: '0x7' };
  for (const classHash of [undefined, PROOF_CLASS]) {
    const t = temp(); const jobs = new RecoveryJobs({ path: t.path });
    const { ctx, seen } = context();
    const post = app(classHash ? { ...ctx, chain: 'SN_MAIN', classHash } : { ...ctx, chain: 'SN_MAIN' }, jobs, 'SN_MAIN');
    try {
      const relayBody = { ...relay(MAINNET_CONFIG), jobId: id(1) };
      const refused = await post('/relay', relayBody);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: 'PROOF_PROFILE_UNAVAILABLE' });
      const deploy = await post('/deploy/authenticated', { ...deployment, jobId: id(2) });
      expect(deploy.status).toBe(400);
      expect(await deploy.json()).toMatchObject({ error: 'PROOF_PROFILE_UNAVAILABLE' });
      // No job was recorded, nothing was read from the chain, nothing was signed or sent.
      expect(jobs.hasSubmission(relayBody.jobId, { account: ACCOUNT, operation: 'relay', payload: [relayBody.newPubkey, relayBody.signature, relayBody.proof, relayBody.proofFacts, false] })).toBe(false);
      expect(seen.reads).toBe(0); expect(seen.signed).toBe(0); expect(seen.broadcasts).toBe(0);
    } finally { jobs.close(); t.cleanup(); }
  }
});

test('overrides are not accepted for now: refused before any job, chain read, limit or debit; false and absent are relayed', async () => {
  const t = temp(); const jobs = new RecoveryJobs({ path: t.path });
  const { ctx, seen } = context();
  const debits: string[] = []; const limits: string[] = [];
  ctx.funding = { authorizeApp() {}, debit: async (request) => { debits.push(request.kind); } };
  const limiter = new MemoryLimiter();
  ctx.limiter = { take: async (key, max, windowMs) => { limits.push(key); return limiter.take(key, max, windowMs); } };
  const post = app(ctx, jobs);
  try {
    for (const [override, error] of [[true, 'OVERRIDE_NOT_SUPPORTED'], ['true', 'BAD_OVERRIDE'], [1, 'BAD_OVERRIDE'], [null, 'BAD_OVERRIDE']] as const) {
      const refused = await post('/relay', { ...relay(), jobId: id(1), override });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toEqual({ error });
    }
    await tick();
    expect((await post('/recover/status', { jobId: id(1) })).status).toBe(404);
    expect(seen.reads).toBe(0); expect(seen.signed).toBe(0); expect(debits).toEqual([]);
    // Only the routes' own attempt limits were counted.
    expect(limits.filter((key) => !key.startsWith('route:'))).toEqual([]);
    // The same job id is free, and each accepted form is debited and sent once.
    const { override: _, ...absent } = relay();
    for (const [n, body] of [[1, relay()], [2, absent]] as const) {
      expect((await post('/relay', { ...body, jobId: id(n) })).status).toBe(202);
      await tick();
      expect(await (await post('/recover/status', { jobId: id(n) })).json()).toMatchObject({ status: 'succeeded', result: { address: ACCOUNT, transaction_hash: seen.lastHash } });
      expect(debits.length).toBe(n); expect(seen.broadcasts).toBe(n);
    }
  } finally { jobs.close(); t.cleanup(); }
});

test('relay and deployment refuse non-durable jobs before any signing or outbound calls', async () => {
  const jobs = new RecoveryJobs();
  const { ctx, seen } = context();
  const post = app(ctx, jobs);
  try {
    const deployment = { jobId: id(2), jwt: 'a.b.c', account: ACCOUNT, newPubkey: NEW_KEY, blinding: '0x6', pepper: '0x7' };
    for (const response of [await post('/relay', { ...relay(), jobId: id(1) }), await post('/deploy/authenticated', deployment)]) {
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: 'DURABLE_JOURNAL_REQUIRED' });
    }
    expect(seen.reads).toBe(0);
    expect(seen.signed).toBe(0);
    expect(seen.broadcasts).toBe(0);
  } finally { jobs.close(); }
});

test('lost relay response is retried and reconciled after reopen without signing or broadcasting twice; no proof/capability reaches disk', async () => {
  const t = temp(); let jobs = new RecoveryJobs({ path: t.path });
  const { ctx, seen } = context(); seen.lostResponse = true;
  let post = app(ctx, jobs);
  const body = { ...relay(), jobId: id(1) };
  try {
    expect((await post('/relay', body)).status).toBe(202);
    await tick();
    expect(jobs.status(body.jobId)).toMatchObject({ status: 'running', phase: 'reconciling', transaction_hash: seen.lastHash });
    expect((await post('/relay', body)).status).toBe(202);
    expect(seen.signed).toBe(1); expect(seen.broadcasts).toBe(1);
    expect((await post('/relay', { ...body, signature: ['0x3', '0x4'] })).status).toBe(409);
    expect((await post('/relay', { ...body, jobId: id(2) })).status).toBe(409);
    jobs.close(); jobs = new RecoveryJobs({ path: t.path }); post = app(ctx, jobs);
    const reads = seen.reads;
    expect((await post('/relay', body)).status).toBe(202);
    expect(seen.reads).toBe(reads);
    expect(await (await post('/recover/status', { jobId: body.jobId })).json()).toMatchObject({ status: 'succeeded', result: { transaction_hash: seen.lastHash } });
    expect(seen.signed).toBe(1); expect(seen.broadcasts).toBe(1);
    const disk = readFileSync(t.path).toString('latin1');
    expect(disk).not.toContain(body.proof); expect(disk).not.toContain(body.jobId);
  } finally { jobs.close(); t.cleanup(); }
});

test('RPC/revert text cannot enter the durable proof-submission status or SQLite', async () => {
  const t = temp(); const jobs = new RecoveryJobs({ path: t.path }); const { ctx, seen } = context(); seen.reject = true;
  try {
    const post = app(ctx, jobs);
    expect((await post('/relay', { ...relay(), jobId: id(1) })).status).toBe(202); await tick();
    expect(jobs.status(id(1))).toEqual({ status: 'failed', error: 'REVERTED', httpStatus: 400 });
    expect(readFileSync(t.path).toString('latin1')).not.toContain('SECRET_PROOF_ECHO');
    expect(seen.broadcasts).toBe(0);
  } finally { jobs.close(); t.cleanup(); }
});

const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const exported = await crypto.subtle.exportKey('jwk', pair.publicKey);
const JWK: Jwk = { kid: 'client-proving-kid', kty: 'RSA', n: exported.n!, e: exported.e! };
async function deployment(bad = false): Promise<RecoverRequest> {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const header = b64({ alg: 'RS256', kid: JWK.kid }); const now = Math.floor(Date.now() / 1000);
  const payload = b64({ iss: ISS, aud: AUD, sub: 'client-deploy-user', exp: now + 3600, iat: now - 5, nonce: '0x' + expectedNonce(NEW_KEY, '0x3').toString(16) });
  const signature = bad ? new Uint8Array(256) : new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(`${header}.${payload}`)));
  const jwt = `${header}.${payload}.${Buffer.from(signature).toString('base64url')}`;
  return { jwt, account: accountAddress(AUD, extractIdentity(extractJwt(jwt), '0x4'), CLASS), newPubkey: NEW_KEY, blinding: '0x3', pepper: '0x4', signature: ['0x1', '0x2'], keyProof: ['0x5', '0x6'] };
}

test('authenticated first deployment rejects invalid tokens/nonces/accounts before chain or pepper calls', async () => {
  const { ctx, seen } = context(); ctx.jwks = { keys: async () => [JWK] }; seen.deployed = false;
  await expect(prepareDeployment(await deployment(true), 'client', ctx)).rejects.toThrow('BAD_SIGNATURE');
  await expect(prepareDeployment({ ...await deployment(), blinding: '0x9' }, 'client', ctx)).rejects.toThrow('NONCE_MISMATCH');
  await expect(prepareDeployment({ ...await deployment(), account: '0x9' }, 'client', ctx)).rejects.toThrow('WRONG_ACCOUNT');
  expect(seen.reads).toBe(0); expect(seen.signed).toBe(0);
});

test('first deployment confirms pepper, respects the paid cap and journals a prepare intent; existing accounts skip pepper', async () => {
  const { ctx, seen } = context(); ctx.jwks = { keys: async () => [JWK] }; seen.deployed = false;
  const req = await deployment(); const originalFetch = globalThis.fetch;
  let pepperCalls = 0; let intents: any[] = [];
  ctx.pepper = { mainnet: false, serviceUrl: 'https://pepper.invalid' };
  globalThis.fetch = (async () => { pepperCalls++; return Response.json({ pepper: '0x9' }); }) as unknown as typeof fetch;
  const journal = { beforeSend: (intent: unknown) => { intents.push(intent); } };
  try {
    await expect((await prepareDeployment(req, 'client', ctx))(journal)).rejects.toThrow('WRONG_PEPPER');
    expect(seen.signed).toBe(0); expect(intents.length).toBe(0);
    globalThis.fetch = (async () => { pepperCalls++; return Response.json({ pepper: req.pepper }); }) as unknown as typeof fetch;
    ctx.deploysPerHour = 0;
    await expect((await prepareDeployment(req, 'client', ctx))(journal)).rejects.toThrow('DEPLOY_DISABLED');
    expect(seen.signed).toBe(0);
    ctx.deploysPerHour = 1;
    expect(await (await prepareDeployment(req, 'client', ctx))(journal)).toMatchObject({ address: req.account, transaction_hash: seen.lastHash });
    expect(intents[0]).toMatchObject({ kind: 'prepare', address: req.account, sender_address: fixture.transaction.sender_address, nonce: fixture.transaction.nonce });
    expect(seen.broadcasts).toBe(1);
    await expect((await prepareDeployment(req, 'another-client', ctx))(journal)).rejects.toThrow('DEPLOY_CAP');
    const before = pepperCalls; seen.deployed = true;
    expect(await (await prepareDeployment(req, 'client', ctx))(journal)).toMatchObject({ transaction_hash: '0x0' });
    expect(pepperCalls).toBe(before); expect(seen.broadcasts).toBe(1);
  } finally { globalThis.fetch = originalFetch; }
});

test('authenticated deployment lost response survives restart and retry skips token verification', async () => {
  const t = temp(); let jobs = new RecoveryJobs({ path: t.path }); const { ctx, seen } = context(); seen.deployed = false; seen.lostResponse = true;
  let verified = 0; ctx.jwks = { keys: async () => (verified++, [JWK]) };
  const body = { ...await deployment(), jobId: id(1) }; let post = app(ctx, jobs);
  try {
    expect((await post('/deploy/authenticated', body)).status).toBe(202); await tick();
    expect(seen.broadcasts).toBe(1); expect(verified).toBe(1);
    jobs.close(); jobs = new RecoveryJobs({ path: t.path }); post = app(ctx, jobs);
    ctx.jwks = { keys: async () => { throw Error('issuer now down'); } };
    expect((await post('/deploy/authenticated', body)).status).toBe(202);
    expect(await (await post('/recover/status', { jobId: body.jobId })).json()).toMatchObject({ status: 'succeeded', result: { address: body.account, transaction_hash: seen.lastHash } });
    expect(seen.broadcasts).toBe(1);
    const disk = readFileSync(t.path).toString('latin1'); expect(disk).not.toContain(body.jwt); expect(disk).not.toContain(body.jobId);
  } finally { jobs.close(); t.cleanup(); }
});

test('a pass that pays leaves the shared deployment limits alone; one that does not is held to them', async () => {
  const { ctx, seen } = context(); ctx.jwks = { keys: async () => [JWK] }; seen.deployed = false; ctx.deploysPerHour = 1;
  const pass = `kamui_pass_${'p'.repeat(43)}`;
  const asked: unknown[] = []; let pays = true; let covers = true; let shared = 0;
  ctx.funding = {
    durable: true, debit: async () => { shared++; },
    passCovers: async (...args: unknown[]) => { asked.push(args); return covers; },
    debitPass: async (request: { kind: string; account: string }, given: string) => { asked.push([request.kind, request.account, given]); return pays; },
  } as unknown as RecoverContext['funding'];
  const journal = { beforeSend() {} };
  const req = { ...await deployment(), pass };
  const deploy = async (over: object = {}) => (await prepareDeployment({ ...req, ...over }, 'client', ctx))(journal);
  for (let i = 0; i < 5; i++) await deploy();
  expect(shared).toBe(0);
  expect(asked.slice(0, 2)).toEqual([[pass, req.account, 'deployment'], ['deployment', req.account, pass]]);
  // Spent between the two questions: the shared limits hold, and there is one deployment in them.
  pays = false;
  await deploy();
  expect(shared).toBe(1);
  await expect(deploy()).rejects.toThrow('DEPLOY_CAP');
  covers = false;
  await expect(deploy()).rejects.toThrow('DEPLOY_CAP');
  asked.length = 0;
  await expect(deploy({ pass: 'not a pass' })).rejects.toThrow('RATE_LIMITED');
  expect(asked).toEqual([]);
  expect(shared).toBe(1);
});

test('/relay hands the pass to the debit and keeps it out of the job', async () => {
  const t = temp(); const jobs = new RecoveryJobs({ path: t.path }); const { ctx } = context();
  const pass = `kamui_pass_${'q'.repeat(43)}`; const given: unknown[] = [];
  ctx.funding = { durable: true, debit: async () => {}, debitPass: async (request: { kind: string }, value: string) => { given.push([request.kind, value]); return true; } } as unknown as RecoverContext['funding'];
  const post = app(ctx, jobs);
  try {
    expect((await post('/relay', { ...relay(), jobId: id(1), pass })).status).toBe(202); await tick();
    expect(given).toEqual([['recovery', pass]]);
    expect(readFileSync(t.path).toString('latin1')).not.toContain(pass);
  } finally { jobs.close(); t.cleanup(); }
});
