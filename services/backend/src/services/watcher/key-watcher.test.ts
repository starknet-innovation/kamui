// Kamui: the registry key watcher, with fake chain events and a fake issuer.
import { describe, expect, test } from 'bun:test';
import { CallData, RpcError, RpcProvider, byteArray, hash } from 'starknet';
import { byteArraysFromFelts, modulusHash, modulusLimbs, parseRegistryEvent } from '../../jwk/modulus';
import { setLogSink } from '../../log';
import { JWK_REGISTRY_CLASSES_NOW } from '../../scripts/mainnet-registry-plan';
import { TEST_JWK, cairoFixture } from '../../test-fixtures';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alertIdentity, failureCode, formatDuration } from './alerts';
import { DEFAULT_MISSING_KEY_GRACE_SECONDS, watcherConfig } from './config';
import { slot } from './governance';
import { watchOnce, watchOnceWithState } from './once';
import { poller } from './poller';
import { readWatcherState, writeWatcherState } from './state';
import { missingKeyId, type WatcherDeps } from './types';
import { baselineIssuers, checkEvents, checkPublishedKeys, IncompletePassError } from './verification';

const GOOGLE = 'https://accounts.google.com';
const APPLE = 'https://appleid.apple.com';
const KEY_SET = hash.getSelectorFromName('KeySet');
const KEY_REMOVED = hash.getSelectorFromName('KeyRemoved');
const OTHER_N = Buffer.concat([Buffer.from(TEST_JWK.n, 'base64url').subarray(0, 250), Buffer.from([1, 2, 3, 4, 5, 7])]).toString('base64url');
const jwk = (kid: string, n = TEST_JWK.n) => ({ kid, kty: 'RSA', alg: 'RS256', use: 'sig', e: 'AQAB', n });
const hashOf = (n: string) => '0x' + modulusHash(modulusLimbs(n)).toString(16);
const names = (iss: string, kid: string) => CallData.compile([byteArray.byteArrayFromString(iss), byteArray.byteArrayFromString(kid)]) as string[];

/** The fake registry's class hash; a test changes it to simulate an upgrade. */
const CLASS = '0x105b5dc6709f9afbb8cd0b3b99fdc9a518c938c17badfd317c9076d189577c7';
let classHash = CLASS;
let block = 100;
/** The fake chain's hash for a block number; a test swaps it to simulate a reorg. */
let blockHashOf = (n: number) => '0x' + (n * 7 + 3).toString(16);
const keySet = (kid: string, n: string, iss = GOOGLE) => ({ keys: [KEY_SET, hashOf(n)], data: names(iss, kid), block_number: ++block, transaction_hash: `0x${block.toString(16)}` });
const keyRemoved = (kid: string, iss = GOOGLE) => ({ keys: [KEY_REMOVED], data: names(iss, kid), block_number: ++block, transaction_hash: `0x${block.toString(16)}` });

function watcher(events: any[], published: Record<string, ReturnType<typeof jwk>[] | Error>, webhookUrl?: string, stored: () => string[] = () => { throw new Error("'UNKNOWN_KID'"); }) {
  const posts: { url: string; body: any }[] = [];
  const deps: WatcherDeps = {
    provider: { getEvents: async () => ({ events }), getBlockNumber: async () => block, getBlock: async (n: number) => ({ block_hash: blockHashOf(n) }), callContract: async () => stored(), getClassHashAt: async () => classHash },
    registryAddress: '0x1',
    fromBlock: 0,
    fetchKeys: async (iss) => {
      const keys = published[iss] ?? [];
      if (keys instanceof Error) throw keys;
      return keys;
    },
    webhookUrl,
    send: async (url, init) => (posts.push({ url, body: JSON.parse(init!.body as string) }), new Response('ok')),
  };
  return { deps, posts };
}

async function once(deps: WatcherDeps) {
  const lines: any[] = [];
  const previous = setLogSink((line) => lines.push(JSON.parse(line)));
  try {
    return { ...(await watchOnce(deps)), lines };
  } finally {
    setLogSink(previous);
  }
}

describe('hashing', () => {
  test('the hash is poseidon over the 24 limbs the Cairo fixture holds, and an event decodes to it', async () => {
    const { limbs } = await cairoFixture();
    expect(modulusLimbs(TEST_JWK.n)).toEqual(limbs);
    expect('0x' + modulusHash(limbs).toString(16)).toBe(hash.computePoseidonHashOnElements(limbs));
    const event = parseRegistryEvent(keySet('kid-1', TEST_JWK.n));
    expect(event).toMatchObject({ kind: 'set', iss: GOOGLE, kid: 'kid-1', modulusHash: modulusHash(limbs) });
    expect(parseRegistryEvent({ keys: ['0x1234'], data: [] })).toBeNull();
  });
});

describe('watcher', () => {
  test('keys that match the issuer raise nothing: exit code 0', async () => {
    const { deps, posts } = watcher([keySet('kid-1', TEST_JWK.n), keySet('kid-2', OTHER_N), keySet('a-1', TEST_JWK.n, APPLE)], { [GOOGLE]: [jwk('kid-1'), jwk('kid-2', OTHER_N)], [APPLE]: [jwk('a-1')] }, 'https://hooks.test/x');
    const { code, result, lines } = await once(deps);
    expect(code).toBe(0);
    expect(result.verified).toBe(3);
    expect(lines.filter((l) => l.level === 'error')).toHaveLength(0);
    expect(posts).toHaveLength(0);
  });

  test('a key whose hash differs from the issuer\'s is an alert: error log, webhook, exit code 1', async () => {
    const bad = keySet('kid-1', OTHER_N);
    const { deps, posts } = watcher([bad], { [GOOGLE]: [jwk('kid-1')] }, 'https://hooks.test/x');
    const { code, lines } = await once(deps);
    expect(code).toBe(1);
    const alert = lines.find((l) => l.event === 'registry_key_alert');
    expect(alert).toMatchObject({ level: 'error', reason: 'MODULUS_MISMATCH', iss: GOOGLE, kid: 'kid-1', on_chain_hash: hashOf(OTHER_N), issuer_hash: hashOf(TEST_JWK.n), tx: bad.transaction_hash, in_effect: true });
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toBe('https://hooks.test/x');
    expect(posts[0]!.body.alerts[0]).toMatchObject({ reason: 'MODULUS_MISMATCH', kid: 'kid-1' });
  });

  test('a kid the issuer does not publish is an alert', async () => {
    const { deps } = watcher([keySet('kid-1', TEST_JWK.n), keySet('attacker-kid', OTHER_N)], { [GOOGLE]: [jwk('kid-1')] });
    const { code, result } = await once(deps);
    expect(code).toBe(1);
    expect(result.alerts.map((a) => [a.reason, a.kid])).toEqual([['KID_NOT_PUBLISHED', 'attacker-kid']]);
  });

  test('a published key that is not an RS256 signing key does not count as published', async () => {
    const { deps } = watcher([keySet('kid-1', TEST_JWK.n)], { [GOOGLE]: [{ ...jwk('kid-1'), use: 'enc' }] });
    expect((await once(deps)).result.alerts.map((a) => a.reason)).toEqual(['KID_NOT_PUBLISHED']);
  });

  test('an event for an issuer nobody knows is an alert', async () => {
    const { deps } = watcher([keySet('kid-1', TEST_JWK.n, 'https://evil.example')], {});
    expect((await once(deps)).result.alerts.map((a) => a.reason)).toEqual(['UNKNOWN_ISSUER']);
  });

  test('history: a retired key that was removed is a warning, not an alert', async () => {
    const { deps } = watcher([keySet('old', OTHER_N), keySet('kid-1', TEST_JWK.n), keyRemoved('old')], { [GOOGLE]: [jwk('kid-1')] });
    const { code, result, lines } = await once(deps);
    expect(code).toBe(0);
    expect(result.unverifiable.map((e) => e.kid)).toEqual(['old']);
    expect(lines.some((l) => l.event === 'registry_key_unverifiable' && l.level === 'warn')).toBe(true);
  });

  test('a wrong key that replaced a right one is an alert; a right key that replaced a wrong one is not', async () => {
    const wrongLast = watcher([keySet('kid-1', TEST_JWK.n), keySet('kid-1', OTHER_N)], { [GOOGLE]: [jwk('kid-1')] });
    expect((await once(wrongLast.deps)).result.alerts.map((a) => a.reason)).toEqual(['MODULUS_MISMATCH']);
    const fixed = watcher([keySet('kid-1', OTHER_N), keySet('kid-1', TEST_JWK.n)], { [GOOGLE]: [jwk('kid-1')] });
    expect((await once(fixed.deps)).code).toBe(0);
  });

  test('while watching, a bad write is an alert even if it was removed straight after', () => {
    const start = block;
    const events = [keySet('attacker-kid', OTHER_N), keyRemoved('attacker-kid')].map((e) => parseRegistryEvent(e)!);
    const keys = new Map([[GOOGLE, [jwk('kid-1')]]]);
    expect(checkEvents(events, keys, start).alerts.map((a) => [a.reason, a.inEffect])).toEqual([['KID_NOT_PUBLISHED', false]]);
    expect(checkEvents(events, keys).alerts).toHaveLength(0);
  });

  test('an issuer that cannot be fetched is a failure, never "ok": exit code 2', async () => {
    const { deps } = watcher([keySet('kid-1', TEST_JWK.n)], { [GOOGLE]: new Error('down') });
    const { code, result, lines } = await once(deps);
    expect(code).toBe(2);
    expect(result.verified).toBe(0);
    expect(lines.some((l) => l.event === 'watcher_issuer_unavailable' && l.level === 'error')).toBe(true);
  });

  test('a write without a hash (older registry class) is checked against the stored key', async () => {
    const event = keySet('kid-1', TEST_JWK.n);
    event.keys = [KEY_SET];
    const limbs = (n: string) => () => modulusLimbs(n).map((limb) => '0x' + limb.toString(16));
    const good = watcher([event], { [GOOGLE]: [jwk('kid-1')] }, undefined, limbs(TEST_JWK.n));
    expect(await once(good.deps)).toMatchObject({ code: 0, result: { verified: 1 } });
    const bad = watcher([event], { [GOOGLE]: [jwk('kid-1')] }, undefined, limbs(OTHER_N));
    expect((await once(bad.deps)).result.alerts.map((a) => a.reason)).toEqual(['MODULUS_MISMATCH']);
    // The events say a key is set and storage has none: nothing to compare, which is itself an alert.
    const missing = watcher([event], { [GOOGLE]: [jwk('kid-1')] });
    expect((await once(missing.deps)).result.alerts.map((a) => a.reason)).toEqual(['NO_MODULUS_HASH']);
  });

  test('a webhook that fails does not hide the alert', async () => {
    const { deps } = watcher([keySet('kid-1', OTHER_N)], { [GOOGLE]: [jwk('kid-1')] }, 'https://hooks.test/x');
    deps.send = async () => new Response('no', { status: 500 });
    const { code, lines } = await once(deps);
    expect(code).toBe(1);
    expect(lines.some((l) => l.event === 'watcher_webhook_failed')).toBe(true);
  });
});

