// On-chain evidence for milestone 1, on Starknet mainnet, with tiny amounts. Runs in phases so
// the timelocked steps can be executed days apart; every transaction hash is appended to
// docs/mainnet-proof.md and to scripts/mainnet-proof.state.json.
//
//   export STARKNET_RPC_URL=...            a mainnet JSON-RPC endpoint (never printed)
//   export DEPLOYER_ADDRESS=0x...          a funded account (about 120 STRK for the declares)
//   export DEPLOYER_PRIVATE_KEY=0x...      its key (never printed, never written)
//   bun run mainnet-proof.ts <phase>
//
// Phases, in order:
//   registry          declare JwkRegistry and deploy one owned by the deployer (not initialized;
//                     its roles are handed to the Foundation's admin later). Pin its address in
//                     src/social/component.cairo and rebuild before `declare`.
//   balance           print the deployer's and the account's STRK
//   declare           declare the three shipped verifier classes, DevAccount and KamuiAccount
//   declare-verifiers declare the three shipped verifier classes and KmsK1Admin
//   deploy            deploy a DevAccount with a fresh STARK owner key, fund it with 1 STRK
//   owners            STARK tx; add a passkey owner, passkey self-paid and sponsored tx; add a
//                     Starknet wallet owner, wallet tx; passkey approves a session; session txs
//   evm-owner         an Ethereum key (the wallet a user would connect) accepts ownership under the
//                     built-in EIP191_SECP256K1 kind, is added by the STARK owner, and signs a tx
//   guardians-propose propose two guardians (a STARK key and the passkey) and threshold 2
//   guardians-execute 48 hours later: execute the two guardian proposals and propose threshold 2
//   threshold-execute 48 hours later: execute threshold 2 of 2 (a change of the guardian set or
//                     the threshold cancels a recovery in flight, so this comes first)
//   recovery-start    initiate a recovery with both approvals (new device key); refused unless
//                     the threshold is already 2
//   recovery-cancel   the owner cancels it (the veto)
//   recovery-restart  12 hours later: initiate again
//   recovery-finalize 7 days later: finalize; the new key signs a transaction
//
// Keys for the account under test are derived from a seed in the state file, so the phases can
// run from the same machine on different days. The account holds about one STRK; do not fund
// it with more. Uses the same signing helpers as devnet-profile.ts.
import { p256 } from '@noble/curves/nist.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { SECP256K1_ORDER, eip191Digest, evmAddressOf, evmPubkeyFelts, evmSignatureFelts, parseEvmSignature } from '../../sdk/src/signers/ethereum';
import { sha256 } from '@noble/hashes/sha2.js';
import { Account, OutsideExecutionVersion, RpcProvider, Signer, ec, hash, json, num, outsideExecution, typedData, type Call, type Signature } from 'starknet';
import { shortStringFelt, shortStringText } from '../../sdk/src/utils';

const phase = process.argv[2];
const RPC = process.env.STARKNET_RPC_URL;
const DEPLOYER = process.env.DEPLOYER_ADDRESS;
const DEPLOYER_KEY = process.env.DEPLOYER_PRIVATE_KEY;
// `refresh-writes` only reads, so it needs no deployer.
const READ_ONLY = phase === 'refresh-writes';
if (!phase || !RPC || (!READ_ONLY && (!DEPLOYER || !DEPLOYER_KEY))) {
  console.error('usage: STARKNET_RPC_URL=... DEPLOYER_ADDRESS=... DEPLOYER_PRIVATE_KEY=... bun run mainnet-proof.ts <phase>');
  process.exit(2);
}

// DevAccount is a test contract: run ./build-test-contracts.sh first.
const ARTIFACTS = `${import.meta.dir}/../target/dev`;
// A second account's evidence (for instance on a redeclared class while the first account's
// recovery is still maturing) keeps its own state file: MAINNET_PROOF_STATE names it.
const STATE = process.env.MAINNET_PROOF_STATE ?? `${import.meta.dir}/mainnet-proof.state.json`;
const SECOND = Boolean(process.env.MAINNET_PROOF_STATE);
/** A further account, written to its own document: the Ethereum-wallet owner proof of December 2026. */
const THIRD = Boolean(process.env.MAINNET_PROOF_DOC);
// A second state writes its own document next to the first one. MAINNET_PROOF_DOC names the
// document a further account writes to; it needs its own MAINNET_PROOF_STATE, or the run would
// read and overwrite the first account's state, and it is a plain file name under contracts/docs.
if (THIRD && !SECOND) {
  console.error('MAINNET_PROOF_DOC needs MAINNET_PROOF_STATE: a further account keeps its own state file');
  process.exit(2);
}
if (THIRD && !/^[\w.-]+\.md$/.test(process.env.MAINNET_PROOF_DOC!)) {
  console.error('MAINNET_PROOF_DOC is a plain file name ending in .md, written under contracts/docs');
  process.exit(2);
}
const DOC = THIRD ? `${import.meta.dir}/../docs/${process.env.MAINNET_PROOF_DOC}` : SECOND ? `${import.meta.dir}/../docs/mainnet-proof-final-class.md` : `${import.meta.dir}/../docs/mainnet-proof.md`;
const STRK_TOKEN = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const ANY_CALLER = '0x414e595f43414c4c4552';
const TAG = shortStringFelt('KAMUI_SIGNER_V1');
const KIND_STARK = shortStringFelt('STARK');
const KIND_WEBAUTHN = shortStringFelt('WEBAUTHN_P256');
const KIND_WALLET = shortStringFelt('STARK_SNIP12');
const KIND_EVM = shortStringFelt('EIP191_SECP256K1');
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const STRK = 10n ** 18n;

