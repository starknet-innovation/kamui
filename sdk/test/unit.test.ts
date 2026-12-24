// Pure functions: no network.
import { describe, expect, test } from 'bun:test';
import { ec, hash } from 'starknet';
import {
  ANY_CALLER,
  BLOCKED_ENTRYPOINTS,
  DEFAULT_SESSION_CALL_VALID_FOR,
  NO_PEPPER,
  SPENDING_ENTRYPOINTS,
  UNMETERED_SPENDING_ENTRYPOINTS,
  accountAddress,
  accountAddressFromLogin,
  deployedAccounts,
  findDeployedAccount,
  addOwnerCall,
  addSessionCall,
  assertValidSession,
  constructorCalldata,
  createSessionCalls,
  exportPepper,
  identity,
  newKeyPair,
  newOwnerMessageHash,
  outsideExecutionCall,
  outsideExecutionHash,
  ownerOutsideExecution,
  parsePepperFile,
  pepperFileMatchesLogin,
  serializePepperFile,
  sessionOutsideExecution,
  sessionSignature,
  sessionWindow,
  setSpendingPolicyCall,
  signNewOwner,
  unlimitedTokenCalls,
  unmeteredSpendingEntrypoints,
  type SessionParams,
  type SessionScope,
} from '../src';

const ACCOUNT = '0x222c6332e5b184b8b0ff1016ca6d7cb54a169221b65700cff35ff637e055b3e';
const TOKEN = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const GAME = '0x18dfa96d4e22b303f9496d37a8ff24d5927df856ef0dbda5f6efdda877cb35d';
const SEPOLIA = '0x534e5f5345504f4c4941';
const FUTURE = Math.floor(Date.now() / 1000) + 3600;

const baseSession = (scope: SessionParams['scope']): SessionParams => ({
  sessionPublicKey: '0x123',
  validUntil: FUTURE,
  maxCalls: 10,
  maxFeePerTx: 10n ** 18n,
  scope,
});

describe('address', () => {
  test('the sign-in lookup skips a class only for "not deployed", and throws for any other failure', async () => {
    const claims = { iss: 'https://accounts.google.com', aud: 'aud-a', sub: 'sub-a' };
    const notFound = { isType: (code: string) => code === 'CONTRACT_NOT_FOUND' };
    const current = accountAddressFromLogin('0x1', claims, NO_PEPPER);
    const legacy = accountAddressFromLogin('0x2', claims, NO_PEPPER);
    const onlyLegacy = { getClassHashAt: async (address: string) => { if (BigInt(address) === BigInt(legacy)) return '0x2'; throw notFound; } };
    expect(await findDeployedAccount(['0x1', '0x2'], claims, NO_PEPPER, onlyLegacy)).toEqual({ classHash: '0x2', account: legacy, classNow: '0x2' });
    const both = { getClassHashAt: async () => '0x1' };
    expect(await deployedAccounts(['0x1', '0x2'], claims, NO_PEPPER, both)).toEqual([{ classHash: '0x1', account: current, classNow: '0x1' }, { classHash: '0x2', account: legacy, classNow: '0x1' }]);
    const none = { getClassHashAt: async () => { throw notFound; } };
    expect(await findDeployedAccount(['0x1', '0x2'], claims, NO_PEPPER, none)).toBeNull();
    // A read that fails for another reason is not "not deployed": it stops the sign-in instead of
    // sending a returning user to a new, empty account.
    const flaky = { getClassHashAt: async () => { throw Object.assign(new Error('429 Too Many Requests'), { isType: (code: string) => code === 'RATE_LIMITED' }); } };
    await expect(deployedAccounts(['0x1', '0x2'], claims, NO_PEPPER, flaky)).rejects.toThrow('429');
    const plain = { getClassHashAt: async () => { throw new TypeError('fetch failed'); } };
    await expect(findDeployedAccount(['0x1'], claims, NO_PEPPER, plain)).rejects.toThrow('fetch failed');
  });


  test('identity matches the Cairo reference value', () => {
    // Printed by the `identity_reference` test in contracts/src/jwt/types.cairo.
    const claims = { iss: 'https://accounts.google.com', aud: '123-abc.apps.googleusercontent.com', sub: '123456789012345678901' };
    expect(BigInt(identity(claims, NO_PEPPER))).toBe(
      3390181075934669139936153450168116728521076354543506169098880721240937364581n,
    );
    expect(identity(claims, '0x1')).not.toBe(identity(claims, NO_PEPPER));
  });

  test('the pepper, the aud and the class hash each move the address', () => {
    const claims = { iss: 'https://accounts.google.com', aud: 'aud-a', sub: '42' };
    const base = accountAddressFromLogin('0x1', claims, NO_PEPPER);
    expect(accountAddressFromLogin('0x1', claims, '0x5')).not.toBe(base);
    expect(accountAddressFromLogin('0x1', { ...claims, aud: 'aud-b' }, NO_PEPPER)).not.toBe(base);
    expect(accountAddressFromLogin('0x2', claims, NO_PEPPER)).not.toBe(base);
    expect(accountAddress('0x1', 'aud-a', identity(claims, NO_PEPPER))).toBe(base);
  });

  test('constructor calldata is the aud byte array then the identity', () => {
    // "aud" fits one pending word: [0 full words, 'aud', 3 bytes].
    expect(constructorCalldata('aud', '0xabc').map(BigInt)).toEqual([0n, 0x617564n, 3n, 0xabcn]);
  });
});