describe('current issuer publication freshness', () => {
  test('new Google kid absent from empty registry alerts without fabricated chain evidence', async () => {
    const {deps,posts}=watcher([], {[GOOGLE]:[jwk('new-google-kid')]}, 'https://hooks.test/x');deps.publishedIssuers=[GOOGLE];
    const {code,result,lines}=await once(deps);
    expect(code).toBe(1);
    expect(result.alerts).toEqual([{source:'issuer',reason:'REGISTRY_KEY_MISSING',iss:GOOGLE,kid:'new-google-kid',issuerHash:hashOf(TEST_JWK.n),inEffect:true}]);
    const line=lines.find(line=>line.event==='registry_key_alert');expect(line.source).toBe('issuer');expect(line.tx).toBeUndefined();expect(line.block).toBeUndefined();
    expect(posts[0]!.body.text).not.toContain('undefined');expect(posts[0]!.body.alerts[0].transactionHash).toBeUndefined();
  });
  test('every eligible publication is checked directly even without any historical writes', async () => {
    const {deps}=watcher([], {[GOOGLE]:[jwk('one'),jwk('two',OTHER_N)]});deps.publishedIssuers=[GOOGLE,GOOGLE];
    const read:string[]=[];let fetches=0;
    deps.fetchKeys=async iss=>{fetches++;expect(iss).toBe(GOOGLE);return[jwk('one'),jwk('two',OTHER_N)];};
    deps.provider.callContract=async call=>{expect(call.entrypoint).toBe('get_key');const [iss,kid]=byteArraysFromFelts(call.calldata);expect(iss).toBe(GOOGLE);read.push(kid!);return modulusLimbs(kid==='one'?TEST_JWK.n:OTHER_N).map(limb=>'0x'+limb.toString(16));};
    const {code,result}=await once(deps);expect(code).toBe(0);expect(result.verified).toBe(2);expect(fetches).toBe(1);expect(read).toEqual(['one','two']);
  });
  test('storage mismatch is visible even when historical event hash matches issuer', async () => {
    const {deps}=watcher([keySet('one',TEST_JWK.n)], {[GOOGLE]:[jwk('one')]},undefined,()=>modulusLimbs(OTHER_N).map(limb=>'0x'+limb.toString(16)));deps.publishedIssuers=[GOOGLE];
    const {code,result}=await once(deps);expect(code).toBe(1);
    expect(result.alerts).toEqual([{source:'issuer',reason:'MODULUS_MISMATCH',iss:GOOGLE,kid:'one',onChainHash:hashOf(OTHER_N),issuerHash:hashOf(TEST_JWK.n),inEffect:true}]);
  });
  test('fresh fetch on each pass detects a later publication absent from event history', async () => {
    const {deps}=watcher([],{});deps.publishedIssuers=[GOOGLE];let fetches=0;
    deps.fetchKeys=async()=>++fetches===1?[jwk('existing')]:[jwk('existing'),jwk('later')];
    deps.provider.callContract=async call=>{if(byteArraysFromFelts(call.calldata)[1]==='later')throw Error("'UNKNOWN_KID'");return modulusLimbs(TEST_JWK.n).map(limb=>'0x'+limb.toString(16));};
    expect((await once(deps)).code).toBe(0);const next=await once(deps);expect(next.code).toBe(1);expect(fetches).toBe(2);expect(next.result.alerts[0]!.kid).toBe('later');
  });
  test('fetch failures, malformed JWKS and no eligible keys fail rather than report healthy', async () => {
    for(const keys of [new Error('issuer unavailable'),[],[{...jwk('kid'),use:'enc'}],[{...jwk('kid'),n:'not-a-modulus'}]]){
      const {deps}=watcher([],{[GOOGLE]:keys});deps.publishedIssuers=[GOOGLE];
      const {code,result}=await once(deps);expect(code).toBe(2);expect(result.issuersUnavailable).toEqual([GOOGLE]);expect(result.verified).toBe(0);
    }
  });
  test('RPC and malformed-storage failures never become missing-key or healthy results', async () => {
    for(const stored of [()=>{throw Error('RPC_SOCKET_UNAVAILABLE');},()=>['0x1']]){
      const {deps}=watcher([],{[GOOGLE]:[jwk('kid')]},undefined,stored);deps.publishedIssuers=[GOOGLE];await expect(once(deps)).rejects.toThrow();
    }
  });
  test('source and changed comparison hashes separate alert deduplication identities', () => {
    const issuer={source:'issuer' as const,reason:'MODULUS_MISMATCH' as const,iss:GOOGLE,kid:'kid',inEffect:true,onChainHash:'0x1',issuerHash:'0x2'};
    const event={...issuer,source:'event' as const,transactionHash:'0x3',blockNumber:1};
    expect(alertIdentity(issuer)).not.toBe(alertIdentity(event));expect(alertIdentity(issuer)).not.toBe(alertIdentity({...issuer,issuerHash:'0x4'}));expect(alertIdentity(issuer)).toBe(alertIdentity({...issuer}));
  });
});

describe('--once with WATCHER_STATE_FILE', () => {
  const binding = { chain: 'SN_SEPOLIA', registryAddress: '0x1' };
  const stateFile = () => join(mkdtempSync(join(tmpdir(), 'kamui-watcher-')), 'watcher-state.json');
  async function stateful(deps: WatcherDeps, path: string) {
    const lines: any[] = [];
    const previous = setLogSink((line) => lines.push(JSON.parse(line)));
    try { return { ...(await watchOnceWithState(deps, path, binding)), lines }; }
    finally { setLogSink(previous); }
  }

  test('first run: history rules, then the boundary is written; a bad key added and removed after it is an alert', async () => {
    const path = stateFile();
    const events: any[] = [keySet('old', OTHER_N), keySet('kid-1', TEST_JWK.n), keyRemoved('old')];
    const { deps } = watcher(events, { [GOOGLE]: [jwk('kid-1')] });
    const first = await stateful(deps, path);
    expect(first.code).toBe(0);
    expect(first.result!.unverifiable.map((e) => e.kid)).toEqual(['old']);
    const boundary = block;
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 5, missing_keys: [], published_keys: expect.any(Array), chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: boundary, last_checked_block_hash: blockHashOf(boundary), registry_class_hash: CLASS });
    // Between two scheduled runs an attacker sets a key and removes it again.
    events.push(keySet('attacker-kid', OTHER_N), keyRemoved('attacker-kid'));
    const second = await stateful(deps, path);
    expect(second.code).toBe(1);
    expect(second.result!.alerts.map((a) => [a.reason, a.kid, a.inEffect])).toEqual([['KID_NOT_PUBLISHED', 'attacker-kid', false]]);
    // The boundary did not move: the next run raises the same alert again.
    expect(JSON.parse(readFileSync(path, 'utf8')).last_checked_block).toBe(boundary);
    expect((await stateful(deps, path)).code).toBe(1);
    // Without the state file the same history is only a warning (the behaviour this fixes).
    expect((await once(deps)).code).toBe(0);
  });

  test('an issuer outage does not advance the boundary', async () => {
    const path = stateFile();
    const { deps } = watcher([keySet('kid-1', TEST_JWK.n)], { [GOOGLE]: new Error('down') });
    expect((await stateful(deps, path)).code).toBe(2);
    expect(existsSync(path)).toBe(false);
  });

  test('events are read up to the head captured before the pass, which becomes the boundary', async () => {
    const path = stateFile();
    const { deps } = watcher([keySet('kid-1', TEST_JWK.n)], { [GOOGLE]: [jwk('kid-1')] });
    const head = block + 5;
    const toBlocks: unknown[] = [];
    const getEvents = deps.provider.getEvents.bind(deps.provider);
    deps.provider.getBlockNumber = async () => head;
    deps.provider.getEvents = async (filter: any) => { toBlocks.push(filter.to_block); return getEvents(filter); };
    const run = await stateful(deps, path);
    expect(run).toMatchObject({ code: 0, boundary: head });
    expect(toBlocks).toEqual([{ block_number: head }]);
  });

  test('with WATCHER_HEAD_LAG_BLOCKS, reads stop that many blocks behind the head, and that block becomes the boundary', async () => {
    const path = stateFile();
    const { deps } = watcher([keySet('kid-1', TEST_JWK.n)], { [GOOGLE]: [jwk('kid-1')] });
    const head = block + 25;
    const toBlocks: unknown[] = [];
    const hashed: number[] = [];
    const getEvents = deps.provider.getEvents.bind(deps.provider);
    deps.headLagBlocks = 10;
    deps.provider.getBlockNumber = async () => head;
    deps.provider.getEvents = async (filter: any) => { toBlocks.push(filter.to_block); return getEvents(filter); };
    deps.provider.getBlock = async (n: number) => { hashed.push(n); return { block_hash: blockHashOf(n) }; };
    const run = await stateful(deps, path);
    expect(run).toMatchObject({ code: 0, boundary: head - 10 });
    expect(toBlocks).toEqual([{ block_number: head - 10 }]);
    expect(hashed).toEqual([head - 10]);
    expect(run.lines.find((l) => l.event === 'watcher_once_started')).toMatchObject({ to_block: head - 10, head });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ last_checked_block: head - 10, last_checked_block_hash: blockHashOf(head - 10) });
  });

  test('the head lag never reads before the stored boundary or the start block', async () => {
    const { deps } = watcher([keySet('kid-1', TEST_JWK.n)], { [GOOGLE]: [jwk('kid-1')] });
    deps.headLagBlocks = 10;
    // A boundary 3 blocks behind the head: the pass stays at the boundary instead of going back.
    const atBoundary = stateFile();
    writeFileSync(atBoundary, JSON.stringify({ version: 2, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: block, last_checked_block_hash: blockHashOf(block) }));
    deps.provider.getBlockNumber = async () => block + 3;
    expect(await stateful(deps, atBoundary)).toMatchObject({ code: 0, boundary: block });
    // A first run just after the registry was deployed: the start block, not before it.
    deps.fromBlock = block - 2;
    expect(await stateful(deps, stateFile())).toMatchObject({ code: 0, boundary: block - 2 });
  });

  test('a block hash the first node cannot return is read again before the run fails', async () => {
    const path = stateFile();
    const { deps } = watcher([keySet('kid-1', TEST_JWK.n)], { [GOOGLE]: [jwk('kid-1')] });
    let calls = 0;
    deps.provider.getBlock = async (n: number) => {
      if (++calls < 3) throw new RpcError({ code: 24, message: 'Block not found' } as any, 'starknet_getBlockWithTxHashes', {});
      return { block_hash: blockHashOf(n) };
    };
    expect(await stateful(deps, path)).toMatchObject({ code: 0, boundary: block });
    expect(calls).toBe(3);
    // Still missing after every attempt: the run fails as before, without a boundary.
    deps.provider.getBlock = async () => { throw new RpcError({ code: 24, message: 'Block not found' } as any, 'starknet_getBlockWithTxHashes', {}); };
    const fresh = stateFile();
    await expect(stateful(deps, fresh)).rejects.toThrow('WATCHER_HEAD_INVALID');
    expect(existsSync(fresh)).toBe(false);
  });

  test('a node behind the stored boundary cannot be checked: exit 2, state untouched', async () => {
    const path = stateFile();
    writeFileSync(path, JSON.stringify({ version: 1, chain: 'SN_SEPOLIA', registry_address: '0x01', last_checked_block: block + 100 }));
    const before = readFileSync(path, 'utf8');
    const { deps } = watcher([keySet('kid-1', TEST_JWK.n)], { [GOOGLE]: [jwk('kid-1')] });
    const run = await stateful(deps, path);
    expect(run.code).toBe(2);
    expect(run.lines.some((l) => l.event === 'watcher_node_behind_state')).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  test('a corrupt state file, or one for another chain or registry, is refused', async () => {
    const path = stateFile();
    for (const text of ['', '{', '[]', 'null', JSON.stringify({ version: 2, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: 1 }),
      JSON.stringify({ version: 1, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: -1 }),
      JSON.stringify({ version: 1, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: '5' }),
      JSON.stringify({ version: 1, chain: 'SN_SEPOLIA', registry_address: 'nope', last_checked_block: 5 }),
      JSON.stringify({ version: 1, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: 5, extra: 1 }),
      JSON.stringify({ version: 1, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: 5, last_checked_block_hash: '0x1' }),
      JSON.stringify({ version: 2, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: 5, last_checked_block_hash: 'nope' }),
      JSON.stringify({ version: 2, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: 5, last_checked_block_hash: 5 }),
      JSON.stringify({ version: 3, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: 5, last_checked_block_hash: '0x1' }),
      JSON.stringify({ version: 3, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: 5, last_checked_block_hash: '0x1', registry_class_hash: 'nope' }),
      JSON.stringify({ version: 2, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: 5, last_checked_block_hash: '0x1', registry_class_hash: '0x2' }),
      JSON.stringify({ version: 4, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: 5, last_checked_block_hash: '0x1', registry_class_hash: '0x2' })]) {
      writeFileSync(path, text);
      await expect(readWatcherState(path, binding)).rejects.toThrow('WATCHER_STATE_INVALID');
      const { deps } = watcher([], {});
      await expect(watchOnceWithState(deps, path, binding)).rejects.toThrow('WATCHER_STATE_INVALID');
    }
    writeFileSync(path, JSON.stringify({ version: 1, chain: 'SN_MAIN', registry_address: '0x1', last_checked_block: 5 }));
    await expect(readWatcherState(path, binding)).rejects.toThrow('WATCHER_STATE_MISMATCH');
    writeFileSync(path, JSON.stringify({ version: 1, chain: 'SN_SEPOLIA', registry_address: '0x2', last_checked_block: 5 }));
    await expect(readWatcherState(path, binding)).rejects.toThrow('WATCHER_STATE_MISMATCH');
    expect(await readWatcherState(join(path, '..', 'absent.json'), binding)).toBeNull();
  });
  test('hashless event: storage is read at the captured head, so a later legitimate replacement cannot hide a bad write', async () => {
    // A registry class without the hash: KeySet carries only the selector. Bad key written at H;
    // a legitimate replacement lands at H+1, which is what latest storage returns.
    const bad = { keys: [KEY_SET], data: names(GOOGLE, 'kid-1'), block_number: ++block, transaction_hash: '0xbad' };
    const h = block;
    const { deps } = watcher([bad], { [GOOGLE]: [jwk('kid-1')] });
    const reads: unknown[] = [];
    deps.provider.callContract = async (_call, blockId?: number) => {
      reads.push(blockId);
      return modulusLimbs(blockId === h ? OTHER_N : TEST_JWK.n).map((limb) => '0x' + limb.toString(16));
    };
    const pinned = await watchOnce(deps, Infinity, h);
    expect(pinned.code).toBe(1);
    expect(pinned.result.alerts.map((a) => [a.reason, a.kid, a.onChainHash])).toEqual([['MODULUS_MISMATCH', 'kid-1', hashOf(OTHER_N)]]);
    expect(reads).toEqual([h]);
    // The continuous watcher has no captured head and still reads latest.
    reads.length = 0;
    expect((await watchOnce(deps)).code).toBe(0);
    expect(reads).toEqual([undefined]);
    // With a state file the captured head is used the same way.
    const path = stateFile();
    deps.provider.getBlockNumber = async () => h;
    const run = await stateful(deps, path);
    expect(run.code).toBe(1);
    expect(existsSync(path)).toBe(false);
  });

  test('a reorg under the stored boundary, or an unreadable boundary block, exits 1 without checking or advancing', async () => {
    const path = stateFile();
    const { deps } = watcher([keySet('kid-1', TEST_JWK.n)], { [GOOGLE]: [jwk('kid-1')] });
    expect((await stateful(deps, path)).code).toBe(0);
    const before = readFileSync(path, 'utf8');
    const original = blockHashOf;
    let eventsRead = 0;
    const getEvents = deps.provider.getEvents.bind(deps.provider);
    deps.provider.getEvents = async (filter: any) => { eventsRead++; return getEvents(filter); };
    try {
      blockHashOf = (n) => '0x' + (n * 11 + 1).toString(16);
      const reorged = await stateful(deps, path);
      expect(reorged.code).toBe(1);
      expect(reorged.lines.find((l) => l.event === 'watcher_boundary_reorged')).toMatchObject({ level: 'error', last_checked_block: JSON.parse(before).last_checked_block });
      blockHashOf = original;
      deps.provider.getBlock = async () => { throw new Error('BLOCK_NOT_FOUND'); };
      const unreadable = await stateful(deps, path);
      expect(unreadable.code).toBe(1);
      expect(unreadable.lines.some((l) => l.event === 'watcher_boundary_reorged')).toBe(true);
    } finally { blockHashOf = original; }
    expect(eventsRead).toBe(0);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  test('a version 1 state file (no hash) is accepted once, then rewritten as version 5 with the hash', async () => {
    const path = stateFile();
    const { deps } = watcher([keySet('kid-1', TEST_JWK.n)], { [GOOGLE]: [jwk('kid-1')] });
    const boundary = block;
    writeFileSync(path, JSON.stringify({ version: 1, chain: 'SN_SEPOLIA', registry_address: '0x01', last_checked_block: boundary - 1 }));
    const run = await stateful(deps, path);
    expect(run.code).toBe(0);
    expect(run.lines.some((l) => l.event === 'watcher_boundary_unverified')).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 5, missing_keys: [], published_keys: expect.any(Array), chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: boundary, last_checked_block_hash: blockHashOf(boundary), registry_class_hash: CLASS });
    const next = await stateful(deps, path);
    expect(next.code).toBe(0);
    expect(next.lines.some((l) => l.event === 'watcher_boundary_unverified')).toBe(false);
  });

  test('a configured start block after the stored boundary is refused before the pass', async () => {
    const path = stateFile();
    writeFileSync(path, JSON.stringify({ version: 2, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: 50, last_checked_block_hash: blockHashOf(50) }));
    const before = readFileSync(path, 'utf8');
    const { deps } = watcher([], {});
    let rpc = 0;
    deps.provider.getBlockNumber = async () => (rpc++, block);
    deps.fromBlock = 52;
    const run = await stateful(deps, path);
    expect(run.code).toBe(1);
    expect(run.lines.find((l) => l.event === 'watcher_from_block_after_boundary')).toMatchObject({ from_block: 52, last_checked_block: 50 });
    expect(rpc).toBe(0);
    expect(readFileSync(path, 'utf8')).toBe(before);
    // The next unchecked block itself is fine.
    deps.fromBlock = 51;
    expect((await stateful(deps, path)).lines.some((l) => l.event === 'watcher_from_block_after_boundary')).toBe(false);
  });

  test('state writes use a unique temporary file and remove it on failure', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kamui-watcher-'));
    const path = join(dir, 'watcher-state.json');
    // A leftover from the old fixed name is not reused.
    writeFileSync(`${path}.tmp`, 'stale');
    writeWatcherState(path, binding, 7, '0xabc', '0x0def');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 5, missing_keys: [], published_keys: [], chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: 7, last_checked_block_hash: '0xabc', registry_class_hash: '0xdef' });
    expect(readFileSync(`${path}.tmp`, 'utf8')).toBe('stale');
    expect(readdirSync(dir).sort()).toEqual(['watcher-state.json', 'watcher-state.json.tmp']);
    // The rename fails (the target is a directory): the error surfaces and no temporary file is left.
    const blocked = join(dir, 'blocked');
    mkdirSync(join(blocked, 'inside'), { recursive: true });
    expect(() => writeWatcherState(blocked, binding, 8, '0xabc', '0xdef')).toThrow();
    expect(readdirSync(dir).filter((f) => f.startsWith('blocked.'))).toEqual([]);
    expect(() => writeWatcherState(path, binding, 9, 'not-a-hash', '0xdef')).toThrow('WATCHER_STATE_HASH_INVALID');
    expect(() => writeWatcherState(path, binding, 9, '0xabc', 'not-a-hash')).toThrow('WATCHER_STATE_HASH_INVALID');
  });

  test('overlapping writers never publish an empty or partial checkpoint', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kamui-watcher-'));
    const path = join(dir, 'watcher-state.json');
    const module = join(import.meta.dir, 'state.ts');
    const writer = (offset: number) => Bun.spawn([process.execPath, '-e',
      `const { writeWatcherState } = await import(${JSON.stringify(module)});
       for (let i = 0; i < 300; i++) writeWatcherState(${JSON.stringify(path)}, { chain: 'SN_SEPOLIA', registryAddress: '0x1' }, ${offset} + i, '0x' + (${offset} + i).toString(16), '0xdef');`],
      { stdout: 'ignore', stderr: 'inherit' });
    const writers = [writer(1_000), writer(2_000)];
    let reads = 0;
    const done = Promise.all(writers.map((w) => w.exited));
    let finished = false;
    void done.then(() => { finished = true; });
    while (!finished) {
      if (existsSync(path)) {
        const state = await readWatcherState(path, binding);
        expect(state).toMatchObject({ version: 5, missing_keys: [] });
        reads++;
      }
      await Bun.sleep(1);
    }
    expect(await done).toEqual([0, 0]);
    expect(reads).toBeGreaterThan(0);
    const final = (await readWatcherState(path, binding))!;
    expect([1_299, 2_299]).toContain(final.last_checked_block);
    expect(readdirSync(dir)).toEqual(['watcher-state.json']);
  }, 30_000);
});

