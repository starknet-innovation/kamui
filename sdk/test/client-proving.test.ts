import { describe, expect, test } from 'bun:test';
import { RpcError, hash } from 'starknet';
import { accountAddressFromLogin, identity } from '../src/address';
import { blake2s } from '@noble/hashes/blake2.js';
import { assertTokenLastsForProving, browserRecoverBackend, clientProofFacts, recoveryMessage, v2ConfigFor, V2_HEADER, V2_HEADER_9EC459A7, V2_MAINNET_CONFIG, V2_PROGRAM, V2_SEPOLIA_CONFIG, type ClientProof } from '../src/client-proving';
import { type RecoverRequest } from '../src/login';
import { shortStringFelt } from '../src/utils';

const CLASS = '0x123';
const SEPOLIA = '0x534e5f5345504f4c4941';
const MAINNET = '0x534e5f4d41494e';
const CLAIMS = { iss: 'https://accounts.google.com', aud: 'client', sub: 'subject', nonce: '0x1', iat: 1, exp: 9999999999 };
const PEPPER = '0x456';
const ACCOUNT = accountAddressFromLogin(CLASS, CLAIMS, PEPPER);
const ACCOUNT_ID = identity(CLAIMS, PEPPER);
const ANCHOR = '0x777';
const B64 = (data: object) => Buffer.from(JSON.stringify(data)).toString('base64url');
const request = (): RecoverRequest => ({ jwt: `${B64({ alg: 'RS256', kid: 'k' })}.${B64(CLAIMS)}.c2ln`, account: ACCOUNT, newPubkey: '0x2', blinding: '0x3', pepper: PEPPER, signature: ['0x4', '0x5'], keyProof: ['0x6', '0x7'], override: false });
const message = (anchor = ANCHOR) => recoveryMessage(ACCOUNT, ACCOUNT_ID, '0x2', anchor);
const preimage = (anchor = ANCHOR, config = V2_SEPOLIA_CONFIG) => ['0x1', '0x8', V2_PROGRAM, shortStringFelt('VIRTUAL_SNOS0'), '0x64', '0xabc', config, '0x1', message(anchor)];
const proof = (anchor = ANCHOR): ClientProof => ({ proof: Buffer.from(V2_HEADER + '00', 'hex').toString('base64'), proofFacts: clientProofFacts(preimage(anchor), message(anchor), SEPOLIA) });

function setup(deployed = true) {
  const state = { deployed, anchor: deployed ? ANCHOR : '0x0' };
  const waits: string[] = [];
  const requests: { path: string; body: any }[] = [];
  const provider = {
    getClassHashAt: async () => {
      if (!state.deployed) throw new RpcError({ code: 20, message: 'Contract not found' }, 'starknet_getClassHashAt', {});
      return CLASS;
    },
    callContract: async ({ entrypoint }: { entrypoint: string }) => {
      if (entrypoint !== 'get_owners_anchor') throw Error('unexpected read');
      return [state.anchor];
    },
    waitForTransaction: async (hash: string) => { waits.push(hash); },
    getChainId: async () => SEPOLIA,
  } as any;
  const send = async (url: string, init: { body: string }) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(init.body);
    requests.push({ path, body });
    if (path === '/deploy/authenticated') {
      state.deployed = true;
      return Response.json({ jobId: body.jobId }, { status: 202 });
    }
    if (path === '/relay') return Response.json({ jobId: body.jobId }, { status: 202 });
    if (path === '/recover/status') return Response.json({ status: 'succeeded', result: { transaction_hash: requests.some(r => r.path === '/relay') ? '0xb' : '0xa' } });
    throw Error('unexpected route');
  };
  return { state, provider, requests, waits, send };
}

