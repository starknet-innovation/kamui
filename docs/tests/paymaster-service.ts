// The paymaster example against a real SNIP-29 service on Sepolia, or on a local fork of it: the
// example's route, KamuiWallet and a deployed Kamui account. The service pays for about fifteen
// transactions. A script, not a test: it needs an account and a service.
//
//   RPC_URL=...  PAYMASTER_URL=...  PAYMASTER_API_KEY=...  (from docs/)
//   PLAYER_FILE=<json: address, privateKey of an owner of a Kamui account made for tests>
//   bun --tsconfig-override snippets/tsconfig.json tests/paymaster-service.ts
//
// It adds a passkey owner to that account and removes it again. It prints no key.
import {
  KamuiWallet,
  type KamuiWalletOptions,
  addOwnerOfKindCall,
  createSessionCalls,
  newKeyPair,
  newOwnerMessageHash,
  ownerOutsideExecution,
  ownerOutsideExecutionWith,
  parseConnectRequest,
  passkeyOwnerSigner,
  removeOwnerOfKindCall,
  sessionFromWire,
  sponsor,
  storeConnection,
  toFragment,
} from '@starknetfoundation/kamui-sdk';
import { readFileSync } from 'node:fs';
import { PaymasterRpc, RpcProvider, constants, type Call } from 'starknet';
import { RP_ID, SoftwarePasskeys } from '../../sdk/test/passkey-helpers';
import { paymasterRoute } from '../snippets/paymaster/handler';
import { playerLimits } from '../snippets/paymaster/limits';

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}
const provider = new RpcProvider({ nodeUrl: setting('RPC_URL') });
const chainId = await provider.getChainId();
if (chainId !== constants.StarknetChainId.SN_SEPOLIA) throw new Error('Sepolia only');
const { address: account, privateKey: ownerPrivateKey } = JSON.parse(readFileSync(setting('PLAYER_FILE'), 'utf8'));
const classHash = await provider.getClassHashAt(account);

const GAME = '0x2f8ce9fcc5f6e165ab5dcccf865c4c08e7d752d6b930938195683eef9f43dfc';
const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const ping: Call = { contractAddress: GAME, entrypoint: 'ping', calldata: [] };
const calls = [{ to: GAME, entrypoint: 'ping' }];
const count = async () =>
  Number((await provider.callContract({ contractAddress: GAME, entrypoint: 'count', calldata: [] }))[0]);

let failed = 0;
function show(label: string, ok: boolean, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail && `: ${detail}`}`);
}
const codeOf = (work: Promise<unknown>) =>
  work.then(
    () => 'paid',
    (error) => String(error.code ?? error),
  );
async function paid(label: string, work: Promise<string>): Promise<void> {
  try {
    const hash = await work;
    const receipt = await provider.waitForTransaction(hash, { retryInterval: 500 });
    const { actual_fee, execution_resources } = receipt.value as any;
    const fee = (Number(BigInt(actual_fee.amount)) / 1e18).toFixed(4);
    show(label, receipt.isSuccess(), `${hash}, ${fee} STRK, L2 gas ${execution_resources.l2_gas}`);
  } catch (error) {
    show(label, false, String((error as { code?: string }).code ?? error));
  }
}

const route = (key: string, paidCalls: { to: string; entrypoint: string }[], paysApprovals = false) =>
  paymasterRoute({
    chainId,
    provider,
    paymaster: new PaymasterRpc({
      nodeUrl: setting('PAYMASTER_URL'),
      headers: { 'x-paymaster-api-key': key },
      baseFetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) }),
    }),
    accountClasses: [classHash],
    paidCalls,
    paysApprovals,
    isAllowed: playerLimits({
      playerOf: async (request) => (request.headers.get('cookie') === 'player=ana' ? { id: 'ana', account } : null),
      callsPerMinute: 30,
    }),
  });
const game = route(setting('PAYMASTER_API_KEY'), [...calls, { to: STRK, entrypoint: 'transfer' }], true);
// Kamui's own backend pays for these. Here the service does, so the account needs no STRK.
const ownerActions = ['add_or_update_scoped_session_key', 'add_owner_of_kind', 'remove_owner'];
const setup = route(
  setting('PAYMASTER_API_KEY'),
  ownerActions.map((entrypoint) => ({ to: account, entrypoint })),
);
const post = (call: Call, handler = game, cookie = 'player=ana') =>
  sponsor('/api/paymaster', call, async (url, init) =>
    handler(new Request(`https://game.test${url}`, { ...init, headers: { ...init.headers, cookie } })),
  );
const inTenMinutes = () => ({ executeBefore: Math.floor(Date.now() / 1000) + 600 });
const byOwner = (approved: Call[]) =>
  ownerOutsideExecution({ chainId, account, calls: approved, ownerPrivateKey, window: inTenMinutes() });

// --- Session calls -------------------------------------------------------------------------------
const key = newKeyPair();
const validUntil = Math.floor(Date.now() / 1000) + 3600;
const session = { ...key, validUntil, maxCalls: 20, calls };
const grant = createSessionCalls(
  account,
  { sessionPublicKey: key.publicKey, validUntil, maxCalls: 20, maxFeePerTx: 0n, scope: { kind: 'contracts', calls } },
  [],
);
await paid('setup: the owner approves a session', post(byOwner(grant), setup));
const data = new Map<string, string>();
const store = {
  getItem: (name: string) => data.get(name) ?? null,
  setItem: (name: string, value: string) => void data.set(name, value),
  removeItem: (name: string) => void data.delete(name),
};
storeConnection({ account, chainId, classHash, session }, store);
let last: Call = ping;
const wallet = new KamuiWallet({
  keychainUrl: 'https://keychain.example',
  provider,
  store,
  sponsor: (call) => {
    last = call;
    return post(call);
  },
  page: { fragment: () => '', clearFragment: () => {}, redirectUri: () => 'https://game.test/', navigate: () => {} },
  session: { appName: 'Paymaster check', validUntil, maxCalls: 20, calls },
});
if (!(await wallet.resume())) throw new Error('the session is not alive');
const play = async () => (await wallet.execute(ping)).transaction_hash;