// The registry's administration. The event fixtures are the Sepolia registry's own events
// (0x4bc2b2af…9808, blocks 18030487 to 18070565), read with starknet_getEvents and no key filter.
describe('registry administration', () => {
  const sel = (name: string) => hash.getSelectorFromName(name);
  const REVOKER = '0x23f34913921da558f105cefb578d87278debbbd073a8d552b5de0d168deee30';
  const DEPLOYER = '0x5bf22a824e3d20dfe018fab5de043a9cab41c45361f4ded0f2e2fc51776118e';
  const UDC = '0x2ceed65a4bd731034c01113685c831b01c15d7d432f71afb1cf1634b53a2125';
  const ADMIN = '0x67141ab3d3b99425c5ecb32cabc9b718b36ec8a5f933fc79e9601d9e23bc09';
  const GOOGLE_HASH = '0x34f71e9c7a8f389f15a3ebf94ac54d84b88308a8830e34d13df1444cc46bcbb';
  const APPLE_HASH = '0x3dfe8b0819b709bb0eac17dcdf99bbcaf57cae8668a4c7440e93cff88164b95';
  const at = (name: string, data: string[], n: number) => ({ keys: [sel(name)], data, block_number: n, transaction_hash: `0x${n.toString(16)}` });
  const binding = { chain: 'SN_SEPOLIA', registryAddress: '0x1' };
  const stateFile = () => join(mkdtempSync(join(tmpdir(), 'kamui-watcher-')), 'watcher-state.json');
  async function run(deps: WatcherDeps, liveAfterBlock = Infinity, remembered?: string) {
    const lines: any[] = [];
    const previous = setLogSink((line) => lines.push(JSON.parse(line)));
    try { return { ...(await watchOnce(deps, liveAfterBlock, undefined, remembered)), lines }; }
    finally { setLogSink(previous); }
  }
  async function stateful(deps: WatcherDeps, path: string) {
    const lines: any[] = [];
    const previous = setLogSink((line) => lines.push(JSON.parse(line)));
    try { return { ...(await watchOnceWithState(deps, path, binding)), lines }; }
    finally { setLogSink(previous); }
  }

  test('one unfiltered scan follows pagination and checks keys and governance at the same head', async () => {
    const path = stateFile();
    const boundary = block;
    writeWatcherState(path, binding, boundary, blockHashOf(boundary), CLASS);
    const first = [keySet('kid', OTHER_N), at('Upgraded', ['0xbeef'], ++block)];
    const second = [keyRemoved('kid'), at('Unexpected', [], ++block)];
    const { deps } = watcher([], { [GOOGLE]: [jwk('kid')] });
    const filters: unknown[] = [];
    deps.provider.getEvents = async filter => {
      filters.push(filter);
      return filter.continuation_token ? { events: second } : { events: first, continuation_token: 'page-2' };
    };
    const { result, code } = await stateful(deps, path);
    const scan = { address: '0x1', from_block: { block_number: 0 }, to_block: { block_number: block }, keys: [] };
    expect(filters).toHaveLength(2);
    expect(filters).toMatchObject([{ ...scan, continuation_token: undefined }, { ...scan, continuation_token: 'page-2' }]);
    expect(code).toBe(1);
    expect(result!.alerts).toMatchObject([{ reason: 'MODULUS_MISMATCH', inEffect: false }]);
    expect(result!.governance.map(a => a.reason)).toEqual(['UPGRADED', 'UNKNOWN_EVENT']);
    expect((await readWatcherState(path, binding))!.last_checked_block).toBe(boundary);
  });

  test('a governance decoder failure still delivers the key and class alerts from this pass', async () => {
    const events = [at('WhitelistAdded', [GOOGLE_HASH, '0x1'], ++block), keySet('kid', OTHER_N)];
    const { deps, posts } = watcher(events, { [GOOGLE]: [jwk('kid')] }, 'https://hooks.test/x');
    deps.expectedClassHashes = ['0xbeef'];
    deps.knownAudiences = [{ iss: GOOGLE, get aud(): string { throw new Error('audience unavailable'); } }];
    await expect(run(deps, 0)).rejects.toBeInstanceOf(IncompletePassError);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body.alerts.map((a: any) => a.reason)).toEqual(['MODULUS_MISMATCH', 'CLASS_HASH_MISMATCH']);
  });

  test('a failed second page leaves the boundary untouched and still raises a class change', async () => {
    const path = stateFile();
    writeWatcherState(path, binding, block, blockHashOf(block), '0xbeef');
    const before = readFileSync(path, 'utf8');
    const first = [keySet('kid', OTHER_N)];
    const { deps, posts } = watcher([], { [GOOGLE]: [jwk('kid')] }, 'https://hooks.test/x');
    deps.provider.getEvents = async filter => {
      if (filter.continuation_token) throw new Error('RPC_SOCKET_UNAVAILABLE');
      return { events: first, continuation_token: 'page-2' };
    };
    await expect(stateful(deps, path)).rejects.toBeInstanceOf(IncompletePassError);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body.alerts.map((a: any) => a.reason)).toEqual(['CLASS_HASH_MISMATCH']);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  test('the role selectors and the string hash are the ones the Sepolia registry emitted', () => {
    expect(BigInt(sel('REVOKER_ROLE'))).toBe(BigInt(REVOKER));
    expect(slot(GOOGLE)).toBe(GOOGLE_HASH);
    expect(slot(APPLE)).toBe(APPLE_HASH);
  });

  test('every administration event seen while watching is an alert, decoded: error log, webhook, exit code 1', async () => {
    const aud = '123-abc.apps.googleusercontent.com';
    const events = [
      at('RoleGranted', ['0x0', ADMIN, DEPLOYER], 201),
      at('RoleGranted', [REVOKER, ADMIN, DEPLOYER], 201),
      at('RoleRevoked', ['0x0', DEPLOYER, DEPLOYER], 202),
      at('RoleAdminChanged', [REVOKER, '0x0', sel('KEY_WRITER_ROLE')], 203),
      at('RoleGrantedWithDelay', ['0x99', ADMIN, DEPLOYER, '0xe10'], 204),
      at('Upgraded', ['0xc1a55'], 205),
      at('Initialized', [], 206),
      at('WhitelistAdded', [GOOGLE_HASH, slot(aud)], 207),
      at('WhitelistAdded', [APPLE_HASH, '0x10cbd27f96a6fabf345050cf42c3b8809a2611cc75ab9bddee3e49de30336eb'], 207),
      at('WhitelistRemoved', ['0xbad', slot(aud)], 208),
    ];
    const { deps, posts } = watcher(events, {}, 'https://hooks.test/x');
    deps.knownAudiences = [{ iss: GOOGLE, aud }];
    const { code, result, lines } = await run(deps, 200);
    expect(code).toBe(1);
    expect(result.alerts).toEqual([]);
    expect(result.governanceHistory).toEqual([]);
    const tx = (n: number) => ({ blockNumber: n, transactionHash: `0x${n.toString(16)}`, source: 'governance', inEffect: false });
    expect(result.governance).toEqual([
      { reason: 'ROLE_GRANTED', detail: { role: '0x0', role_name: 'DEFAULT_ADMIN_ROLE', account: ADMIN, sender: DEPLOYER }, ...tx(201) },
      { reason: 'ROLE_GRANTED', detail: { role: REVOKER, role_name: 'REVOKER_ROLE', account: ADMIN, sender: DEPLOYER }, ...tx(201) },
      { reason: 'ROLE_REVOKED', detail: { role: '0x0', role_name: 'DEFAULT_ADMIN_ROLE', account: DEPLOYER, sender: DEPLOYER }, ...tx(202) },
      { reason: 'ROLE_ADMIN_CHANGED', detail: { role: REVOKER, role_name: 'REVOKER_ROLE', previous_admin_role: '0x0', previous_admin_role_name: 'DEFAULT_ADMIN_ROLE', new_admin_role: '0x' + BigInt(sel('KEY_WRITER_ROLE')).toString(16), new_admin_role_name: 'KEY_WRITER_ROLE' }, ...tx(203) },
      { reason: 'ROLE_GRANTED_WITH_DELAY', detail: { role: '0x99', role_name: 'UNKNOWN_ROLE', account: ADMIN, sender: DEPLOYER, delay: '0xe10' }, ...tx(204) },
      { reason: 'UPGRADED', detail: { class_hash: '0xc1a55' }, ...tx(205) },
      { reason: 'INITIALIZED', detail: {}, ...tx(206) },
      { reason: 'WHITELIST_ADDED', detail: { iss_hash: GOOGLE_HASH, aud_hash: slot(aud), issuer: GOOGLE, audience_known: true, audience: aud }, ...tx(207) },
      { reason: 'WHITELIST_ADDED', detail: { iss_hash: APPLE_HASH, aud_hash: '0x10cbd27f96a6fabf345050cf42c3b8809a2611cc75ab9bddee3e49de30336eb', issuer: APPLE, audience_known: false }, ...tx(207) },
      { reason: 'WHITELIST_REMOVED', detail: { iss_hash: '0xbad', aud_hash: slot(aud), issuer: 'UNKNOWN_ISSUER', audience_known: false }, ...tx(208) },
    ] as typeof result.governance);
    const logged = lines.filter((l) => l.event === 'registry_governance_alert');
    expect(logged).toHaveLength(10);
    expect(logged[0]).toMatchObject({ level: 'error', reason: 'ROLE_GRANTED', role_name: 'DEFAULT_ADMIN_ROLE', account: ADMIN, sender: DEPLOYER, block: 201, tx: '0xc9' });
    expect(logged[5]).toMatchObject({ reason: 'UPGRADED', class_hash: '0xc1a55', block: 205 });
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body.alerts).toHaveLength(10);
    expect(posts[0]!.body.text).toContain('10 alert(s)');
    expect(posts[0]!.body.text).toContain(`ROLE_GRANTED governance role 0x0 role_name DEFAULT_ADMIN_ROLE account ${ADMIN} sender ${DEPLOYER} tx 0xc9`);
  });

  test('events from before the boundary (the deployment\'s own) are logged as history, not alerts', async () => {
    // The Sepolia registry's first two blocks: the constructor's grants, then initialize.
    const events = [
      at('RoleGranted', ['0x0', DEPLOYER, UDC], 18030487),
      at('RoleGranted', [REVOKER, DEPLOYER, UDC], 18030487),
      at('WhitelistAdded', [GOOGLE_HASH, '0x2d5910376c0ef3bd13163acc968882077fb470cf6103b07bac3d86b27382f2c'], 18030495),
      at('WhitelistAdded', [APPLE_HASH, '0x10cbd27f96a6fabf345050cf42c3b8809a2611cc75ab9bddee3e49de30336eb'], 18030495),
      at('Initialized', [], 18030495),
    ];
    const { deps, posts } = watcher(events, {}, 'https://hooks.test/x');
    // No boundary at all (--once without a state file): everything is history.
    const stateless = await run(deps);
    expect(stateless.code).toBe(0);
    expect(stateless.result.governance).toEqual([]);
    expect(stateless.lines.filter((l) => l.event === 'registry_governance_history').map((l) => [l.level, l.reason, l.issuer ?? l.role_name])).toEqual([
      ['info', 'ROLE_GRANTED', 'DEFAULT_ADMIN_ROLE'], ['info', 'ROLE_GRANTED', 'REVOKER_ROLE'], ['info', 'WHITELIST_ADDED', GOOGLE], ['info', 'WHITELIST_ADDED', APPLE], ['info', 'INITIALIZED', undefined],
    ]);
    // A boundary between the two blocks: only what came after it is an alert.
    const partial = await run(deps, 18030487);
    expect(partial.code).toBe(1);
    expect(partial.result.governance.map((a) => a.reason)).toEqual(['WHITELIST_ADDED', 'WHITELIST_ADDED', 'INITIALIZED']);
    expect(partial.result.governanceHistory.map((a) => a.reason)).toEqual(['ROLE_GRANTED', 'ROLE_GRANTED']);
    expect(posts).toHaveLength(1);
  });

  test('a proposed or cancelled upgrade is an alert that names the class and when it can take effect', async () => {
    const CLASS_TO = '0xc1a55';
    // Layouts of the registry class with the upgrade delay: class_hash is a key, ready_at is data.
    const proposed = { keys: [sel('UpgradeProposed'), CLASS_TO], data: ['0x69399a00'], block_number: 301, transaction_hash: '0x12d' };
    const cancelled = { keys: [sel('UpgradeCancelled'), CLASS_TO], data: [], block_number: 302, transaction_hash: '0x12e' };
    const unkeyed = { keys: [sel('UpgradeProposed')], data: [CLASS_TO, '0x69399a00'], block_number: 303, transaction_hash: '0x12f' };
    const { deps, posts } = watcher([proposed, cancelled, unkeyed], {}, 'https://hooks.test/x');
    const { code, result, lines } = await run(deps, 300);
    expect(code).toBe(1);
    expect(result.governance.map((a) => [a.reason, a.detail])).toEqual([
      ['UPGRADE_PROPOSED', { class_hash: CLASS_TO, ready_at: '0x69399a00', ready_at_utc: '2025-12-10T16:04:16.000Z' }],
      ['UPGRADE_CANCELLED', { class_hash: CLASS_TO }],
      ['MALFORMED_EVENT', { event_name: 'UpgradeProposed', keys: sel('UpgradeProposed'), data: `${CLASS_TO},0x69399a00` }],
    ]);
    expect(lines.find((l) => l.reason === 'UPGRADE_PROPOSED')).toMatchObject({ event: 'registry_governance_alert', level: 'error', class_hash: CLASS_TO, ready_at_utc: '2025-12-10T16:04:16.000Z', block: 301 });
    expect(posts[0]!.body.text).toContain(`UPGRADE_PROPOSED governance class_hash ${CLASS_TO} ready_at 0x69399a00 ready_at_utc 2025-12-10T16:04:16.000Z tx 0x12d`);
  });

  test('a proposed or cancelled key writer is an alert that names the account and when it can get the role', async () => {
    const WRITER = '0xabc123';
    const proposed = { keys: [sel('KeyWriterProposed'), WRITER], data: ['0x69399a00'], block_number: 301, transaction_hash: '0x12d' };
    const cancelled = { keys: [sel('KeyWriterCancelled'), WRITER], data: [], block_number: 302, transaction_hash: '0x12e' };
    const unkeyed = { keys: [sel('KeyWriterProposed')], data: [WRITER, '0x69399a00'], block_number: 303, transaction_hash: '0x12f' };
    const { deps, posts } = watcher([proposed, cancelled, unkeyed], {}, 'https://hooks.test/x');
    const { code, result, lines } = await run(deps, 300);
    expect(code).toBe(1);
    expect(result.governance.map((a) => [a.reason, a.detail])).toEqual([
      ['KEY_WRITER_PROPOSED', { account: WRITER, ready_at: '0x69399a00', ready_at_utc: '2025-12-10T16:04:16.000Z' }],
      ['KEY_WRITER_CANCELLED', { account: WRITER }],
      ['MALFORMED_EVENT', { event_name: 'KeyWriterProposed', keys: sel('KeyWriterProposed'), data: `${WRITER},0x69399a00` }],
    ]);
    expect(lines.find((l) => l.reason === 'KEY_WRITER_PROPOSED')).toMatchObject({ event: 'registry_governance_alert', level: 'error', account: WRITER, ready_at_utc: '2025-12-10T16:04:16.000Z', block: 301 });
    expect(posts[0]!.body.text).toContain(`KEY_WRITER_PROPOSED governance account ${WRITER} ready_at 0x69399a00 ready_at_utc 2025-12-10T16:04:16.000Z tx 0x12d`);
  });

  test('a proposed or cancelled revoker removal is an alert that names the revoker and when it can be removed', async () => {
    const REVOKER = '0xdef456';
    const proposed = { keys: [sel('RevokerRemovalProposed'), REVOKER], data: ['0x69399a00'], block_number: 301, transaction_hash: '0x12d' };
    const cancelled = { keys: [sel('RevokerRemovalCancelled'), REVOKER], data: [], block_number: 302, transaction_hash: '0x12e' };
    const unkeyed = { keys: [sel('RevokerRemovalProposed')], data: [REVOKER, '0x69399a00'], block_number: 303, transaction_hash: '0x12f' };
    const { deps, posts } = watcher([proposed, cancelled, unkeyed], {}, 'https://hooks.test/x');
    const { code, result, lines } = await run(deps, 300);
    expect(code).toBe(1);
    expect(result.governance.map((a) => [a.reason, a.detail])).toEqual([
      ['REVOKER_REMOVAL_PROPOSED', { account: REVOKER, ready_at: '0x69399a00', ready_at_utc: '2025-12-10T16:04:16.000Z' }],
      ['REVOKER_REMOVAL_CANCELLED', { account: REVOKER }],
      ['MALFORMED_EVENT', { event_name: 'RevokerRemovalProposed', keys: sel('RevokerRemovalProposed'), data: `${REVOKER},0x69399a00` }],
    ]);
    expect(lines.find((l) => l.reason === 'REVOKER_REMOVAL_PROPOSED')).toMatchObject({ event: 'registry_governance_alert', level: 'error', account: REVOKER, ready_at_utc: '2025-12-10T16:04:16.000Z', block: 301 });
    expect(posts[0]!.body.text).toContain(`REVOKER_REMOVAL_PROPOSED governance account ${REVOKER} ready_at 0x69399a00 ready_at_utc 2025-12-10T16:04:16.000Z tx 0x12d`);
  });

  test('an event the watcher does not know, or one with an unexpected shape, is reported with its raw felts and stops nothing', async () => {
    const proposed = { keys: [sel('SomethingNew'), '0xabc'], data: ['0x1', '0x2'], block_number: 301, transaction_hash: '0x12d' };
    const oddGrant = { keys: [sel('RoleGranted'), '0x0'], data: [ADMIN, DEPLOYER], block_number: 302, transaction_hash: '0x12e' };
    const noSelector = { keys: [], data: [], block_number: 303, transaction_hash: '0x12f' };
    const good = keySet('kid-1', TEST_JWK.n);
    good.block_number = 304;
    const { deps } = watcher([proposed, oddGrant, noSelector, good], { [GOOGLE]: [jwk('kid-1')] });
    const { code, result } = await run(deps, 300);
    expect(code).toBe(1);
    expect(result.verified).toBe(1);
    expect(result.governance.map((a) => [a.reason, a.detail])).toEqual([
      ['UNKNOWN_EVENT', { selector: '0x' + BigInt(sel('SomethingNew')).toString(16), keys: `${sel('SomethingNew')},0xabc`, data: '0x1,0x2' }],
      ['MALFORMED_EVENT', { event_name: 'RoleGranted', keys: `${sel('RoleGranted')},0x0`, data: `${ADMIN},${DEPLOYER}` }],
      ['MALFORMED_EVENT', { keys: '', data: '' }],
    ]);
  });

  test('with a state file, an event after the boundary alerts on every run until the boundary is moved past it', async () => {
    const path = stateFile();
    const events: any[] = [at('RoleGranted', ['0x0', DEPLOYER, UDC], 50), keySet('kid-1', TEST_JWK.n)];
    const { deps } = watcher(events, { [GOOGLE]: [jwk('kid-1')] });
    expect((await stateful(deps, path)).code).toBe(0);
    const boundary = JSON.parse(readFileSync(path, 'utf8')).last_checked_block;
    events.push(at('RoleGranted', ['0x0', ADMIN, DEPLOYER], ++block));
    for (let i = 0; i < 2; i++) {
      const next = await stateful(deps, path);
      expect(next.code).toBe(1);
      expect(next.result!.governance.map((a) => [a.reason, a.detail.account])).toEqual([['ROLE_GRANTED', ADMIN]]);
      expect(JSON.parse(readFileSync(path, 'utf8')).last_checked_block).toBe(boundary);
    }
  });

  test('class hash: a configured value must match; without one the first observed is remembered and a change is an alert', async () => {
    const UPGRADED = '0xbeef';
    try {
      // Configured (<CHAIN>_REGISTRY_CLASS_HASH): compared on every pass, state file or not.
      const configured = watcher([], {}, 'https://hooks.test/x');
      configured.deps.expectedClassHashes = [CLASS];
      expect(await run(configured.deps)).toMatchObject({ code: 0, result: { classHash: CLASS } });
      classHash = UPGRADED;
      const mismatch = await run(configured.deps);
      expect(mismatch.code).toBe(1);
      expect(mismatch.result.governance).toEqual([{ source: 'governance', reason: 'CLASS_HASH_MISMATCH', inEffect: true, detail: { class_hash: UPGRADED, expected_class_hash: CLASS, expected_from: 'configuration' } }]);
      expect(mismatch.lines.find((l) => l.event === 'registry_governance_alert')).toMatchObject({ level: 'error', reason: 'CLASS_HASH_MISMATCH', class_hash: UPGRADED, expected_class_hash: CLASS, in_effect: true });
      expect(configured.posts).toHaveLength(1);
      expect(configured.posts[0]!.body.text).not.toContain('undefined');

      // Not configured, no state: nothing to compare with, the hash is only logged.
      const { deps } = watcher([], {});
      const alone = await run(deps);
      expect(alone.code).toBe(0);
      expect(alone.lines.find((l) => l.event === 'registry_keys_checked')).toMatchObject({ class_hash: UPGRADED });

      // Not configured, with a state file: the first run records it, a later change is an alert
      // that leaves the file alone, so it is raised again until an operator acknowledges it.
      classHash = CLASS;
      const path = stateFile();
      expect((await stateful(deps, path)).code).toBe(0);
      expect(JSON.parse(readFileSync(path, 'utf8')).registry_class_hash).toBe(CLASS);
      expect((await stateful(deps, path)).code).toBe(0);
      classHash = UPGRADED;
      const before = readFileSync(path, 'utf8');
      for (let i = 0; i < 2; i++) {
        const changed = await stateful(deps, path);
        expect(changed.code).toBe(1);
        expect(changed.result!.governance).toEqual([{ source: 'governance', reason: 'CLASS_HASH_MISMATCH', inEffect: true, detail: { class_hash: UPGRADED, expected_class_hash: CLASS, expected_from: 'first_observed' } }]);
        expect(readFileSync(path, 'utf8')).toBe(before);
      }
      // Acknowledged by configuring the new class: the configured value wins over the remembered one.
      deps.expectedClassHashes = [UPGRADED];
      expect((await stateful(deps, path)).code).toBe(0);
      expect(JSON.parse(readFileSync(path, 'utf8')).registry_class_hash).toBe(UPGRADED);
    } finally { classHash = CLASS; }
  });

  test('class hash: with the class before and after an upgrade configured, both pass and any other is an alert', async () => {
    const [before, after] = JWK_REGISTRY_CLASSES_NOW as [string, string];
    const { deps } = watcher([], {});
    Object.assign(deps, watcherConfig('SN_MAIN', { SN_MAIN_REGISTRY_CLASS_HASH: `${before},${after}` }), { publishedIssuers: [] });
    try {
      for (classHash of [before, after]) expect(await run(deps)).toMatchObject({ code: 0, result: { classHash } });
      classHash = '0xbeef';
      const unknown = await run(deps);
      expect(unknown.code).toBe(1);
      expect(unknown.result.governance).toMatchObject([{ reason: 'CLASS_HASH_MISMATCH', detail: { class_hash: '0xbeef', expected_class_hash: `${before},${after}` } }]);
    } finally { classHash = CLASS; }
  });

  test('class hash: a version 2 state file has none, so the next successful run records it; the read is pinned to the captured head', async () => {
    const path = stateFile();
    const { deps } = watcher([], {});
    writeFileSync(path, JSON.stringify({ version: 2, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: block, last_checked_block_hash: blockHashOf(block) }));
    const reads: unknown[] = [];
    deps.provider.getClassHashAt = async (_address, blockId) => { reads.push(blockId); return '0x0' + CLASS.slice(2); };
    expect((await stateful(deps, path)).code).toBe(0);
    expect(reads).toEqual([block]);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 5, missing_keys: [], published_keys: expect.any(Array), chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: block, last_checked_block_hash: blockHashOf(block), registry_class_hash: CLASS });
  });

  test('class hash: a read that fails or is not a felt fails the pass, never reports unchanged', async () => {
    for (const read of [async () => { throw new Error('RPC_SOCKET_UNAVAILABLE'); }, async () => 'nope', async () => undefined as unknown as string]) {
      const { deps } = watcher([], {});
      deps.expectedClassHashes = [CLASS];
      deps.provider.getClassHashAt = read;
      await expect(run(deps)).rejects.toThrow();
    }
  });

  test('continuous watcher: the first class hash read is the reference even if that pass failed on another check', async () => {
    const UPGRADED = '0xbeef';
    const lines: any[] = [];
    const previous = setLogSink((line) => lines.push(JSON.parse(line)));
    try {
      // No configured class hash (Sepolia). The first poll reads the class, then fails on the key reads.
      let keyReadsFail = true;
      const { deps, posts } = watcher([], { [GOOGLE]: [jwk('kid')] }, 'https://hooks.test/x', () => {
        if (keyReadsFail) throw new Error('RPC_SOCKET_UNAVAILABLE');
        throw new Error("'UNKNOWN_KID'");
      });
      deps.publishedIssuers = [GOOGLE];
      const poll = poller(deps, block);
      await poll();
      expect(lines.some((l) => l.event === 'watcher_poll_failed')).toBe(true);
      expect(posts).toHaveLength(0);
      // The class changes before any pass has completed: it must be an alert, not the new reference.
      keyReadsFail = false;
      classHash = UPGRADED;
      await poll();
      expect(lines.filter((l) => l.event === 'registry_governance_alert')).toMatchObject([{ reason: 'CLASS_HASH_MISMATCH', class_hash: UPGRADED, expected_class_hash: CLASS, expected_from: 'first_observed' }]);
      expect(posts).toHaveLength(1);
      // Still in effect on the next poll, and not raised again within the repeat window.
      await poll();
      expect(lines.filter((l) => l.event === 'registry_governance_alert')).toHaveLength(1);
    } finally { classHash = CLASS; setLogSink(previous); }
  });

  test('an upgrade that breaks the key reads is still reported: governance alerts go out, then the pass fails', async () => {
    const UPGRADED = '0xbeef';
    const path = stateFile();
    const lines: any[] = [];
    const previous = setLogSink((line) => lines.push(JSON.parse(line)));
    try {
      // The new class's get_key reverts: every stored-key read fails with something other than UNKNOWN_KID.
      const broken = () => { throw new Error('ENTRYPOINT_FAILED'); };
      const { deps, posts } = watcher([at('Upgraded', [UPGRADED], 205)], { [GOOGLE]: [jwk('kid')] }, 'https://hooks.test/x', broken);
      deps.publishedIssuers = [GOOGLE];
      deps.expectedClassHashes = [CLASS];
      classHash = UPGRADED;
      const failure = await watchOnce(deps, 200).catch((e) => e);
      expect(failure).toBeInstanceOf(IncompletePassError);
      expect(failure.governance.map((a: any) => a.reason)).toEqual(['UPGRADED', 'CLASS_HASH_MISMATCH']);
      expect(lines.filter((l) => l.event === 'registry_governance_alert').map((l) => l.reason)).toEqual(['UPGRADED', 'CLASS_HASH_MISMATCH']);
      expect(lines.some((l) => l.event === 'registry_keys_checked')).toBe(false);
      expect(posts).toHaveLength(1);
      expect(posts[0]!.body.text).toContain('2 alert(s)');

      // With a state file: same alerts, the pass still fails and no boundary is written.
      await expect(watchOnceWithState(deps, path, { chain: 'SN_SEPOLIA', registryAddress: '0x1' })).rejects.toBeInstanceOf(IncompletePassError);
      expect(posts).toHaveLength(2);
      expect(existsSync(path)).toBe(false);

      // The event read failing does not hide the class-hash alert either.
      const blind = watcher([], {}, 'https://hooks.test/x');
      blind.deps.expectedClassHashes = [CLASS];
      blind.deps.provider.getEvents = async () => { throw new Error('RPC_SOCKET_UNAVAILABLE'); };
      await expect(watchOnce(blind.deps)).rejects.toBeInstanceOf(IncompletePassError);
      expect(blind.posts).toHaveLength(1);
      expect(blind.posts[0]!.body.alerts.map((a: any) => a.reason)).toEqual(['CLASS_HASH_MISMATCH']);

      // The other way round: a failed class-hash read does not hide a key alert the same pass found.
      const missing = watcher([], { [GOOGLE]: [jwk('kid')] }, 'https://hooks.test/x');
      missing.deps.publishedIssuers = [GOOGLE];
      missing.deps.provider.getClassHashAt = async () => { throw new Error('RPC_SOCKET_UNAVAILABLE'); };
      const partial = await watchOnce(missing.deps).catch((e) => e);
      expect(partial).toBeInstanceOf(IncompletePassError);
      expect(partial.alerts.map((a: any) => a.reason)).toEqual(['REGISTRY_KEY_MISSING']);
      expect(lines.filter((l) => l.event === 'registry_key_alert').map((l) => l.reason)).toEqual(['REGISTRY_KEY_MISSING']);
      expect(missing.posts).toHaveLength(1);
      expect(missing.posts[0]!.body.alerts.map((a: any) => a.reason)).toEqual(['REGISTRY_KEY_MISSING']);

      // A pass that fails with nothing found raises nothing.
      classHash = CLASS;
      const quiet = watcher([], { [GOOGLE]: [jwk('kid')] }, 'https://hooks.test/x', broken);
      quiet.deps.publishedIssuers = [GOOGLE];
      await expect(watchOnce(quiet.deps)).rejects.toBeInstanceOf(IncompletePassError);
      expect(quiet.posts).toHaveLength(0);
    } finally { classHash = CLASS; setLogSink(previous); }
  });
});

