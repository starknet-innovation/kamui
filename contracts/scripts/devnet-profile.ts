// Deploys a Kamui dev account on a local devnet and counts the account's storage writes per
// transaction, for every owner kind (STARK key, passkey, Starknet wallet), the self-paid session
// path and the sponsored session path.
//
//   docker run --rm -p 127.0.0.1:5050:5050 shardlabs/starknet-devnet-rs:latest --seed 0
//   (a devnet new enough for Sierra 1.9; starknet-devnet 0.8.1 is too old)
//   scarb build                               (in contracts/)
//   bun run devnet-profile.ts [RPC_URL]
//
// Uses devnet's predeployed accounts and fixed test keys. Never point it at a real network.
import { p256 } from '@noble/curves/nist.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  Account,
  OutsideExecutionVersion,
  RpcProvider,
  Signer,
  ec,
  hash,
  json,
  num,
  outsideExecution,
  typedData,
  type Call,
  type Signature,
} from 'starknet';
import { shortStringFelt, shortStringText } from '../../sdk/src/utils';

const RPC = process.argv[2] ?? 'http://127.0.0.1:5050';
// DevAccount and Target are test contracts: run ./build-test-contracts.sh first.
const ARTIFACTS = `${import.meta.dir}/../target/dev`;
const OWNER_KEY = '0x1111';
const SESSION_KEY = '0x2222';
const WALLET_KEY = '0x3333'; // the Starknet wallet's own signing key
const WALLET_ADDRESS = '0xb4a3b1e'; // its account address, as the wallet folds it into SNIP-12
const ANY_CALLER = '0x414e595f43414c4c4552';
const STRK = 10n ** 18n;
const TAG = shortStringFelt('KAMUI_SIGNER_V1');
const KIND_WEBAUTHN = shortStringFelt('WEBAUTHN_P256');
const KIND_WALLET = shortStringFelt('STARK_SNIP12');
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

const provider = new RpcProvider({ nodeUrl: RPC });

async function rpc<T>(method: string, params: unknown): Promise<T> {
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = (await res.json()) as { result?: T; error?: { message: string } };
  if (body.result === undefined) throw new Error(`${method}: ${body.error?.message}`);
  return body.result;
}

const chainId = await provider.getChainId();
const chainName = shortStringText(chainId);
if (!RPC.includes('127.0.0.1') && !RPC.includes('localhost')) throw new Error('devnet only');

const predeployed = await rpc<{ address: string; private_key: string }[]>('devnet_getPredeployedAccounts', {});
const deployer = new Account({ provider, address: predeployed[0].address, signer: predeployed[0].private_key });
const relayer = new Account({ provider, address: predeployed[1].address, signer: predeployed[1].private_key });

async function declare(name: string): Promise<string> {
  const contract = json.parse(await Bun.file(`${ARTIFACTS}/kamui_${name}.contract_class.json`).text());
  const casm = json.parse(await Bun.file(`${ARTIFACTS}/kamui_${name}.compiled_contract_class.json`).text());
  const { class_hash, transaction_hash } = await deployer.declareIfNot({ contract, casm });
  if (transaction_hash) await provider.waitForTransaction(transaction_hash);
  return class_hash;
}

async function deploy(classHash: string, constructorCalldata: string[]): Promise<string> {
  const { contract_address, transaction_hash } = await deployer.deployContract({
    classHash,
    constructorCalldata,
    salt: num.toHex(BigInt(Date.now())),
  });
  await provider.waitForTransaction(transaction_hash);
  return contract_address;
}

const felt = (x: bigint | number | string) => num.toHex(BigInt(x));
const poseidon = (xs: (bigint | string | number)[]) => felt(ec.starkCurve.poseidonHashMany(xs.map((x) => BigInt(x))));

/// Signs with the session key and returns SNIP-41's `[session_pubkey, r, s, valid_until]`.
class SessionSigner extends Signer {
  constructor(key: string, private validUntil: number) {
    super(key);
  }
  protected async signRaw(msgHash: string): Promise<Signature> {
    return sessionSignature(msgHash, this.validUntil);
  }
}

