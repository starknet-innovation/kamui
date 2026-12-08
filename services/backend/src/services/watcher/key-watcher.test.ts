// Kamui: the registry key watcher, with fake chain events and a fake issuer.
import { describe, expect, test } from 'bun:test';
import { CallData, byteArray, hash } from 'starknet';
import { byteArraysFromFelts, modulusHash, modulusLimbs, parseRegistryEvent } from '../../jwk/modulus';
import { setLogSink } from '../../log';
import { TEST_JWK, cairoFixture } from '../../test-fixtures';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alertIdentity, checkEvents, readWatcherState, watchOnce, watchOnceWithState, writeWatcherState, type WatcherDeps } from './key-watcher';

const GOOGLE = 'https://accounts.google.com';
const APPLE = 'https://appleid.apple.com';
const KEY_SET = hash.getSelectorFromName('KeySet');
const KEY_REMOVED = hash.getSelectorFromName('KeyRemoved');
const OTHER_N = Buffer.concat([Buffer.from(TEST_JWK.n, 'base64url').subarray(0, 250), Buffer.from([1, 2, 3, 4, 5, 7])]).toString('base64url');
const jwk = (kid: string, n = TEST_JWK.n) => ({ kid, kty: 'RSA', alg: 'RS256', use: 'sig', e: 'AQAB', n });
const hashOf = (n: string) => '0x' + modulusHash(modulusLimbs(n)).toString(16);
const names = (iss: string, kid: string) => CallData.compile([byteArray.byteArrayFromString(iss), byteArray.byteArrayFromString(kid)]) as string[];

let block = 100;
/** The fake chain's hash for a block number; a test swaps it to simulate a reorg. */
let blockHashOf = (n: number) => '0x' + (n * 7 + 3).toString(16);
const keySet = (kid: string, n: string, iss = GOOGLE) => ({ keys: [KEY_SET, hashOf(n)], data: names(iss, kid), block_number: ++block, transaction_hash: `0x${block.toString(16)}` });
const keyRemoved = (kid: string, iss = GOOGLE) => ({ keys: [KEY_REMOVED], data: names(iss, kid), block_number: ++block, transaction_hash: `0x${block.toString(16)}` });

function watcher(events: any[], published: Record<string, ReturnType<typeof jwk>[] | Error>, webhookUrl?: string, stored: () => string[] = () => { throw new Error("'UNKNOWN_KID'"); }) {
  const posts: { url: string; body: any }[] = [];
  const deps: WatcherDeps = {
    provider: { getEvents: async () => ({ events }), getBlockNumber: async () => block, getBlock: async (n: number) => ({ block_hash: blockHashOf(n) }), callContract: async () => stored() },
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
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 2, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: boundary, last_checked_block_hash: blockHashOf(boundary) });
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
      JSON.stringify({ version: 3, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: 5, last_checked_block_hash: '0x1' })]) {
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

  test('a version 1 state file (no hash) is accepted once, then rewritten as version 2 with the hash', async () => {
    const path = stateFile();
    const { deps } = watcher([keySet('kid-1', TEST_JWK.n)], { [GOOGLE]: [jwk('kid-1')] });
    const boundary = block;
    writeFileSync(path, JSON.stringify({ version: 1, chain: 'SN_SEPOLIA', registry_address: '0x01', last_checked_block: boundary - 1 }));
    const run = await stateful(deps, path);
    expect(run.code).toBe(0);
    expect(run.lines.some((l) => l.event === 'watcher_boundary_unverified')).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 2, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: boundary, last_checked_block_hash: blockHashOf(boundary) });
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
    writeWatcherState(path, binding, 7, '0xabc');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 2, chain: 'SN_SEPOLIA', registry_address: '0x1', last_checked_block: 7, last_checked_block_hash: '0xabc' });
    expect(readFileSync(`${path}.tmp`, 'utf8')).toBe('stale');
    expect(readdirSync(dir).sort()).toEqual(['watcher-state.json', 'watcher-state.json.tmp']);
    // The rename fails (the target is a directory): the error surfaces and no temporary file is left.
    const blocked = join(dir, 'blocked');
    mkdirSync(join(blocked, 'inside'), { recursive: true });
    expect(() => writeWatcherState(blocked, binding, 8, '0xabc')).toThrow();
    expect(readdirSync(dir).filter((f) => f.startsWith('blocked.'))).toEqual([]);
    expect(() => writeWatcherState(path, binding, 9, 'not-a-hash')).toThrow('WATCHER_STATE_HASH_INVALID');
  });

  test('overlapping writers never publish an empty or partial checkpoint', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kamui-watcher-'));
    const path = join(dir, 'watcher-state.json');
    const module = join(import.meta.dir, 'key-watcher.ts');
    const writer = (offset: number) => Bun.spawn([process.execPath, '-e',
      `const { writeWatcherState } = await import(${JSON.stringify(module)});
       for (let i = 0; i < 300; i++) writeWatcherState(${JSON.stringify(path)}, { chain: 'SN_SEPOLIA', registryAddress: '0x1' }, ${offset} + i, '0x' + (${offset} + i).toString(16));`],
      { stdout: 'ignore', stderr: 'inherit' });
    const writers = [writer(1_000), writer(2_000)];
    let reads = 0;
    const done = Promise.all(writers.map((w) => w.exited));
    let finished = false;
    void done.then(() => { finished = true; });
    while (!finished) {
      if (existsSync(path)) {
        const state = await readWatcherState(path, binding);
        expect(state).toMatchObject({ version: 2 });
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
