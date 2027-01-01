import { expect, test } from 'bun:test';
import { OWNER_KINDS, type ConnectRequest } from '../sdk/src';
import { sessionApproval, transactionApproval, messageApproval } from './src/approval-controller';
import { accountActions, accountChangesPaid, guardianCandidates, readAccount } from './src/home-controller';

const record = { account: '0x1', chainId: '0x2', classHash: '0x3' };
const request = { v: 1, id: '0x4', redirectUri: 'https://game.example/play' } as const;
const connect: ConnectRequest = {
  ...request,
  session: {
    publicKey: '0x5',
    validUntil: Math.floor(Date.now() / 1000) + 3600,
    maxCalls: 2,
    maxFeePerTx: '0x0',
    calls: [{ to: '0x6', entrypoint: 'move' }],
    limits: [],
  },
};
const lookUpTokens = async () => (address: string) => ({ status: 'unknown' as const, address });
const tokenKind = async () => 'fungible' as const;

test('a session is recorded only after the account shows the submitted key', async () => {
  const events: string[] = [];
  let visible = false;
  const deps: Parameters<typeof sessionApproval>[3] = {
    lookUpTokens,
    tokenKind,
    readSession: async (key) => {
      events.push('read ' + key);
      return { exists: visible };
    },
    recordedOrigin: async () => null,
    submit: async (_, endpoint) => {
      events.push(endpoint);
      return { transaction: '0x7', markAnswered: async () => void events.push('answered') };
    },
    handBack: async () => {
      throw new Error('not asked for');
    },
    recordSession: async (session) => {
      events.push(session.origin);
    },
  };
  const failed = await sessionApproval(connect, record, {}, deps);
  await expect(failed.approve()).rejects.toThrow('account does not show it');
  expect(events).toEqual(['read 0x5', '/wallet/sponsor', 'read 0x5']);

  events.length = 0;
  const approval = await sessionApproval(connect, record, {}, deps);
  visible = true;
  expect(await approval.approve()).toEqual({ ok: true, ...record });
  expect(events).toEqual(['read 0x5', '/wallet/sponsor', 'read 0x5', 'https://game.example', 'answered']);
});

test('with send: app, a session approval is handed back unsent and recorded at once', async () => {
  const events: string[] = [];
  let landed = false;
  const deps: Parameters<typeof sessionApproval>[3] = {
    lookUpTokens,
    tokenKind,
    readSession: async () => ({ exists: landed }),
    recordedOrigin: async () => null,
    submit: async () => {
      throw new Error('Kamui must not send it');
    },
    handBack: async (calls, session) => {
      events.push(`${calls.map((call) => call.entrypoint)} for ${session?.origin}`);
      const markAnswered = async () => void events.push('answered');
      if (landed) return { transaction: null, markAnswered };
      return {
        call: { contractAddress: record.account, entrypoint: 'execute_from_outside_v2', calldata: ['0x8'] },
        markAnswered,
      };
    },
    recordSession: async (session) => void events.push(`recorded ${session.publicKey}`),
  };
  const asked = { ...connect, send: 'app' as const };
  const approval = await sessionApproval(asked, record, {}, deps);
  expect(await approval.approve()).toEqual({ ok: true, ...record, calldata: ['0x8'] });
  expect(events).toEqual(['add_or_update_scoped_session_key for https://game.example', 'recorded 0x5', 'answered']);

  // The same request after the site sent it: the session is there, with nothing left to hand back.
  landed = true;
  expect(await approval.approve()).toEqual({ ok: true, ...record });
});

test('a renewal for a different origin cannot be approved', async () => {
  const unexpected = async (): Promise<never> => {
    throw new Error('unexpected submission');
  };
  const model = await sessionApproval(
    connect,
    record,
    {},
    {
      lookUpTokens,
      tokenKind,
      readSession: async () => ({ exists: true }),
      recordedOrigin: async () => 'https://original.example',
      submit: unexpected,
      handBack: unexpected,
      recordSession: unexpected,
    },
  );
  expect(model.renewal).toBe(true);
  await expect(model.approve()).rejects.toThrow('approved for https://original.example');
});

test('a one-off call uses the app endpoint and returns its transaction hash', async () => {
  const approval = await transactionApproval(
    {
      ...request,
      kind: 'execute',
      calls: [{ to: '0x6', entrypoint: 'move', calldata: [] }],
    },
    record.account,
    lookUpTokens,
    async (calls, endpoint) => {
      expect(endpoint).toBe('/sponsor');
      expect(calls[0]?.entrypoint).toBe('move');
      return { transaction: '0x7', markAnswered: async () => {} };
    },
  );
  expect(await approval.approve()).toEqual({ ok: true, transactionHash: '0x7' });
});

