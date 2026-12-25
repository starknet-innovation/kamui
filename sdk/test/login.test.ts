// The login flow. No network: a fake provider and a fake recover backend stand in for the
// chain and the API, and the real pepper service runs in process (see the last describe).
import { describe, expect, test } from 'bun:test';
import { RpcError, ec, hash } from 'starknet';
import {
  KamuiReader,
  accountAddressFromLogin,
  authUrl,
  beginLogin,
  completeLogin,
  decodeIdToken,
  exchangeDiscordCode,
  exportPepper,
  fetchPepper,
  type KamuiServiceError,
  keyProof,
  loginNonce,
  newKeyPair,
  newOwnerMessageHash,
  parseLoginRedirect,
  pepperFromFile,
  waitingLogin,
  type LoginAttempt,
  type RecoverRequest,
} from '../src';
import { AUD, GOOGLE, NOW, SUB, makeIssuer, makeService } from '../../services/pepper/test/helpers';

const SEPOLIA = '0x534e5f5345504f4c4941';
const MAINNET = '0x534e5f4d41494e';
const CLASS_HASH = '0x13c5e8166199db99e894da9e55ce642267e5258c42eae8851357747b6201fdc';

/** An unsigned token: enough for the client side, which never checks signatures. */
function fakeToken(claims: Record<string, unknown>): string {
  const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${b64({ alg: 'RS256', kid: 'k' })}.${b64(claims)}.c2ln`;
}

const baseClaims = (nonce: string) => ({ iss: GOOGLE, aud: AUD, sub: SUB, nonce, iat: 1_800_000_000, exp: 1_800_003_600 });

/** A chain with one optional account: its owners and anchor. */
function fakeChain(state: { deployed: boolean; owners: string[]; anchor: string; ownerSlots?: boolean; views?: Record<string, string[]> }) {
  const waited: string[] = [];
  const provider = {
    async getClassHashAt() {
      if (!state.deployed) throw new RpcError({ code: 20, message: 'Contract not found' }, 'starknet_getClassHashAt', {});
      return CLASS_HASH;
    },
    async callContract({ entrypoint, calldata }: { entrypoint: string; calldata?: string[] }) {
      if (entrypoint === 'is_owner') return [state.owners.some((o) => BigInt(o) === BigInt(calldata![0]!)) ? '0x1' : '0x0'];
      if (entrypoint === 'get_owners_anchor') return [state.anchor];
      if (entrypoint === 'get_owner_at') {
        if (state.ownerSlots === false) throw new RpcError({ code: 21, message: 'Requested entry point does not exist in the contract' }, 'starknet_call', {});
        return ['0x0', '0x0'];
      }
      if (state.views?.[entrypoint]) return state.views[entrypoint];
      if (entrypoint === 'get_login_delay') throw new RpcError({ code: 21, message: 'Requested entry point does not exist in the contract' }, 'starknet_call', {});
      throw new Error(`unexpected call ${entrypoint}`);
    },
    async waitForTransaction(txHash: string) {
      waited.push(txHash);
      return {};
    },
  };
  return { provider: provider as any, waited, state };
}

/** A backend that "recovers": deploys the account and adds the new key. */
function fakeBackend(chain: ReturnType<typeof fakeChain>) {
  const requests: RecoverRequest[] = [];
  return {
    requests,
    backend: {
      async recover(request: RecoverRequest) {
        requests.push(request);
        chain.state.deployed = true;
        chain.state.owners.push(request.newPubkey);
        chain.state.anchor = '0x999';
        return { transaction_hash: '0xabc' };
      },
    },
  };
}

function signedIn(pepper = '0x1234') {
  const device = newKeyPair();
  const attempt = beginLogin('google', device.publicKey);
  const idToken = fakeToken(baseClaims(attempt.nonce));
  const account = accountAddressFromLogin(CLASS_HASH, { iss: GOOGLE, aud: AUD, sub: SUB }, pepper);
  return { device, attempt, idToken, account, pepper: { pepper, keyVersion: 1 } };
}

describe('starting a login', () => {
  test('the nonce is poseidon(device key, blinding), in lowercase hex', () => {
    const device = newKeyPair();
    const attempt = beginLogin('google', device.publicKey);
    expect(attempt.nonce).toBe(loginNonce(device.publicKey, attempt.blinding));
    expect(BigInt(attempt.nonce)).toBe(BigInt(hash.computePoseidonHashOnElements([device.publicKey, attempt.blinding])));
    expect(attempt.nonce).toMatch(/^0x[0-9a-f]+$/);
    // Fresh randomness every time.
    expect(beginLogin('google', device.publicKey).blinding).not.toBe(attempt.blinding);
    expect(beginLogin('google', device.publicKey).state).not.toBe(attempt.state);
  });

  test('the auth URL carries the nonce and state', () => {
    const attempt = beginLogin('google', newKeyPair().publicKey);
    const google = new URL(authUrl(attempt, 'client-1', 'https://keychain.example/callback'));
    expect(google.origin + google.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(google.searchParams)).toMatchObject({
      client_id: 'client-1', redirect_uri: 'https://keychain.example/callback',
      nonce: attempt.nonce, state: attempt.state, response_type: 'id_token', scope: 'openid',
    });
    const apple = new URL(authUrl({ ...attempt, provider: 'apple' }, 'svc', 'https://keychain.example/callback'));
    expect(apple.hostname).toBe('appleid.apple.com');
    expect(apple.searchParams.get('response_mode')).toBe('fragment');
  });
});

describe('reading the redirect', () => {
  const device = newKeyPair();
  const attempt = beginLogin('google', device.publicKey);
  const token = fakeToken(baseClaims(attempt.nonce));

  test('returns the token and its claims', () => {
    const parsed = parseLoginRedirect(`#id_token=${token}&state=${attempt.state}`, attempt);
    expect(parsed?.idToken).toBe(token);
    expect(parsed?.claims).toMatchObject({ iss: GOOGLE, aud: AUD, sub: SUB, nonce: attempt.nonce });
  });

  test('ignores a fragment that is not a login answer', () => {
    expect(parseLoginRedirect('', attempt)).toBeNull();
    expect(parseLoginRedirect('#section-2', attempt)).toBeNull();
  });

  test('refuses an issuer error, a wrong state and a token for another nonce', () => {
    expect(() => parseLoginRedirect('#error=access_denied', attempt)).toThrow(/access_denied/);
    expect(() => parseLoginRedirect(`#id_token=${token}&state=other`, attempt)).toThrow(/state/);
    const other = fakeToken(baseClaims('0x1'));
    expect(() => parseLoginRedirect(`#id_token=${other}&state=${attempt.state}`, attempt)).toThrow(/another nonce/);
  });

  test('refuses tokens it cannot read', () => {
    expect(() => decodeIdToken('nope')).toThrow(/not a JWT/);
    expect(() => decodeIdToken('a.!!!.c')).toThrow(/cannot be read/);
    expect(() => decodeIdToken(fakeToken({ iss: GOOGLE, aud: AUD, nonce: '0x1', iat: 1, exp: 2 }))).toThrow(/no sub/);
    expect(() => decodeIdToken(fakeToken({ ...baseClaims('0x1'), exp: 'soon' }))).toThrow(/no exp/);
  });
});