describe('owners', () => {
  test('a new-owner signature verifies and is bound to the anchor', () => {
    const key = newKeyPair();
    const [r, s] = signNewOwner(ACCOUNT, '0x77', key.privateKey);
    const message = newOwnerMessageHash(ACCOUNT, '0x77');
    const signature = new ec.starkCurve.Signature(BigInt(r), BigInt(s));
    expect(ec.starkCurve.verify(signature, message, ec.starkCurve.getPublicKey(key.privateKey))).toBe(true);
    expect(newOwnerMessageHash(ACCOUNT, '0x78')).not.toBe(message);
    expect(newOwnerMessageHash(GAME, '0x77')).not.toBe(message);
  });

  test('add_owner calldata carries the key and a 2-element signature', () => {
    const call = addOwnerCall(ACCOUNT, '0x9', ['0x1', '0x2']);
    expect(call.entrypoint).toBe('add_owner');
    expect(call.calldata).toEqual(['0x9', '0x2', '0x1', '0x2']);
  });
});

describe('sessions', () => {
  test('a contract scope uses the scoped entry point', () => {
    const call = addSessionCall(ACCOUNT, baseSession({ kind: 'contracts', calls: [{ to: GAME, entrypoint: 'move' }] }));
    expect(call.entrypoint).toBe('add_or_update_scoped_session_key');
    const data = call.calldata as string[];
    expect(data.slice(-3)).toEqual(['0x1', GAME, hash.getSelectorFromName('move')]);
  });

  test('an entry point scope uses the SNIP-41 entry point', () => {
    const call = addSessionCall(ACCOUNT, baseSession({ kind: 'entrypoints', entrypoints: ['move'] }));
    expect(call.entrypoint).toBe('add_or_update_session_key');
    expect((call.calldata as string[]).slice(-2)).toEqual(['0x1', hash.getSelectorFromName('move')]);
  });

  test('refuses sessions the contract would never honour', () => {
    const refuse = (params: SessionParams, reason: RegExp) => expect(() => assertValidSession(ACCOUNT, params)).toThrow(reason);
    refuse({ ...baseSession({ kind: 'any' }), validUntil: 1 }, /past/);
    refuse({ ...baseSession({ kind: 'any' }), maxCalls: 0 }, /maxCalls/);
    refuse(baseSession({ kind: 'entrypoints', entrypoints: [] }), /empty/);
    refuse(baseSession({ kind: 'contracts', calls: [{ to: ACCOUNT, entrypoint: 'ping' }] }), /account itself/);
    for (const entrypoint of BLOCKED_ENTRYPOINTS) {
      refuse(baseSession({ kind: 'contracts', calls: [{ to: GAME, entrypoint }] }), /never be called/);
    }
  });

  test('finds token calls that no spending limit covers', () => {
    const limit = { token: TOKEN, maxPerCall: 1n, maxPerWindow: 1n, windowSeconds: 60 };
    const scoped: SessionScope = { kind: 'contracts', calls: [{ to: TOKEN, entrypoint: 'transfer' }, { to: GAME, entrypoint: 'move' }] };
    expect(unlimitedTokenCalls(scoped, [limit])).toEqual([]);
    expect(unlimitedTokenCalls(scoped, [])).toEqual([{ to: TOKEN, entrypoint: 'transfer' }]);
    // A limit on another token does not help.
    expect(unlimitedTokenCalls(scoped, [{ ...limit, token: GAME }])).toHaveLength(1);
    expect(unlimitedTokenCalls({ kind: 'entrypoints', entrypoints: ['approve', 'move'] })).toEqual([{ to: '*', entrypoint: 'approve' }]);
    expect(unlimitedTokenCalls({ kind: 'any' })).toHaveLength(1);
  });

  test('finds token calls the on-chain limit does not meter, whatever limits are set', () => {
    const scope: SessionScope = {
      kind: 'contracts',
      calls: [
        { to: TOKEN, entrypoint: 'transfer' },
        { to: TOKEN, entrypoint: 'transfer_from' },
        { to: TOKEN, entrypoint: 'permit' },
        { to: GAME, entrypoint: 'move' },
        { to: GAME, entrypoint: 'setApprovalForAll' },
      ],
    };
    expect(unmeteredSpendingEntrypoints(scope)).toEqual([
      { to: TOKEN, entrypoint: 'transfer_from' },
      { to: TOKEN, entrypoint: 'permit' },
      { to: GAME, entrypoint: 'setApprovalForAll' },
    ]);
    // A limit on the token changes nothing: the account does not count these calls against it.
    const limit = { token: TOKEN, maxPerCall: 10n, maxPerWindow: 100n, windowSeconds: 3600 };
    expect(createSessionCalls(ACCOUNT, baseSession(scope), [limit]).map((c) => c.entrypoint)).toEqual(['add_or_update_scoped_session_key', 'set_spending_policy']);
    expect(unmeteredSpendingEntrypoints({ kind: 'contracts', calls: [{ to: TOKEN, entrypoint: 'transfer' }, { to: GAME, entrypoint: 'move' }] })).toEqual([]);
    expect(unmeteredSpendingEntrypoints({ kind: 'entrypoints', entrypoints: ['transferFrom', 'move', 'safe_transfer_from'] })).toEqual([
      { to: '*', entrypoint: 'transferFrom' },
      { to: '*', entrypoint: 'safe_transfer_from' },
    ]);
    expect(unmeteredSpendingEntrypoints({ kind: 'any' })).toEqual([{ to: '*', entrypoint: '*' }]);
    for (const entrypoint of ['safe_batch_transfer_from', 'safeBatchTransferFrom', 'transfer_and_call', 'approveAndCall']) {
      expect(unmeteredSpendingEntrypoints({ kind: 'contracts', calls: [{ to: TOKEN, entrypoint }] })).toHaveLength(1);
    }
    // The two lists never overlap: an entry point is metered or it is not.
    for (const entrypoint of UNMETERED_SPENDING_ENTRYPOINTS) expect(SPENDING_ENTRYPOINTS as readonly string[]).not.toContain(entrypoint);
  });

  test('createSessionCalls refuses unlimited token access unless told otherwise', () => {
    const params = baseSession({ kind: 'contracts', calls: [{ to: TOKEN, entrypoint: 'transfer' }] });
    expect(() => createSessionCalls(ACCOUNT, params)).toThrow(/no spending limit/);
    expect(createSessionCalls(ACCOUNT, params, [], { allowUnlimitedSpending: true })).toHaveLength(1);
    const calls = createSessionCalls(ACCOUNT, params, [{ token: TOKEN, maxPerCall: 100n, maxPerWindow: 150n, windowSeconds: 3600 }]);
    expect(calls.map((c) => c.entrypoint)).toEqual(['add_or_update_scoped_session_key', 'set_spending_policy']);
  });

  test('spending policy calldata encodes both u256 limits', () => {
    const call = setSpendingPolicyCall(ACCOUNT, '0x123', { token: TOKEN, maxPerCall: 100n, maxPerWindow: (1n << 128n) + 5n, windowSeconds: 3600 });
    expect(call.calldata).toEqual(['0x123', TOKEN, '0x64', '0x0', '0x5', '0x1', '0xe10']);
    expect(() => setSpendingPolicyCall(ACCOUNT, '0x123', { token: TOKEN, maxPerCall: 1n, maxPerWindow: 0n, windowSeconds: 1 })).toThrow();
  });

  test('a session signature is [pubkey, r, s, valid_until]', () => {
    const key = newKeyPair();
    const signature = sessionSignature('0xabc', { ...key, validUntil: 1234 });
    expect(signature).toHaveLength(4);
    expect(signature[0]).toBe(key.publicKey);
    expect(BigInt(signature[3]!)).toBe(1234n);
    const sig = new ec.starkCurve.Signature(BigInt(signature[1]!), BigInt(signature[2]!));
    expect(ec.starkCurve.verify(sig, '0xabc', ec.starkCurve.getPublicKey(key.privateKey))).toBe(true);
  });
});