describe('client proof validation', () => {
  test('the recovery statement matches the Cairo message shape, including the account in its payload', () => {
    expect(BigInt(message())).toBe(BigInt(hash.computePoseidonHashOnElements([ACCOUNT, '0x0', '0x5', ACCOUNT, ACCOUNT_ID, '0x2', ANCHOR, '0x0'])));
    const facts = clientProofFacts(preimage(), message(), SEPOLIA);
    expect(facts).toEqual([shortStringFelt('PROOF2'), shortStringFelt('VIRTUAL_SNOS'), ...preimage().slice(2)]);
  });

  test('rejects incompatible output envelopes, program, output version, message count and bindings', () => {
    for (const [index, value] of [[0, '0x2'], [1, '0x7'], [2, '0x1'], [3, '0x2'], [4, '0x20000000000000'], [7, '0x0'], [8, '0x1'], [5, 'not a felt'], [6, '0x' + 'f'.repeat(64)], [6, '0x1']] as [number, string][]) {
      const changed = preimage(); changed[index] = value;
      expect(() => clientProofFacts(changed, message(), SEPOLIA)).toThrow('recovery output mismatch');
    }
    expect(() => clientProofFacts(preimage().slice(1), message(), SEPOLIA)).toThrow('recovery output mismatch');
    expect(() => clientProofFacts([...preimage(), '0x0'], message(), SEPOLIA)).toThrow('recovery output mismatch');
  });

  test('the OS config hash is per network: a proof for one chain is refused on the other, and other chains have no profile', () => {
    expect(clientProofFacts(preimage(ANCHOR, V2_MAINNET_CONFIG), message(), MAINNET)[6]).toBe(V2_MAINNET_CONFIG);
    expect(() => clientProofFacts(preimage(ANCHOR, V2_MAINNET_CONFIG), message(), SEPOLIA)).toThrow('recovery output mismatch');
    expect(() => clientProofFacts(preimage(), message(), MAINNET)).toThrow('recovery output mismatch');
    expect(() => clientProofFacts(preimage(), message(), '0x1234')).toThrow('no proving profile for this network');
    expect(v2ConfigFor('not a felt')).toBeNull();
  });

  // OsChainInfo::compute_virtual_os_config_hash (starkware-libs/sequencer, crates/starknet_api/src/core.rs)
  // from Starknet 0.14.3 on: Blake2s over ['StarknetOsConfig4', chain id, STRK fee token], each felt
  // encoded as starknet-types-core's Blake2Felt252 does (2 big-endian u32 words below 2^63, else 8
  // with the top bit set), the words as little-endian bytes, the digest read little-endian mod p.
  test('both pinned config hashes follow from the OS formula', () => {
    const P = (1n << 251n) + 17n * (1n << 192n) + 1n;
    const blakeFelts = (felts: bigint[]) => {
      const words: number[] = [];
      for (const x of felts) {
        const be = x.toString(16).padStart(64, '0');
        if (x < 1n << 63n) words.push(parseInt(be.slice(48, 56), 16), parseInt(be.slice(56), 16));
        else { const start = words.length; for (let i = 0; i < 8; i++) words.push(parseInt(be.slice(i * 8, i * 8 + 8), 16)); words[start] = (words[start]! | 0x80000000) >>> 0; }
      }
      const bytes = new Uint8Array(words.length * 4);
      words.forEach((w, i) => new DataView(bytes.buffer).setUint32(i * 4, w, true));
      const digest = blake2s(bytes);
      let value = 0n;
      for (let i = 31; i >= 0; i--) value = (value << 8n) | BigInt(digest[i]!);
      return value % P;
    };
    const STRK = BigInt('0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d');
    const config = (chain: string) => blakeFelts([BigInt(shortStringFelt('StarknetOsConfig4')), BigInt(chain), STRK]);
    expect(config(SEPOLIA)).toBe(BigInt(V2_SEPOLIA_CONFIG));
    expect(config(MAINNET)).toBe(BigInt(V2_MAINNET_CONFIG));
  });
});