describe('completing a login', () => {
  test('first login: the backend is asked, with a signature over anchor 0', async () => {
    const { device, attempt, idToken, account, pepper } = signedIn();
    const chain = fakeChain({ deployed: false, owners: [], anchor: '0x0' });
    const { backend, requests } = fakeBackend(chain);

    const result = await completeLogin({ provider: chain.provider, backend, chainId: SEPOLIA, classHash: CLASS_HASH, idToken, attempt, device, pepper });

    expect(result).toMatchObject({ account, status: 'added', existed: false, transactionHash: '0xabc', pepper: '0x1234', keyVersion: 1 });
    expect(chain.waited).toEqual(['0xabc']);
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request).toMatchObject({ jwt: idToken, account, newPubkey: device.publicKey, ownersAnchor: '0x0', blinding: attempt.blinding, pepper: '0x1234', override: false });
    expect(request.keyProof).toEqual(keyProof(attempt, device).signature);
    const signature = new ec.starkCurve.Signature(BigInt(request.signature[0]), BigInt(request.signature[1]));
    expect(ec.starkCurve.verify(signature, newOwnerMessageHash(account, '0x0'), ec.starkCurve.getPublicKey(device.privateKey))).toBe(true);
  });

  test('new device on an existing account: the signature is over the current anchor', async () => {
    const { device, attempt, idToken, account, pepper } = signedIn();
    const chain = fakeChain({ deployed: true, owners: ['0x111'], anchor: '0x777' });
    const { backend, requests } = fakeBackend(chain);

    const result = await completeLogin({ provider: chain.provider, backend, chainId: SEPOLIA, classHash: CLASS_HASH, idToken, attempt, device, pepper });

    expect(result).toMatchObject({ status: 'added', existed: true });
    expect(requests[0]!.ownersAnchor).toBe('0x777');
    const [r, s] = requests[0]!.signature;
    const signature = new ec.starkCurve.Signature(BigInt(r), BigInt(s));
    const publicKey = ec.starkCurve.getPublicKey(device.privateKey);
    expect(ec.starkCurve.verify(signature, newOwnerMessageHash(account, '0x777'), publicKey)).toBe(true);
    expect(ec.starkCurve.verify(signature, newOwnerMessageHash(account, '0x0'), publicKey)).toBe(false);
  });

  test('an existing account on a class without owner slots is refused before anything is proved or sent', async () => {
    const { device, attempt, idToken, pepper } = signedIn();
    const chain = fakeChain({ deployed: true, owners: ['0x111'], anchor: '0x777', ownerSlots: false });
    const { backend, requests } = fakeBackend(chain);
    await expect(completeLogin({ provider: chain.provider, backend, chainId: SEPOLIA, classHash: CLASS_HASH, idToken, attempt, device, pepper }))
      .rejects.toThrow('older Kamui account class');
    expect(requests).toHaveLength(0);
  });

  test('a failed owner-slot read is not mistaken for an old class', async () => {
    const { device, attempt, idToken, pepper } = signedIn();
    const chain = fakeChain({ deployed: true, owners: ['0x111'], anchor: '0x777' });
    const call = chain.provider.callContract;
    chain.provider.callContract = async (req: { entrypoint: string }) => {
      if (req.entrypoint === 'get_owner_at') throw new RpcError({ code: 40, message: 'Contract error' } as any, 'starknet_call', {});
      return call(req);
    };
    const { backend, requests } = fakeBackend(chain);
    await expect(completeLogin({ provider: chain.provider, backend, chainId: SEPOLIA, classHash: CLASS_HASH, idToken, attempt, device, pepper }))
      .rejects.toThrow();
    expect(requests).toHaveLength(0);
  });

  test('returning device: nothing is sent', async () => {
    const { device, attempt, idToken, pepper } = signedIn();
    const chain = fakeChain({ deployed: true, owners: [device.publicKey], anchor: '0x777' });
    const { backend, requests } = fakeBackend(chain);

    const result = await completeLogin({ provider: chain.provider, backend, chainId: SEPOLIA, classHash: CLASS_HASH, idToken, attempt, device, pepper });

    expect(result).toMatchObject({ status: 'already-owner', existed: true });
    expect(result.transactionHash).toBeUndefined();
    expect(requests).toHaveLength(0);
    expect(chain.waited).toHaveLength(0);
  });

  test('a different pepper is a different account', async () => {
    const a = signedIn('0x1234');
    const b = signedIn('0x1235');
    expect(a.account).not.toBe(b.account);
  });

  test('refuses pepper 0 on mainnet, and allows it on a testnet', async () => {
    const { device, attempt, idToken } = signedIn();
    const chain = fakeChain({ deployed: false, owners: [], anchor: '0x0' });
    const { backend } = fakeBackend(chain);
    const args = { provider: chain.provider, backend, classHash: CLASS_HASH, idToken, attempt, device, pepper: { pepper: '0x0', keyVersion: 1 } };
    await expect(completeLogin({ ...args, chainId: MAINNET })).rejects.toThrow(/mainnet/);
    await expect(completeLogin({ ...args, chainId: SEPOLIA })).resolves.toMatchObject({ status: 'added' });
  });

  test('refuses a token for another attempt and a device key that did not start it', async () => {
    const { device, attempt, idToken, pepper } = signedIn();
    const chain = fakeChain({ deployed: false, owners: [], anchor: '0x0' });
    const { backend, requests } = fakeBackend(chain);
    const args = { provider: chain.provider, backend, chainId: SEPOLIA, classHash: CLASS_HASH, idToken, attempt, device, pepper };
    await expect(completeLogin({ ...args, idToken: fakeToken(baseClaims('0x1')) })).rejects.toThrow(/another nonce/);
    await expect(completeLogin({ ...args, device: newKeyPair() })).rejects.toThrow(/not the one/);
    expect(requests).toHaveLength(0);
  });

  test('the wait for the recovery transaction is bounded', async () => {
    const { device, attempt, idToken, pepper } = signedIn();
    const chain = fakeChain({ deployed: false, owners: [], anchor: '0x0' });
    const { backend } = fakeBackend(chain);
    chain.provider.waitForTransaction = () => new Promise(() => {});
    const args = { provider: chain.provider, backend, chainId: SEPOLIA, classHash: CLASS_HASH, idToken, attempt, device, pepper };
    await expect(completeLogin({ ...args, confirmTimeoutMs: 20 })).rejects.toThrow(/login: the recovery transaction 0xabc was sent but not confirmed within 0 s; it may still land/);
    await expect(completeLogin({ ...args, confirmTimeoutMs: 0 })).rejects.toThrow(/confirmTimeoutMs/);
    // The next login on this device finds the key an owner and sends nothing more.
    chain.provider.waitForTransaction = async () => ({});
    expect(await completeLogin(args)).toMatchObject({ status: 'already-owner' });
  });

  test('fails loudly if the recovery lands but the key is not an owner', async () => {
    const { device, attempt, idToken, pepper } = signedIn();
    const chain = fakeChain({ deployed: false, owners: [], anchor: '0x0' });
    const backend = { recover: async () => ({ transaction_hash: '0xdead' }) };
    await expect(
      completeLogin({ provider: chain.provider, backend, chainId: SEPOLIA, classHash: CLASS_HASH, idToken, attempt, device, pepper, ownerReadIntervalMs: 0 }),
    ).rejects.toThrow(/not an owner/);
  });

  describe('on an account whose owners set a waiting period', () => {
    const READY = 1_800_100_000;
    /** The views of version 2 while the login of `key` waits at anchor 0x777. */
    const waits = (key: string, over: Record<string, string[]> = {}) => ({
      get_login_delay: ['0x15180', '0x0', '0x0', '0x1'],
      get_pending_override_recovery: [`0x${READY.toString(16)}`, hash.computePoseidonHashOnElements([key, '0x777']), '0x1'],
      ...over,
    });
    const none = { get_login_delay: ['0x15180', '0x0', '0x0', '0x0'], get_pending_override_recovery: ['0x0', '0x0', '0x0'] };
    const setup = (views: Record<string, string[]>) => {
      const { device, attempt, idToken, account, pepper } = signedIn();
      const chain = fakeChain({ deployed: true, owners: ['0x111'], anchor: '0x777', views });
      const requests: RecoverRequest[] = [];
      const backend = { recover: async (request: RecoverRequest) => { requests.push(request); chain.state.views = waits(device.publicKey); return { transaction_hash: '0xabc' }; } };
      return { device, account, chain, requests, run: () => completeLogin({ provider: chain.provider, backend, chainId: SEPOLIA, classHash: CLASS_HASH, idToken, attempt, device, pepper, ownerReadIntervalMs: 0 }) };
    };
    const waiting = { readyAt: READY, endsAt: READY + 604_800 };

    test('the login waits, and says until when', async () => {
      const { run, account, requests } = setup(none);
      expect(await run()).toMatchObject({ account, status: 'waiting', waiting, existed: true, transactionHash: '0xabc' });
      expect(requests).toHaveLength(1);
    });

    test('signing in again with the same key proves nothing and starts nothing again', async () => {
      const { run, requests } = setup(none);
      await run();
      const again = await run();
      expect(again).toMatchObject({ status: 'waiting', waiting });
      expect(again.transactionHash).toBeUndefined();
      expect(requests).toHaveLength(1);
    });

    test('a login of another key, a recovery through another app and one that ran out are not this one', async () => {
      const { device, chain } = setup(none);
      const reader = new KamuiReader(chain.provider, '0x1');
      const at = (views: Record<string, string[]>) => { chain.state.views = views; return waitingLogin(reader, device.publicKey); };
      expect(await at(waits(device.publicKey))).toEqual(waiting);
      expect(await at(waits('0xdef'))).toBeNull();
      expect(await at(waits(device.publicKey, { get_login_delay: ['0x15180', '0x0', '0x0', '0x0'] }))).toBeNull();
      expect(await at(waits(device.publicKey, { get_pending_override_recovery: ['0x1', hash.computePoseidonHashOnElements([device.publicKey, '0x777']), '0x0'] }))).toBeNull();
      expect(await at({})).toBeNull();
    });
  });

  test('waits for a node that is a block behind the one that gave the receipt', async () => {
    const { device, attempt, idToken, pepper } = signedIn();
    const chain = fakeChain({ deployed: false, owners: [], anchor: '0x0' });
    const { backend } = fakeBackend(chain);
    const call = chain.provider.callContract;
    let reads = 0;
    chain.provider.callContract = async (request: any) => (request.entrypoint === 'is_owner' && ++reads < 4 ? ['0x0'] : call(request));
    expect(await completeLogin({ provider: chain.provider, backend, chainId: SEPOLIA, classHash: CLASS_HASH, idToken, attempt, device, pepper, ownerReadIntervalMs: 0 })).toMatchObject({ status: 'added' });
    expect(reads).toBe(4);
  });
});