describe('outside execution', () => {
  const calls = [{ contractAddress: GAME, entrypoint: 'move', calldata: ['0x1', '0x2'] }];
  const window = { executeBefore: FUTURE };

  test('the hash binds the account, chain, nonce, window and calls', () => {
    const base = outsideExecutionHash(SEPOLIA, ACCOUNT, calls, '0x1', window);
    expect(outsideExecutionHash(SEPOLIA, GAME, calls, '0x1', window)).not.toBe(base);
    expect(outsideExecutionHash('0x534e5f4d41494e', ACCOUNT, calls, '0x1', window)).not.toBe(base);
    expect(outsideExecutionHash(SEPOLIA, ACCOUNT, calls, '0x2', window)).not.toBe(base);
    expect(outsideExecutionHash(SEPOLIA, ACCOUNT, calls, '0x1', { executeBefore: FUTURE + 1 })).not.toBe(base);
    expect(outsideExecutionHash(SEPOLIA, ACCOUNT, [{ ...calls[0]!, calldata: ['0x1', '0x3'] }], '0x1', window)).not.toBe(base);
  });

  test('calldata layout matches execute_from_outside_v2', () => {
    const call = outsideExecutionCall(ACCOUNT, calls, '0x7', window, ['0xa', '0xb']);
    expect(call.entrypoint).toBe('execute_from_outside_v2');
    expect(call.calldata).toEqual([
      ANY_CALLER, '0x7', '0x0', '0x' + FUTURE.toString(16),
      '0x1', GAME, hash.getSelectorFromName('move'), '0x2', '0x1', '0x2',
      '0x2', '0xa', '0xb',
    ]);
  });

  test('owner and session variants sign the same hash with their own signature shape', () => {
    const owner = newKeyPair();
    const ownerCall = ownerOutsideExecution({ chainId: SEPOLIA, account: ACCOUNT, calls, ownerPrivateKey: owner.privateKey, window, nonce: '0x7' });
    expect((ownerCall.calldata as string[]).at(-3)).toBe('0x2');

    const session = { ...newKeyPair(), validUntil: FUTURE };
    const sessionCall = sessionOutsideExecution({ chainId: SEPOLIA, account: ACCOUNT, calls, session, nonce: '0x7' });
    const data = sessionCall.calldata as string[];
    expect(data.at(-5)).toBe('0x4');
    expect(data.at(-4)).toBe(session.publicKey);
    // Without an explicit window, a session call is valid for ten minutes from now, for any caller.
    const now = Math.floor(Date.now() / 1000);
    expect(Number(BigInt(data[3]!))).toBeGreaterThanOrEqual(now - 1 + DEFAULT_SESSION_CALL_VALID_FOR);
    expect(Number(BigInt(data[3]!))).toBeLessThanOrEqual(now + 1 + DEFAULT_SESSION_CALL_VALID_FOR);
    expect(BigInt(data[2]!)).toBe(0n);
    expect(BigInt(data[0]!)).toBe(BigInt(ANY_CALLER));
    // The old behaviour, a call that lives as long as the session, is one explicit option away.
    const long = sessionOutsideExecution({ chainId: SEPOLIA, account: ACCOUNT, calls, session, nonce: '0x7', window: { executeBefore: session.validUntil } });
    expect(BigInt((long.calldata as string[])[3]!)).toBe(BigInt(FUTURE));
  });
});