describe('Apple in the published-key baseline', () => {
  const none = () => { throw new Error("'UNKNOWN_KID'"); };
  const limbs = modulusLimbs(TEST_JWK.n).map((limb) => '0x' + limb.toString(16));
  /** Storage that holds exactly `kids`. */
  const holding = (deps: WatcherDeps, kids: string[]) => { deps.provider.callContract = async (call) => (kids.includes(byteArraysFromFelts(call.calldata)[1]!) ? limbs : none()); };

  test('a registry that holds an Apple key is checked against everything Apple publishes: a new Apple key missing from it is an alert', async () => {
    const { deps } = watcher([keySet('a-1', TEST_JWK.n, APPLE)], { [GOOGLE]: [jwk('g-1')], [APPLE]: [jwk('a-1'), jwk('a-2')] });
    Object.assign(deps, watcherConfig('SN_SEPOLIA', {}));
    holding(deps, ['g-1', 'a-1']);
    const { code, result } = await watchOnce(deps);
    expect(code).toBe(1);
    expect(result.alerts).toEqual([{ source: 'issuer', reason: 'REGISTRY_KEY_MISSING', iss: APPLE, kid: 'a-2', issuerHash: hashOf(TEST_JWK.n), inEffect: true }]);
    // Before this check existed (Google only), the same registry was reported healthy.
    deps.publishedIssuersWhenInRegistry = [];
    expect((await watchOnce(deps)).code).toBe(0);
  });

  test('a registry with no Apple key in effect is not checked for Apple, so it does not alert for ever', async () => {
    const never = watcher([keySet('g-1', TEST_JWK.n)], { [GOOGLE]: [jwk('g-1')], [APPLE]: [jwk('a-1')] });
    Object.assign(never.deps, watcherConfig('SN_SEPOLIA', {}));
    holding(never.deps, ['g-1']);
    let appleFetched = false;
    const fetchKeys = never.deps.fetchKeys!;
    never.deps.fetchKeys = async (iss) => { appleFetched ||= iss === APPLE; return fetchKeys(iss); };
    expect((await watchOnce(never.deps)).code).toBe(0);
    expect(appleFetched).toBe(false);
    // Every Apple key was removed again: same.
    const removed = [keySet('a-1', TEST_JWK.n, APPLE), keyRemoved('a-1', APPLE)].map((e) => parseRegistryEvent(e)!);
    expect(baselineIssuers(watcherConfig('SN_SEPOLIA', {}), removed)).toEqual([GOOGLE]);
    expect(baselineIssuers(watcherConfig('SN_SEPOLIA', {}), removed.slice(0, 1))).toEqual([GOOGLE, APPLE]);
  });

  test('WATCHER_APPLE_KEYS=on checks Apple even with no Apple key in the registry; =off never does', async () => {
    const on = watcher([], { [GOOGLE]: [jwk('g-1')], [APPLE]: [jwk('a-1')] });
    Object.assign(on.deps, watcherConfig('SN_SEPOLIA', { WATCHER_APPLE_KEYS: 'on' }));
    holding(on.deps, ['g-1']);
    expect((await watchOnce(on.deps)).result.alerts.map((a) => [a.reason, a.iss, a.kid])).toEqual([['REGISTRY_KEY_MISSING', APPLE, 'a-1']]);
    const off = watcher([keySet('a-1', TEST_JWK.n, APPLE)], { [GOOGLE]: [jwk('g-1')], [APPLE]: [jwk('a-1'), jwk('a-2')] });
    Object.assign(off.deps, watcherConfig('SN_SEPOLIA', { WATCHER_APPLE_KEYS: 'off' }));
    holding(off.deps, ['g-1', 'a-1']);
    expect((await watchOnce(off.deps)).code).toBe(0);
  });

  test('configuration: defaults, the per-chain class hash, known audiences, and refused values', () => {
    expect(watcherConfig('SN_SEPOLIA', {})).toEqual({ publishedIssuers: [GOOGLE], publishedIssuersWhenInRegistry: [APPLE, 'https://discord.com', 'https://www.facebook.com', 'https://id.twitch.tv/oauth2'], expectedClassHashes: undefined, knownAudiences: [], missingKeyGraceSeconds: 28800, retiredKeyRemovalSeconds: 604800, headLagBlocks: 10 });
    expect(watcherConfig('SN_SEPOLIA', { WATCHER_HEAD_LAG_BLOCKS: '0' }).headLagBlocks).toBe(0);
    expect(watcherConfig('SN_SEPOLIA', { WATCHER_HEAD_LAG_BLOCKS: '25' }).headLagBlocks).toBe(25);
    for (const bad of ['-1', '1.5', 'ten', '1001']) expect(() => watcherConfig('SN_SEPOLIA', { WATCHER_HEAD_LAG_BLOCKS: bad })).toThrow('WATCHER_CONFIG_INVALID');
    // Mainnet has no remembered-hash fallback: the class the registry must have is configuration.
    expect(() => watcherConfig('SN_MAIN', {})).toThrow('WATCHER_CLASS_HASH_REQUIRED');
    expect(() => watcherConfig('SN_MAIN', { SN_MAIN_REGISTRY_CLASS_HASH: '', SN_SEPOLIA_REGISTRY_CLASS_HASH: '0x1' })).toThrow('WATCHER_CLASS_HASH_REQUIRED');
    expect(watcherConfig('SN_MAIN', { SN_MAIN_REGISTRY_CLASS_HASH: '0x1' }).expectedClassHashes).toEqual(['0x1']);
    expect(watcherConfig('SN_MAIN', { SN_MAIN_REGISTRY_CLASS_HASH: '0x00Ab', SN_SEPOLIA_REGISTRY_CLASS_HASH: '0x1', AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID: 'g-1, g-2', AUTHORIZED_APPLE_RECOVERY_CLIENT_ID: 'a-1' }))
      .toMatchObject({ expectedClassHashes: ['0xab'], knownAudiences: [{ iss: GOOGLE, aud: 'g-1' }, { iss: GOOGLE, aud: 'g-2' }, { iss: APPLE, aud: 'a-1' }] });
    // Around an upgrade: the class before and the one after, both reviewed ones.
    const both = JWK_REGISTRY_CLASSES_NOW.join(',');
    expect(watcherConfig('SN_MAIN', { SN_MAIN_REGISTRY_CLASS_HASH: both }).expectedClassHashes).toEqual([...JWK_REGISTRY_CLASSES_NOW]);
    expect(() => watcherConfig('SN_MAIN', { SN_MAIN_REGISTRY_CLASS_HASH: `${both},0xbeef` })).toThrow('WATCHER_CLASS_HASH_NOT_REVIEWED');
    for (const bad of [`${both},`, ',']) expect(() => watcherConfig('SN_MAIN', { SN_MAIN_REGISTRY_CLASS_HASH: bad })).toThrow('WATCHER_CONFIG_INVALID');
    expect(() => watcherConfig('SN_MAIN', { WATCHER_APPLE_KEYS: 'yes' })).toThrow('WATCHER_CONFIG_INVALID');
    expect(() => watcherConfig('SN_MAIN', { SN_MAIN_REGISTRY_CLASS_HASH: 'abc' })).toThrow('WATCHER_CONFIG_INVALID');
  });
});

