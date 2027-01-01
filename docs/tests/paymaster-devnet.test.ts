// The paymaster example end to end on a local devnet: KamuiWallet, the route, and the real account
// contract. The SNIP-29 service is a stand-in that does what the spec asks of one: it reads the
// typed data and the signature, and submits them from an account of its own.
//
//   docker run --rm -p 127.0.0.1:5050:5050 shardlabs/starknet-devnet-rs:latest --seed 0
//   (cd ../contracts && scarb build)
//   bun test --tsconfig-override snippets/tsconfig.json tests/paymaster-devnet.test.ts
//
// Skipped when no devnet answers on DEVNET_URL (default http://127.0.0.1:5050).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  KamuiWallet,
  createSessionCalls,
  newKeyPair,
  ownerOutsideExecution,
  parseConnectRequest,
  sessionFromWire,
  sponsor,
  toFragment,
  type KamuiWalletOptions,
  type KeyValueStore,
} from '@starknetfoundation/kamui-sdk';
import { Account, PaymasterRpc, RpcProvider, json, type Call } from 'starknet';
import { paymasterRoute } from '../snippets/paymaster/handler';
import { playerLimits } from '../snippets/paymaster/limits';

const DEVNET = process.env.DEVNET_URL ?? 'http://127.0.0.1:5050';
const ARTIFACTS = process.env.ARTIFACTS ?? `${import.meta.dir}/../../contracts/target/dev`;
const PAYMASTER_KEY = 'test-only-key';
const TIMEOUT = 120_000;

const provider = new RpcProvider({ nodeUrl: DEVNET });
const devnetUp = await provider.getChainId().then(
  () => true,
  () => false,
);
if (!devnetUp) console.log(`no devnet at ${DEVNET}: skipping the paymaster devnet test`);

type SignedTypedData = {
  message: {
    Caller: string;
    Nonce: string;
    'Execute After': string;
    'Execute Before': string;
    Calls: { To: string; Selector: string; Calldata: string[] }[];
  };
};

/** `paymaster_executeTransaction` in sponsored mode, submitted from `payer`, one at a time. */
function standInPaymaster(payer: Account) {
  let nonce: Promise<bigint> = provider.getNonceForAddress(payer.address).then(BigInt);
  const submit = async (account: string, { message }: SignedTypedData, signature: string[]) => {
    const calls = message.Calls.flatMap((c) => [c.To, c.Selector, String(c.Calldata.length), ...c.Calldata]);
    const window = [message['Execute After'], message['Execute Before']];
    const calldata = [message.Caller, message.Nonce, ...window, String(message.Calls.length), ...calls];
    const call: Call = {
      contractAddress: account,
      entrypoint: 'execute_from_outside_v2',
      calldata: [...calldata, String(signature.length), ...signature],
    };
    const mine = nonce;
    let sent!: (next: bigint) => void;
    nonce = new Promise((resolve) => (sent = resolve));
    const current = await mine;
    try {
      const { transaction_hash } = await payer.execute(call, { nonce: current });
      sent(current + 1n);
      return transaction_hash;
    } catch (error) {
      sent(current);
      throw error;
    }
  };
  return Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const { id, method, params } = (await request.json()) as { id: number; method: string; params: any };
      const fail = (code: number, message: string) => Response.json({ jsonrpc: '2.0', id, error: { code, message } });
      if (request.headers.get('x-paymaster-api-key') !== PAYMASTER_KEY) return fail(163, 'An error occurred');
      if (method !== 'paymaster_executeTransaction' || params.parameters.fee_mode.mode !== 'sponsored') {
        return fail(-32601, 'not supported');
      }
      const { user_address, typed_data, signature } = params.transaction.invoke;
      try {
        const transaction_hash = await submit(user_address, typed_data, signature);
        return Response.json({ jsonrpc: '2.0', id, result: { tracking_id: '0x0', transaction_hash } });
      } catch {
        return fail(156, 'An error occurred (TRANSACTION_EXECUTION_ERROR)');
      }
    },
  });
}