function sessionSignature(msgHash: string, validUntil: number): string[] {
  const { r, s } = ec.starkCurve.sign(msgHash, SESSION_KEY);
  return [ec.starkCurve.getStarkKey(SESSION_KEY), num.toHex(r), num.toHex(s), num.toHex(validUntil)];
}

/// A signer whose signature is a Kamui owner envelope `[tag, slot, kind, payload...]`.
class EnvelopeSigner extends Signer {
  constructor(private payload: (msgHash: string) => string[]) {
    super('0x1');
  }
  protected async signRaw(msgHash: string): Promise<Signature> {
    return this.payload(msgHash);
  }
}

// Passkey: a software P-256 key producing WebAuthn assertions the way a browser would.
const passkeyPriv = new Uint8Array(32).map((_, i) => (i * 11 + 5) & 0xff);
const passkeyPub = p256.getPublicKey(passkeyPriv, false);
const u256 = (bytes: Uint8Array) => {
  let x = 0n;
  for (const b of bytes) x = (x << 8n) | BigInt(b);
  return { low: felt(x & ((1n << 128n) - 1n)), high: felt(x >> 128n) };
};
const px = u256(passkeyPub.slice(1, 33));
const py = u256(passkeyPub.slice(33, 65));
const passkeyPubkey = [px.low, px.high, py.low, py.high];

function byteArrayFelts(bytes: Uint8Array): string[] {
  const words: string[] = [];
  const full = Math.floor(bytes.length / 31);
  for (let i = 0; i < full; i++) {
    let v = 0n;
    for (const b of bytes.slice(i * 31, i * 31 + 31)) v = (v << 8n) | BigInt(b);
    words.push(felt(v));
  }
  let pending = 0n;
  const rem = bytes.length - full * 31;
  for (const b of bytes.slice(full * 31)) pending = (pending << 8n) | BigInt(b);
  return [felt(full), ...words, felt(pending), felt(rem)];
}

function be32(x: bigint): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

/// The verifier's payload for `msgHash`: authenticatorData, clientDataJSON, r, s (low form).
function webauthnPayload(msgHash: string): string[] {
  const challenge = Buffer.from(be32(BigInt(msgHash))).toString('base64url');
  const clientData = new TextEncoder().encode(
    JSON.stringify({ type: 'webauthn.get', challenge, origin: 'https://keychain.kamui.example', crossOrigin: false }),
  );
  const authData = new Uint8Array(37);
  authData.set(sha256(new TextEncoder().encode('keychain.kamui.example')), 0);
  authData[32] = 0x05;
  const inner = sha256(clientData);
  const base = new Uint8Array(37 + 32);
  base.set(authData, 0);
  base.set(inner, 37);
  const sig = p256.sign(sha256(base), passkeyPriv, { prehash: false, lowS: true });
  const r = u256(sig.slice(0, 32));
  let sBig = 0n;
  for (const b of sig.slice(32, 64)) sBig = (sBig << 8n) | BigInt(b);
  if (sBig > P256_N / 2n) sBig = P256_N - sBig;
  const s = u256(be32(sBig));
  return [...byteArrayFelts(authData), ...byteArrayFelts(clientData), r.low, r.high, s.low, s.high];
}

// Starknet wallet (Bramble, Braavos, Ready): signs Kamui's Approval typed data with its own key,
// folding its own account address into the hash, as `wallet_signTypedData` does.
function approvalHash(account: string, msgHash: string): string {
  const td = {
    types: {
      StarknetDomain: [
        { name: 'name', type: 'shortstring' },
        { name: 'version', type: 'shortstring' },
        { name: 'chainId', type: 'shortstring' },
        { name: 'revision', type: 'shortstring' },
      ],
      Approval: [
        { name: 'Wallet', type: 'ContractAddress' },
        { name: 'Hash', type: 'felt' },
      ],
    },
    primaryType: 'Approval',
    domain: { name: 'Kamui', version: '1', chainId: chainName, revision: '1' },
    message: { Wallet: account, Hash: msgHash },
  };
  return typedData.getMessageHash(td, WALLET_ADDRESS);
}

