// M2 evidence: a Kamui backend on mainnet hands signed outside executions to an external
// SNIP-29 paymaster instead of its own relayer. Uses the M1 test account and keys from
// mainnet-proof.state.json and posts to a running backend; nothing here signs with a relayer.
//
//   export STARKNET_RPC_URL=...   a mainnet JSON-RPC endpoint (reads and the receipt)
//   export BACKEND_URL=http://localhost:3999
//   export KAMUI_APP_KEY=...      an app key from the backend's FUNDING_POLICY_FILE (ping phases)
//   bun run paymaster-proof.ts <phase>
//
// Phases:
//   owner-ping     the Stark owner signs a call to the target; sent through POST /sponsor
//   session-ping   the M1 session signs the same call; POST /sponsor
//   wallet-grant   the Stark owner approves a one-call session scoped to the target, the way the
//                  keychain does on a session approval; POST /wallet/sponsor (needs the backend
//                  in PostgreSQL mode with a wallet budget, see FUNDING.md)
//   wallet-revoke  the Starknet wallet owner (slot 2) revokes that session, signing the owner
//                  envelope ['KAMUI_SIGNER_V1', 2, 'STARK_SNIP12', r, s]; POST /wallet/sponsor
//   wallet-revoke-passkey
//                  the same revocation signed by the passkey owner (slot 1), envelope
//                  ['KAMUI_SIGNER_V1', 1, 'WEBAUTHN_P256', ...]. Its __validate__ costs 50 to 90M
//                  L2 gas; see PAYMASTER.md for what the external paymaster did with that
import { p256 } from '@noble/curves/nist.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { OutsideExecutionVersion, RpcProvider, ec, hash, json, num, outsideExecution, typedData, type Call } from 'starknet';
import { shortStringFelt, shortStringText } from '../../sdk/src/utils';

const phase = process.argv[2];
const RPC = process.env.STARKNET_RPC_URL;
const BACKEND = process.env.BACKEND_URL;
const APP_KEY = process.env.KAMUI_APP_KEY;
const PHASES = ['owner-ping', 'session-ping', 'wallet-grant', 'wallet-revoke', 'wallet-revoke-passkey'];
const walletRoute = phase?.startsWith('wallet-') ?? false;
if (!phase || !PHASES.includes(phase) || !RPC || !BACKEND || (!walletRoute && !APP_KEY)) {
  console.error(`usage: STARKNET_RPC_URL=... BACKEND_URL=... [KAMUI_APP_KEY=...] bun run paymaster-proof.ts <${PHASES.join('|')}>`);
  process.exit(2);
}