describe('pepper from a recovery file', () => {
  const claims = { iss: GOOGLE, aud: AUD, sub: SUB };
  const file = exportPepper({ chainId: SEPOLIA, classHash: CLASS_HASH, claims, pepper: '0x1234', keyVersion: 3 });

  test('is used when the file belongs to this login', () => {
    expect(pepperFromFile(file, claims, SEPOLIA)).toEqual({ pepper: '0x1234', keyVersion: 3 });
  });

  test('is refused for another user or network', () => {
    expect(() => pepperFromFile(file, { ...claims, sub: 'someone-else' }, SEPOLIA)).toThrow(/another user/);
    expect(() => pepperFromFile(file, claims, MAINNET)).toThrow(/another user/);
    // A file made for another class is consistent with itself; it is refused when the caller
    // says which class is in use.
    expect(pepperFromFile(file, claims, SEPOLIA, file.classHash)).toEqual({ pepper: '0x1234', keyVersion: 3 });
    expect(() => pepperFromFile(file, claims, SEPOLIA, '0x999')).toThrow(/another user/);
  });
});

// The real pepper service, in process, with its own test issuer. This is the check that the
// SDK's key proof is the one the service accepts.
describe('against the pepper service', async () => {
  const issuer = await makeIssuer('kid-1');
  const service = makeService([issuer]);
  const viaService = (url: string, init: { method: string; headers: Record<string, string>; body: string }) =>
    service.handle(new Request(url, init), '203.0.113.9');

  async function login(overrides: Record<string, unknown> = {}) {
    const device = newKeyPair();
    const attempt: LoginAttempt = beginLogin('google', device.publicKey);
    const idToken = await issuer.sign({ iss: GOOGLE, aud: AUD, sub: SUB, nonce: attempt.nonce, iat: NOW / 1000 - 10, exp: NOW / 1000 + 3600, ...overrides });
    return { device, attempt, idToken };
  }

  test('the service accepts the SDK key proof and returns a pepper', async () => {
    const { device, attempt, idToken } = await login();
    const pepper = await fetchPepper({ serviceUrl: 'http://pepper.test/', idToken, attempt, device, fetch: viaService });
    expect(pepper.keyVersion).toBe(1);
    expect(BigInt(pepper.pepper)).toBeGreaterThan(0n);
    expect(BigInt(pepper.pepper)).toBeLessThan(1n << 250n);
  });

  test('the same user gets the same pepper from another device', async () => {
    const first = await login();
    const second = await login();
    const a = await fetchPepper({ serviceUrl: 'http://pepper.test', idToken: first.idToken, attempt: first.attempt, device: first.device, fetch: viaService });
    const b = await fetchPepper({ serviceUrl: 'http://pepper.test', idToken: second.idToken, attempt: second.attempt, device: second.device, fetch: viaService });
    expect(a.pepper).toBe(b.pepper);
  });

  test('a token without its device key gets nothing', async () => {
    const { attempt, idToken } = await login();
    // Someone who captured the token and even the blinding, but holds another key.
    const thief = newKeyPair();
    expect(() => keyProof(attempt, thief)).toThrow(/not the one/);
    const forged = { public_key: thief.publicKey, blinding: attempt.blinding, signature: ['0x1', '0x2'] };
    const response = await service.post({ jwt: idToken, ...forged });
    expect(response.status).toBe(401);
    expect(response.body.pepper).toBeUndefined();
  });

  test('service errors surface with their code, never as pepper 0', async () => {
    const { device, attempt, idToken } = await login({ aud: 'some-other-app' });
    await expect(fetchPepper({ serviceUrl: 'http://pepper.test', idToken, attempt, device, fetch: viaService })).rejects.toThrow(/pepper service:/);
  });

  test('a pepper above 2^250 - 1 is refused: no recovery file could hold it', async () => {
    const { device, attempt, idToken } = await login();
    const tooBig = `0x${(1n << 250n).toString(16)}`;
    const answers = (body: unknown) => async () => Response.json(body);
    const error = await fetchPepper({ serviceUrl: 'u', idToken, attempt, device, fetch: answers({ pepper: tooBig, key_version: 1 }) }).then(() => null, (e: unknown) => e as KamuiServiceError);
    expect(error).toMatchObject({ service: 'pepper', code: 'INVALID_PEPPER', status: 200 });
    expect(error!.message).toMatch(/pepper service: the pepper is out of range/);
    expect(JSON.stringify(error)).not.toContain(tooBig);
    // The largest pepper is fine, and so is what the export path accepts.
    const largest = `0x${((1n << 250n) - 1n).toString(16)}`;
    expect(await fetchPepper({ serviceUrl: 'u', idToken, attempt, device, fetch: answers({ pepper: largest, key_version: 1 }) })).toEqual({ pepper: largest, keyVersion: 1 });
    expect(() => exportPepper({ chainId: SEPOLIA, classHash: CLASS_HASH, claims: { iss: GOOGLE, aud: AUD, sub: SUB }, pepper: largest, keyVersion: 1 })).not.toThrow();
  });

  test('a service that does not answer is a TIMEOUT, also when the transport ignores the signal', async () => {
    const { device, attempt, idToken } = await login();
    let aborted = false;
    const silent = (_url: string, init: { signal?: AbortSignal }) => new Promise<Response>(() => { init.signal?.addEventListener('abort', () => { aborted = true; }); });
    const error = await fetchPepper({ serviceUrl: 'u', idToken, attempt, device, fetch: silent, timeoutMs: 20 }).then(() => null, (e: unknown) => e as KamuiServiceError);
    expect(error).toMatchObject({ service: 'pepper', code: 'TIMEOUT', status: 0, message: 'pepper service: no answer within 20 ms' });
    expect(aborted).toBe(true);
    const deaf = () => new Promise<Response>(() => {});
    await expect(fetchPepper({ serviceUrl: 'u', idToken, attempt, device, fetch: deaf, timeoutMs: 20 })).rejects.toMatchObject({ code: 'TIMEOUT' });
    await expect(fetchPepper({ serviceUrl: 'u', idToken, attempt, device, fetch: deaf, timeoutMs: 0 })).rejects.toMatchObject({ code: 'INVALID_TIMEOUT' });
    // A body that never finishes arriving is bounded too.
    const headersOnly = async () => new Response(new ReadableStream(), { status: 200, headers: { 'content-type': 'application/json' } });
    await expect(fetchPepper({ serviceUrl: 'u', idToken, attempt, device, fetch: headersOnly, timeoutMs: 20 })).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
});

describe('HTTP recovery jobs', () => {
  const recoverRequest = (): RecoverRequest => ({
    jwt: 'token', account: '0x1', newPubkey: '0x2', blinding: '0x3', pepper: '0x4',
    signature: ['0x5', '0x6'], keyProof: ['0x7', '0x8'], override: false,
  });

  test('a lost submission response retries the same capability; polling recovers from a dropped connection and a gateway error', async () => {
    const { httpRecoverBackend } = await import('../src/login');
    const requests: { url: string; body: any }[] = [];
    let submissions = 0;
    let polls = 0;
    const backend = httpRecoverBackend('https://api.test/', async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push({ url, body });
      expect(init.signal).toBeDefined();
      if (url.endsWith('/recover')) {
        if (++submissions === 1) throw new Error('response lost after acceptance');
        return Response.json({ jobId: body.jobId }, { status: 202 });
      }
      if (++polls === 1) return Response.json({ status: 'running' });
      if (polls === 2) throw new Error('connection lost');
      if (polls === 3) return Response.json({ error: 'gateway' }, { status: 502 });
      return Response.json({ status: 'succeeded', result: { transaction_hash: '0xabc' } });
    }, { pollIntervalMs: 0 });
    expect(await backend.recover(recoverRequest())).toEqual({ transaction_hash: '0xabc' });
    expect(submissions).toBe(2);
    expect(polls).toBe(4);
    expect(new Set(requests.map((r) => r.body.jobId)).size).toBe(1);
    expect(requests[0]!.body.jobId).toMatch(/^0x[0-9a-f]{62}$/);
    for (const req of requests.filter((r) => r.url.endsWith('/status'))) {
      expect(Object.keys(req.body)).toEqual(['jobId']);
      expect(req.url).not.toContain(req.body.jobId);
    }
  });

  test('terminal failure and unknown job are surfaced without resubmitting', async () => {
    const { httpRecoverBackend } = await import('../src/login');
    for (const reply of [
      Response.json({ status: 'failed', error: 'PROVER_FAILED', httpStatus: 502 }),
      Response.json({ error: 'RECOVERY_JOB_NOT_FOUND' }, { status: 404 }),
      Response.json({ status: 'succeeded', result: {} }),
    ]) {
      let submissions = 0;
      const backend = httpRecoverBackend('https://api.test', async (url, init) => {
        if (url.endsWith('/recover')) {
          submissions++;
          return Response.json({ jobId: JSON.parse(init.body).jobId }, { status: 202 });
        }
        return reply;
      }, { pollIntervalMs: 0 });
      await expect(backend.recover(recoverRequest())).rejects.toThrow('recover API:');
      expect(submissions).toBe(1);
    }
  });

  test('waiting is bounded and does not submit another recovery when the deadline expires', async () => {
    const { httpRecoverBackend } = await import('../src/login');
    let submissions = 0;
    const backend = httpRecoverBackend('https://api.test', async (url, init) => {
      if (url.endsWith('/recover')) {
        submissions++;
        return Response.json({ jobId: JSON.parse(init.body).jobId }, { status: 202 });
      }
      return Response.json({ status: 'running' });
    }, { pollIntervalMs: 1, timeoutMs: 15 });
    await expect(backend.recover(recoverRequest())).rejects.toThrow('polling timed out; recovery may still complete');
    expect(submissions).toBe(1);
  });

  test('an unrecoverable submission is not retried and lost submissions have a bounded retry count', async () => {
    const { httpRecoverBackend } = await import('../src/login');
    for (const disconnected of [false, true]) {
      let attempts = 0;
      const backend = httpRecoverBackend('https://api.test', async () => {
        attempts++;
        if (disconnected) throw new Error('offline');
        return Response.json({ error: 'BAD_SIGNATURE' }, { status: 400 });
      }, { pollIntervalMs: 0 });
      await expect(backend.recover(recoverRequest())).rejects.toThrow(disconnected ? 'submission unavailable' : 'BAD_SIGNATURE');
      expect(attempts).toBe(disconnected ? 3 : 1);
    }
  });
});

test('HTTP recovery bounds each request even if a transport ignores the abort signal', async () => {
  const { httpRecoverBackend } = await import('../src/login');
  let attempts = 0;
  const signals: AbortSignal[] = [];
  const backend = httpRecoverBackend('https://api.test', async (_, init) => {
    attempts++;
    signals.push(init.signal!);
    return new Promise<Response>(() => {});
  }, { requestTimeoutMs: 5, pollIntervalMs: 0 });
  await expect(backend.recover({} as RecoverRequest)).rejects.toThrow('submission unavailable');
  expect(attempts).toBe(3);
  expect(signals.every((s) => s.aborted)).toBe(true);
});

describe('Discord login', () => {
  const iss = 'https://discord.com';
  const client = '123';
  const redirect = 'http://localhost:5173/callback';
  const login = beginLogin('discord', newKeyPair().publicKey);
  const claims = { ...baseClaims(login.nonce), iss, aud: [client] };
  const query = new URLSearchParams({ iss, code: 'local', state: login.state }).toString();
  const answering = (body: object, status = 200) => async () => Response.json(body, { status });

  test('only the PKCE challenge leaves the tab before the exchange', async () => {
    const url = new URL(authUrl(login, client, redirect));
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.href).not.toContain(login.verifier!);
    const idToken = fakeToken(claims);
    const result = await exchangeDiscordCode(query, login, client, redirect, async (endpoint, init) => {
      expect(endpoint).toBe(`${iss}/api/oauth2/token`);
      expect(init).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store' });
      expect((init.body as URLSearchParams).get('code_verifier')).toBe(login.verifier!);
      return Response.json({ id_token: idToken });
    });
    expect(result).toMatchObject({ idToken, claims: { aud: client } });
    expect(() => parseLoginRedirect(`#id_token=${idToken}`, login)).toThrow('answers with a code');
  });

  test('a callback that is not the answer to this attempt never reaches the exchange', async () => {
    let calls = 0;
    const send = async () => { calls++; return Response.json({}); };
    const bad: [string, string][] = [
      [`${query}&code=y`, 'repeated field'], ['code=x', 'state mismatch'], [query.replace(login.state, '0x1'), 'state mismatch'],
      [query.replace('discord', 'other'), 'does not name Discord'], [`error=access_denied&state=${login.state}`, 'discord answered access_denied'],
    ];
    for (const [answer, why] of bad) await expect(exchangeDiscordCode(answer, login, client, redirect, send)).rejects.toThrow(why);
    expect(await exchangeDiscordCode('', login, client, redirect, send)).toBeNull();
    await expect(exchangeDiscordCode(query, beginLogin('google', newKeyPair().publicKey), client, redirect, send)).rejects.toThrow('not started with Discord');
    expect(calls).toBe(0);
  });

  test('a token for another issuer, audience or nonce is refused', async () => {
    for (const patch of [{ iss: GOOGLE, aud: client }, { aud: ['other'] }, { aud: [client, 'other'] }, { aud: client }, { nonce: '0x1' }]) {
      await expect(exchangeDiscordCode(query, login, client, redirect, answering({ id_token: fakeToken({ ...claims, ...patch }) }))).rejects.toThrow('login:');
    }
    await expect(exchangeDiscordCode(query, login, client, redirect, answering({}, 400))).rejects.toThrow('discord answered no token');
    await expect(exchangeDiscordCode(query, login, client, redirect, answering({}))).rejects.toThrow('no id_token');
  });
});