function walletPayload(account: string, msgHash: string): string[] {
  const { r, s } = ec.starkCurve.sign(approvalHash(account, msgHash), WALLET_KEY);
  return [num.toHex(r), num.toHex(s)];
}

const envelope = (slot: number, kind: string, payload: string[]) => [TAG, felt(slot), kind, ...payload];

type Row = { label: string; writes: number; l2Gas: string; fee: string };
const rows: Row[] = [];

/// Storage slots of `account` written by a transaction, from its trace.
async function record(label: string, account: string, txHash: string) {
  const receipt = (await provider.waitForTransaction(txHash)) as any;
  if (receipt.execution_status !== 'SUCCEEDED') throw new Error(`${label}: ${receipt.revert_reason}`);
  const trace = (await provider.getTransactionTrace(txHash)) as any;
  const diffs: { address: string; storage_entries: unknown[] }[] = trace.state_diff?.storage_diffs ?? [];
  const mine = diffs.filter((d) => BigInt(d.address) === BigInt(account));
  const writes = mine.reduce((n, d) => n + d.storage_entries.length, 0);
  rows.push({
    label,
    writes,
    l2Gas: String(receipt.execution_resources?.l2_gas ?? '?'),
    fee: (Number(BigInt(receipt.actual_fee.amount)) / 1e18).toFixed(6),
  });
}

// Setup
// DevAccount: the production owner, session and outside-execution code with a plain owner key.
// The social account cannot be used here because a devnet has no SNIP-36 proofs. The three
// verifier classes must be declared for library calls to reach them.
for (const name of ['WebAuthnP256Verifier', 'StarkSnip12Verifier', 'EIP191Secp256k1Verifier']) await declare(name);
const accountClass = await declare('DevAccount');
const targetClass = await declare('Target');
const accountAddress = await deploy(accountClass, [ec.starkCurve.getStarkKey(OWNER_KEY)]);
const target = await deploy(targetClass, []);
await rpc('devnet_mint', { address: accountAddress, amount: Number(100n * STRK), unit: 'FRI' });

const owner = new Account({ provider, address: accountAddress, signer: OWNER_KEY });
const ping: Call = { contractAddress: target, entrypoint: 'ping', calldata: [] };
const pingSelector = hash.getSelectorFromName('ping');
const sessionPub = ec.starkCurve.getStarkKey(SESSION_KEY);
const validUntil = Math.floor(Date.now() / 1000) + 3600;

async function anchor(): Promise<string> {
  const [a] = await provider.callContract({ contractAddress: accountAddress, entrypoint: 'get_owners_anchor', calldata: [] });
  return a;
}
const acceptanceHash = async () =>
  poseidon([shortStringFelt('StarkNet Message'), shortStringFelt('accept_ownership'), accountAddress, await anchor()]);

// Fees are estimated with validation on: the default estimate skips the signature check and
// comes out too low for every path but the plain owner key (see README).
const details = { skipValidate: false };

// Owner path, STARK key
await record('owner (STARK): ping', accountAddress, (await owner.execute(ping, details)).transaction_hash);

// A passkey joins as owner (slot 1) and signs a self-paid transaction
const passkeyAcceptance = webauthnPayload(await acceptanceHash());
const addPasskey = await owner.execute(
  {
    contractAddress: accountAddress,
    entrypoint: 'add_owner_of_kind',
    calldata: [KIND_WEBAUTHN, felt(passkeyPubkey.length), ...passkeyPubkey, felt(passkeyAcceptance.length), ...passkeyAcceptance],
  },
  details,
);
await record('owner: add passkey owner', accountAddress, addPasskey.transaction_hash);
const passkeyOwner = new Account({
  provider,
  address: accountAddress,
  signer: new EnvelopeSigner((h) => envelope(1, KIND_WEBAUTHN, webauthnPayload(h))),
});
await record('owner (passkey): ping', accountAddress, (await passkeyOwner.execute(ping, details)).transaction_hash);