const before = await count();
await paid('a session call', play());
show('the same signed call again is not paid twice', (await codeOf(post(last))) === 'SPONSOR_NONCE_IN_FLIGHT');
const land = async () => (await provider.waitForTransaction(await play(), { retryInterval: 500 })).isSuccess();
const burst = await Promise.all(Array.from({ length: 5 }, () => land().catch((error) => error.code)));
show(
  'five session calls started together land',
  burst.every((landed) => landed === true),
  burst.join(' '),
);
show('the game counted all six', (await count()) - before >= 6, String((await count()) - before));

// --- The game pays for the approval itself ---------------------------------------------------------
/** A connection with `send: 'app'`. `approve` is the keychain's part: the owner signs, nobody sends. */
async function connectAndPay(label: string, approve: (approved: Call[]) => Promise<Call> | Call): Promise<void> {
  const kept = new Map<string, string>();
  const asked: string[] = [];
  let fragment = '';
  let approval: Call | undefined;
  let approvalHash = '';
  const options: KamuiWalletOptions = {
    keychainUrl: 'https://keychain.example',
    provider,
    store: {
      getItem: (name) => kept.get(name) ?? null,
      setItem: (name, value) => void kept.set(name, value),
      removeItem: (name) => void kept.delete(name),
    },
    sponsor: async (call) => {
      const hash = await post(call);
      if (!approval) [approval, approvalHash] = [call, hash];
      return hash;
    },
    page: {
      fragment: () => fragment,
      clearFragment: () => void (fragment = ''),
      redirectUri: () => 'https://game.test/',
      navigate: (url) => void asked.push(url),
    },
    session: { appName: 'Paymaster check', validUntil, maxCalls: 20, calls, send: 'app' },
  };
  void new KamuiWallet(options).connect();
  while (asked.length === 0) await Bun.sleep(1);
  const request = parseConnectRequest(new URL(asked[0]!).hash, 'https://game.test/')!;
  const { params, limits } = sessionFromWire(request.session);
  const { calldata } = await approve(createSessionCalls(account, params, limits));
  fragment = toFragment({
    v: 1,
    id: request.id,
    ok: true,
    account,
    chainId,
    classHash,
    calldata: calldata as string[],
  });
  const player = new KamuiWallet(options);
  const connected = await player.resume().catch((error) => String(error.code ?? error));
  const live = connected !== null && typeof connected === 'object';
  show(`${label}: the session is live`, live, live ? '' : String(connected));
  if (!live) return;
  await paid(`${label}: the approval`, Promise.resolve(approvalHash));
  await paid(
    `${label}: a call with that session`,
    player.execute(ping).then((sent) => sent.transaction_hash),
  );
  const again = await codeOf(post(approval!));
  show(`${label}: the same approval again is not paid twice`, again === 'SPONSOR_NONCE_IN_FLIGHT', again);
}
await connectAndPay('approved with the device key', byOwner);

// --- Refusals ------------------------------------------------------------------------------------
show('a visitor who is not signed in is refused', (await codeOf(post(byOwner([ping]), game, ''))) === 'FORBIDDEN');
const wrongKey = await codeOf(post(byOwner([ping]), route('paymaster_wrong', calls)));
show('a wrong paymaster key pays for nothing', wrongKey === 'PAYMASTER_SUBMISSION_UNCERTAIN', wrongKey);

// --- One-off approvals ---------------------------------------------------------------------------
const nothing: Call = { contractAddress: STRK, entrypoint: 'transfer', calldata: [account, '0x0', '0x0'] };
await paid('a one-off call approved by the device key', post(byOwner([ping])));
await paid('two one-off calls together, one with arguments', post(byOwner([ping, nothing])));

const authenticator = new SoftwarePasskeys();
const { id: credentialId, publicKey } = await authenticator.enroll();
const passkey = passkeyOwnerSigner({ credentialId, publicKey, rpId: RP_ID, credentials: authenticator });
const view = (entrypoint: string, calldata: string[] = []) =>
  provider.callContract({ contractAddress: account, entrypoint, calldata });
const [anchor] = await view('get_owners_anchor');
const acceptance = await passkey.sign(newOwnerMessageHash(account, anchor!));
const add = addOwnerOfKindCall(account, passkey.kind, passkey.pubkey, acceptance);
await paid('setup: the owner adds a passkey', post(byOwner([add]), setup));
const owners = await Promise.all(Array.from({ length: 5 }, (_, slot) => view('get_owner_at', [String(slot)])));
const slot = owners.findIndex(([kind, , ...pubkey]) => {
  const same = pubkey.every((felt, i) => BigInt(felt) === BigInt(passkey.pubkey[i] ?? -1));
  return BigInt(kind!) === BigInt(passkey.kind) && same;
});
const byPasskey = (approved: Call[]) =>
  ownerOutsideExecutionWith({ chainId, account, calls: approved, signer: passkey, slot, window: inTenMinutes() });
await paid('a one-off call approved by a passkey', byPasskey([ping]).then(post));
await connectAndPay('approved with a passkey', byPasskey);
const remove = removeOwnerOfKindCall(account, passkey.kind, passkey.pubkey);
await paid('cleanup: the owner removes the passkey', post(byOwner([remove]), setup));

console.log(failed ? `${failed} FAILED` : 'all passed');
process.exit(failed ? 1 : 0);