describe('the list of account upgrades', () => {
  const LIST = '0x77';
  const move = (name: string, data: string[]) => ({ keys: [hash.getSelectorFromName(name), '0xa', '0xb'], data, block_number: ++block, transaction_hash: '0x5' });
  function listWatcher(moves: any[]) {
    const made = watcher([keySet('kid-1', TEST_JWK.n)], { [GOOGLE]: [jwk('kid-1')] }, 'https://hooks.test/x', () => modulusLimbs(TEST_JWK.n).map(String));
    const registry = made.deps.provider.getEvents.bind(made.deps.provider);
    made.deps.provider.getEvents = async (filter: any) => (filter.address === LIST ? { events: moves } : registry(filter));
    Object.assign(made.deps, watcherConfig('SN_SEPOLIA', { SN_SEPOLIA_CLASS_LIST_ADDRESS: '0x0077' }));
    return made;
  }

  test('an announced and a withdrawn move alert once each, with both classes and the date', async () => {
    const before = block;
    const { deps, posts } = listWatcher([move('MoveAnnounced', ['0x67748580']), move('MoveWithdrawn', [])]);
    const quiet = setLogSink(() => {});
    try {
      const poll = poller(deps, before);
      await poll();
      await poll();
    } finally { setLogSink(quiet); }
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body.alerts).toMatchObject([
      { reason: 'ACCOUNT_MOVE_ANNOUNCED', detail: { from_class: '0xa', to_class: '0xb', ready_at_utc: '2025-01-01T00:00:00.000Z' } },
      { reason: 'ACCOUNT_MOVE_WITHDRAWN', detail: { from_class: '0xa', to_class: '0xb' } },
    ]);
  });

  test('a list that cannot be read, or has no contract, fails the pass; other alerts are still raised', async () => {
    for (const method of ['getEvents', 'getClassHashAt'] as const) {
      const { deps, posts } = listWatcher([]);
      deps.registryAddress = '0x1';
      const real = (deps.provider[method] as any).bind(deps.provider);
      (deps.provider as any)[method] = async (first: any, ...rest: any[]) => {
        if ((first.address ?? first) === LIST) throw new Error('down');
        return real(first, ...rest);
      };
      deps.fetchKeys = async () => [jwk('kid-1', OTHER_N)];
      await expect(once(deps)).rejects.toThrow('down');
      expect(posts[0]!.body.alerts.some((alert: any) => alert.reason === 'MODULUS_MISMATCH')).toBe(true);
    }
  });

  test('unset, only the registry is read; a malformed address stops the start', async () => {
    const asked: string[] = [];
    const { deps } = watcher([keySet('kid-1', TEST_JWK.n)], { [GOOGLE]: [jwk('kid-1')] });
    const events = deps.provider.getEvents.bind(deps.provider);
    deps.provider.getEvents = async (filter: any) => { asked.push(filter.address); return events(filter); };
    expect((await once(deps)).code).toBe(0);
    expect(asked).toEqual(['0x1']);
    expect(() => watcherConfig('SN_SEPOLIA', { SN_SEPOLIA_CLASS_LIST_ADDRESS: 'list' })).toThrow('WATCHER_CONFIG_INVALID');
  });
});