// Starkscan's gateway takes the key in a header; other providers put it in the URL.
const headers = process.env.STARKSCAN_API_KEY ? { 'X-Starkscan-Api-Key': process.env.STARKSCAN_API_KEY } : undefined;
const provider = new RpcProvider({ nodeUrl: RPC, headers });
const chainId = await provider.getChainId();
if (shortStringText(chainId) !== 'SN_MAIN') throw new Error('this script is for mainnet; use devnet-profile.ts elsewhere');
const chainName = 'SN_MAIN';
const deployer = new Account({ provider, address: DEPLOYER ?? '0x1', signer: DEPLOYER_KEY ?? '0x1' });
// Public RPCs that accept declares refuse to estimate them, and the one that estimates them does
// not accept them. ESTIMATE_RPC_URL (optional) is used only to estimate declare fees; the
// transaction itself goes through STARKNET_RPC_URL.
// A declare's gas is deterministic, so its bounds stay close to the estimate: 15% over the gas and
// 25% over the price, asked of starknet.js directly rather than undoing its default margin (50% on
// both, which asks the deployer for more STRK than the declare costs; validation refuses bounds
// above the balance). The estimator is its own provider so the deployer's other transactions keep
// the default margins.
const DECLARE_MARGINS = { l1_gas: { max_amount: 15, max_price_per_unit: 25 }, l2_gas: { max_amount: 15, max_price_per_unit: 25 }, l1_data_gas: { max_amount: 15, max_price_per_unit: 25 } };
const estimator = new Account({
  provider: new RpcProvider(process.env.ESTIMATE_RPC_URL ? { nodeUrl: process.env.ESTIMATE_RPC_URL, resourceBoundsOverhead: DECLARE_MARGINS } : { nodeUrl: RPC, headers, resourceBoundsOverhead: DECLARE_MARGINS }),
  address: DEPLOYER ?? '0x1',
  signer: DEPLOYER_KEY ?? '0x1',
});
// tip 0: a session's fee cap counts the tip, and starknet.js would otherwise add the network's
// median tip to every transaction.
const details = { skipValidate: false, tip: 0 };
const felt = (x: bigint | number | string) => num.toHex(BigInt(x));
const poseidon = (xs: (bigint | string | number)[]) => felt(ec.starkCurve.poseidonHashMany(xs.map((x) => BigInt(x))));

// State: seeds and addresses. Seeds are random on first use and stay in the file; the file holds
// the test account's keys and nothing else, and the account holds about one STRK.
type State = {
  seed?: string;
  classes?: Record<string, string>;
  account?: string;
  target?: string;
  ops?: Record<string, string>;
  rows: { phase: string; label: string; tx: string; writes?: number; l2Gas?: string; feeStrk?: string; at: string }[];
};
const state: State = (await Bun.file(STATE).exists()) ? json.parse(await Bun.file(STATE).text()) : { rows: [] };
if (!state.seed) state.seed = num.toHex(BigInt('0x' + Buffer.from(crypto.getRandomValues(new Uint8Array(31))).toString('hex')));
const save = () => Bun.write(STATE, JSON.stringify(state, null, 2));
const derive = (label: string) => poseidon([state.seed!, shortStringFelt(label)]);
const OWNER_KEY = num.toHex(BigInt(derive('owner')) % ec.starkCurve.Point.Fn.ORDER);
const SESSION_KEY = num.toHex(BigInt(derive('session')) % ec.starkCurve.Point.Fn.ORDER);
const WALLET_KEY = num.toHex(BigInt(derive('wallet')) % ec.starkCurve.Point.Fn.ORDER);
const GUARDIAN_KEY = num.toHex(BigInt(derive('guardian')) % ec.starkCurve.Point.Fn.ORDER);
const NEW_DEVICE_KEY = num.toHex(BigInt(derive('new-device')) % ec.starkCurve.Point.Fn.ORDER);
const WALLET_ADDRESS = '0x' + BigInt(derive('wallet-address')).toString(16).slice(0, 60);
const p256Key = (label: string) => {
  const h = BigInt(derive(label)) % (P256_N - 1n) + 1n;
  const out = new Uint8Array(32);
  let x = h;
  for (let i = 31; i >= 0; i--) { out[i] = Number(x & 0xffn); x >>= 8n; }
  return out;
};
// Two passkeys: one becomes an owner, the other a guardian. A guardian cannot be an owner.
const passkeyPriv = p256Key('passkey'); // guardian
const ownerPasskeyPriv = p256Key('passkey-owner'); // owner