// A Starknet wallet joins as co-owner (slot 2) and signs a self-paid transaction
const walletPubkey = [ec.starkCurve.getStarkKey(WALLET_KEY), WALLET_ADDRESS];
const walletAcceptance = walletPayload(accountAddress, await acceptanceHash());
const addWallet = await owner.execute(
  {
    contractAddress: accountAddress,
    entrypoint: 'add_owner_of_kind',
    calldata: [KIND_WALLET, felt(walletPubkey.length), ...walletPubkey, felt(walletAcceptance.length), ...walletAcceptance],
  },
  details,
);
await record('owner: add Starknet wallet owner', accountAddress, addWallet.transaction_hash);
const walletOwner = new Account({
  provider,
  address: accountAddress,
  signer: new EnvelopeSigner((h) => envelope(2, KIND_WALLET, walletPayload(accountAddress, h))),
});
await record('owner (Starknet wallet): ping', accountAddress, (await walletOwner.execute(ping, details)).transaction_hash);

// Session setup by the passkey owner: contract-scoped, 5 transactions, fee cap 10 STRK
const addSession = await passkeyOwner.execute(
  {
    contractAddress: accountAddress,
    entrypoint: 'add_or_update_scoped_session_key',
    calldata: [sessionPub, num.toHex(validUntil), '5', num.toHex(10n * STRK), '1', target, pingSelector],
  },
  details,
);
await record('owner (passkey): add scoped session (1 entry)', accountAddress, addSession.transaction_hash);

// Self-paid session path
const session = new Account({ provider, address: accountAddress, signer: new SessionSigner(SESSION_KEY, validUntil) });
await record('session self-paid: first tx', accountAddress, (await session.execute(ping, details)).transaction_hash);
await record('session self-paid: second tx', accountAddress, (await session.execute(ping, details)).transaction_hash);
await record('session self-paid: third tx', accountAddress, (await session.execute(ping, details)).transaction_hash);

// Sponsored path: a session, then the passkey owner, through execute_from_outside_v2
const [nonceBase] = await provider.callContract({
  contractAddress: accountAddress,
  entrypoint: 'get_session_nonce_base',
  calldata: [sessionPub],
});

async function sponsored(label: string, nonce: string, sign: (msgHash: string) => string[]) {
  const options = { caller: ANY_CALLER, execute_after: 0, execute_before: validUntil };
  const data = outsideExecution.getTypedData(chainId, options, nonce, [ping], OutsideExecutionVersion.V2);
  const signature = sign(typedData.getMessageHash(data, accountAddress));
  const tx = await relayer.execute(
    {
      contractAddress: accountAddress,
      entrypoint: 'execute_from_outside_v2',
      calldata: [
        ANY_CALLER, nonce, '0', num.toHex(validUntil), // caller, nonce, execute_after, execute_before
        '1', target, pingSelector, '0', // calls
        num.toHex(signature.length), ...signature,
      ],
    },
    details,
  );
  await record(label, accountAddress, tx.transaction_hash);
}

await sponsored('session sponsored: first tx', num.toHex(BigInt(nonceBase)), (h) => sessionSignature(h, validUntil));
await sponsored('session sponsored: second tx', num.toHex(BigInt(nonceBase) + 1n), (h) => sessionSignature(h, validUntil));
await sponsored('owner (passkey) sponsored: ping', '0x77', (h) => envelope(1, KIND_WEBAUTHN, webauthnPayload(h)));

// The target must have counted every ping.
const [count] = await provider.callContract({ contractAddress: target, entrypoint: 'count', calldata: [] });
const expected = 9;
console.log(`account ${accountAddress}`);
console.log(`target counted ${Number(BigInt(count))} pings (expected ${expected})`);
console.log('');
console.log('| Transaction | Account storage writes | L2 gas | Fee (STRK) |');
console.log('|---|---:|---:|---:|');
for (const r of rows) console.log(`| ${r.label} | ${r.writes} | ${r.l2Gas} | ${r.fee} |`);
if (Number(BigInt(count)) !== expected) process.exit(1);