describe('registry keys Google does not publish (forged or wrong) alert at once', () => {
  const limbsOf = (n: string) => modulusLimbs(n).map((limb) => '0x' + limb.toString(16));

  test('a kid the key writer set that Google never published is KID_NOT_PUBLISHED, in effect, even with a grace period', async () => {
    // The registry holds g-1 (published) and forged-kid (never published by Google).
    const { deps, posts } = watcher([keySet('g-1', TEST_JWK.n), keySet('forged-kid', OTHER_N)], { [GOOGLE]: [jwk('g-1')] }, 'https://hooks.test/x', () => limbsOf(TEST_JWK.n));
    Object.assign(deps, watcherConfig('SN_MAIN', { SN_MAIN_REGISTRY_CLASS_HASH: CLASS }));
    const { code, result } = await once(deps);
    expect(code).toBe(1);
    expect(result.alerts.map((a) => [a.source, a.reason, a.kid, a.inEffect])).toEqual([['event', 'KID_NOT_PUBLISHED', 'forged-kid', true]]);
    expect(posts[0]!.body.text).toContain('KID_NOT_PUBLISHED event https://accounts.google.com kid forged-kid');
  });

  test('a published kid whose stored modulus differs is MODULUS_MISMATCH at once, from the event and from storage, grace or not', async () => {
    const { deps } = watcher([keySet('g-1', OTHER_N)], { [GOOGLE]: [jwk('g-1')] }, undefined, () => limbsOf(OTHER_N));
    Object.assign(deps, watcherConfig('SN_MAIN', { SN_MAIN_REGISTRY_CLASS_HASH: CLASS, WATCHER_MISSING_KEY_GRACE_SECONDS: '86400' }));
    const { code, result } = await watchOnce(deps, Infinity, undefined, undefined, new Map());
    expect(code).toBe(1);
    expect(result.alerts.map((a) => [a.source, a.reason, a.kid])).toEqual([['event', 'MODULUS_MISMATCH', 'g-1'], ['issuer', 'MODULUS_MISMATCH', 'g-1']]);
    expect(result.alerts.every((a) => a.missingForSeconds === undefined)).toBe(true);
  });
});