describe.skipIf(!devnetUp)('the paymaster example on devnet', () => {
  let wallet: KamuiWallet;
  let target: string;
  let service: ReturnType<typeof standInPaymaster>;
  let handler: (request: Request) => Promise<Response>;
  let player = 'ana';
  let lastCall: Call;

  const ping = () => wallet.execute({ contractAddress: target, entrypoint: 'ping', calldata: [] });
  const count = async () =>
    Number((await provider.callContract({ contractAddress: target, entrypoint: 'count', calldata: [] }))[0]);
  const succeeded = async (hash: string) =>
    (await provider.waitForTransaction(hash, { retryInterval: 200 })).isSuccess();
  const codeOf = (work: Promise<unknown>) =>
    work.then(
      () => 'paid',
      (error) => error.code,
    );
  const post = (call: Call) =>
    sponsor('/api/paymaster', call, async (url, init) =>
      handler(
        new Request(`https://game.test${url}`, { ...init, headers: { ...init.headers, cookie: `player=${player}` } }),
      ),
    );

  beforeAll(async () => {
    const chainId = await provider.getChainId();
    const predeployed = await fetch(DEVNET, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'devnet_getPredeployedAccounts', params: {} }),
    });
    const { result } = (await predeployed.json()) as { result: { address: string; private_key: string }[] };
    const [first, second] = result.map(
      ({ address, private_key }) => new Account({ provider, address, signer: private_key }),
    );
    const setup = first!;
    const declare = async (name: string) => {
      const read = async (kind: string) => json.parse(await Bun.file(`${ARTIFACTS}/kamui_${name}.${kind}.json`).text());
      const casm = await read('compiled_contract_class');
      const { class_hash, transaction_hash } = await setup.declareIfNot({
        contract: await read('contract_class'),
        casm,
      });
      if (transaction_hash) await provider.waitForTransaction(transaction_hash, { retryInterval: 200 });
      return class_hash;
    };
    const deploy = async (classHash: string, constructorCalldata: string[]) => {
      const salt = newKeyPair().publicKey;
      const deployed = await setup.deployContract({ classHash, constructorCalldata, salt });
      await provider.waitForTransaction(deployed.transaction_hash, { retryInterval: 200 });
      return deployed.contract_address;
    };

    const owner = newKeyPair();
    const validUntil = Math.floor(Date.now() / 1000) + 3600;
    const accountClass = await declare('DevAccount');
    const account = await deploy(accountClass, [owner.publicKey]);
    target = await deploy(await declare('Target'), []);
    const calls = [{ to: target, entrypoint: 'ping' }];
    service = standInPaymaster(second!);
    handler = paymasterRoute({
      chainId,
      provider,
      paymaster: new PaymasterRpc({
        nodeUrl: `http://127.0.0.1:${service.port}`,
        headers: { 'x-paymaster-api-key': PAYMASTER_KEY },
      }),
      accountClasses: [accountClass],
      paidCalls: calls,
      paysApprovals: true,
      isAllowed: playerLimits({
        playerOf: async (request) => (request.headers.get('cookie') === 'player=ana' ? { id: 'ana', account } : null),
        callsPerMinute: 8,
      }),
    });

    let fragment = '';
    const data = new Map<string, string>();
    const store: KeyValueStore = {
      getItem: (key) => data.get(key) ?? null,
      setItem: (key, value) => void data.set(key, value),
      removeItem: (key) => void data.delete(key),
    };
    const asked: string[] = [];
    const options: KamuiWalletOptions = {
      keychainUrl: 'https://keychain.example',
      provider,
      store,
      sponsor: (call) => {
        lastCall = call;
        return post(call);
      },
      page: {
        fragment: () => fragment,
        clearFragment: () => void (fragment = ''),
        redirectUri: () => 'https://game.test/',
        navigate: (url) => void asked.push(url),
      },
      session: { appName: 'Paymaster test', validUntil, maxCalls: 20, calls, send: 'app' },
    };
    // The keychain's part: the owner signs the approval of the session the wallet asks for, and it
    // goes back unsent. Nobody but the paymaster ever sends it.
    void new KamuiWallet(options).connect();
    while (asked.length === 0) await Bun.sleep(1);
    const request = parseConnectRequest(new URL(asked[0]!).hash, 'https://game.test/')!;
    const { params, limits } = sessionFromWire(request.session);
    const approval = ownerOutsideExecution({
      chainId,
      account,
      calls: createSessionCalls(account, params, limits),
      ownerPrivateKey: owner.privateKey,
      window: { executeBefore: Math.floor(Date.now() / 1000) + 600 },
    });
    fragment = toFragment({
      v: 1,
      id: request.id,
      ok: true,
      account,
      chainId,
      classHash: accountClass,
      calldata: approval.calldata as string[],
    });
    wallet = new KamuiWallet(options);
    expect((await wallet.resume())?.session.publicKey).toBe(request.session.publicKey);
  }, TIMEOUT);

  afterAll(() => service?.stop(true));

  test(
    'the account runs a call the paymaster submitted, and the same signed call is not paid for twice',
    async () => {
      const before = await count();
      const { transaction_hash } = await ping();
      expect(await succeeded(transaction_hash)).toBe(true);
      expect(await count()).toBe(before + 1);
      expect(await codeOf(post(lastCall))).toBe('SPONSOR_NONCE_IN_FLIGHT');
    },
    TIMEOUT,
  );

  test(
    'someone who is not signed in is refused, and the session goes on after it',
    async () => {
      const before = await count();
      player = 'mallory';
      expect(await codeOf(ping())).toBe('FORBIDDEN');
      player = 'ana';
      expect(await succeeded((await ping()).transaction_hash)).toBe(true);
      expect(await count()).toBe(before + 1);
    },
    TIMEOUT,
  );

  test(
    'calls started together all land, up to the player limit',
    async () => {
      const before = await count();
      // Two of the eight calls a minute are used by the tests above.
      const codes = await Promise.all(
        Array.from({ length: 8 }, () =>
          ping().then(
            async ({ transaction_hash }) => ((await succeeded(transaction_hash)) ? 'landed' : 'reverted'),
            (error) => error.code,
          ),
        ),
      );
      expect(codes.filter((code) => code === 'landed')).toHaveLength(6);
      expect(codes.filter((code) => code === 'RATE_LIMITED')).toHaveLength(2);
      expect(await count()).toBe(before + 6);
    },
    TIMEOUT,
  );
});