describe('Facebook login', () => {
  const login = beginLogin('facebook', newKeyPair().publicKey);
  const claims = { ...baseClaims(login.nonce), iss: 'https://www.facebook.com' };

  test('asks for the token itself, and for nothing beyond openid', () => {
    const { origin, pathname, searchParams } = new URL(authUrl(login, '123', 'http://localhost:5173/callback'));
    expect(origin + pathname).toBe('https://www.facebook.com/dialog/oauth');
    expect(Object.fromEntries(searchParams)).toEqual({ client_id: '123', redirect_uri: 'http://localhost:5173/callback', nonce: login.nonce, state: login.state, response_type: 'id_token', scope: 'openid' });
  });

  test('reads the token from the fragment, with its escaped slashes as slashes', () => {
    const payload = JSON.stringify(claims).replaceAll('/', '\\/');
    const token = `h.${Buffer.from(payload).toString('base64url')}.s`;
    expect(parseLoginRedirect(`#id_token=${token}&state=${login.state}`, login)?.claims.iss).toBe('https://www.facebook.com');
  });

  test('reads a cancelled sign-in from the query, for Facebook only', () => {
    const query = '?error_reason=user_denied&error=access_denied';
    expect(() => parseLoginRedirect('#_=_', login, query)).toThrow('facebook answered access_denied');
    expect(parseLoginRedirect('#_=_', login)).toBeNull();
    expect(parseLoginRedirect('', beginLogin('google', newKeyPair().publicKey), query)).toBeNull();
  });
});

describe('Twitch login', () => {
  const login = beginLogin('twitch', newKeyPair().publicKey);

  test('asks for the token itself, reads it from the fragment and a refusal from the query', () => {
    const { origin, pathname, searchParams } = new URL(authUrl(login, 'abc', 'http://localhost:5173/callback'));
    expect(origin + pathname).toBe('https://id.twitch.tv/oauth2/authorize');
    expect(Object.fromEntries(searchParams)).toEqual({ client_id: 'abc', redirect_uri: 'http://localhost:5173/callback', nonce: login.nonce, state: login.state, response_type: 'id_token', scope: 'openid' });
    const token = `h.${Buffer.from(JSON.stringify({ ...baseClaims(login.nonce), iss: 'https://id.twitch.tv/oauth2' })).toString('base64url')}.s`;
    expect(parseLoginRedirect(`#id_token=${token}&state=${login.state}`, login)?.claims.iss).toBe('https://id.twitch.tv/oauth2');
    expect(() => parseLoginRedirect('', login, '?error=access_denied')).toThrow('twitch answered access_denied');
  });
});