const STATE = `${import.meta.dir}/mainnet-proof.state.json`;
const ANY_CALLER = '0x414e595f43414c4c4552';
const TAG = shortStringFelt('KAMUI_SIGNER_V1');
const KIND_WEBAUTHN = shortStringFelt('WEBAUTHN_P256');
const KIND_WALLET = shortStringFelt('STARK_SNIP12');
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const provider = new RpcProvider({ nodeUrl: RPC });
const chainId = await provider.getChainId();
if (shortStringText(chainId) !== 'SN_MAIN') throw new Error('this script is for mainnet');
const state = json.parse(await Bun.file(STATE).text());
const felt = (x: bigint | number | string) => num.toHex(BigInt(x));
const poseidon = (xs: (bigint | string | number)[]) => felt(ec.starkCurve.poseidonHashMany(xs.map((x) => BigInt(x))));
const derive = (label: string) => poseidon([state.seed, shortStringFelt(label)]);
const starkKey = (label: string) => num.toHex(BigInt(derive(label)) % ec.starkCurve.Point.Fn.ORDER);
const OWNER_KEY = starkKey('owner');
const SESSION_KEY = starkKey('session');
// The session the wallet phases grant and revoke; it never signs anything itself.
const WALLET_SESSION_KEY = starkKey('wallet-sponsor-session');
const WALLET_SESSION_PUB = ec.starkCurve.getStarkKey(WALLET_SESSION_KEY);
// The Starknet wallet that owns slot 2: a Stark key signing the Approval typed data, as in mainnet-proof.ts.
const WALLET_KEY = starkKey('wallet');
const WALLET_ADDRESS = '0x' + BigInt(derive('wallet-address')).toString(16).slice(0, 60);
const account: string = state.account;
const ping: Call = { contractAddress: state.target, entrypoint: 'ping', calldata: [] };
const view = async (entrypoint: string, calldata: string[] = []) => provider.callContract({ contractAddress: account, entrypoint, calldata });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The software passkey that owns slot 1, as in mainnet-proof.ts (same seed, label, rpId and origin).
const p256Key = (label: string) => {
  const h = BigInt(derive(label)) % (P256_N - 1n) + 1n;
  const out = new Uint8Array(32);
  let x = h;
  for (let i = 31; i >= 0; i--) { out[i] = Number(x & 0xffn); x >>= 8n; }
  return out;
};
const ownerPasskeyPriv = p256Key('passkey-owner');
const u256 = (bytes: Uint8Array) => { let x = 0n; for (const b of bytes) x = (x << 8n) | BigInt(b); return { low: felt(x & ((1n << 128n) - 1n)), high: felt(x >> 128n) }; };
function be32(x: bigint): Uint8Array { const out = new Uint8Array(32); for (let i = 31; i >= 0; i--) { out[i] = Number(x & 0xffn); x >>= 8n; } return out; }
function byteArrayFelts(bytes: Uint8Array): string[] {
  const words: string[] = [];
  const full = Math.floor(bytes.length / 31);
  for (let i = 0; i < full; i++) { let v = 0n; for (const b of bytes.slice(i * 31, i * 31 + 31)) v = (v << 8n) | BigInt(b); words.push(felt(v)); }
  let pending = 0n;
  for (const b of bytes.slice(full * 31)) pending = (pending << 8n) | BigInt(b);
  return [felt(full), ...words, felt(pending), felt(bytes.length - full * 31)];
}
function webauthnPayload(msgHash: string, priv: Uint8Array): string[] {
  const challenge = Buffer.from(be32(BigInt(msgHash))).toString('base64url');
  const clientData = new TextEncoder().encode(JSON.stringify({ type: 'webauthn.get', challenge, origin: 'https://keychain.kamui.example', crossOrigin: false }));
  const authData = new Uint8Array(37);
  authData.set(sha256(new TextEncoder().encode('keychain.kamui.example')), 0);
  authData[32] = 0x05;
  const base = new Uint8Array(69); base.set(authData, 0); base.set(sha256(clientData), 37);
  const sig = p256.sign(sha256(base), priv, { prehash: false, lowS: true });
  const r = u256(sig.slice(0, 32));
  let sBig = 0n; for (const b of sig.slice(32, 64)) sBig = (sBig << 8n) | BigInt(b);
  if (sBig > P256_N / 2n) sBig = P256_N - sBig;
  const s = u256(be32(sBig));
  return [...byteArrayFelts(authData), ...byteArrayFelts(clientData), r.low, r.high, s.low, s.high];
}
const domainType = [{ name: 'name', type: 'shortstring' }, { name: 'version', type: 'shortstring' }, { name: 'chainId', type: 'shortstring' }, { name: 'revision', type: 'shortstring' }];
function approvalHash(msgHash: string): string {
  const domain = { name: 'Kamui', version: '1', chainId: 'SN_MAIN', revision: '1' };
  return typedData.getMessageHash({ types: { StarknetDomain: domainType, Approval: [{ name: 'Wallet', type: 'ContractAddress' }, { name: 'Hash', type: 'felt' }] }, primaryType: 'Approval', domain, message: { Wallet: account, Hash: msgHash } }, WALLET_ADDRESS);
}
const randomNonce = () => felt(BigInt('0x' + Buffer.from(crypto.getRandomValues(new Uint8Array(31))).toString('hex')));
const starkSign = (key: string, msgHash: string) => { const { r, s } = ec.starkCurve.sign(msgHash, key); return [felt(r), felt(s)]; };

const now = Math.floor(Date.now() / 1000);
let after = now - 120;
let before = now + 900;
let nonce: string;
let signature: string[];
let calls: Call[] = [ping];
if (phase === 'wallet-grant') {
  // add_or_update_scoped_session_key(key, valid_until, max_calls, max_fee_per_tx, allowed_calls):
  // one sponsored call to the target's ping within the hour, the calldata createSessionCalls builds.
  calls = [{ contractAddress: account, entrypoint: 'add_or_update_scoped_session_key', calldata: [WALLET_SESSION_PUB, felt(now + 3600), '0x1', '0x0', '0x1', state.target, hash.getSelectorFromName('ping')] }];
} else if (phase === 'wallet-revoke' || phase === 'wallet-revoke-passkey') {
  calls = [{ contractAddress: account, entrypoint: 'revoke_session_key', calldata: [WALLET_SESSION_PUB] }];
}
if (walletRoute) before = now + 600; // the wallet route caps the window at 900 s after now
if (phase === 'owner-ping' || phase === 'wallet-grant') {
  nonce = randomNonce();
  const oe = outsideExecution.getTypedData(chainId, { caller: ANY_CALLER, execute_after: after, execute_before: before }, nonce, calls, OutsideExecutionVersion.V2);
  signature = starkSign(OWNER_KEY, typedData.getMessageHash(oe, account));
} else if (phase === 'wallet-revoke' || phase === 'wallet-revoke-passkey') {
  nonce = randomNonce();
  const oe = outsideExecution.getTypedData(chainId, { caller: ANY_CALLER, execute_after: after, execute_before: before }, nonce, calls, OutsideExecutionVersion.V2);
  const h = typedData.getMessageHash(oe, account);
  signature = phase === 'wallet-revoke'
    ? [TAG, felt(2), KIND_WALLET, ...starkSign(WALLET_KEY, approvalHash(h))]
    : [TAG, felt(1), KIND_WEBAUTHN, ...webauthnPayload(h, ownerPasskeyPriv)];
} else if (phase === 'session-ping') {
  const validUntil = Number(state.ops.sessionValidUntil);
  after = 0; before = validUntil;
  // A session's nonces are its base plus an offset below max_calls; take the first one still free.
  const [base] = await view('get_session_nonce_base', [ec.starkCurve.getStarkKey(SESSION_KEY)]);
  const [, maxCalls] = (await view('get_session_data', [ec.starkCurve.getStarkKey(SESSION_KEY)])).map((x) => Number(BigInt(x)));
  nonce = '';
  for (let offset = 0; offset < maxCalls!; offset++) {
    const candidate = felt(BigInt(base!) + BigInt(offset));
    await sleep(400);
    if (BigInt((await view('is_valid_outside_execution_nonce', [candidate]))[0]!) === 1n) { nonce = candidate; break; }
  }
  if (!nonce) throw new Error('the session has used every reserved nonce');
  const oe = outsideExecution.getTypedData(chainId, { caller: ANY_CALLER, execute_after: 0, execute_before: validUntil }, nonce, calls, OutsideExecutionVersion.V2);
  const { r, s } = ec.starkCurve.sign(typedData.getMessageHash(oe, account), SESSION_KEY);
  signature = [ec.starkCurve.getStarkKey(SESSION_KEY), felt(r), felt(s), felt(validUntil)];
} else throw new Error(`unknown phase ${phase}`);