// Signing helpers, as in devnet-profile.ts
const u256 = (bytes: Uint8Array) => { let x = 0n; for (const b of bytes) x = (x << 8n) | BigInt(b); return { low: felt(x & ((1n << 128n) - 1n)), high: felt(x >> 128n) }; };
const p256Pubkey = (priv: Uint8Array) => {
  const pub = p256.getPublicKey(priv, false);
  const x = u256(pub.slice(1, 33));
  const y = u256(pub.slice(33, 65));
  return [x.low, x.high, y.low, y.high];
};
const passkeyPubkey = p256Pubkey(passkeyPriv); // guardian
const ownerPasskeyPubkey = p256Pubkey(ownerPasskeyPriv); // owner
// An Ethereum key standing for the wallet (MetaMask, Rabby) a user would connect. It signs the way
// evmOwnerSigner asks a wallet to: personal_sign over the 32-byte hash, 65 bytes back.
const evmPriv = be32(BigInt(derive('evm')) % (SECP256K1_ORDER - 1n) + 1n);
const evmPub = (() => {
  const pub = secp256k1.getPublicKey(evmPriv, false);
  let x = 0n; for (const b of pub.slice(1, 33)) x = (x << 8n) | BigInt(b);
  let y = 0n; for (const b of pub.slice(33, 65)) y = (y << 8n) | BigInt(b);
  return { x, y };
})();
const evmPayload = (msgHash: string): string[] => {
  const sig = secp256k1.sign(eip191Digest(msgHash), evmPriv, { prehash: false, lowS: true, format: 'recovered' });
  const bytes = new Uint8Array(65); bytes.set(sig.subarray(1), 0); bytes[64] = 27 + sig[0]!;
  return evmSignatureFelts(parseEvmSignature('0x' + Buffer.from(bytes).toString('hex')));
};
function byteArrayFelts(bytes: Uint8Array): string[] {
  const words: string[] = [];
  const full = Math.floor(bytes.length / 31);
  for (let i = 0; i < full; i++) { let v = 0n; for (const b of bytes.slice(i * 31, i * 31 + 31)) v = (v << 8n) | BigInt(b); words.push(felt(v)); }
  let pending = 0n;
  for (const b of bytes.slice(full * 31)) pending = (pending << 8n) | BigInt(b);
  return [felt(full), ...words, felt(pending), felt(bytes.length - full * 31)];
}
function be32(x: bigint): Uint8Array { const out = new Uint8Array(32); for (let i = 31; i >= 0; i--) { out[i] = Number(x & 0xffn); x >>= 8n; } return out; }
function webauthnPayload(msgHash: string, priv: Uint8Array = passkeyPriv): string[] {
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
const domain = { name: 'Kamui', version: '1', chainId: chainName, revision: '1' };
function approvalHash(account: string, msgHash: string): string {
  return typedData.getMessageHash({ types: { StarknetDomain: domainType, Approval: [{ name: 'Wallet', type: 'ContractAddress' }, { name: 'Hash', type: 'felt' }] }, primaryType: 'Approval', domain, message: { Wallet: account, Hash: msgHash } }, WALLET_ADDRESS);
}
const walletPayload = (account: string, msgHash: string) => { const { r, s } = ec.starkCurve.sign(approvalHash(account, msgHash), WALLET_KEY); return [felt(r), felt(s)]; };
const starkPayload = (key: string, msgHash: string) => { const { r, s } = ec.starkCurve.sign(msgHash, key); return [felt(r), felt(s)]; };
const envelope = (slot: number, kind: string, payload: string[]) => [TAG, felt(slot), kind, ...payload];
class EnvelopeSigner extends Signer {
  constructor(private payload: (msgHash: string) => string[]) { super('0x1'); }
  protected async signRaw(msgHash: string): Promise<Signature> { return this.payload(msgHash); }
}
class SessionSigner extends Signer {
  constructor(private validUntil: number) { super(SESSION_KEY); }
  protected async signRaw(msgHash: string): Promise<Signature> { return sessionSignature(msgHash, this.validUntil); }
}
const sessionSignature = (msgHash: string, validUntil: number) => { const { r, s } = ec.starkCurve.sign(msgHash, SESSION_KEY); return [ec.starkCurve.getStarkKey(SESSION_KEY), felt(r), felt(s), felt(validUntil)]; };

type StorageDiff = { address: string; storage_entries: unknown[] };
const countWrites = (diffs: unknown, account: string): number | undefined =>
  Array.isArray(diffs) ? (diffs as StorageDiff[]).filter((d) => BigInt(d.address) === BigInt(account)).reduce((n, d) => n + d.storage_entries.length, 0) : undefined;

// Storage entries of `account` written by `txHash`. Only an explicit `storage_diffs` array is a
// measurement; anything else is "not available", never zero. The transaction trace is the
// direct source, but the providers used here serve traces without a state diff, so the block's
// state update is the fallback: it is the sum over the block, which is the transaction's own
// writes only while no other transaction of this run shares the block.
async function accountWrites(txHash: string, account: string, blockNumber: number, runTxs: Set<string>): Promise<number | undefined> {
  try {
    const trace = (await provider.getTransactionTrace(txHash)) as any;
    const fromTrace = countWrites(trace?.state_diff?.storage_diffs, account);
    if (fromTrace !== undefined) return fromTrace;
  } catch { /* some providers do not serve traces */ }
  try {
    const block = (await provider.getBlockWithTxHashes(blockNumber)) as any;
    const siblings = (block.transactions as string[]).filter((h) => BigInt(h) !== BigInt(txHash) && runTxs.has(num.toHex(BigInt(h))));
    if (siblings.length > 0) return undefined;
    const update = (await provider.getBlockStateUpdate(blockNumber)) as any;
    return countWrites(update?.state_diff?.storage_diffs, account);
  } catch { /* no state update either */ }
  return undefined;
}

async function record(label: string, txHash: string, account?: string) {
  const receipt = (await provider.waitForTransaction(txHash)) as any;
  if (receipt.execution_status !== 'SUCCEEDED') throw new Error(`${label}: ${receipt.revert_reason}`);
  let writes: number | undefined;
  if (account) writes = await accountWrites(txHash, account, receipt.block_number, new Set(state.rows.map((r) => num.toHex(BigInt(r.tx)))));
  const row = { phase, label, tx: txHash, writes, l2Gas: String(receipt.execution_resources?.l2_gas ?? ''), feeStrk: (Number(BigInt(receipt.actual_fee.amount)) / 1e18).toFixed(6), at: new Date().toISOString() };
  state.rows.push(row);
  await save();
  console.log(`${label}: ${txHash} (${row.feeStrk} STRK)`);
}

async function declareClass(name: string): Promise<string> {
  const contract = json.parse(await Bun.file(`${ARTIFACTS}/kamui_${name}.contract_class.json`).text());
  const casm = json.parse(await Bun.file(`${ARTIFACTS}/kamui_${name}.compiled_contract_class.json`).text());
  const classHash = hash.computeContractClassHash(contract);
  const already = await provider.getClassByHash(classHash).then(() => true, () => false);
  let class_hash = classHash;
  let transaction_hash: string | undefined;
  if (!already) {
    // Only the estimate call is guarded: an error while reading its answer is a bug, not a provider
    // that cannot estimate, and must not fall back to the much looser size bound.
    let est: Awaited<ReturnType<typeof estimator.estimateDeclareFee>> | undefined;
    try {
      est = await estimator.estimateDeclareFee({ contract, casm }, details);
    } catch (error) {
      console.log(`${name}: the estimate failed (${(error as Error).message.split('\n')[0].slice(0, 200)}); bounding by class size`);
    }
    let resourceBounds: any;
    if (est) {
      // The bounds carry DECLARE_MARGINS already; overall_fee is their total over l1_gas, l2_gas and
      // l1_data_gas, which is the STRK the deployer must hold.
      resourceBounds = est.resourceBounds;
      console.log(`${name}: declare bounded at ${(Number(BigInt(est.overall_fee)) / 1e18).toFixed(2)} STRK (the estimate plus 15% on gas and 25% on price)`);
    } else {
      // No provider we can reach estimates a declare. Bound it by class size instead: about
      // 1.05M L2 gas per KB of Sierra JSON was the cost of a mainnet declare in October 2026;
      // the bound is 4M per KB (a 321 KB class used 2.85M per KB) and the chain charges what it uses.
      const block = (await provider.getBlockWithTxHashes('latest')) as any;
      const price = (p: { price_in_fri: string }) => (BigInt(p.price_in_fri) * 3n) / 2n;
      const kb = BigInt(Math.ceil(JSON.stringify(contract).length / 1024));
      resourceBounds = {
        l1_gas: { max_amount: 100_000n, max_price_per_unit: price(block.l1_gas_price) },
        l2_gas: { max_amount: kb * 4_000_000n, max_price_per_unit: price(block.l2_gas_price) },
        l1_data_gas: { max_amount: 200_000n, max_price_per_unit: price(block.l1_data_gas_price) },
      };
      console.log(`${name}: ${kb} KB, declare bounded at ${Number(kb * 4_000_000n * BigInt(block.l2_gas_price.price_in_fri) * 3n / 2n) / 1e18} STRK`);
    }
    ({ class_hash, transaction_hash } = await deployer.declare({ contract, casm }, { ...details, resourceBounds }));
  }
  if (transaction_hash) await record(`declare ${name} (class ${class_hash})`, transaction_hash);
  else console.log(`${name} already declared: ${class_hash}`);
  state.classes = { ...(state.classes ?? {}), [name]: class_hash };
  await save();
  return class_hash;
}

const account = () => state.account!;
const call = (contractAddress: string, entrypoint: string, calldata: string[] = []): Call => ({ contractAddress, entrypoint, calldata });
const owner = () => new Account({ provider, address: account(), signer: OWNER_KEY });
const passkeyOwner = () => new Account({ provider, address: account(), signer: new EnvelopeSigner((h) => envelope(1, KIND_WEBAUTHN, webauthnPayload(h, ownerPasskeyPriv))) });
const walletOwner = () => new Account({ provider, address: account(), signer: new EnvelopeSigner((h) => envelope(2, KIND_WALLET, walletPayload(account(), h))) });
const view = async (entrypoint: string, calldata: string[] = []) => provider.callContract({ contractAddress: account(), entrypoint, calldata });
const acceptanceHash = async () => { const [anchor] = await view('get_owners_anchor'); return poseidon([shortStringFelt('StarkNet Message'), shortStringFelt('accept_ownership'), account(), anchor]); };
const ping = () => call(state.target!, 'ping');
/// One hundredth of a cent of STRK, so the evidence moves value and not only state.
const tinyTransfer = (to: string) => call(STRK_TOKEN, 'transfer', [to, felt(10n ** 13n), '0x0']);

switch (phase) {
  case 'registry': {
    const classHash = await declareClass('JwkRegistry');
    const salt = '0x6a776b5f72656769737472795f76315f31'; // hex("jwk_registry_v1_1"), as Kamui's deploy script
    const address = hash.calculateContractAddressFromHash(salt, classHash, [DEPLOYER], 0);
    const exists = await provider.getClassHashAt(address).then(() => true, () => false);
    if (!exists) {
      const { transaction_hash } = await deployer.deployContract({ classHash, constructorCalldata: [DEPLOYER], salt, unique: false }, details);
      await record(`deploy JwkRegistry at ${address} (owner: the deployer; not initialized)`, transaction_hash);
    } else console.log(`registry already at ${address}`);
    state.classes = { ...(state.classes ?? {}), JwkRegistryAddress: address };
    await save();
    console.log(`pin ${address} as JWK_REGISTRY_ADDRESS in src/social/component.cairo, rebuild, then run declare`);
    break;
  }
  case 'declare': {
    // `declare DevAccount` declares that class only; without names, the whole set (already-declared classes are skipped).
    const named = process.argv.slice(3);
    for (const name of named.length ? named : ['WebAuthnP256Verifier', 'StarkSnip12Verifier', 'EIP191Secp256k1Verifier', 'DevAccount', 'KamuiAccount', 'Target']) await declareClass(name);
    break;
  }
  case 'declare-verifiers': {
    // The three shipped verifier classes and the registry administrator class for the Foundation's
    // KMS key.
    for (const name of ['WebAuthnP256Verifier', 'StarkSnip12Verifier', 'EIP191Secp256k1Verifier', 'KmsK1Admin']) await declareClass(name);
    break;
  }
  case 'deploy': {
    if (state.account) throw new Error(`already deployed at ${state.account}`);
    const salt = felt(BigInt(Date.now()));
    const target = await deployer.deployContract({ classHash: state.classes!.Target, constructorCalldata: [], salt }, details);
    await record('deploy Target (a contract to call)', target.transaction_hash);
    state.target = target.contract_address;
    const acct = await deployer.deployContract({ classHash: state.classes!.DevAccount, constructorCalldata: [ec.starkCurve.getStarkKey(OWNER_KEY)], salt }, details);
    await record('deploy DevAccount (production owners, sessions, guardians; plain-key bootstrap)', acct.transaction_hash);
    state.account = acct.contract_address;
    await save();
    const fund = await deployer.execute(call(STRK_TOKEN, 'transfer', [state.account, felt(STRK), '0x0']), details);
    await record('fund the account with 1 STRK', fund.transaction_hash);
    break;
  }
  case 'balance': {
    // The deployer's and the account's STRK, before a phase that spends.
    for (const [who, address] of [['deployer', DEPLOYER], ...(state.account ? [['account', state.account]] : [])] as const) {
      const [low] = await provider.callContract(call(STRK_TOKEN, 'balanceOf', [address]));
      console.log(`${who} ${address}: ${(Number(BigInt(low!)) / 1e18).toFixed(3)} STRK`);
    }
    break;
  }
  case 'fund': {
    const amount = BigInt(process.argv[3] ?? '20') * STRK;
    const tx = await deployer.execute(call(STRK_TOKEN, 'transfer', [account(), felt(amount), '0x0']), details);
    await record(`fund the account with ${Number(amount) / 1e18} STRK for its fees`, tx.transaction_hash);
    break;
  }
  case 'owners': {
    await record('STARK owner: transfer 0.00001 STRK and ping', (await owner().execute([tinyTransfer(DEPLOYER), ping()], details)).transaction_hash, account());
    const acc1 = webauthnPayload(await acceptanceHash(), ownerPasskeyPriv);
    await record('STARK owner adds a passkey owner (slot 1)', (await owner().execute(call(account(), 'add_owner_of_kind', [KIND_WEBAUTHN, felt(4), ...ownerPasskeyPubkey, felt(acc1.length), ...acc1]), details)).transaction_hash, account());
    await record('passkey owner: transfer 0.00001 STRK and ping (self-paid)', (await passkeyOwner().execute([tinyTransfer(DEPLOYER), ping()], details)).transaction_hash, account());
    const nonce = felt(BigInt(Date.now()));
    const validUntil = Math.floor(Date.now() / 1000) + 3600;
    const oe = outsideExecution.getTypedData(chainId, { caller: ANY_CALLER, execute_after: 0, execute_before: validUntil }, nonce, [ping()], OutsideExecutionVersion.V2);
    const sig = envelope(1, KIND_WEBAUTHN, webauthnPayload(typedData.getMessageHash(oe, account()), ownerPasskeyPriv));
    await record('passkey owner: sponsored ping through execute_from_outside_v2 (relayer pays)', (await deployer.execute(call(account(), 'execute_from_outside_v2', [ANY_CALLER, nonce, '0x0', felt(validUntil), '0x1', state.target!, hash.getSelectorFromName('ping'), '0x0', felt(sig.length), ...sig]), details)).transaction_hash, account());
    const walletPubkey = [ec.starkCurve.getStarkKey(WALLET_KEY), WALLET_ADDRESS];
    const acc2 = walletPayload(account(), await acceptanceHash());
    await record('passkey owner adds a Starknet wallet co-owner (slot 2, STARK_SNIP12)', (await passkeyOwner().execute(call(account(), 'add_owner_of_kind', [KIND_WALLET, felt(2), ...walletPubkey, felt(acc2.length), ...acc2]), details)).transaction_hash, account());
    await record('Starknet wallet owner: ping (wallet_signTypedData approval)', (await walletOwner().execute(ping(), details)).transaction_hash, account());
    const sessionValid = Math.floor(Date.now() / 1000) + 30 * 86400;
    state.ops = { ...(state.ops ?? {}), sessionValidUntil: String(sessionValid) };
    await record('passkey owner approves a scoped session (ping on Target, 20 calls, fee cap 1 STRK)', (await passkeyOwner().execute(call(account(), 'add_or_update_scoped_session_key', [ec.starkCurve.getStarkKey(SESSION_KEY), felt(sessionValid), '20', felt(STRK), '1', state.target!, hash.getSelectorFromName('ping')]), details)).transaction_hash, account());
    const session = new Account({ provider, address: account(), signer: new SessionSigner(sessionValid) });
    await record('session: first self-paid ping (1 storage write)', (await session.execute(ping(), details)).transaction_hash, account());
    await record('session: second self-paid ping (0 storage writes)', (await session.execute(ping(), details)).transaction_hash, account());
    const [nonceBase] = await view('get_session_nonce_base', [ec.starkCurve.getStarkKey(SESSION_KEY)]);
    const oe2 = outsideExecution.getTypedData(chainId, { caller: ANY_CALLER, execute_after: 0, execute_before: sessionValid }, nonceBase, [ping()], OutsideExecutionVersion.V2);
    const ssig = sessionSignature(typedData.getMessageHash(oe2, account()), sessionValid);
    await record('session: sponsored ping (relayer pays, 1 storage write: the SNIP-9 nonce)', (await deployer.execute(call(account(), 'execute_from_outside_v2', [ANY_CALLER, nonceBase, '0x0', felt(sessionValid), '0x1', state.target!, hash.getSelectorFromName('ping'), '0x0', felt(ssig.length), ...ssig]), details)).transaction_hash, account());
    break;
  }
  case 'sessions-rest': {
    // The rest of the owners phase after its first session transaction. Steps already recorded
    // are skipped, so the phase can be rerun after a rate limit.
    const sessionValid = Number(state.ops!.sessionValidUntil);
    const session = new Account({ provider, address: account(), signer: new SessionSigner(sessionValid) });
    const done = (label: string) => state.rows.some((r) => r.label === label);
    if (!done('session: second self-paid ping (0 storage writes)')) {
      await record('session: second self-paid ping (0 storage writes)', (await session.execute(ping(), details)).transaction_hash, account());
    }
    const [nonceBase] = await view('get_session_nonce_base', [ec.starkCurve.getStarkKey(SESSION_KEY)]);
    const oe2 = outsideExecution.getTypedData(chainId, { caller: ANY_CALLER, execute_after: 0, execute_before: sessionValid }, nonceBase, [ping()], OutsideExecutionVersion.V2);
    const ssig = sessionSignature(typedData.getMessageHash(oe2, account()), sessionValid);
    await record('session: sponsored ping (relayer pays, 1 storage write: the SNIP-9 nonce)', (await deployer.execute(call(account(), 'execute_from_outside_v2', [ANY_CALLER, nonceBase, '0x0', felt(sessionValid), '0x1', state.target!, hash.getSelectorFromName('ping'), '0x0', felt(ssig.length), ...ssig]), details)).transaction_hash, account());
    break;
  }
  case 'evm-owner': {
    // The EIP191_SECP256K1 verifier is built into the class, so an Ethereum wallet becomes a
    // co-owner the way a Starknet wallet does: it signs the acceptance, an owner adds it, and
    // from then on its personal_sign over a transaction hash is a valid signature of the account.
    // Resumable: when an earlier run added the key (state.ops.evmSlot) and that slot still holds it,
    // the add is skipped and only the Ethereum-signed transaction is sent; when that one is recorded
    // too, nothing is sent.
    const pubkey = evmPubkeyFelts(evmPub);
    const holdsEvmKey = async (slot: number) => {
      const [kind, len, ...key] = await view('get_owner_at', [String(slot)]);
      return BigInt(kind!) === BigInt(KIND_EVM) && BigInt(len!) === BigInt(pubkey.length) && pubkey.every((f, i) => key[i] !== undefined && BigInt(key[i]!) === BigInt(f));
    };
    let slot = Number(state.ops?.evmSlot ?? -1);
    if (slot >= 0 && (await holdsEvmKey(slot))) {
      console.log(`the Ethereum wallet is already owner ${slot}; skipping the add`);
    } else {
      slot = 0;
      while (BigInt((await view('get_owner_at', [String(slot)]))[0]!) !== 0n) slot++;
      const acc = evmPayload(await acceptanceHash());
      await record(`STARK owner adds an Ethereum wallet co-owner (slot ${slot}, EIP191_SECP256K1, ${evmAddressOf(evmPub)})`, (await owner().execute(call(account(), 'add_owner_of_kind', [KIND_EVM, felt(4), ...pubkey, felt(acc.length), ...acc]), details)).transaction_hash, account());
      state.ops = { ...(state.ops ?? {}), evmSlot: String(slot) };
      await save();
    }
    const evmLabel = 'Ethereum wallet owner: transfer 0.00001 STRK and ping (personal_sign over the transaction hash)';
    if (state.rows.some((r) => r.label === evmLabel)) {
      console.log('the Ethereum wallet already signed its transaction; nothing to send');
      break;
    }
    const evmOwner = new Account({ provider, address: account(), signer: new EnvelopeSigner((h) => envelope(slot, KIND_EVM, evmPayload(h))) });
    await record(evmLabel, (await evmOwner.execute([tinyTransfer(DEPLOYER), ping()], details)).transaction_hash, account());
    break;
  }
  case 'wallet-session': {
    // The Starknet wallet co-owner approves a session itself (the M1 proof "Bramble approves a
    // session as co-owner"), for a second session key.
    const key2 = num.toHex(BigInt(derive('session-2')) % ec.starkCurve.Point.Fn.ORDER);
    const validUntil = Math.floor(Date.now() / 1000) + 30 * 86400;
    const tx = await walletOwner().execute(call(account(), 'add_or_update_scoped_session_key', [ec.starkCurve.getStarkKey(key2), felt(validUntil), '10', felt(STRK), '1', state.target!, hash.getSelectorFromName('ping')]), details);
    await record('Starknet wallet co-owner approves a scoped session (wallet_signTypedData approval of the self-call)', tx.transaction_hash, account());
    break;
  }
  case 'guardians-propose': {
    const g1 = ec.starkCurve.getStarkKey(GUARDIAN_KEY);
    const r1 = await owner().execute(call(account(), 'propose_add_guardian', [KIND_STARK, '1', g1, '1']), details);
    await record('propose guardian 1 (a STARK key, weight 1), 48h timelock', r1.transaction_hash, account());
    const r2 = await owner().execute(call(account(), 'propose_add_guardian', [KIND_WEBAUTHN, '4', ...passkeyPubkey, '1']), details);
    await record('propose guardian 2 (the passkey, weight 1), 48h timelock', r2.transaction_hash, account());
    // Op ids come from the OpProposed events.
    const ids: string[] = [];
    for (const tx of [r1.transaction_hash, r2.transaction_hash]) {
      const receipt = (await provider.waitForTransaction(tx)) as any;
      const ev = receipt.events.find((e: any) => BigInt(e.from_address) === BigInt(account()) && e.keys.length >= 3);
      ids.push(ev.keys[1]);
    }
    state.ops = { ...(state.ops ?? {}), addGuardian1: ids[0], addGuardian2: ids[1] };
    await save();
    console.log('execute after 48 hours with: bun run mainnet-proof.ts guardians-execute');
    break;
  }
  case 'guardians-execute': {
    const g1 = ec.starkCurve.getStarkKey(GUARDIAN_KEY);
    await record('execute: guardian 1 added', (await deployer.execute(call(account(), 'execute_add_guardian', [state.ops!.addGuardian1, KIND_STARK, '1', g1, '1']), details)).transaction_hash, account());
    await record('execute: guardian 2 added (threshold becomes 1, set by the first guardian)', (await deployer.execute(call(account(), 'execute_add_guardian', [state.ops!.addGuardian2, KIND_WEBAUTHN, '4', ...passkeyPubkey, '1']), details)).transaction_hash, account());
    const th = await owner().execute(call(account(), 'propose_guardian_threshold', ['2']), details);
    await record('propose threshold 2 of 2, 48h timelock', th.transaction_hash, account());
    const receipt = (await provider.waitForTransaction(th.transaction_hash)) as any;
    state.ops!.threshold = receipt.events.find((e: any) => BigInt(e.from_address) === BigInt(account()) && e.keys.length >= 3).keys[1];
    await save();
    break;
  }
  case 'threshold-execute': {
    await record('execute: threshold 2 of 2', (await deployer.execute(call(account(), 'execute_guardian_threshold', [state.ops!.threshold, '2']), details)).transaction_hash, account());
    break;
  }
  case 'recovery-start':
  case 'recovery-restart': {
    // The evidence must show a recovery under the final threshold: executing the threshold
    // afterwards would cancel it (this happened on 6 December; the restart of 8 December is the
    // one that counts).
    const [threshold] = await view('get_guardian_threshold');
    if (BigInt(threshold) !== 2n) throw new Error(`threshold is ${BigInt(threshold)}; run threshold-execute first`);
    const newKey = ec.starkCurve.getStarkKey(NEW_DEVICE_KEY);
    const expiresAt = Math.floor(Date.now() / 1000) + 3600;
    const [h] = await view('guardian_recovery_hash', [KIND_STARK, '1', newKey, felt(expiresAt)]);
    const a1 = starkPayload(GUARDIAN_KEY, h);
    const a2 = webauthnPayload(h);
    const approvals = ['2', '0', felt(a1.length), ...a1, '1', felt(a2.length), ...a2];
    await record(`${phase}: two guardians approve a recovery onto a new device key (7-day delay)`, (await deployer.execute(call(account(), 'initiate_guardian_recovery', [KIND_STARK, '1', newKey, felt(expiresAt), ...approvals]), details)).transaction_hash, account());
    break;
  }
  case 'recovery-cancel': {
    await record('the owner cancels the pending recovery at once (veto)', (await owner().execute(call(account(), 'cancel_guardian_recovery'), details)).transaction_hash, account());
    break;
  }
  case 'recovery-finalize': {
    const newKey = ec.starkCurve.getStarkKey(NEW_DEVICE_KEY);
    await record('anyone finalizes after 7 days: the new device key is an owner, every session is revoked', (await deployer.execute(call(account(), 'finalize_guardian_recovery', [KIND_STARK, '1', newKey]), details)).transaction_hash, account());
    const recovered = new Account({ provider, address: account(), signer: NEW_DEVICE_KEY });
    await record('the recovered key signs a transaction', (await recovered.execute(ping(), details)).transaction_hash, account());
    break;
  }
  case 'refresh-writes': {
    // Re-measure the account writes of every recorded transaction that could touch the account
    // (everything after the registry and the declares), through whatever this provider serves.
    const skip = new Set(['registry', 'declare', 'declare-verifiers']);
    const runTxs = new Set(state.rows.map((r) => num.toHex(BigInt(r.tx))));
    for (const row of state.rows) {
      if (skip.has(row.phase)) continue;
      const receipt = (await provider.getTransactionReceipt(row.tx)) as any;
      const before = row.writes;
      row.writes = await accountWrites(row.tx, account(), receipt.block_number, runTxs);
      console.log(`${row.label}: ${before ?? 'blank'} -> ${row.writes ?? 'blank'}`);
    }
    await save();
    break;
  }
  default:
    throw new Error(`unknown phase ${phase}`);
}

// Rewrite the evidence document from the state.
const lines = [
  THIRD ? '# An Ethereum wallet as owner, on Starknet mainnet' : SECOND ? '# The final M1 class on Starknet mainnet' : '# Milestone 1 on Starknet mainnet',
  '',
  THIRD
    ? 'The DevAccount class was declared again on 14 December 2026 from `main` (the class of 10 December predates PR #95, which made `EIP191_SECP256K1` a built-in owner kind). This is a third account, of that class: its STARK owner adds an Ethereum key as a co-owner under the built-in kind, the key having signed the acceptance with `personal_sign`, and the Ethereum key then signs a transaction of its own (EIP-191 over the transaction hash, verified through the secp256k1 syscall). This is the M2 evidence for "an EVM wallet as owner"; the wallet a user would connect (MetaMask, Rabby) produces the same signatures. The test transfers are a hundredth of a cent; the account was funded with 6 STRK for its fees, and fees are what the account or the deployer paid.'
    : SECOND
    ? 'The KamuiAccount and DevAccount classes were redeclared on 10 December 2026 with the fixes from the review of PR #50 (the hashes in `mainnet-proof.md`). This is a second account, of the redeclared DevAccount class, taken through the owner and session phases again; the first account keeps its guardian recovery running in `mainnet-proof.md`. Same script, same amounts.'
    : 'Every transaction below is on Starknet mainnet, sent by `scripts/mainnet-proof.ts` with amounts of a hundredth of a cent or less. Fees are what the account under test or the relayer paid. The account below is of the DevAccount class declared on 1 December; the class redeclared on 10 December with the review fixes is exercised by a second account in `mainnet-proof-final-class.md`.',
  '',
  state.classes ? '## Classes\n\n| Class | Hash |\n|---|---|\n' + Object.entries(state.classes).map(([k, v]) => `| ${k} | \`${v}\` |`).join('\n') : '',
  '',
  state.account ? `Account under test: \`${state.account}\` (DevAccount: the production owner set, sessions, spending policies, registry and guardians, bootstrapped with a plain key because a KamuiAccount needs a login proof, a pepper service and a mainnet JwkRegistry to get its first owner).` : '',
  '',
  '## Transactions',
  '',
  'Account writes are the storage entries of the account under test changed by the transaction: from the transaction trace when the provider serves a state diff, otherwise from the state update of the block, which is the same number while no other transaction of this run is in that block (the script checks). A blank cell means neither was available, not zero writes; `refresh-writes` re-measures every row.',
  '',
  '| Phase | What | Tx | Account writes | L2 gas | Fee (STRK) |',
  '|---|---|---|---:|---:|---:|',
  ...state.rows.map((r) => `| ${r.phase} | ${r.label} | [${r.tx.slice(0, 10)}...](https://voyager.online/tx/${r.tx}) | ${r.writes ?? ''} | ${r.l2Gas ?? ''} | ${r.feeStrk ?? ''} |`),
  '',
];
await Bun.write(DOC, lines.join('\n'));
console.log(`wrote ${DOC}`);
