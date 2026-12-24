// Many sponsored session calls at once, as a game sends them: the SDK's KamuiWallet, the real
// backend and the real account contract, on a local devnet. Prints what the players would see.
//
//   docker run --rm -d -p 127.0.0.1:5050:5050 shardlabs/starknet-devnet-rs:latest \
//       --seed 0 --accounts 3 --block-generation-on 2 --l2-gas-price-fri 150000000000
//   docker run --rm -d -p 127.0.0.1:55433:5432 -e POSTGRES_PASSWORD=devnet postgres:16
//   scarb build                                                          (in contracts/)
//   DATABASE_URL=postgres://postgres:devnet@127.0.0.1:55433/postgres bun run sponsor-burst.ts [scenario ...]
//
// It starts the API itself, once per scenario, each with an empty budget ledger: it DROPS EVERY
// TABLE in the `public` schema of DATABASE_URL, so give it a throwaway database. Every node request
// is delayed by RPC_LATENCY_MS (default 150) to stand in for a remote node. Uses devnet's
// predeployed accounts. Never point it at a real network.
import { SQL } from 'bun';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Account, RpcProvider, json, type Call } from 'starknet';
import {
  KamuiSponsorError,
  KamuiWallet,
  createSessionCalls,
  newKeyPair,
  ownerOutsideExecution,
  sponsor,
  storeConnection,
  type KeyValueStore,
} from '../../sdk/src';

const DEVNET = process.env.DEVNET_URL ?? 'http://127.0.0.1:5050';
const DATABASE_URL = process.env.DATABASE_URL;
const LATENCY = Number(process.env.RPC_LATENCY_MS ?? 150);
const ARTIFACTS = process.env.ARTIFACTS ?? `${import.meta.dir}/../target/dev`;
const BACKEND = `${import.meta.dir}/../../services/backend`;
const SEPOLIA = '0x534e5f5345504f4c4941';
const API_PORT = 3900;
const RPC_PORT = 3901;
const APP_KEY = 'burst-test-devnet';
const APP_TOKEN = 'devnet-only-token';
const STRK = 10n ** 18n;
const local = (url: string) => ['127.0.0.1', 'localhost'].includes(new URL(url).hostname);
if (!DATABASE_URL || !local(DATABASE_URL) || !local(DEVNET))
  throw new Error('DATABASE_URL and DEVNET_URL must be local and disposable');

type Limit = { tx: number; perAccount: number; maxFee: number; fees: number; perAccountFees: number };
type Scenario = {
  name: string;
  players: number;
  /** Calls each player starts, `everyMs` apart (0: all at the same instant). */
  calls: number;
  everyMs: number;
  maxCalls?: number;
  limit: Limit;
  rateLimits?: string;
};
/** A small test budget: its STRK runs out before its number of calls does. */
const SMALL: Limit = { tx: 50, perAccount: 10, maxFee: 1, fees: 10, perAccountFees: 3 };
const LARGE: Limit = { tx: 100_000, perAccount: 100_000, maxFee: 1, fees: 100_000, perAccountFees: 100_000 };
const OPEN = 'sponsor=100000/100000';
const SCENARIOS: Record<string, Scenario> = {
  'small-budget-one': { name: 'Small budget, one player', players: 1, calls: 10, everyMs: 0, limit: SMALL },
  'small-budget-many': { name: 'Small budget, 10 players', players: 10, calls: 2, everyMs: 0, limit: SMALL },
  'rate-limit': { name: 'Larger budget, default rate limit', players: 10, calls: 4, everyMs: 0, limit: LARGE },
  'burst-10': { name: 'No limits, one player', players: 1, calls: 10, everyMs: 0, limit: LARGE, rateLimits: OPEN },
  'burst-30': { name: 'No limits, 10 players', players: 10, calls: 3, everyMs: 0, limit: LARGE, rateLimits: OPEN },
  'burst-100': { name: 'No limits, 10 players', players: 10, calls: 10, everyMs: 0, limit: LARGE, rateLimits: OPEN },
  'steady-1': {
    name: 'Steady, 1 a second in all',
    players: 5,
    calls: 8,
    everyMs: 5000,
    limit: LARGE,
    rateLimits: OPEN,
  },
  'steady-2': {
    name: 'Steady, 2 a second in all',
    players: 10,
    calls: 8,
    everyMs: 5000,
    limit: LARGE,
    rateLimits: OPEN,
  },
  'steady-4': {
    name: 'Steady, 4 a second in all',
    players: 20,
    calls: 8,
    everyMs: 5000,
    limit: LARGE,
    rateLimits: OPEN,
  },
  'session-end': {
    name: 'A session of 5 calls, 8 started',
    players: 1,
    calls: 8,
    everyMs: 0,
    maxCalls: 5,
    limit: LARGE,
    rateLimits: OPEN,
  },
};