describe('grace period for a published key missing from the registry', () => {
  const HOUR = 3_600_000;
  const T0 = Date.parse('2026-12-11T00:00:00.000Z');
  const limbs = modulusLimbs(TEST_JWK.n).map((limb) => '0x' + limb.toString(16));
  /** Google publishes `published`; storage holds `stored`. The clock is `clock.now`. */
  function setup(published: string[], stored: string[], graceSeconds = 7200) {
    const w = watcher([], { [GOOGLE]: published.map((kid) => jwk(kid)) }, 'https://hooks.test/x');
    const clock = { now: T0 };
    w.deps.publishedIssuers = [GOOGLE];
    w.deps.missingKeyGraceSeconds = graceSeconds;
    w.deps.now = () => clock.now;
    w.deps.provider.callContract = async (call) => { if (stored.includes(byteArraysFromFelts(call.calldata)[1]!)) return limbs; throw new Error("'UNKNOWN_KID'"); };
    return { ...w, clock, stored };
  }
  const jwksOf = (kids: string[]) => new Map([[GOOGLE, kids.map((kid) => jwk(kid))]]);

  test('default: 8 hours, configurable, 0 allowed, anything else refused', () => {
    expect(DEFAULT_MISSING_KEY_GRACE_SECONDS).toBe(28800);
    expect(watcherConfig('SN_SEPOLIA', { WATCHER_MISSING_KEY_GRACE_SECONDS: '600' }).missingKeyGraceSeconds).toBe(600);
    expect(watcherConfig('SN_SEPOLIA', { WATCHER_MISSING_KEY_GRACE_SECONDS: '0' }).missingKeyGraceSeconds).toBe(0);
    expect(watcherConfig('SN_SEPOLIA', { WATCHER_MISSING_KEY_GRACE_SECONDS: '' }).missingKeyGraceSeconds).toBe(28800);
    for (const bad of ['-1', '1.5', '2h', 'abc', '1e3']) expect(() => watcherConfig('SN_SEPOLIA', { WATCHER_MISSING_KEY_GRACE_SECONDS: bad })).toThrow('WATCHER_CONFIG_INVALID');
  });

  test('mainnet checks every key Google publishes, with the grace period', () => {
    const config = watcherConfig('SN_MAIN', { SN_MAIN_REGISTRY_CLASS_HASH: CLASS });
    expect(config.publishedIssuers).toContain(GOOGLE);
    expect(config.missingKeyGraceSeconds).toBe(28800);
    // Not even WATCHER_APPLE_KEYS=off drops Google.
    expect(watcherConfig('SN_MAIN', { SN_MAIN_REGISTRY_CLASS_HASH: CLASS, WATCHER_APPLE_KEYS: 'off' }).publishedIssuers).toEqual([GOOGLE]);
  });

  test('within the grace period: no alert, the first sighting is recorded; after it: REGISTRY_KEY_MISSING with how long', async () => {
    const { deps } = setup(['g-1', 'g-new'], ['g-1']);
    const first = await checkPublishedKeys(deps, jwksOf(['g-1', 'g-new']), new Map());
    expect(first.alerts).toEqual([]);
    expect(first.pendingMissing).toEqual([{ iss: GOOGLE, kid: 'g-new', missingSince: '2026-12-11T00:00:00.000Z', missingForSeconds: 0 }]);
    expect([...first.missingKeys!]).toEqual([[missingKeyId(GOOGLE, 'g-new'), T0]]);
    deps.now = () => T0 + 2 * HOUR - 1;
    const almost = await checkPublishedKeys(deps, jwksOf(['g-1', 'g-new']), first.missingKeys);
    expect(almost.alerts).toEqual([]);
    expect(almost.missingKeys!.get(missingKeyId(GOOGLE, 'g-new'))).toBe(T0);
    deps.now = () => T0 + 2 * HOUR + 5 * 60_000;
    const late = await checkPublishedKeys(deps, jwksOf(['g-1', 'g-new']), almost.missingKeys);
    expect(late.alerts).toEqual([{ source: 'issuer', reason: 'REGISTRY_KEY_MISSING', iss: GOOGLE, kid: 'g-new', issuerHash: hashOf(TEST_JWK.n), inEffect: true, missingSince: '2026-12-11T00:00:00.000Z', missingForSeconds: 7500 }]);
    expect(late.pendingMissing).toEqual([]);
    expect(late.missingKeys!.get(missingKeyId(GOOGLE, 'g-new'))).toBe(T0);
    // The duration is not part of the alert's identity: the continuous watcher does not re-raise it every poll.
    deps.now = () => T0 + 3 * HOUR;
    const later = await checkPublishedKeys(deps, jwksOf(['g-1', 'g-new']), late.missingKeys);
    expect(alertIdentity(later.alerts[0]!)).toBe(alertIdentity(late.alerts[0]!));
    expect(formatDuration(7500)).toBe('2h 5m');
  });

  test('once the key is in the registry, or no longer published, its entry is cleared; an issuer outage keeps it', async () => {
    const { deps, stored } = setup(['g-1', 'g-new'], ['g-1']);
    const previous = new Map([[missingKeyId(GOOGLE, 'g-new'), T0 - HOUR], [missingKeyId(GOOGLE, 'retired'), T0 - HOUR]]);
    const outage = await checkPublishedKeys(deps, new Map([[GOOGLE, null]]), previous);
    expect(outage.issuersUnavailable).toEqual([GOOGLE]);
    expect([...outage.missingKeys!]).toEqual([...previous]);
    const pruned = await checkPublishedKeys(deps, jwksOf(['g-1', 'g-new']), previous);
    expect([...pruned.missingKeys!]).toEqual([[missingKeyId(GOOGLE, 'g-new'), T0 - HOUR]]);
    stored.push('g-new');
    const present = await checkPublishedKeys(deps, jwksOf(['g-1', 'g-new']), pruned.missingKeys);
    expect(present.missingKeys!.size).toBe(0);
    expect(present.verified).toBe(2);
    expect(previous.size).toBe(2); // the caller's record is not changed
  });

  test('without a record of first sightings (--once without a state file) a missing key alerts at once, as before', async () => {
    const { deps } = setup(['g-1', 'g-new'], ['g-1']);
    const { code, result } = await once(deps);
    expect(code).toBe(1);
    expect(result.alerts.map((a) => [a.reason, a.kid, a.missingForSeconds])).toEqual([['REGISTRY_KEY_MISSING', 'g-new', undefined]]);
  });

  test('continuous watcher: logs once within the grace period, alerts after it, forgets the key once it is stored', async () => {
    const { deps, posts, clock, stored } = setup(['g-1', 'g-new'], ['g-1']);
    const lines: any[] = [];
    const previous = setLogSink((line) => lines.push(JSON.parse(line)));
    try {
      const poll = poller(deps, block);
      await poll();
      clock.now = T0 + HOUR;
      await poll();
      expect(lines.filter((l) => l.event === 'registry_key_missing_within_grace')).toEqual([expect.objectContaining({ level: 'warn', kid: 'g-new', missing_for_seconds: 0, grace_seconds: 7200 })]);
      expect(lines.some((l) => l.event === 'registry_key_alert')).toBe(false);
      expect(posts).toHaveLength(0);
      clock.now = T0 + 2 * HOUR;
      await poll();
      expect(lines.filter((l) => l.event === 'registry_key_alert')).toEqual([expect.objectContaining({ level: 'error', reason: 'REGISTRY_KEY_MISSING', kid: 'g-new', missing_since: '2026-12-11T00:00:00.000Z', missing_for_seconds: 7200 })]);
      expect(posts).toHaveLength(1);
      expect(posts[0]!.body.text).toContain('REGISTRY_KEY_MISSING issuer https://accounts.google.com kid g-new missing for 2h 0m (since 2026-12-11T00:00:00.000Z)');
      // The rotator catches up: the key is stored, the record is cleared. If it went missing again it would start a new grace period.
      stored.push('g-new');
      await poll();
      stored.pop();
      clock.now = T0 + 2 * HOUR + 60_000;
      await poll();
      expect(posts).toHaveLength(1);
      expect(lines.filter((l) => l.event === 'registry_key_missing_within_grace').at(-1)).toMatchObject({ kid: 'g-new', missing_since: new Date(T0 + 2 * HOUR + 60_000).toISOString(), missing_for_seconds: 0 });
    } finally { setLogSink(previous); }
  });

  test('--once with a state file: first sightings round-trip through version 5, the alert fires after the grace period, and a stored key clears its entry', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'kamui-watcher-')), 'watcher-state.json');
    const binding = { chain: 'SN_SEPOLIA', registryAddress: '0x1' };
    const { deps, clock, stored } = setup(['g-1', 'g-new'], ['g-1']);
    const first = await watchOnceWithState(deps, path, binding);
    expect(first.code).toBe(0);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      version: 5, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: block, last_checked_block_hash: blockHashOf(block), registry_class_hash: CLASS, published_keys: [],
      missing_keys: [{ iss: GOOGLE, kid: 'g-new', first_seen: '2026-12-11T00:00:00.000Z' }],
    });
    expect(await readWatcherState(path, binding)).toMatchObject({ version: 5 });
    // An hour later, a separate process: still within the grace period, the first sighting is kept.
    clock.now = T0 + HOUR;
    expect((await watchOnceWithState(deps, path, binding)).code).toBe(0);
    expect(JSON.parse(readFileSync(path, 'utf8')).missing_keys).toEqual([{ iss: GOOGLE, kid: 'g-new', first_seen: '2026-12-11T00:00:00.000Z' }]);
    // Past it: alert, exit 1, and the file (with its first sighting) is left as it was, so every run alerts until fixed.
    clock.now = T0 + 3 * HOUR;
    const late = await watchOnceWithState(deps, path, binding);
    expect(late.code).toBe(1);
    expect(late.result!.alerts.map((a) => [a.reason, a.kid, a.missingForSeconds])).toEqual([['REGISTRY_KEY_MISSING', 'g-new', 10800]]);
    expect((await watchOnceWithState(deps, path, binding)).code).toBe(1);
    // The rotator writes it: exit 0, entry cleared, still version 5.
    stored.push('g-new');
    expect((await watchOnceWithState(deps, path, binding)).code).toBe(0);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 5, missing_keys: [], published_keys: expect.any(Array), chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: block, last_checked_block_hash: blockHashOf(block), registry_class_hash: CLASS });
  });

  test('--once with a state file: an unrelated open alert does not restart a missing key\'s grace period', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'kamui-watcher-')), 'watcher-state.json');
    const binding = { chain: 'SN_SEPOLIA', registryAddress: '0x1' };
    const events: any[] = [keySet('g-1', TEST_JWK.n)];
    const published: Record<string, ReturnType<typeof jwk>[]> = { [GOOGLE]: [jwk('g-1')] };
    const stored = ['g-1'];
    const { deps } = watcher(events, published);
    const clock = { now: T0 };
    deps.publishedIssuers = [GOOGLE];
    deps.missingKeyGraceSeconds = 7200;
    deps.now = () => clock.now;
    deps.provider.callContract = async (call) => { if (stored.includes(byteArraysFromFelts(call.calldata)[1]!)) return limbs; throw new Error("'UNKNOWN_KID'"); };
    expect((await watchOnceWithState(deps, path, binding)).code).toBe(0);
    const boundary = JSON.parse(readFileSync(path, 'utf8'));
    // A retired kid stays in the registry awaiting the revoker (an open KID_NOT_PUBLISHED alert),
    // and Google publishes a new kid the registry lacks.
    events.push(keySet('g-old', TEST_JWK.n));
    stored.push('g-old');
    published[GOOGLE] = [jwk('g-1'), jwk('g-new')];
    const second = await watchOnceWithState(deps, path, binding);
    expect(second.code).toBe(1);
    expect(second.result!.alerts.map((a) => [a.reason, a.kid])).toEqual([['KID_NOT_PUBLISHED', 'g-old']]);
    // The boundary stays where it was, but the first sighting is kept.
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ ...boundary, version: 5, missing_keys: [{ iss: GOOGLE, kid: 'g-new', first_seen: '2026-12-11T00:00:00.000Z' }] });
    clock.now = T0 + HOUR;
    expect((await watchOnceWithState(deps, path, binding)).result!.alerts.map((a) => a.reason)).toEqual(['KID_NOT_PUBLISHED']);
    // Past the grace period the missing key alerts too, counted from its first sighting.
    clock.now = T0 + 3 * HOUR;
    const late = await watchOnceWithState(deps, path, binding);
    expect(late.code).toBe(1);
    expect(late.result!.alerts.map((a) => [a.reason, a.kid, a.missingForSeconds])).toEqual([['KID_NOT_PUBLISHED', 'g-old', undefined], ['REGISTRY_KEY_MISSING', 'g-new', 10800]]);
    expect(JSON.parse(readFileSync(path, 'utf8')).last_checked_block).toBe(boundary.last_checked_block);
  });

  test('older state files (versions 1, 2, 3) are still read and start the grace period now; malformed version 4 files are refused', async () => {
    const binding = { chain: 'SN_SEPOLIA', registryAddress: '0x1' };
    const dir = mkdtempSync(join(tmpdir(), 'kamui-watcher-'));
    const older = [
      { version: 1, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: block },
      { version: 2, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: block, last_checked_block_hash: blockHashOf(block) },
      { version: 3, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: block, last_checked_block_hash: blockHashOf(block), registry_class_hash: CLASS },
    ];
    for (const [i, state] of older.entries()) {
      const path = join(dir, `v${i + 1}.json`);
      writeFileSync(path, JSON.stringify(state));
      const { deps } = setup(['g-1', 'g-new'], ['g-1']);
      expect((await watchOnceWithState(deps, path, binding)).code).toBe(0);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ version: 5, missing_keys: [{ iss: GOOGLE, kid: 'g-new', first_seen: '2026-12-11T00:00:00.000Z' }] });
    }
    const base = { version: 4, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: 5, last_checked_block_hash: '0x1', registry_class_hash: '0x2' };
    const entry = { iss: GOOGLE, kid: 'k', first_seen: '2026-12-11T00:00:00.000Z' };
    const path = join(dir, 'v4.json');
    writeFileSync(path, JSON.stringify({ ...base, missing_keys: [] }));
    expect(await readWatcherState(path, binding)).toMatchObject({ version: 4 });
    writeFileSync(path, JSON.stringify({ ...base, missing_keys: [entry] }));
    expect(await readWatcherState(path, binding)).toMatchObject({ version: 4 });
    for (const missing_keys of [undefined, 'x', [null], [{ ...entry, extra: 1 }], [{ ...entry, first_seen: 'yesterday' }], [{ ...entry, kid: '' }], [{ ...entry, first_seen: 5 }], [entry, entry]]) {
      writeFileSync(path, JSON.stringify({ ...base, missing_keys }));
      await expect(readWatcherState(path, binding)).rejects.toThrow('WATCHER_STATE_INVALID');
    }
    writeFileSync(path, JSON.stringify({ ...base, missing_keys: [entry], registry_class_hash: 'nope' }));
    await expect(readWatcherState(path, binding)).rejects.toThrow('WATCHER_STATE_INVALID');
  });
});

