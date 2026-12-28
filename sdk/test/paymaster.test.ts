// The signed call read back for a SNIP-29 paymaster: the typed data must hash to exactly what was
// signed, and nothing else may be handed over.
import { describe, expect, test } from 'bun:test';
import { PaymasterRpc, ec, hash, typedData, type Call } from 'starknet';
import {
  ANY_CALLER,
  KamuiWallet,
  OWNER_ENVELOPE_TAG,
  OWNER_KINDS,
  OutsideExecutionError,
  newKeyPair,
  outsideExecutionHash,
  ownerOutsideExecution,
  ownerOutsideExecutionWith,
  parseOutsideExecution,
  paymasterInvoke,
  sessionOutsideExecution,
  storeConnection,
  type Connection,
} from '../src';
import {
  ACCOUNT,
  CLASS_HASH,
  FUTURE,
  GAME,
  KEYCHAIN,
  SEPOLIA,
  TOKEN,
  TX,
  fakeNode,
  fakePage,
  memoryStore,
} from './wallet-helpers';

const calls: Call[] = [
  { contractAddress: GAME, entrypoint: 'move', calldata: ['0x1'] },
  { contractAddress: TOKEN, entrypoint: 'transfer', calldata: ['0x789', '0x5', '0x0'] },
];
const window = { executeAfter: 5, executeBefore: FUTURE };
const key = newKeyPair();
const base = { chainId: SEPOLIA, account: ACCOUNT, calls, window };
const sessionCallOf = (over: { caller?: string } = {}) =>
  sessionOutsideExecution({
    ...base,
    session: { ...key, validUntil: FUTURE },
    nonce: '0xdeadbeef',
    window: { ...window, ...over },
  });
const ownerCall = ownerOutsideExecution({ ...base, ownerPrivateKey: key.privateKey, nonce: '0x41' });
const felts = (call: Call) => call.calldata as string[];
const replaced = (data: string[], index: number, felt: string) => data.map((old, i) => (i === index ? felt : old));
const withCalldata = (calldata: unknown): Call => ({ ...ownerCall, calldata: calldata as string[] });
const hashOf = (call: Call) => typedData.getMessageHash(paymasterInvoke(call, SEPOLIA).typedData, ACCOUNT);
/** Whether `[r, s]` signs `messageHash` under `key`. */
const signs = (messageHash: string, [r, s]: string[]) =>
  ec.starkCurve.verify(
    new ec.starkCurve.Signature(BigInt(r!), BigInt(s!)),
    messageHash,
    ec.starkCurve.getPublicKey(key.privateKey, false),
  );
const codeOf = (work: () => unknown) => {
  try {
    work();
  } catch (error) {
    expect(error).toBeInstanceOf(OutsideExecutionError);
    return (error as OutsideExecutionError).code;
  }
  return 'accepted';
};