describe('browser recovery orchestration', () => {
  test('existing-account proof submission contains no JWT, pepper, blinding, key proof or adapter extras', async () => {
    const f = setup();
    let proved = 0;
    const backend = browserRecoverBackend({ apiUrl: 'https://api.test', classHash: CLASS, chainId: SEPOLIA, provider: f.provider, polling: { pollIntervalMs: 0 }, send: f.send, prove: async (r, anchor) => {
      proved++;
      expect(r.jwt).toBe(request().jwt);
      expect(anchor).toBe(ANCHOR);
      return { ...proof(anchor), jwt: r.jwt, pepper: r.pepper, account: '0xdead' } as any;
    } });
    expect(await backend.recover(request())).toEqual({ transaction_hash: '0xb' });
    expect(proved).toBe(1);
    expect(f.requests.map(r => r.path)).toEqual(['/relay', '/recover/status']);
    const body = f.requests[0]!.body;
    expect(Object.keys(body).sort()).toEqual(['account', 'jobId', 'newPubkey', 'override', 'proof', 'proofFacts', 'signature']);
    expect(body.account).toBe(ACCOUNT);
    for (const r of f.requests) {
      expect(JSON.stringify(r.body)).not.toContain(request().jwt);
      expect(r.body).not.toHaveProperty('pepper');
      expect(r.body).not.toHaveProperty('blinding');
      expect(r.body).not.toHaveProperty('keyProof');
    }
  });

  test('a proof of either circuit is submitted; a proof of any other circuit never leaves the browser', async () => {
    const other = V2_HEADER.slice(0, -2) + '00';
    for (const [header, accepted] of [[V2_HEADER, true], [V2_HEADER_9EC459A7, true], [other, false]] as const) {
      const f = setup();
      const backend = browserRecoverBackend({ apiUrl: 'https://api.test', classHash: CLASS, chainId: SEPOLIA, provider: f.provider, polling: { pollIntervalMs: 0 }, send: f.send,
        prove: async (_r, anchor) => ({ ...proof(anchor), proof: Buffer.from(header + '00', 'hex').toString('base64') }) });
      if (accepted) expect(await backend.recover(request())).toEqual({ transaction_hash: '0xb' });
      else {
        await expect(backend.recover(request())).rejects.toThrow('incompatible proof profile');
        expect(f.requests).toEqual([]);
      }
    }
  });

  test('first deployment authenticates before proving and uses distinct job capabilities', async () => {
    const f = setup(false);
    let proved = false;
    const backend = browserRecoverBackend({ apiUrl: 'https://api.test', classHash: CLASS, chainId: SEPOLIA, provider: f.provider, send: f.send, polling: { pollIntervalMs: 0 }, prove: async (_r, anchor) => {
      expect(f.state.deployed).toBe(true);
      expect(f.waits).toEqual(['0xa']);
      expect(anchor).toBe('0x0');
      proved = true;
      return proof(anchor);
    } });
    expect(await backend.recover(request())).toEqual({ transaction_hash: '0xb' });
    expect(proved).toBe(true);
    expect(f.requests.map(r => r.path)).toEqual(['/deploy/authenticated', '/recover/status', '/relay', '/recover/status']);
    expect(f.requests[0]!.body).toMatchObject(request());
    expect(f.requests[0]!.body.jobId).not.toBe(f.requests[2]!.body.jobId);
    expect(f.requests[2]!.body).not.toHaveProperty('jwt');
    for (const r of f.requests) expect(r.body).not.toHaveProperty('pass');
  });

  test('a sign-up pass goes with the deployment and the proof, and with nothing else', async () => {
    const f = setup(false);
    const pass = 'kamui_pass_TEST_ONLY';
    const backend = browserRecoverBackend({ apiUrl: 'https://api.test', classHash: CLASS, chainId: SEPOLIA, provider: f.provider, send: f.send, polling: { pollIntervalMs: 0 }, pass, prove: async (r, anchor) => {
      expect(r).not.toHaveProperty('pass');
      return proof(anchor);
    } });
    expect(await backend.recover(request())).toEqual({ transaction_hash: '0xb' });
    expect(f.requests.map(r => [r.path, r.body.pass])).toEqual([['/deploy/authenticated', pass], ['/recover/status', undefined], ['/relay', pass], ['/recover/status', undefined]]);
  });

  test('the configured network decides: an RPC on another network, or a network without a profile, is refused before any request or proof', async () => {
    const f = setup(false);
    let proved = 0;
    f.provider.getChainId = async () => MAINNET;
    const wrongRpc = browserRecoverBackend({ apiUrl: 'https://api.test', classHash: CLASS, chainId: SEPOLIA, provider: f.provider, send: f.send, prove: async () => { proved++; return proof(); } });
    await expect(wrongRpc.recover(request())).rejects.toThrow('the RPC is on another network than this keychain');
    const noProfile = browserRecoverBackend({ apiUrl: 'https://api.test', classHash: CLASS, chainId: '0x1234', provider: f.provider, send: f.send, prove: async () => { proved++; return proof(); } });
    await expect(noProfile.recover(request())).rejects.toThrow('no proving profile for this network');
    expect(proved).toBe(0);
    expect(f.requests).toHaveLength(0);
  });

  test('a mainnet keychain accepts only a mainnet proof', async () => {
    const f = setup();
    f.provider.getChainId = async () => MAINNET;
    const mainnetProof = (anchor: string): ClientProof => ({ proof: Buffer.from(V2_HEADER + '00', 'hex').toString('base64'), proofFacts: clientProofFacts(preimage(anchor, V2_MAINNET_CONFIG), message(anchor), MAINNET) });
    const ok = browserRecoverBackend({ apiUrl: 'https://api.test', classHash: CLASS, chainId: MAINNET, provider: f.provider, polling: { pollIntervalMs: 0 }, send: f.send, prove: async (_r, anchor) => mainnetProof(anchor) });
    expect(await ok.recover(request())).toEqual({ transaction_hash: '0xb' });
    const sepoliaProof = browserRecoverBackend({ apiUrl: 'https://api.test', classHash: CLASS, chainId: MAINNET, provider: f.provider, send: f.send, prove: async (_r, anchor) => proof(anchor) });
    await expect(sepoliaProof.recover(request())).rejects.toThrow('recovery output mismatch');
  });

  test('unsupported proving fails before first-deployment authentication or chain access', async () => {
    const f = setup(false);
    f.provider.getClassHashAt = async () => { throw Error('must not read'); };
    const backend = browserRecoverBackend({ apiUrl: 'https://api.test', classHash: CLASS, chainId: SEPOLIA, provider: f.provider, send: f.send, assertSupported: () => { throw Error('unsupported browser'); }, prove: async () => { throw Error('must not prove'); } });
    await expect(backend.recover(request())).rejects.toThrow('unsupported browser');
    expect(f.requests).toEqual([]);
  });

  test('a failed browser proof never falls back to an API prover or submits private input', async () => {
    const f = setup();
    const backend = browserRecoverBackend({ apiUrl: 'https://api.test', classHash: CLASS, chainId: SEPOLIA, provider: f.provider, send: f.send, prove: async () => { throw Error('browser memory exhausted'); } });
    await expect(backend.recover(request())).rejects.toThrow('browser memory exhausted');
    expect(f.requests).toEqual([]);
  });

  test('an expiring token is refused before first deployment, chain reads or proving', async () => {
    const f = setup(false);
    let proved = 0;
    f.provider.getClassHashAt = async () => { throw Error('must not read'); };
    const backend = browserRecoverBackend({ apiUrl: 'https://api.test', classHash: CLASS, chainId: SEPOLIA, provider: f.provider, send: f.send, prove: async () => { proved++; return proof(); } });
    const jwt = `${B64({ alg: 'RS256', kid: 'k' })}.${B64({ ...CLAIMS, exp: Math.floor(Date.now() / 1000) + 899 })}.c2ln`;
    await expect(backend.recover({ ...request(), jwt })).rejects.toThrow('expires too soon');
    expect(proved).toBe(0);
    expect(f.requests).toEqual([]);
  });

  test('a token must last 15 minutes, or half its life when it lives shorter', () => {
    const asks = (life: number, left: number) => () => assertTokenLastsForProving({ iat: 1000, exp: 1000 + life }, 1000 + life - left);
    // Google: one hour.
    expect(asks(3600, 900)).not.toThrow();
    expect(asks(3600, 899)).toThrow('expires too soon');
    // Twitch: 15 minutes in all, so a fresh one never has 15 minutes left.
    expect(asks(900, 890)).not.toThrow();
    expect(asks(900, 450)).not.toThrow();
    expect(asks(900, 449)).toThrow('expires too soon');
  });

  test('a changed signature anchor stops before expensive proving or relay', async () => {
    const f = setup();
    let proved = 0;
    const backend = browserRecoverBackend({ apiUrl: 'https://api.test', classHash: CLASS, chainId: SEPOLIA, provider: f.provider, send: f.send, prove: async () => { proved++; return proof(); } });
    await expect(backend.recover({ ...request(), ownersAnchor: '0x778' })).rejects.toThrow('owners changed');
    expect(proved).toBe(0);
    expect(f.requests).toEqual([]);
    // The optional field is local metadata, and a matching anchor still works.
    expect(await backend.recover({ ...request(), ownersAnchor: '0x0777' })).toEqual({ transaction_hash: '0xb' });
    expect(proved).toBe(1);
    expect(f.requests[0]!.body).not.toHaveProperty('ownersAnchor');
  });

  test('submission hook runs once after proof validation and before any relay request', async () => {
    const f = setup();
    const events: string[] = [];
    const backend = browserRecoverBackend({ apiUrl: 'https://api.test', classHash: CLASS, chainId: SEPOLIA, provider: f.provider, polling: { pollIntervalMs: 0 }, prove: async () => { events.push('prove'); return proof(); }, onSubmitting: () => events.push('submitting'), onStatus: status => events.push(status), send: async (url, init) => { events.push(new URL(url).pathname); return f.send(url, init); } });
    await backend.recover(request());
    expect(events).toEqual(['prove', 'submitting', 'Submitting your proof…', '/relay', '/recover/status']);
    let submitted = 0;
    const failed = browserRecoverBackend({ apiUrl: 'https://api.test', classHash: CLASS, chainId: SEPOLIA, provider: f.provider, prove: async () => ({ ...proof(), proofFacts: [] }), onSubmitting: () => { submitted++; } });
    await expect(failed.recover(request())).rejects.toThrow('recovery output mismatch');
    expect(submitted).toBe(0);
  });

  test('RPC outages are not mistaken for a first deployment and do not send the token', async () => {
    const f = setup();
    f.provider.getClassHashAt = async () => { throw Error('RPC unavailable'); };
    const backend = browserRecoverBackend({ apiUrl: 'https://api.test', classHash: CLASS, chainId: SEPOLIA, provider: f.provider, send: f.send, prove: async () => proof() });
    await expect(backend.recover(request())).rejects.toThrow('RPC unavailable');
    expect(f.requests).toEqual([]);
  });

  test('contract-not-found is recognized across separately bundled starknet.js constructors', async () => {
    const f = setup(false);
    f.provider.getClassHashAt = async () => {
      if (!f.state.deployed) throw { isType: (name: string) => name === 'CONTRACT_NOT_FOUND', baseError: { code: 20 } };
      return CLASS;
    };
    const backend = browserRecoverBackend({ apiUrl: 'https://api.test', classHash: CLASS, chainId: SEPOLIA, provider: f.provider, send: f.send, polling: { pollIntervalMs: 0 }, prove: async (_r, anchor) => proof(anchor) });
    expect(await backend.recover(request())).toEqual({ transaction_hash: '0xb' });
    expect(f.requests[0]!.path).toBe('/deploy/authenticated');
  });

  test('a mismatched account, facts or proof circuit is refused before relay', async () => {
    for (const mode of ['account', 'message', 'program', 'version', 'header'] as const) {
      const f = setup();
      const p = proof();
      if (mode === 'message') p.proofFacts[8] = '0x1';
      if (mode === 'program') p.proofFacts[2] = '0x1';
      if (mode === 'version') p.proofFacts[0] = shortStringFelt('PROOF1');
      if (mode === 'header') p.proof = 'AAAA';
      const backend = browserRecoverBackend({ apiUrl: 'https://api.test', classHash: CLASS, chainId: SEPOLIA, provider: f.provider, send: f.send, prove: async () => p });
      await expect(backend.recover({ ...request(), ...(mode === 'account' ? { account: '0x1' } : {}) })).rejects.toThrow('prover:');
      expect(f.requests).toEqual([]);
    }
  });

  test('a lost relay response retries identical proof and capability without re-proving', async () => {
    const f = setup();
    let attempts = 0, proved = 0;
    const backend = browserRecoverBackend({ apiUrl: 'https://api.test', classHash: CLASS, chainId: SEPOLIA, provider: f.provider, polling: { pollIntervalMs: 0 }, prove: async () => { proved++; return proof(); }, send: async (url, init) => {
      if (url.endsWith('/relay') && ++attempts === 1) {
        // The attempt was accepted, but its HTTP response was lost.
        f.requests.push({ path: '/relay', body: JSON.parse(init.body) });
        throw Error('lost response');
      }
      return f.send(url, init);
    } });
    expect(await backend.recover(request())).toEqual({ transaction_hash: '0xb' });
    expect(proved).toBe(1);
    expect(attempts).toBe(2);
    expect(f.requests[0]!.body).toEqual(f.requests[1]!.body);
    expect(f.requests.every(r => r.path !== '/recover' && r.path !== '/deploy/authenticated')).toBe(true);
  });
});