const calldata = [
  ANY_CALLER, nonce, felt(after), felt(before), felt(calls.length),
  ...calls.flatMap((c) => [c.contractAddress, hash.getSelectorFromName(c.entrypoint), felt((c.calldata as string[]).length), ...(c.calldata as string[])]),
  felt(signature.length), ...signature,
];

// Diagnosis only: with PAYMASTER_DIRECT_URL and PAYMASTER_API_KEY set, send the same SNIP-29 request
// the backend would send and print the paymaster's error data, which the backend hides on purpose.
if (process.env.PAYMASTER_DIRECT_URL) {
  const oe = outsideExecution.getTypedData(chainId, { caller: ANY_CALLER, execute_after: after, execute_before: before }, nonce, calls, OutsideExecutionVersion.V2);
  const message = oe.message as Record<string, unknown>;
  message['Execute After'] = felt(after); message['Execute Before'] = felt(before);
  const id = crypto.randomUUID();
  const payload = { jsonrpc: '2.0', id, method: 'paymaster_executeTransaction', params: {
    transaction: { type: 'invoke', invoke: { user_address: account, typed_data: oe, signature } },
    parameters: { version: '0x1', fee_mode: { mode: 'sponsored' } },
  } };
  const direct = await fetch(process.env.PAYMASTER_DIRECT_URL, { method: 'POST', headers: { 'content-type': 'application/json', 'x-paymaster-api-key': process.env.PAYMASTER_API_KEY ?? '' }, body: JSON.stringify(payload) });
  const out: any = await direct.json().catch(() => null);
  console.log('paymaster', direct.status, JSON.stringify(out?.error ?? out?.result ?? out).slice(0, 600));
  process.exit(0);
}
const route = walletRoute ? '/wallet/sponsor' : '/sponsor';
const headers: Record<string, string> = { 'content-type': 'application/json' };
if (!walletRoute) headers['x-kamui-app-key'] = APP_KEY!;
const started = Date.now();
const response = await fetch(`${BACKEND}${route}`, { method: 'POST', headers, body: JSON.stringify({ account, calldata }) });
const body: any = await response.json().catch(() => null);
console.log(`backend ${route} ${response.status} in ${Date.now() - started} ms:`, JSON.stringify(body));
if (!response.ok || !body?.transaction_hash) process.exit(1);
const tx = body.transaction_hash as string;
const receipt = (await provider.waitForTransaction(tx)) as any;
const sent = (await provider.getTransactionByHash(tx)) as any;
console.log(`${phase}: ${tx}`);
console.log(`  status ${receipt.execution_status} ${receipt.finality_status}, block ${receipt.block_number}`);
console.log(`  fee ${(Number(BigInt(receipt.actual_fee.amount)) / 1e18).toFixed(6)} STRK paid by ${sent.sender_address} (${BigInt(sent.sender_address) === BigInt(account) ? 'the account itself' : 'not the account under test'})`);
console.log(`  l2 gas ${receipt.execution_resources?.l2_gas}`);
if (walletRoute) {
  await sleep(1500);
  const [validUntil, maxCalls, maxFee, allowed] = (await view('get_session_data', [WALLET_SESSION_PUB])).map((x) => BigInt(x));
  console.log(`  session ${WALLET_SESSION_PUB}: valid_until ${validUntil} max_calls ${maxCalls} max_fee_per_tx ${maxFee} allowed_entrypoints ${allowed}`);
  const expectGranted = phase === 'wallet-grant';
  if ((validUntil! > 0n) !== expectGranted) { console.error(`  unexpected: the session should ${expectGranted ? 'exist' : 'be gone'}`); process.exit(1); }
}
