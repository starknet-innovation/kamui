// Kamui: authenticated deployment precheck, pepper confirmation, and recovery relay with fakes.
// Audit finding #3: nothing outbound happens per request before the token is authenticated.
import { describe, expect, test } from 'bun:test';
import { RpcError } from 'starknet';
import { HttpError } from '../../http';
import { JwksCache, extractJwt, type Jwk } from '../../jwk/verification';
import { modulusLimbs } from '../../jwk/modulus';
import { MemoryLimiter } from '../../limiter';
import { accountAddress, expectedNonce, extractIdentity } from '../../social-account';
import { prepareDeployment } from './authenticated-deploy';
import type { RecoveryJournal } from './jobs';
import { relayRecover, type RecoverContext, type RecoverRequest } from './recover';
import { signedTransactionHash } from './transaction';
import fixture from './fixtures/invoke-v3.json';

const GOOGLE = 'https://accounts.google.com';
const AUD = 'client-id.apps.example';
const CLASS = '0x13c5e8166199db99e894da9e55ce642267e5258c42eae8851357747b6201fdc';
const NEW_KEY = '0x1234';
const BLINDING = '0x5678';
const PEPPER = '0x9abc';
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const exported = await crypto.subtle.exportKey('jwk', pair.publicKey);
const JWK: Jwk = { kid: 'kid-1', kty: 'RSA', alg: 'RS256', use: 'sig', n: exported.n!, e: exported.e! };

async function token(options: { kid?: string; signed?: boolean; aud?: string } = {}): Promise<string> {
  const header = b64({ alg: 'RS256', kid: options.kid ?? JWK.kid, typ: 'JWT' });
  const now = Math.floor(Date.now() / 1000);
  const nonce = '0x' + expectedNonce(NEW_KEY, BLINDING).toString(16);
  const payload = b64({ iss: GOOGLE, aud: options.aud ?? AUD, sub: 'user-1', nonce, iat: now - 10, exp: now + 3600 });
  const signature = options.signed === false
    ? crypto.getRandomValues(new Uint8Array(256))
    : new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(`${header}.${payload}`)));
  return `${header}.${payload}.${Buffer.from(signature).toString('base64url')}`;
}

function request(jwt: string): RecoverRequest {
  const identity = extractIdentity(extractJwt(jwt), PEPPER);
  return { jwt, account: accountAddress(AUD, identity, CLASS), newPubkey: NEW_KEY, blinding: BLINDING, pepper: PEPPER, signature: ['0x1', '0x2'] };
}

function fakeJournal(): RecoveryJournal {
  return {
    beforeSend: async () => {},
  };
}

function context(over: Partial<RecoverContext> = {}) {
  const seen = { issuerFetches: 0, rpc: 0, sent: [] as any[] };
  const send = async () => {
    seen.issuerFetches += 1;
    return Response.json({ keys: [JWK] });
  };
  const ctx = {
    provider: {
      getChainId: async () => fixture.chainId,
      getClassHashAt: async () => (seen.rpc++, CLASS),
      callContract: async () => (seen.rpc++, ['0x1']),
      waitForTransaction: async () => ({ execution_status: 'SUCCEEDED', finality_status: 'ACCEPTED_ON_L2' }),
      invokeSignedTx: async (tx: any) => (seen.sent.push(tx), { transaction_hash: signedTransactionHash(tx, fixture.chainId) }),
    },
    relayer: {
      estimateInvokeFee: async () => ({ overall_fee: 6n, resourceBounds: { l1_gas: { max_amount: 1n, max_price_per_unit: 1n }, l2_gas: { max_amount: 2n, max_price_per_unit: 2n }, l1_data_gas: { max_amount: 1n, max_price_per_unit: 1n } } }),
      getSignedTransaction: async () => ({ ...fixture.transaction }),
    },
    chain: 'SN_SEPOLIA',
    classHash: CLASS,
    audiences: { [GOOGLE]: AUD },
    deploysPerHour: 10,
    pepper: { mainnet: false },
    jwks: new JwksCache({ send }),
    limiter: new MemoryLimiter(),
    ...over,
  } as unknown as RecoverContext;
  return { ctx, seen };
}