describe('session call window', () => {
  const NOW = 1_800_000_000;
  const session = { validUntil: NOW + 7 * 86_400 };

  test('defaults to ten minutes from now, any caller, no lower bound', () => {
    expect(DEFAULT_SESSION_CALL_VALID_FOR).toBe(600);
    expect(sessionWindow(session, {}, NOW)).toEqual({ caller: ANY_CALLER, executeAfter: 0, executeBefore: NOW + 600 });
    expect(sessionWindow(session, undefined, NOW).executeBefore).toBe(NOW + 600);
  });

  test('is clamped to the session\'s validUntil', () => {
    expect(sessionWindow({ validUntil: NOW + 60 }, {}, NOW).executeBefore).toBe(NOW + 60);
    expect(sessionWindow({ validUntil: NOW + 60 }, { validFor: 3600 }, NOW).executeBefore).toBe(NOW + 60);
    expect(sessionWindow(session, { validFor: 30 }, NOW).executeBefore).toBe(NOW + 30);
    expect(sessionWindow(session, { validFor: 0.5 }, NOW).executeBefore).toBe(NOW);
  });

  test('an explicit executeBefore, executeAfter and caller are taken as given', () => {
    expect(sessionWindow(session, { executeBefore: session.validUntil }, NOW).executeBefore).toBe(session.validUntil);
    expect(sessionWindow(session, { executeBefore: NOW + 5, validFor: 3600 }, NOW).executeBefore).toBe(NOW + 5);
    expect(sessionWindow(session, { executeAfter: NOW + 10, caller: '0xabc' }, NOW)).toEqual({ caller: '0xabc', executeAfter: NOW + 10, executeBefore: NOW + 600 });
  });

  test('refuses a window that can never pass', () => {
    expect(() => sessionWindow(session, { executeAfter: NOW + 600 }, NOW)).toThrow(/executeBefore must come after executeAfter/);
    expect(() => sessionWindow(session, { executeBefore: NOW + 5, executeAfter: NOW + 5 }, NOW)).toThrow(/executeBefore must come after executeAfter/);
    expect(() => sessionWindow(session, { validFor: 0 }, NOW)).toThrow(/validFor/);
    expect(() => sessionWindow(session, { validFor: -5 }, NOW)).toThrow(/validFor/);
    expect(() => sessionWindow(session, { validFor: Number.NaN }, NOW)).toThrow(/validFor/);
    expect(() => sessionWindow(session, { executeBefore: 1.5 }, NOW)).toThrow(/unix seconds/);
    expect(() => sessionWindow(session, { executeAfter: -1 }, NOW)).toThrow(/unix seconds/);
  });
});

