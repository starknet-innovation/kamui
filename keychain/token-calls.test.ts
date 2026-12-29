import { expect, test } from 'bun:test';
import { STRK_ADDRESS, UNMETERED_SPENDING_ENTRYPOINTS, type ConnectRequest, type PresetRegistry } from '../sdk/src';
import { sessionApproval } from './src/approval-controller';
import { explainProblem } from './src/explain';
import { readTokenKind, uncoveredProblem, uncoveredTokenCalls, type TokenKind } from './src/token-calls';

const TOKEN = '0x6';
const ERC721 = '0x33eb2f84c309543403fd69f0d0f363781ef06ef6faeb0131ff16ea3175bd943';
const ERC1155 = '0x6114a8f75559e1b39fcba08ce02961a1aa082d9256a158dd3e64964e4b1b52';

/** An RPC error as starknet.js types it, whichever copy of the library threw it. */
const rpcError = (type: string) => Object.assign(new Error(type), { isType: (asked: string) => asked === type });

/** A contract that answers `answers`, by `entrypoint` or `entrypoint:argument`, and lacks every other function. */
function contract(answers: Record<string, string[] | Error>): Parameters<typeof readTokenKind>[0] {
  return {
    callContract: async ({ entrypoint, calldata }) => {
      const answer =
        answers[`${entrypoint}:${(calldata as string[])[0] ?? ''}`] ??
        answers[entrypoint] ??
        rpcError('ENTRYPOINT_NOT_FOUND');
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

test('a contract is fungible only when it counts in decimals and is no NFT contract', async () => {
  const kinds: [TokenKind, Record<string, string[] | Error>][] = [
    ['fungible', { decimals: ['0x12'] }],
    ['fungible', { decimals: ['0x0'], supports_interface: ['0x0'] }],
    ['other', {}],
    ['other', { decimals: [] }],
    ['other', { decimals: ['0x100'] }],
    ['other', { [`supports_interface:${ERC721}`]: ['0x1'], supports_interface: ['0x0'] }],
    // Claiming to be an NFT contract outweighs answering `decimals()`.
    ['other', { decimals: ['0x12'], [`supports_interface:${ERC721}`]: ['0x1'], supports_interface: ['0x0'] }],
    ['other', { decimals: ['0x0'], [`supports_interface:${ERC1155}`]: ['0x1'], supports_interface: ['0x0'] }],
    ['other', { decimals: ['0x0'], 'supportsInterface:0x80ac58cd': ['0x1'] }],
    ['other', { decimals: ['0x0'], 'supportsInterface:0xd9b67a26': ['0x1'] }],
    // A failure that is not "no such function" says nothing about the contract.
    ['unreadable', { decimals: new Error('429') }],
    ['unreadable', { decimals: ['0x12'], supports_interface: new Error('timeout') }],
    ['unreadable', { decimals: rpcError('CONTRACT_NOT_FOUND') }],
  ];
  for (const [kind, answers] of kinds)
    expect([answers, await readTokenKind(contract(answers), TOKEN)]).toEqual([answers, kind]);
  // STRK is built in, so a session that spends it does not depend on a read.
  expect(await readTokenKind(contract({ decimals: new Error('down') }), STRK_ADDRESS)).toBe('fungible');
});

test('each contract is read once, and only for the calls a limit could cover', async () => {
  const read: string[] = [];
  const kindOf = async (address: string) => (read.push(address), 'fungible' as const);
  const calls = [
    { to: '0x7', entrypoint: 'move' },
    { to: TOKEN, entrypoint: 'transfer' },
    { to: '0x06', entrypoint: 'transfer' },
  ];
  expect(await uncoveredTokenCalls(calls, kindOf)).toEqual([]);
  expect(read).toEqual([TOKEN]);
});

const session = (entrypoint: string): ConnectRequest['session'] => ({
  publicKey: '0x5',
  validUntil: Math.floor(Date.now() / 1000) + 3600,
  maxCalls: 2,
  maxFeePerTx: '0x0',
  calls: [{ to: TOKEN, entrypoint }],
  limits: [{ token: TOKEN, maxPerCall: '0x64', maxPerWindow: '0x64', windowSeconds: 60 }],
});

async function approval(
  entrypoint: string,
  kind: TokenKind,
  options: { exists?: boolean; request?: Partial<ConnectRequest>; presets?: PresetRegistry } = {},
) {
  const request: ConnectRequest = {
    v: 1,
    id: '0x4',
    redirectUri: 'https://game.example/play',
    session: session(entrypoint),
    ...options.request,
  };
  return sessionApproval(
    request,
    { account: '0x1', chainId: '0x534e5f5345504f4c4941', classHash: '0x3' },
    options.presets ?? {},
    {
      lookUpTokens: async () => (address) => ({ status: 'unknown', address }),
      tokenKind: async () => kind,
      readSession: async () => ({ exists: options.exists ?? false }),
      recordedOrigin: async () => 'https://game.example',
      recordSession: async () => {},
      submit: async () => {
        throw new Error('submitted');
      },
    },
  );
}

test('every unmetered entry point is refused, for a new session and for a renewal, whatever limit is set', async () => {
  for (const entrypoint of UNMETERED_SPENDING_ENTRYPOINTS) {
    for (const exists of [false, true]) {
      const model = await approval(entrypoint, 'fungible', { exists });
      expect(model.renewal).toBe(exists);
      expect(model.problems).toEqual([
        `no spending limit covers ${entrypoint} on ${TOKEN}: ask for it as a one-off approval`,
      ]);
      await expect(model.approve()).rejects.toThrow('no spending limit covers');
    }
  }
});

test('a metered entry point is refused with its limit when the contract is not a fungible token or cannot be read', async () => {
  expect((await approval('transfer', 'fungible')).problems).toEqual([]);
  for (const entrypoint of ['approve', 'transfer', 'increase_allowance', 'increaseAllowance']) {
    expect((await approval(entrypoint, 'other')).problems).toEqual([
      `no spending limit covers ${entrypoint} on ${TOKEN}, which is not a fungible token: ask for it as a one-off approval`,
    ]);
    expect((await approval(entrypoint, 'unreadable')).problems).toEqual([
      `could not check that ${TOKEN} is a fungible token, for ${entrypoint}: try again`,
    ]);
  }
});

test('an entry that lets others spend is refused on a fungible token too, with its limit, and a renewal as well', async () => {
  for (const entrypoint of ['approve', 'increase_allowance', 'increaseAllowance']) {
    for (const exists of [false, true]) {
      const model = await approval(entrypoint, 'fungible', { exists });
      expect(model.problems).toEqual([
        `what ${entrypoint} on ${TOKEN} allows would outlive the session: ask for it as a one-off approval`,
      ]);
      await expect(model.approve()).rejects.toThrow('would outlive the session');
    }
  }
});

test('only a reviewed preset may list one, not its override nor a network it does not cover', async () => {
  const chain = {
    contracts: [{ address: TOKEN, name: 'Items', methods: [{ entrypoint: 'transfer_from', name: 'Trade' }] }],
  };
  const preset = (chains: object) =>
    ({ game: { id: 'game', name: 'Game', origins: ['https://game.example'], chains } }) as unknown as PresetRegistry;
  const presets = preset({ SN_SEPOLIA: chain });

  const reviewed = await approval('move', 'other', { presets, request: { preset: 'game' } });
  expect(reviewed.problems).toEqual([]);
  expect(reviewed.uncovered).toEqual([{ call: { to: TOKEN, entrypoint: 'transfer_from' }, why: 'unmetered' }]);

  const override = await approval('transfer_from', 'other', { presets, request: { preset: 'game', override: true } });
  expect(override.problems).toHaveLength(1);
  const elsewhere = await approval('transfer_from', 'other', {
    presets: preset({ SN_MAIN: chain }),
    request: { preset: 'game' },
  });
  expect(elsewhere.problems).toHaveLength(1);

  // The same for one that lets others spend: allowed after a review, with a warning on the screen.
  const shop = {
    contracts: [{ address: TOKEN, name: 'Coin', methods: [{ entrypoint: 'approve', name: 'Pay' }] }],
    limits: [{ token: TOKEN, maxPerCall: '0x64', maxPerWindow: '0x64', windowSeconds: 60 }],
  };
  const pays = await approval('move', 'fungible', {
    presets: preset({ SN_SEPOLIA: shop }),
    request: { preset: 'game' },
  });
  expect(pays.problems).toEqual([]);
  expect(pays.uncovered).toEqual([{ call: { to: TOKEN, entrypoint: 'approve' }, why: 'outlives' }]);
});

test('each refusal reads as a sentence', () => {
  const call = { to: TOKEN, entrypoint: 'approve' };
  for (const why of ['unmetered', 'not-fungible', 'unreadable', 'outlives'] as const) {
    const problem = uncoveredProblem({ call, why });
    expect(explainProblem(problem)).not.toBe(problem);
  }
});