async function rpc<T>(method: string, params: unknown): Promise<T> {
  const res = await fetch(DEVNET, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = (await res.json()) as { result?: T; error?: { message: string } };
  if (body.result === undefined) throw new Error(`${method}: ${body.error?.message}`);
  return body.result;
}

// The node as a remote one: every request takes LATENCY longer.
Bun.serve({
  port: RPC_PORT,
  hostname: '127.0.0.1',
  idleTimeout: 60,
  async fetch(request) {
    const body = await request.text();
    await Bun.sleep(LATENCY);
    const answer = await fetch(DEVNET, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    return new Response(await answer.text(), {
      status: answer.status,
      headers: { 'content-type': 'application/json' },
    });
  },
});

const direct = new RpcProvider({ nodeUrl: DEVNET });
const remote = new RpcProvider({ nodeUrl: `http://127.0.0.1:${RPC_PORT}` });
if (BigInt(await direct.getChainId()) !== BigInt(SEPOLIA)) throw new Error('start devnet with its default chain id');
// The API's relayer is the first account. The second sets the players up, so it never disturbs a run.
const [relayer, helper] = await rpc<{ address: string; private_key: string }[]>('devnet_getPredeployedAccounts', {});
const setup = new Account({ provider: direct, address: helper!.address, signer: helper!.private_key });

async function run(calls: Call[]) {
  const { transaction_hash } = await setup.execute(calls);
  const receipt = await direct.waitForTransaction(transaction_hash, { retryInterval: 200 });
  if (!receipt.isSuccess()) throw new Error(`setup: ${JSON.stringify(receipt.value)}`);
}
async function declare(name: string): Promise<string> {
  const read = async (kind: string) => json.parse(await Bun.file(`${ARTIFACTS}/kamui_${name}.${kind}.json`).text());
  const declared = await setup.declareIfNot({
    contract: await read('contract_class'),
    casm: await read('compiled_contract_class'),
  });
  if (declared.transaction_hash) await direct.waitForTransaction(declared.transaction_hash, { retryInterval: 200 });
  return declared.class_hash;
}
async function deploy(classHash: string, constructorCalldata: string[]): Promise<string> {
  const salt = newKeyPair().publicKey;
  const { contract_address, transaction_hash } = await setup.deployContract({ classHash, constructorCalldata, salt });
  await direct.waitForTransaction(transaction_hash, { retryInterval: 200 });
  return contract_address;
}

const accountClass = await declare('DevAccount');
const target = await deploy(await declare('Target'), []);
const pings = async () =>
  Number(BigInt((await direct.callContract({ contractAddress: target, entrypoint: 'count' }))[0]!));

const work = mkdtempSync(join(tmpdir(), 'kamui-burst-'));
const preset = {
  id: 'burst',
  name: 'Burst test',
  description: 'The devnet burst test: one contract with one sponsored function.',
  origins: ['http://localhost:5175'],
  chains: {
    SN_SEPOLIA: {
      contracts: [
        {
          address: target,
          name: 'Ping counter',
          description: 'Counts pings.',
          methods: [{ entrypoint: 'ping', name: 'Ping', description: 'Adds one.', sponsored: true }],
        },
      ],
    },
  },
};
writeFileSync(join(work, 'burst.json'), JSON.stringify(preset));

const bound = (l: Limit) => ({
  periodSeconds: 3600,
  txPerPeriod: l.tx,
  perAccountPerPeriod: l.perAccount,
  maxFeePerTx: String(BigInt(l.maxFee) * STRK),
  maxFeePerPeriod: String(BigInt(l.fees) * STRK),
  perAccountMaxFeePerPeriod: String(BigInt(l.perAccountFees) * STRK),
});

/** The API as deployed: PostgreSQL, a funding policy with one app, and the app tied to its preset. */
async function startApi(limit: Limit, rateLimits: string) {
  const sql = new SQL(DATABASE_URL!);
  await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await sql.close();
  const off = bound({ tx: 0, perAccount: 0, maxFee: 0, fees: 0, perAccountFees: 0 });
  const app = {
    ...bound(limit),
    credentialHash: createHash('sha256').update(APP_TOKEN).digest('hex'),
    preset: 'burst',
  };
  const policy = {
    global: bound(LARGE),
    operations: { sponsor: bound(limit), deployment: off, recovery: off, wallet: off },
    apps: { [APP_KEY]: app },
    allowExternalPaymaster: false,
  };
  const policyFile = join(work, 'policy'); // not .json: the API reads every .json file here as a preset
  writeFileSync(policyFile, JSON.stringify(policy));
  const env = {
    PATH: process.env.PATH!,
    HOME: process.env.HOME!,
    CHAIN_ID: 'SN_SEPOLIA',
    RPC_URL: `http://127.0.0.1:${RPC_PORT}`,
    PORT: String(API_PORT),
    METRICS_PORT: '0',
    KAMUI_ACCOUNT_CLASS_HASH: accountClass,
    RELAYER_ADDRESS: relayer!.address,
    RELAYER_PRIVATE_KEY: relayer!.private_key,
    AUTHORIZED_GOOGLE_RECOVERY_CLIENT_ID: 'devnet.apps.googleusercontent.com',
    ROTATOR_URL: '',
    DATABASE_URL: DATABASE_URL!,
    FUNDING_POLICY_FILE: policyFile,
    PRESETS_DIR: work,
    RATE_LIMITS: rateLimits,
  };
  const resume = Bun.spawnSync(
    [process.execPath, 'run', 'src/scripts/spending-control.ts', '--api-stopped', 'resume'],
    { cwd: BACKEND, env },
  );
  if (resume.exitCode !== 0) throw new Error(`resume: ${resume.stderr.toString()}`);
  const log = join(work, 'api.log');
  const api = Bun.spawn([process.execPath, 'run', 'src/services/api/index.ts'], {
    cwd: BACKEND,
    env,
    stdout: Bun.file(log),
    stderr: Bun.file(log),
  });
  for (let i = 0; ; i++) {
    if (
      await fetch(`http://127.0.0.1:${API_PORT}/live`).then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    if (i > 100 || api.exitCode !== null) throw new Error(`the API did not start: ${await Bun.file(log).text()}`);
    await Bun.sleep(100);
  }
  return {
    log,
    stop: async () => {
      api.kill();
      await api.exited;
    },
  };
}

/** The game server's route: it adds the app's credential, so the API sees one client for every player. */
const route = (call: Call) =>
  sponsor(`http://127.0.0.1:${API_PORT}/sponsor`, call, (url, init) =>
    fetch(url, {
      ...init,
      headers: { ...init.headers, 'x-kamui-app-key': APP_KEY, 'x-kamui-sponsor-token': APP_TOKEN },
    }),
  );

function memoryStore(): KeyValueStore {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

/** Players with an approved session: the owner signs the grant the keychain would ask for. */
async function seatPlayers(count: number, maxCalls: number): Promise<KamuiWallet[]> {
  const wallets: KamuiWallet[] = [];
  for (let i = 0; i < count; i++) {
    const owner = newKeyPair();
    const session = newKeyPair();
    const validUntil = Math.floor(Date.now() / 1000) + 7200;
    const calls = [{ to: target, entrypoint: 'ping' }];
    const account = await deploy(accountClass, [owner.publicKey]);
    const grant = createSessionCalls(
      account,
      {
        sessionPublicKey: session.publicKey,
        validUntil,
        maxCalls,
        maxFeePerTx: 0n,
        scope: { kind: 'contracts', calls },
      },
      [],
    );
    await run([
      ownerOutsideExecution({
        chainId: SEPOLIA,
        account,
        calls: grant,
        ownerPrivateKey: owner.privateKey,
        window: { executeBefore: validUntil },
      }),
    ]);
    const store = memoryStore();
    storeConnection(
      { account, chainId: SEPOLIA, classHash: accountClass, session: { ...session, validUntil, maxCalls, calls } },
      store,
    );
    const wallet = new KamuiWallet({
      keychainUrl: 'https://keychain.example',
      provider: remote,
      store,
      sponsor: route,
      page: {
        fragment: () => '',
        clearFragment: () => {},
        redirectUri: () => 'https://game.example/',
        navigate: () => {},
      },
      session: { appName: 'Burst test', validUntil, maxCalls, calls },
    });
    if (!(await wallet.resume())) throw new Error('the session is not alive');
    wallets.push(wallet);
  }
  return wallets;
}

type Press = {
  answered: number;
  preConfirmed?: number;
  accepted?: number;
  hash?: string;
  code?: string;
  reverted?: boolean;
};

async function press(wallet: KamuiWallet): Promise<Press> {
  const start = performance.now();
  const since = () => performance.now() - start;
  let hash: string;
  try {
    ({ transaction_hash: hash } = await wallet.execute({ contractAddress: target, entrypoint: 'ping', calldata: [] }));
  } catch (error) {
    const code = error instanceof KamuiSponsorError ? error.code : ((error as { code?: string }).code ?? String(error));
    return {
      answered: since(),
      code: code + (error instanceof KamuiSponsorError && error.detail ? ` ${error.detail}` : ''),
    };
  }
  const result: Press = { answered: since(), hash };
  // Read without the added delay, so the times are the chain's.
  while (since() < 180_000) {
    const status = (await rpc('starknet_getTransactionStatus', { transaction_hash: hash }).catch(() => null)) as {
      finality_status: string;
      execution_status?: string;
    } | null;
    if (status && status.finality_status !== 'RECEIVED' && status.finality_status !== 'CANDIDATE')
      result.preConfirmed ??= since();
    if (status?.finality_status.startsWith('ACCEPTED'))
      return { ...result, accepted: since(), reverted: status.execution_status === 'REVERTED' };
    await Bun.sleep(100);
  }
  return result;
}

const seconds = (values: (number | undefined)[]) => {
  const sorted = values.filter((v) => v !== undefined).sort((a, b) => a - b);
  if (sorted.length === 0) return '';
  const at = (q: number) => (sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]! / 1000).toFixed(1);
  return `${at(0.5)} / ${(sorted.at(-1)! / 1000).toFixed(1)}`;
};

const rows: string[] = [];
const chosen = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(SCENARIOS);
for (const id of chosen) {
  const s = SCENARIOS[id];
  if (!s) throw new Error(`no scenario ${id}: ${Object.keys(SCENARIOS).join(', ')}`);
  const wallets = await seatPlayers(s.players, s.maxCalls ?? 200);
  const api = await startApi(s.limit, s.rateLimits ?? '');
  try {
    const before = await pings();
    const presses: Promise<Press>[] = [];
    for (let call = 0; call < s.calls; call++) {
      if (call > 0 && s.everyMs) await Bun.sleep(s.everyMs);
      // Steady play: the players' calls are spread over the interval, not all at its start.
      const spread = s.everyMs / s.players;
      for (const [i, wallet] of wallets.entries()) presses.push(Bun.sleep(spread * i).then(() => press(wallet)));
    }
    const results = await Promise.all(presses);
    const sent = results.filter((r) => r.hash);
    const landed = (await pings()) - before;
    const refused: Record<string, number> = {};
    for (const { code } of results) if (code) refused[code] = (refused[code] ?? 0) + 1;
    // One more call each, once the burst is over: a refused nonce must not block the session.
    const after =
      s.rateLimits && !s.maxCalls
        ? (await Promise.all(wallets.map(press))).filter((r) => r.accepted && !r.reverted).length
        : null;
    const fee = sent[0] ? ((await direct.getTransactionReceipt(sent[0].hash!)) as any).value.actual_fee.amount : '0x0';
    const summary = {
      scenario: id,
      started: results.length,
      sent: sent.length,
      landed,
      reverted: results.filter((r) => r.reverted).length,
      unconfirmed: sent.filter((r) => !r.accepted).length,
      duplicateHashes: sent.length - new Set(sent.map((r) => r.hash)).size,
      refused,
      after,
      feeStrk: Number(BigInt(fee)) / 1e18,
      answered: seconds(sent.map((r) => r.answered)),
      firstAnswer: sent.length ? Math.round(Math.min(...sent.map((r) => r.answered))) : null,
      refusedAnswered: seconds(results.filter((r) => r.code).map((r) => r.answered)),
      preConfirmed: seconds(sent.map((r) => r.preConfirmed)),
      accepted: seconds(sent.map((r) => r.accepted)),
    };
    console.log(JSON.stringify(summary));
    const why =
      Object.entries(refused)
        .map(([code, n]) => `${n} ${code}`)
        .join(', ') || 'none';
    rows.push(
      `| ${s.name} | ${s.players} x ${s.calls} | ${sent.length} | ${why} | ${summary.answered} | ${summary.preConfirmed} | ${summary.accepted} |`,
    );
    const problems = (await Bun.file(api.log).text()).split('\n').filter((line) => /"level":"(error|warn)"/.test(line));
    if (problems.length)
      console.log(`API log, ${problems.length} warnings or errors, first 3:\n${problems.slice(0, 3).join('\n')}`);
  } finally {
    await api.stop();
  }
}
console.log(
  `\nNode delay ${LATENCY} ms. Times in seconds from the press, median / longest, for the calls that were sent.\n`,
);
console.log(
  '| Case | Players x calls | Sent | Refused | Hash back | Pre-confirmed | Accepted |\n|---|---|---|---|---|---|---|',
);
console.log(rows.join('\n'));
process.exit(0);