describe('paymasterInvoke', () => {
  test('a session call: the typed data hashes to what the session key signed', () => {
    const call = sessionCallOf();
    const invoke = paymasterInvoke(call, SEPOLIA);
    const signed = hashOf(call);
    expect(signed).toBe(outsideExecutionHash(SEPOLIA, ACCOUNT, calls, '0xdeadbeef', window));
    expect(invoke.signature).toEqual(felts(call).slice(-4));
    expect(signs(signed, invoke.signature.slice(1, 3))).toBe(true);
    expect(invoke).toMatchObject({ account: ACCOUNT, nonce: '0xdeadbeef', ...window });
  });

  test('an owner signature of two felts', () => {
    const { signature } = paymasterInvoke(ownerCall, SEPOLIA);
    expect(signature).toEqual(felts(ownerCall).slice(-2));
    expect(signs(hashOf(ownerCall), signature)).toBe(true);
  });

  test('an owner envelope, as a passkey or a wallet signs a one-off call', async () => {
    let asked = '';
    const payload = Array.from({ length: 40 }, (_, i) => `0x${(i + 1).toString(16)}`);
    const sign = async (messageHash: string) => {
      asked = messageHash;
      return payload;
    };
    const signer = { kind: OWNER_KINDS.WEBAUTHN_P256, pubkey: [], sign };
    const call = await ownerOutsideExecutionWith({ ...base, signer, slot: 1 });
    expect(hashOf(call)).toBe(asked);
    expect(paymasterInvoke(call, SEPOLIA).signature).toEqual([
      OWNER_ENVELOPE_TAG,
      '0x1',
      OWNER_KINDS.WEBAUTHN_P256,
      ...payload,
    ]);
  });

  test('the calls come back unchanged, with the selectors that were signed', () => {
    expect(paymasterInvoke(ownerCall, SEPOLIA).calls).toEqual(
      calls.map((call) => ({
        contractAddress: call.contractAddress,
        selector: hash.getSelectorFromName(call.entrypoint),
        calldata: call.calldata as string[],
      })),
    );
  });

  // AVNU's service reads every felt as hexadecimal: '20' would be 0x20, and a long decimal is refused.
  test('the typed data writes every argument in hexadecimal', () => {
    const { Calls } = paymasterInvoke(ownerCall, SEPOLIA).typedData.message as { Calls: { Calldata: string[] }[] };
    expect(Calls.map((call) => call.Calldata)).toEqual([['0x1'], ['0x789', '0x5', '0x0']]);
  });

  test('another chain gives another hash, so the chain id must be the right one', () => {
    const mainnet = paymasterInvoke(ownerCall, '0x534e5f4d41494e').typedData;
    expect(typedData.getMessageHash(mainnet, ACCOUNT)).not.toBe(hashOf(ownerCall));
  });

  test('refuses another entry point and a malformed account', () => {
    expect(codeOf(() => paymasterInvoke({ ...ownerCall, entrypoint: 'transfer' }, SEPOLIA))).toBe(
      'NOT_OUTSIDE_EXECUTION',
    );
    for (const contractAddress of ['', 'account', '123', `0x${'f'.repeat(64)}`]) {
      expect(codeOf(() => paymasterInvoke({ ...ownerCall, contractAddress }, SEPOLIA))).toBe('BAD_ACCOUNT');
    }
  });

  test('refuses a call that names its caller, unless only parsing', () => {
    const named = sessionCallOf({ caller: '0x123' });
    expect(codeOf(() => paymasterInvoke(named, SEPOLIA))).toBe('PAYMASTER_CALLER_MUST_BE_ANY');
    expect(() => paymasterInvoke(named, SEPOLIA)).toThrow('only 0x123 may submit this call');
    expect(parseOutsideExecution(felts(named), { anyCaller: false }).caller).toBe('0x123');
    expect(parseOutsideExecution(felts(ownerCall)).caller).toBe(ANY_CALLER);
  });

  test('refuses malformed calldata', () => {
    const data = felts(ownerCall);
    const head = data.slice(0, -3); // everything before the signature's length
    const signature = (...felts: string[]) => [...head, `0x${felts.length.toString(16)}`, ...felts];
    const malformed: unknown[] = [
      undefined,
      [],
      data.slice(0, -1),
      [...data, '0x1'],
      [...data.slice(0, 4), '0xffff', ...data.slice(5)],
      replaced(data, 1, '65'),
      [...data.slice(0, 1), 65, ...data.slice(2)],
      replaced(data, 1, `0x${'f'.repeat(64)}`),
      Array(601).fill('0x0'),
      signature(),
      signature('0x1', '0x2', '0x3'),
      signature('0x9', '0x1', '0x2', '0x3', '0x4'),
      signature(OWNER_ENVELOPE_TAG, ...Array(128).fill('0x1')),
    ];
    for (const calldata of malformed) {
      expect(codeOf(() => paymasterInvoke(withCalldata(calldata), SEPOLIA))).toBe('BAD_CALLDATA');
    }
    for (const calldata of [replaced(data, 3, '0x5'), replaced(data, 3, '0x20000000000000')]) {
      expect(codeOf(() => paymasterInvoke(withCalldata(calldata), SEPOLIA))).toBe('BAD_OUTSIDE_WINDOW');
    }
  });

  test("starknet.js's PaymasterRpc sends `transaction` as the SNIP-29 execute request", async () => {
    let request: any;
    const baseFetch = (async (_url: string, init: RequestInit) => {
      request = JSON.parse(init.body as string);
      return Response.json({ jsonrpc: '2.0', id: request.id, result: { tracking_id: '0x1', transaction_hash: TX } });
    }) as unknown as typeof fetch;
    const paymaster = new PaymasterRpc({ nodeUrl: 'https://paymaster.test', baseFetch });
    const call = sessionCallOf();
    const { transaction, typedData: data, signature } = paymasterInvoke(call, SEPOLIA);
    const answer = await paymaster.executeTransaction(transaction, { version: '0x1', feeMode: { mode: 'sponsored' } });
    expect(answer.transaction_hash).toBe(TX);
    // The shape services/backend's avnuPaymaster sends.
    expect(request).toMatchObject({ jsonrpc: '2.0', method: 'paymaster_executeTransaction' });
    expect(request.params).toEqual({
      transaction: { type: 'invoke', invoke: { user_address: ACCOUNT, typed_data: data, signature } },
      parameters: { version: '0x1', fee_mode: { mode: 'sponsored' } },
    });
    expect(typedData.getMessageHash(request.params.transaction.invoke.typed_data, ACCOUNT)).toBe(hashOf(call));
    expect(request.params.transaction.invoke.typed_data.message).toMatchObject({
      'Execute After': '0x5',
      'Execute Before': `0x${FUTURE.toString(16)}`,
    });
  });

  test('reads the call KamuiWallet hands to its `sponsor` function', async () => {
    const store = memoryStore();
    const session = { ...key, validUntil: FUTURE, maxCalls: 3, calls: [{ to: GAME, entrypoint: 'move' }] };
    const connection: Connection = { account: ACCOUNT, chainId: SEPOLIA, classHash: CLASS_HASH, session };
    storeConnection(connection, store);
    let handed: Call | undefined;
    const wallet = new KamuiWallet({
      keychainUrl: KEYCHAIN,
      provider: fakeNode().provider,
      session: { appName: 'Game', validUntil: FUTURE, maxCalls: 3, calls: session.calls },
      store,
      page: fakePage().page,
      sponsor: async (call) => {
        handed = call;
        return TX;
      },
    });
    await wallet.resume();
    await wallet.execute(calls[0]!);
    const invoke = paymasterInvoke(handed!, SEPOLIA);
    expect(invoke.calls).toHaveLength(1);
    expect(signs(hashOf(handed!), invoke.signature.slice(1, 3))).toBe(true);
  });
});