test('a one-off call nobody pays for is refused unsent, unless the app sends it', async () => {
  const unexpected = async () => {
    throw new Error('must not be sent');
  };
  const calls = [{ to: '0x6', entrypoint: 'move', calldata: [] }];
  let asked = 0;
  const unpaid = async () => (asked++, false);
  const model = await transactionApproval(
    { ...request, kind: 'execute', calls },
    record.account,
    lookUpTokens,
    unexpected,
    unexpected,
    unpaid,
  );
  expect(model.unpaid).toBe(true);
  await expect(model.approve()).rejects.toThrow("ask with send: 'app'");
  const own = await transactionApproval(
    { ...request, kind: 'execute', calls, send: 'app' },
    record.account,
    lookUpTokens,
    unexpected,
    unexpected,
    unpaid,
  );
  expect(own.unpaid).toBe(false);
  expect(asked).toBe(1);
});

test('a one-off call that landed without a known hash says so and is marked answered', async () => {
  let answered = false;
  const approval = await transactionApproval(
    { ...request, kind: 'execute', calls: [{ to: '0x6', entrypoint: 'move', calldata: [] }] },
    record.account,
    lookUpTokens,
    async () => ({ transaction: null, markAnswered: async () => void (answered = true) }),
  );
  expect(await approval.approve()).toEqual({ ok: true, transactionHash: null });
  expect(answered).toBe(true);
});

test('a signature is withheld when the account does not accept it', async () => {
  const approval = messageApproval(
    {
      ...request,
      kind: 'signMessage',
      typedData: {
        domain: { name: 'game', chainId: record.chainId, version: '1', revision: '1' },
        primaryType: 'Move',
        types: { Move: [] },
        message: {},
      },
    },
    record,
    { typedData: async () => ['0x1', '0x2'] },
    async (signature) => {
      expect(signature).toEqual(['0x1', '0x2']);
      return false;
    },
  );
  await expect(approval.approve()).rejects.toThrow('does not accept');
});

test('a revocation must be visible before reporting success or pruning the registry', async () => {
  const events: string[] = [];
  let exists = true;
  const actions = accountActions(
    record.account,
    {
      session: async () => ({ exists }),
      ownerSlot: async () => null,
    },
    async (_, endpoint) => {
      events.push(endpoint);
      return '0x7';
    },
    (_, hash) => events.push(hash),
    async (key) => {
      events.push(key);
      throw new Error('offline');
    },
  );
  await expect(actions.revoke('0x5', 'game')).rejects.toThrow('still shows the session');
  expect(events).toEqual(['/wallet/sponsor']);
  exists = false;
  await actions.revoke('0x5', 'game');
  expect(events).toEqual(['/wallet/sponsor', '/wallet/sponsor', '0x7', '0x5']);
});

test('verifier lookup failure leaves account state readable', async () => {
  const reader = {
    ownersDetailed: async () => [],
    ownersAnchor: async () => '0x1',
    verifierClass: async () => {
      throw new Error('offline');
    },
    loginDelay: async () => {
      throw new Error('offline');
    },
  };
  expect(await readAccount(reader, true)).toEqual({
    owners: [],
    anchor: '0x1',
    ethereumSupport: 'lookup-failed',
    loginDelay: null,
  });
  expect((await readAccount(reader, false)).ethereumSupport).toBeUndefined();
});

test('guardian candidates retain active keys, drop stale proposals and reject owners', async () => {
  const guardian = { label: 'wallet', kind: OWNER_KINDS.STARK, pubkey: ['0x7'] };
  const owner = { ...guardian, label: 'device', pubkey: ['0x8'] };
  const saved: string[][] = [];
  const candidates = await guardianCandidates(
    { guardians: [{ ...guardian, id: 0, weight: 1 }], pending: [] },
    [owner],
    [guardian, owner],
    async (entries) => {
      saved.push(entries.map((entry) => entry.label));
    },
  );
  expect(candidates.alreadyListed('wallet')).toBe(true);
  expect(candidates.alreadyListed('device')).toBe(false);
  await expect(candidates.remember(owner, () => {})).rejects.toThrow('is an owner');
  expect(saved).toEqual([['wallet']]);
});

test('account changes count as unpaid only when the API says wallet: false', async () => {
  const answer = (status: number, body: unknown) =>
    (async () => Response.json(body, { status })) as unknown as typeof fetch;
  const asked: string[] = [];
  const recording = (async (url: string) => (
    asked.push(url), Response.json({ wallet: false })
  )) as unknown as typeof fetch;
  expect(await accountChangesPaid('/api', recording)).toBe(false);
  expect(asked).toEqual(['/api/health/api']);
  expect(await accountChangesPaid('/api', answer(200, { ok: true, wallet: true }))).toBe(true);
  // An API from before the field, an error answer, a body that is not JSON or no answer at all.
  expect(await accountChangesPaid('/api', answer(200, { ok: true }))).toBe(true);
  expect(await accountChangesPaid('/api', answer(503, { wallet: false }))).toBe(true);
  expect(await accountChangesPaid('/api', (async () => new Response('<html>')) as unknown as typeof fetch)).toBe(true);
  expect(
    await accountChangesPaid('/api', (async () => {
      throw new TypeError('offline');
    }) as unknown as typeof fetch),
  ).toBe(true);
});