describe('pepper export', () => {
  const claims = { iss: 'https://accounts.google.com', aud: 'aud-a', sub: '42' };
  const SEPOLIA_ID = '0x534e5f5345504f4c4941';
  const file = exportPepper({ chainId: SEPOLIA_ID, classHash: '0x1', claims, pepper: '0x1234', keyVersion: 1 });

  test('round-trips and never contains the sub', () => {
    const text = serializePepperFile(file);
    expect(parsePepperFile(text)).toEqual(file);
    expect(text).not.toContain('"sub"');
    expect(Object.keys(file)).not.toContain('sub');
    expect(file.account).toBe(accountAddressFromLogin('0x1', claims, '0x1234'));
  });

  test('matches only the user, aud, class and chain it was made for', () => {
    expect(pepperFileMatchesLogin(file, claims, SEPOLIA_ID)).toBe(true);
    expect(pepperFileMatchesLogin(file, { ...claims, sub: '43' }, SEPOLIA_ID)).toBe(false);
    expect(pepperFileMatchesLogin(file, { ...claims, aud: 'aud-b' }, SEPOLIA_ID)).toBe(false);
    expect(pepperFileMatchesLogin(file, claims, '0x534e5f4d41494e')).toBe(false);
    expect(pepperFileMatchesLogin({ ...file, classHash: '0x2' }, claims, SEPOLIA_ID)).toBe(false);
    expect(pepperFileMatchesLogin({ ...file, pepper: '0x1235' }, claims, SEPOLIA_ID)).toBe(false);
  });

  test('refuses pepper 0, oversized peppers and malformed files', () => {
    const make = (pepper: bigint) => exportPepper({ chainId: SEPOLIA_ID, classHash: '0x1', claims, pepper, keyVersion: 1 });
    expect(() => make(0n)).toThrow(/out of range/);
    expect(() => make(1n << 250n)).toThrow(/out of range/);
    expect(make((1n << 250n) - 1n).pepper).toBe('0x' + ((1n << 250n) - 1n).toString(16));
    expect(() => parsePepperFile('not json')).toThrow(/JSON/);
    expect(() => parsePepperFile('{"kind":"other"}')).toThrow(/not a Kamui/);
    expect(() => parsePepperFile(JSON.stringify({ ...file, version: 2 }))).toThrow(/version/);
    expect(() => parsePepperFile(JSON.stringify({ ...file, pepper: '0x0' }))).toThrow(/range/);
    expect(() => parsePepperFile(JSON.stringify({ ...file, account: 'nope' }))).toThrow(/account/);
    expect(() => parsePepperFile(JSON.stringify({ ...file, keyVersion: 0 }))).toThrow(/keyVersion/);
  });
});

describe('contract consistency', () => {
  test('the blocked entry points are the ones the contract blocks', async () => {
    const source = await Bun.file(`${import.meta.dir}/../../contracts/src/session/interface.cairo`).text();
    const body = source.slice(source.indexOf('pub fn is_blocked_selector'));
    const inContract = [...body.matchAll(/selector!\("([^"]+)"\)/g)].map((m) => m[1]!).sort();
    expect([...BLOCKED_ENTRYPOINTS].sort() as string[]).toEqual(inContract);
  });

  test('the spending limit meters the entry points the contract meters, and none of the unmetered ones', async () => {
    const source = await Bun.file(`${import.meta.dir}/../../contracts/src/session/spending.cairo`).text();
    const start = source.indexOf('pub fn is_spending_selector');
    const body = source.slice(start, source.indexOf('}', start));
    const inContract = [...body.matchAll(/selector!\("([^"]+)"\)/g)].map((m) => m[1]!).sort();
    expect([...SPENDING_ENTRYPOINTS].sort() as string[]).toEqual(inContract);
    for (const entrypoint of UNMETERED_SPENDING_ENTRYPOINTS) expect(inContract).not.toContain(entrypoint);
  });
});