describe('a key its issuer published and then retired', () => {
  const DAY = 86_400_000;
  const T0 = Date.parse('2026-12-11T00:00:00Z');
  const binding = { chain: 'SN_SEPOLIA', registryAddress: '0x1' };

  function setup(events: any[], kids: string[]) {
    const published: Record<string, ReturnType<typeof jwk>[] | Error> = { [GOOGLE]: kids.map((kid) => jwk(kid)) };
    const { deps, posts } = watcher(events, published, 'https://hooks.test/x');
    const clock = { now: T0 };
    deps.now = () => clock.now;
    deps.retiredKeyRemovalSeconds = 7 * 86_400;
    const path = join(mkdtempSync(join(tmpdir(), 'kamui-watcher-')), 'watcher-state.json');
    const run = async () => {
      const lines: any[] = [];
      const previous = setLogSink((line) => lines.push(JSON.parse(line)));
      try {
        const { code, result } = await watchOnceWithState(deps, path, binding);
        return { code, alerts: result!.alerts.map((a) => [a.reason, a.kid]), lines, of: (event: string) => lines.filter((l) => l.event === event) };
      } finally { setLogSink(previous); }
    };
    const state = () => JSON.parse(readFileSync(path, 'utf8'));
    return { deps, posts, published, clock, path, run, state };
  }
  const list = (...kids: string[]) => kids.map((kid) => jwk(kid));

  test('one notice, then quiet passes that move the boundary, then a removal that is due, until it is removed', async () => {
    const old = keySet('g-old', TEST_JWK.n);
    const events: any[] = [old, keySet('g-1', TEST_JWK.n)];
    const { posts, published, clock, run, state } = setup(events, ['g-old', 'g-1']);
    expect((await run()).code).toBe(0);
    expect(state().published_keys).toContainEqual({ iss: GOOGLE, kid: 'g-old', modulus_hash: hashOf(TEST_JWK.n), tx: old.transaction_hash, retired_since: null, all_retired: false });

    published[GOOGLE] = list('g-1');
    const notice = await run();
    expect([notice.code, notice.alerts]).toEqual([0, []]);
    expect(notice.of('registry_key_retired')).toEqual([expect.objectContaining({ level: 'warn', kid: 'g-old', tx: old.transaction_hash, retired_since: '2026-12-11T00:00:00.000Z', remove_by: '2026-12-18T00:00:00.000Z' })]);

    block += 50;
    clock.now = T0 + 7 * DAY - 1;
    const waiting = await run();
    expect(waiting.code).toBe(0);
    expect(waiting.of('registry_key_retired')).toHaveLength(0);
    expect(waiting.of('registry_key_removal_due')).toHaveLength(0);
    expect(waiting.of('registry_key_awaiting_removal')).toHaveLength(1);
    expect(state().last_checked_block).toBe(block);

    clock.now = T0 + 7 * DAY;
    const due = await run();
    expect([due.code, due.alerts]).toEqual([0, []]);
    expect(due.of('registry_key_removal_due')).toEqual([expect.objectContaining({ level: 'error', kid: 'g-old', reason: 'DEADLINE_PASSED' })]);
    expect(posts).toHaveLength(0);

    events.push(keyRemoved('g-old'));
    const removed = await run();
    expect(removed.code).toBe(0);
    expect(removed.of('registry_key_removal_due')).toHaveLength(0);
    expect(state().published_keys.map((k: any) => k.kid)).toEqual(['g-1']);
  });

  test('a retired key that is written again after its removal is an alert at once', async () => {
    const events: any[] = [keySet('g-old', TEST_JWK.n), keySet('g-1', TEST_JWK.n)];
    const { published, run } = setup(events, ['g-old', 'g-1']);
    await run();
    published[GOOGLE] = list('g-1');
    await run();
    // Removed and written back between two runs, so the record of the first write is still in the file.
    events.push(keyRemoved('g-old'), keySet('g-old', TEST_JWK.n));
    const back = await run();
    expect([back.code, back.alerts]).toEqual([1, [['KID_NOT_PUBLISHED', 'g-old']]]);
    expect((await run()).code).toBe(1);
  });

  test('a key nobody saw published, and a lost state file, are alerts at once', async () => {
    const { published, run, path } = setup([keySet('g-old', TEST_JWK.n), keySet('g-1', TEST_JWK.n), keySet('attacker-kid', OTHER_N)], ['g-old', 'g-1']);
    expect((await run()).alerts).toEqual([['KID_NOT_PUBLISHED', 'attacker-kid']]);
    writeFileSync(path, JSON.stringify({ version: 4, missing_keys: [], chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: block, last_checked_block_hash: blockHashOf(block), registry_class_hash: CLASS }));
    published[GOOGLE] = list('g-1');
    expect((await run()).alerts).toEqual([['KID_NOT_PUBLISHED', 'g-old'], ['KID_NOT_PUBLISHED', 'attacker-kid']]);
  });

  test('another open alert does not lose the evidence or restart the deadline', async () => {
    const events: any[] = [keySet('g-old', TEST_JWK.n), keySet('g-1', TEST_JWK.n)];
    const { published, clock, run, state } = setup(events, ['g-old', 'g-1']);
    await run();
    const boundary = state().last_checked_block;
    events.push(keySet('attacker-kid', OTHER_N));
    published[GOOGLE] = list('g-1');
    const first = await run();
    expect(first.alerts).toEqual([['KID_NOT_PUBLISHED', 'attacker-kid']]);
    expect(first.of('registry_key_retired')).toHaveLength(1);
    expect(state().last_checked_block).toBe(boundary);
    clock.now = T0 + 7 * DAY;
    const second = await run();
    expect(second.of('registry_key_retired')).toHaveLength(0);
    expect(second.of('registry_key_removal_due')).toHaveLength(1);
  });

  test('different content under the same kid stays an alert', async () => {
    const { published, run } = setup([keySet('g-old', TEST_JWK.n), keySet('g-1', TEST_JWK.n)], ['g-old', 'g-1']);
    await run();
    published[GOOGLE] = [jwk('g-old', OTHER_N), jwk('g-1')];
    expect((await run()).alerts).toEqual([['MODULUS_MISMATCH', 'g-old']]);
  });

  test('an issuer that drops every key seen published: the removal is due at once, and stays due', async () => {
    const events: any[] = [keySet('g-old', TEST_JWK.n), keySet('g-1', TEST_JWK.n)];
    const { published, run } = setup(events, ['g-old', 'g-1']);
    await run();
    // The replacement is already in the registry when the watcher looks.
    published[GOOGLE] = list('g-2');
    events.push(keySet('g-2', TEST_JWK.n));
    const all = await run();
    expect(all.code).toBe(0);
    expect(all.of('registry_key_removal_due').map((l) => [l.kid, l.reason])).toEqual([['g-old', 'ALL_KEYS_RETIRED'], ['g-1', 'ALL_KEYS_RETIRED']]);
    expect((await run()).of('registry_key_removal_due')).toHaveLength(2);
  });

  test('a key that is published again starts over', async () => {
    const { published, clock, run, state } = setup([keySet('g-old', TEST_JWK.n), keySet('g-1', TEST_JWK.n)], ['g-old', 'g-1']);
    await run();
    published[GOOGLE] = list('g-1');
    await run();
    published[GOOGLE] = list('g-old', 'g-1');
    await run();
    expect(state().published_keys.every((k: any) => k.retired_since === null)).toBe(true);
    clock.now = T0 + 7 * DAY;
    published[GOOGLE] = list('g-1');
    const again = await run();
    expect(again.of('registry_key_retired')[0]).toMatchObject({ retired_since: '2026-12-18T00:00:00.000Z' });
    expect(again.of('registry_key_removal_due')).toHaveLength(0);
  });

  test('a failed fetch, an empty list or a kid listed as unusable is not a retirement, and keeps the evidence', async () => {
    const { published, run, state } = setup([keySet('g-old', TEST_JWK.n), keySet('g-1', TEST_JWK.n)], ['g-old', 'g-1']);
    await run();
    const known = state().published_keys;
    published[GOOGLE] = new Error('down');
    expect((await run()).code).toBe(2);
    published[GOOGLE] = [];
    expect((await run()).alerts).toEqual([['KID_NOT_PUBLISHED', 'g-old'], ['KID_NOT_PUBLISHED', 'g-1']]);
    published[GOOGLE] = [{ ...jwk('g-old'), use: 'enc' }, jwk('g-1')];
    expect((await run()).alerts).toEqual([['KID_NOT_PUBLISHED', 'g-old']]);
    expect(state().published_keys).toEqual(expect.arrayContaining(known));
    published[GOOGLE] = list('g-1');
    expect((await run()).code).toBe(0);
  });

  test('a retired key removed while the boundary is held back is history, not an alert', async () => {
    const events: any[] = [keySet('g-1', TEST_JWK.n)];
    const { published, run } = setup(events, ['g-old', 'g-1']);
    await run();
    events.push(keySet('g-old', TEST_JWK.n), keySet('attacker-kid', OTHER_N));
    expect((await run()).alerts).toEqual([['KID_NOT_PUBLISHED', 'attacker-kid']]);
    published[GOOGLE] = list('g-1');
    events.push(keyRemoved('g-old'));
    expect((await run()).alerts).toEqual([['KID_NOT_PUBLISHED', 'attacker-kid']]);
  });

  test('without a state file a retired key is an alert at once, as before', async () => {
    const { deps } = setup([keySet('g-old', TEST_JWK.n), keySet('g-1', TEST_JWK.n)], ['g-1']);
    expect((await once(deps)).result.alerts.map((a) => a.reason)).toEqual(['KID_NOT_PUBLISHED']);
  });

  test('continuous watcher: one notice, and a due removal repeated at the alert interval', async () => {
    const { deps, published, clock } = setup([keySet('g-old', TEST_JWK.n), keySet('g-1', TEST_JWK.n)], ['g-old', 'g-1']);
    const lines: any[] = [];
    const previous = setLogSink((line) => lines.push(JSON.parse(line)));
    const count = (event: string) => lines.filter((l) => l.event === event).length;
    try {
      const poll = poller(deps, block);
      await poll();
      published[GOOGLE] = list('g-1');
      await poll();
      await poll();
      expect([count('registry_key_retired'), count('registry_key_awaiting_removal'), count('registry_key_removal_due')]).toEqual([1, 0, 0]);
      clock.now = T0 + 7 * DAY;
      await poll();
      await poll();
      expect([count('registry_key_retired'), count('registry_key_removal_due'), count('registry_key_alert')]).toEqual([1, 1, 0]);
    } finally { setLogSink(previous); }
  });

  test('the removal period is configurable; malformed version 5 files are refused', async () => {
    expect(watcherConfig('SN_SEPOLIA', { WATCHER_RETIRED_KEY_REMOVAL_SECONDS: '3600' }).retiredKeyRemovalSeconds).toBe(3600);
    expect(() => watcherConfig('SN_SEPOLIA', { WATCHER_RETIRED_KEY_REMOVAL_SECONDS: '7d' })).toThrow('WATCHER_CONFIG_INVALID');
    const path = join(mkdtempSync(join(tmpdir(), 'kamui-watcher-')), 'v5.json');
    const base = { version: 5, missing_keys: [], chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: 5, last_checked_block_hash: '0x1', registry_class_hash: '0x2' };
    const entry = { iss: GOOGLE, kid: 'k', modulus_hash: '0x1', tx: '0x2', retired_since: null, all_retired: false };
    writeFileSync(path, JSON.stringify({ ...base, published_keys: [entry] }));
    expect(await readWatcherState(path, binding)).toMatchObject({ version: 5 });
    for (const published_keys of [undefined, 'x', [null], [{ ...entry, extra: 1 }], [{ ...entry, kid: '' }], [{ ...entry, tx: 'nope' }], [{ ...entry, modulus_hash: 5 }], [{ ...entry, retired_since: 'yesterday' }], [{ ...entry, retired_since: 5 }], [{ ...entry, all_retired: true }], [entry, entry]]) {
      writeFileSync(path, JSON.stringify({ ...base, published_keys }));
      await expect(readWatcherState(path, binding)).rejects.toThrow('WATCHER_STATE_INVALID');
    }
  });
});

describe('failureCode', () => {
  const SECRET = 'https://rpc.example/v0_10/SECRET_API_KEY';

  test('a fixed set of codes, never the message', () => {
    const cases: [unknown, string][] = [
      [new Error('WATCHER_HEAD_INVALID'), 'WATCHER_HEAD_INVALID'],
      [new Error('HTTP 503'), 'HTTP_503'],
      [new RpcError({ code: 24, message: 'Block not found' } as any, 'starknet_getBlockWithTxHashes', {}), 'RPC_ERROR_24'],
      [new SyntaxError(`Unexpected token '<' from ${SECRET}`), 'RPC_RESPONSE_NOT_JSON'],
      [new Error(`JSON Parse error: Unrecognized token '<'`), 'RPC_RESPONSE_NOT_JSON'],
      [new Error(`Unable to connect. Is the computer able to access the url? ${SECRET}`), 'NETWORK'],
      [new Error('The socket connection was closed unexpectedly'), 'NETWORK'],
      [new Error('Request starknet_blockNumber (id: 3) timed out after 30000ms'), 'TIMEOUT'],
      [new Error(`something else at ${SECRET}`), 'UNCLASSIFIED'],
      [new Error('WATCHER_HEAD_INVALID at ' + SECRET), 'UNCLASSIFIED'],
      ['not an error', 'UNKNOWN'],
      [new IncompletePassError([], new Error('HTTP 429')), 'HTTP_429'],
    ];
    for (const [e, code] of cases) {
      expect(failureCode(e)).toBe(code);
      expect(failureCode(e)).not.toContain('SECRET');
    }
  });

  test("starknet.js's own rewrap of an HTML error page is classified", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } }) });
    try {
      const provider = new RpcProvider({ nodeUrl: `http://127.0.0.1:${server.port}/SECRET_API_KEY` });
      const e = await provider.getBlockNumber().then(() => undefined, (err) => err);
      expect(e).toBeInstanceOf(Error);
      expect(failureCode(e)).toBe('RPC_RESPONSE_NOT_JSON');
    } finally { server.stop(true); }
  });
});