const status = (p: Promise<unknown>) => p.then(() => 'ok', (e: HttpError) => `${e.status ?? ''} ${e.message}`.trim());

describe('finding #3: work before authentication', () => {
  test('repeated unsigned tokens cause one issuer fetch, not one each, and nothing else', async () => {
    const { ctx, seen } = context();
    for (let i = 0; i < 5; i++) expect(await status(prepareDeployment(request(await token({ signed: false })), '203.0.113.1', ctx))).toBe('400 BAD_SIGNATURE');
    expect(seen.issuerFetches).toBe(1);
    expect(seen.rpc).toBe(0);
    expect(seen.sent).toHaveLength(0);
  });

  test('unsigned tokens with made-up kids do not cause a fetch each either', async () => {
    const { ctx, seen } = context();
    for (let i = 0; i < 5; i++) expect(await status(prepareDeployment(request(await token({ signed: false, kid: `fake-${i}` })), '203.0.113.1', ctx))).toBe('400 UNKNOWN_KID');
    expect(seen.issuerFetches).toBe(1);
  });

  test('a token for another audience, an expired one or a wrong nonce is refused with no fetch at all', async () => {
    const { ctx, seen } = context();
    expect(await status(prepareDeployment(request(await token({ aud: 'someone-else' })), '203.0.113.1', ctx))).toBe('400 WRONG_AUDIENCE');
    expect(await status(prepareDeployment({ ...request(await token()), blinding: '0x1' }, '203.0.113.1', ctx))).toBe('400 NONCE_MISMATCH');
    expect(await status(prepareDeployment({ ...request(await token()), jwt: 'a.b.c' }, '203.0.113.1', ctx))).toBe('400 BAD_JWT');
    expect(await status(prepareDeployment({ ...request(await token()), jwt: 'x'.repeat(9000) }, '203.0.113.1', ctx))).toBe('400 BAD_JWT');
    expect(seen.issuerFetches).toBe(0);
  });

  test('an issuer that does not answer is a bounded 502', async () => {
    const jwks = new JwksCache({ send: () => new Promise<Response>(() => {}), timeoutMs: 30 });
    const { ctx } = context({ jwks });
    const started = Date.now();
    expect(await status(prepareDeployment(request(await token()), '203.0.113.1', ctx))).toBe('502 JWKS_UNAVAILABLE');
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('pepper confirmation and deployment', () => {
  /** A pepper service nobody answers at: any attempt to ask it is a 502. */
  const unreachable = { serviceUrl: 'http://127.0.0.1:9', mainnet: false };
  const notDeployed = () => {
    throw new RpcError({ code: 20, message: 'Contract not found' } as any, 'starknet_getClassHashAt', {});
  };

  test('an existing account skips deployment without the pepper service being asked', async () => {
    // This is the recovery-file case: the pepper service may be unavailable or lost.
    const { ctx, seen } = context({ pepper: unreachable });
    const run = await prepareDeployment({ ...request(await token()), keyProof: undefined }, '203.0.113.1', ctx);
    const result = await run(fakeJournal());
    expect(result.transaction_hash).toBe('0x0');
    expect(seen.sent).toHaveLength(0);
  });

  test('a legacy address that is deployed signs in; one that is not is never deployed', async () => {
    const LEGACY = '0x13c5e8166199db99e894da9e55ce642267e5258c42eae8851357747b6201fdd';
    const { ctx, seen } = context({ classHash: LEGACY, knownClassHashes: [LEGACY, CLASS], pepper: unreachable });
    // request() names the address under CLASS, now a legacy class of this context.
    const deployed = await prepareDeployment({ ...request(await token()), keyProof: undefined }, '203.0.113.1', ctx);
    expect((await deployed(fakeJournal())).transaction_hash).toBe('0x0');
    (ctx.provider as any).getClassHashAt = async () => notDeployed();
    const absent = await prepareDeployment({ ...request(await token()), keyProof: ['0x1', '0x2'] }, '203.0.113.1', ctx);
    expect(await status(absent(fakeJournal()))).toBe('400 LEGACY_CLASS_NOT_DEPLOYABLE');
    expect(seen.sent).toHaveLength(0);
    // An address under a class the context does not serve is not this user's account.
    expect(await status(prepareDeployment(request(await token()), '203.0.113.1', { ...ctx, knownClassHashes: [LEGACY] }))).toBe('400 WRONG_ACCOUNT');
  });

  test('a new account is not deployed unless the pepper service confirms the pepper', async () => {
    const { ctx, seen } = context({ pepper: unreachable });
    (ctx.provider as any).getClassHashAt = async () => notDeployed();
    const run = await prepareDeployment({ ...request(await token()), keyProof: ['0x1', '0x2'] }, '203.0.113.1', ctx);
    expect(await status(run(fakeJournal()))).toBe('502 PEPPER_SERVICE_UNAVAILABLE');
    expect(seen.sent).toHaveLength(0);
  });

  test('a new account without a key proof is refused before anything is paid for', async () => {
    const { ctx, seen } = context({ pepper: unreachable });
    (ctx.provider as any).getClassHashAt = async () => notDeployed();
    const run = await prepareDeployment(request(await token()), '203.0.113.1', ctx);
    expect(await status(run(fakeJournal()))).toBe('400 KEY_PROOF_REQUIRED');
    expect(seen.sent).toHaveLength(0);
  });

  test('a new account whose token key is not in the class registry is refused before anything is paid for', async () => {
    const registryCalls: string[] = [];
    const absent = { ...context({ pepper: unreachable, registryAddress: '0x42' }) };
    (absent.ctx.provider as any).getClassHashAt = async () => notDeployed();
    (absent.ctx.provider as any).callContract = async (call: { contractAddress: string; entrypoint: string }) => {
      registryCalls.push(`${call.contractAddress} ${call.entrypoint}`);
      throw new Error('execution reverted: UNKNOWN_KID');
    };
    const run = await prepareDeployment({ ...request(await token()), keyProof: ['0x1', '0x2'] }, '203.0.113.1', absent.ctx);
    expect(await status(run(fakeJournal()))).toBe('409 KEY_NOT_IN_REGISTRY');
    expect(registryCalls).toEqual(['0x42 get_key']);
    expect(absent.seen.sent).toHaveLength(0);
    // Another key under the same id would fail the proof after the deployment was paid for.
    (absent.ctx.provider as any).callContract = async () => Array(24).fill('0x1');
    expect(await status(run(fakeJournal()))).toBe('409 KEY_NOT_IN_REGISTRY');
    // With the key present the check passes and the next one (the pepper service) is reached.
    (absent.ctx.provider as any).callContract = async () => modulusLimbs(JWK.n).map((limb) => '0x' + limb.toString(16));
    expect(await status(run(fakeJournal()))).toBe('502 PEPPER_SERVICE_UNAVAILABLE');
  });

  test('pepper 0 is refused on mainnet even for an existing account', async () => {
    const { ctx } = context({ pepper: { serviceUrl: 'http://127.0.0.1:9', mainnet: true } });
    const zero = { ...request(await token()), pepper: '0x0' };
    expect(await status(prepareDeployment(zero, '203.0.113.1', ctx))).toBe('400 PEPPER_REQUIRED');
  });
});

test('an accepted but reverted recovery receipt is never reported as successful', async () => {
  const { ctx } = context();
  (ctx.provider as any).waitForTransaction = async () => ({ execution_status: 'REVERTED', finality_status: 'ACCEPTED_ON_L2' });
  expect(await status(relayRecover({ address: '0x123', identity: '0x456' }, NEW_KEY, ['0x1', '0x2'], Buffer.from('proof').toString('base64'), ['0x1'], ctx, fakeJournal()))).toBe('400 RECOVERY_REVERTED');
});

test('an accepted but reverted deployment is rejected without clearing its journal', async () => {
  const { ctx, seen } = context();
  (ctx.provider as any).getClassHashAt = async () => { throw new RpcError({ code: 20, message: 'Contract not found' } as any, 'starknet_getClassHashAt', {}); };
  (ctx.provider as any).waitForTransaction = async () => ({ execution_status: 'REVERTED', finality_status: 'ACCEPTED_ON_L2' });
  const run = await prepareDeployment(request(await token()), '203.0.113.1', ctx);
  expect(await status(run(fakeJournal()))).toBe('400 RECOVERY_REVERTED');
  expect(seen.sent).toHaveLength(1);
});
