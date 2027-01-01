import { generateKeyPairSync, sign } from 'node:crypto';
import { installProverFake } from './prover-fake';
// Fakes for everything outside the keychain, installed on a browser context with network
// interception: a chain with one account, the backend's /recover and /sponsor, the session
// registry, the pepper service, and the Google and Apple sign-in pages. The keychain's own server, page, storage and content
// security policy are the real ones.
import { expect, type BrowserContext, type Locator, type Page, type Route } from '@playwright/test';
import { createPublicKey, createHash, verify as verifyWithKey } from 'node:crypto';
import { ec, hash } from 'starknet';
import { ACCOUNT_CLASS_MAGIC, CLASS_LIST_ADDRESSES, GUARDIAN_ADD_TIMELOCK_SECONDS, GUARDIAN_FINALIZE_WINDOW_SECONDS, GUARDIAN_RECOVERY_DELAY_SECONDS, MAX_OWNERS, OWNER_ENVELOPE_TAG, OWNER_KINDS, accountAddressFromLogin, guardianOpId, newOwnerMessageHash, ownerCommitment, ownerKey, pendingLiveStorageKey, registryMessageHash, type RegistryAction } from '../../sdk/src';
import { identity } from '../../sdk/src/address';
import { PENDING_RECOVERY_CLASSES } from '../../sdk/src/pending-recovery';

export const KEYCHAIN = 'http://localhost:5183';
export const RPC = 'http://localhost:5184';
export const PEPPER_SERVICE = 'http://localhost:5185';
export const CLASS_HASH = '0x617c76d33e18b19a99a49333a9af850dddd6e790cddaf83ec20d11840b3a2a8';
export const CHAIN_ID = '0x534e5f5345504f4c4941';
export const PEPPER = '0x1234';
export const CLAIMS = { iss: 'https://accounts.google.com', aud: 'test-client', sub: 'user-1' };
export const ACCOUNT = accountAddressFromLogin(CLASS_HASH, CLAIMS, PEPPER);
/** The same person signing in with Apple is another user, with another account. */
export const APPLE_CLAIMS = { iss: 'https://appleid.apple.com', aud: 'test-apple-client', sub: 'apple-user-1' };
/** Discord is offered only in the run of tests/discord.spec.ts (KAMUI_TEST_DISCORD in playwright.config.ts). */
export const DISCORD_CLAIMS = { iss: 'https://discord.com', aud: 'test-discord-client', sub: 'discord-user-1' };
export const DISCORD_ACCOUNT = accountAddressFromLogin(CLASS_HASH, DISCORD_CLAIMS, PEPPER);
/** Facebook too, in the same run: tests/facebook.spec.ts. */
export const FACEBOOK_CLAIMS = { iss: 'https://www.facebook.com', aud: '1111111111111111', sub: '122000000000000001' };
export const FACEBOOK_ACCOUNT = accountAddressFromLogin(CLASS_HASH, FACEBOOK_CLAIMS, PEPPER);
/** And Twitch: tests/twitch.spec.ts. */
export const TWITCH_CLAIMS = { iss: 'https://id.twitch.tv/oauth2', aud: 'test-twitch-client', sub: '713936733' };
export const TWITCH_ACCOUNT = accountAddressFromLogin(CLASS_HASH, TWITCH_CLAIMS, PEPPER);
export const APPLE_ACCOUNT = accountAddressFromLogin(CLASS_HASH, APPLE_CLAIMS, PEPPER);
/** A class the test server still serves but no longer creates (KAMUI_LEGACY_ACCOUNT_CLASS_HASHES in playwright.config.ts). */
export const LEGACY_CLASS_HASH = '0x10af11fa59a86e922eb295d89e70b49f98ef23a5afdab11ba0fa25b0e6152d0';
/** The Google user's account under the legacy class: the one a move starts from. */
export const LEGACY_ACCOUNT = accountAddressFromLogin(LEGACY_CLASS_HASH, CLAIMS, PEPPER);
/** The tokens the test server lists for a move: the shared default, STRK and ETH. */
export const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
export const ETH = '0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7';

/**
 * How long a wait for the account page after a whole sign-in may take. The 5 s default of
 * `expect` covers one page step; a sign-in is many: the callback page loads, then the pepper
 * request, the fake proof, the relay, the status polls (POLL_MS) and the account page's chain
 * reads, about 25 requests that the test worker answers through `context.route`. With four
 * workers on a CI runner this measured 4.8 s, so 5 s failed on load alone (keychain-tests run
 * 49558958762). A sign-in that is stuck still fails here, well inside the 30 s test timeout.
 */
export const signingIn = { timeout: 15_000 };

const selector = (name: string) => BigInt(hash.getSelectorFromName(name));
const hex = (value: bigint | number) => `0x${BigInt(value).toString(16)}`;
const same = (a: string, b: string) => BigInt(a) === BigInt(b);
const shortStringFelt = (text: string) => '0x' + Buffer.from(text).toString('hex');

export type FakePolicy = { maxPerCall: bigint; maxPerWindow: bigint; windowSeconds: bigint };
export type FakeSession = {
  validUntil: bigint;
  maxCalls: bigint;
  maxFee: bigint;
  /** What the session may call: contract and selector. */
  scope: { to: bigint; selector: bigint }[];
  /** Spending policies by token address. */
  policies: Map<bigint, FakePolicy>;
};

/** An owner of another kind than a Stark key: a passkey, listed under its commitment. */
export type KindOwner = { kind: string; pubkey: string[] };

export type World = {
  deployed: boolean;
  /** Whether the Google user's account on the legacy class exists. It has its own Stark owners (`legacyOwners`) and anchor. */
  legacyDeployed: boolean;
  /** The legacy account's owners anchor. It is its own contract: a fresh account on the current class starts at anchor 0 whatever happened to it. */
  legacyAnchor: bigint;
  /** The legacy account's Stark device keys: its own list, so a key added to one account is not an owner of the other. */
  legacyOwners: string[];
  /** Token balances: by token address, then by holder. `balance_of` answers from here and `transfer` moves within it. */
  balances: Map<bigint, Map<bigint, bigint>>;
  /** Stark device keys, as `get_owners` lists them. */
  owners: string[];
  /** Owners of other kinds, listed after the Stark keys. */
  kindOwners: KindOwner[];
  anchor: bigint;
  epoch: number;
  sessions: Map<string, FakeSession>;
  /** Contracts that answer `symbol()` and `decimals()`, by address. Anything else is not a token. */
  tokens: Map<bigint, FakeToken>;
  /** What the keychain asked the outside world to do. */
  recoverRequests: any[];
  sponsorRequests: { endpoint: string; account: string; nonce: string; calls: { to: string; selector: bigint; data: string[] }[]; signature: string[] }[];
  /** Outside-execution nonces the account has taken, as `is_valid_outside_execution_nonce` reports them. */
  usedNonces: Set<string>;
  pepperRequests: any[];
  /** Every signature the account was asked about (`is_valid_signature`). */
  signatureChecks: { hash: string; signature: string[] }[];
  issuerVisits: number;
  /** The hash the registry holds for Discord's key. */
  discordKeyHash?: string;
  /** The query of each visit to Apple's sign-in page. */
  appleVisits: Record<string, string>[];
  /** Make the next /sponsor fail with this error. */
  sponsorError?: string;
  /** Kamui's budget is spent: every /sponsor is refused with this code, and the wait in seconds. */
  budgetSpent?: { code: string; retryAfter: number };
  /** Transactions the account sent itself (`starknet_addInvokeTransaction`), and how often a fee was asked for. */
  ownTransactions: { sender: string; signature: string[]; maxFee: bigint; tip: bigint; nonce?: string; calls: { to: string; selector: bigint; data: string[] }[] }[];
  feeEstimates: number;
  /** The next transaction the account sends itself is applied, and its answer lost. */
  ownTransactionUncertain?: boolean;
  /**
   * The next /sponsor answers 502 WALLET_SUBMISSION_UNCERTAIN: after sending the transaction all
   * the same (`applied`), or without having sent it (`dropped`).
   */
  sponsorUncertain?: 'applied' | 'dropped' | 'pending';
  /**
   * With `pending`, the transaction the relayer took but the network has not taken yet: its nonce
   * is spoken for, so another copy is refused at preflight, and `landPending` puts it on chain.
   */
  pendingSponsored?: { nonce: string; calls: { to: string; selector: bigint; data: string[] }[]; account?: string };
  /** Every /sponsor waits this long before doing anything, so a page can be closed meanwhile. */
  sponsorDelayMs?: number;
  /** Apple answers with this error instead of a token. */
  appleError?: string;
  /** Google's page sets Cross-Origin-Opener-Policy, which cuts a popup off from the page that opened it. */
  issuerIsolatesOpener?: boolean;
  /** The pepper service answers 503. */
  pepperDown?: boolean;
  /** What the pepper service answers instead of PEPPER, as after a change of its key. */
  pepper?: string;
  /** When set, only this address is deployed; every other address is "Contract not found". */
  onlyDeployed?: string;
  /** The account deployed with the legacy class was upgraded in place to the current one. */
  legacyUpgraded?: boolean;
  /** The version `account_class_version` answers. Unset: the class has no such entry point, as the first classes. */
  classVersion?: number;
  /** When the class list lets accounts move from the legacy class to the current one. Unset: the move is not listed. */
  upgradeListedAt?: number;
  /** The `UpgradeProposed` events, oldest first. */
  upgradeEvents: { opId: string; newClass: string; data: string[]; transactionHash: string }[];
  /** Calldata of the transactions `starknet_getTransactionByHash` knows. */
  transactions: Map<string, string[]>;
  /** Every request to /api/wallet/upgrade/execute. */
  upgradeExecutions: any[];
  /** The node cannot say whether any address is deployed: `starknet_getClassHashAt` fails with an error that is not "Contract not found". */
  classHashUnreadable?: boolean;
  /** The node cannot read the account's owners: `get_owners` and `get_owner_at` fail. */
  ownersUnreadable?: boolean;
  /** Tokens whose `balance_of` fails, as a node that rate-limits the read would. */
  balancesUnreadable?: Set<bigint>;
  /** NFT contracts: they answer `supports_interface` for ERC-721 and have no `decimals()`. */
  nfts?: Set<bigint>;
  /** NFT collections, by address: who holds how much of each id. */
  collections?: Map<bigint, FakeCollection>;
  /** Contracts no call to which gets an answer, as when the node is down. */
  unreadableContracts?: Set<bigint>;
  /** The session registry's records, by session key (hex without leading zeros). */
  registry: Map<string, any>;
  /** Every request the registry got, accepted or not. */
  registryRequests: { action: RegistryAction; body: any }[];
  /** The registry has no room for another record: a new one is answered 409 REGISTRY_FULL. */
  registryFull?: boolean;
  /** The registry answers 503. */
  registryDown?: boolean;
  /** Override the EIP-191 lookup for a legacy account or an RPC failure. */
  eip191Lookup?: 'unavailable' | 'failed';
  /** Timelocked proposals by op id (hex), as `get_pending_op` answers. */
  pendingOps: Map<string, FakePendingOp>;
  proposalCount: number;
  /** The owner set generation: every owner change bumps it, and proposals from an older one are dead. */
  generation: number;
  /** Wallet account contracts on the fake chain: address to the Stark public key `get_owner` answers. */
  walletContracts: Map<bigint, string>;
  /** Proposals made while this is set are executable at once, as if 48 hours had passed. */
  timelockElapsed?: boolean;
  /** Guardians by slot (a removed one leaves a hole, as on chain), the threshold, the recovery nonce and the recovery in flight. */
  guardians: ({ kind: string; pubkey: string[]; weight: number } | undefined)[];
  guardianThreshold: number;
  recoveryNonce: number;
  lastInitiatedAt: number;
  pendingRecovery?: { readyAt: number; newKind: string; newCommitment: string; newPubkey?: string[]; active: boolean };
  /** What /api/health/api answers for `wallet`: false as when the API's wallet budget is zero. */
  walletChangesPaid?: boolean;
  /** What it answers for `sponsor_without_credential`: false as on a hosted deployment. */
  oneOffsPaid?: boolean;
  /** How many receipt reads still answer PRE_CONFIRMED though the status read says accepted: a node behind the one that gave the status. */
  laggingReceipts?: number;
  /** How many times each read pinned to the newest block (`getNonce`, `get_key`) still answers "Block not found": a node behind the one that gave the block. */
  laggingBlocks?: { nonce: number; key: number };
  /** Every request to /api/recovery/guardian, accepted or not. */
  guardianRecoveryRequests: any[];
  /** A recovery started while this is set is finalizable at once, as if seven days had passed. */
  recoveryDelayElapsed?: boolean;
  /** The relay starts the next initiation on chain but its answer is lost (a 502), as if the network dropped it. */
  initiationAnswerLost?: boolean;
  /** The relay sends the next initiation but its answer is lost (a 502) before it lands; `landHeldInitiation` lands it later. */
  initiationHeld?: boolean;
  heldInitiation?: any;
  /** Seconds added to the latest block's timestamp, to move the chain past an approval's expiry. */
  chainTimeOffset?: number;
  /** A recovery started by a sign-in in another app, as the account stores it; the legacy account has its own. */
  pendingOverride?: FakeOverride;
  legacyPendingOverride?: FakeOverride;
  /** The waiting period for sign-ins, in seconds, and the change asked for. Unset: the class has none, as before version 2. */
  loginDelay?: { delay: number; next?: { delay: number; at: number } };
  /** The node answers no call to the account. */
  unreadableAccount?: boolean;
  /** Every request to /api/recovery/login. */
  finishLoginRequests: any[];
  /** What the JWK registries answer for `revocation_count`. */
  revocationCount: number;
  /** The node cannot read a pending recovery, or answers it this late. */
  recoveryUnreadable?: boolean;
  recoveryDelayMs?: number;
  /** The class the node reports for the account, when it is not the one it was created with. */
  reportedClass?: string;
  /** Runs once, right before the next sponsored transaction is applied: something else lands first. */
  beforeSponsored?: () => void;
  /** Runs once, in the block of the next sponsored transaction and before it. */
  inSameBlock?: () => void;
  /** The latest block, and the anchor and the count of changes each earlier block ended with. */
  block: number;
  anchorHistory: { until: number; anchor: bigint; generation: number }[];
  /** While a transaction is applied: its changes share one block. */
  blockOpen?: boolean;
  /** What each transaction hash was last used for: its block, and its events about the owners. */
  receipts: Map<string, { block: number; events: unknown[] }>;
  /** The node that answers the check for pending recoveries is behind: it answers from this earlier world. */
  behind?: World;
  /** How many reads at the latest block, by its number, still fail: that node does not have it yet. */
  missingBlockReads?: number;
  /** Reads at a block by its number get no answer. */
  blockReadsHeld?: boolean;
};

/** A token contract, as its own `symbol` and `decimals` describe it. */
export type FakeToken = { symbol: string; decimals: number };

/** An NFT collection. `holdings` is by holder, then by id; every id in it was once received in a standard event. */
export type FakeCollection = {
  name: string[];
  standard: 'erc721' | 'erc1155';
  holdings: Map<bigint, Map<bigint, bigint>>;
  /** Ids whose transfer event is missing, as in an older contract. */
  unannounced?: Set<bigint>;
  /** It takes a transfer and changes nothing. */
  ignoresTransfers?: boolean;
};

/** `count` is the registry's revocation count when it started. `isLogin`: a sign-in that waits, on version 2 of the class. */
export type FakeOverride = { readyAt: number; newKey: string; count: number; isLogin?: boolean };

/** Lands the initiation `initiationHeld` kept back, as the account would if it is still valid then. */
export function landHeldInitiation(world: World): void {
  const body = world.heldInitiation;
  world.heldInitiation = undefined;
  if (!body || world.pendingRecovery?.active || Math.floor(Date.now() / 1000) + (world.chainTimeOffset ?? 0) >= body.expiresAt) return;
  startRecovery(world, body);
}

function startRecovery(world: World, body: any): void {
  const now = Math.floor(Date.now() / 1000);
  world.pendingRecovery = { readyAt: world.recoveryDelayElapsed ? now - 1 : now + GUARDIAN_RECOVERY_DELAY_SECONDS, newKind: hex(BigInt(body.newKind)), newCommitment: ownerCommitment(body.newKind, body.newPubkey), newPubkey: body.newPubkey, active: true };
  world.recoveryNonce += 1;
  world.lastInitiatedAt = now;
}

export type FakePendingOp = { kind: string; payload: string; proposedAt: number; validAfter: number; expiresAt: number; executed: boolean; cancelled: boolean; generation: number };

export function newWorld(): World {
  return { deployed: false, legacyDeployed: false, legacyAnchor: 0n, legacyOwners: [], balances: new Map(), owners: [], kindOwners: [], anchor: 0n, epoch: 0, sessions: new Map(), tokens: new Map(), recoverRequests: [], sponsorRequests: [], ownTransactions: [], feeEstimates: 0, usedNonces: new Set(), pepperRequests: [], signatureChecks: [], issuerVisits: 0, appleVisits: [], registry: new Map(), registryRequests: [], pendingOps: new Map(), upgradeEvents: [], transactions: new Map(), upgradeExecutions: [], proposalCount: 0, generation: 0, walletContracts: new Map(), guardians: [], guardianThreshold: 0, recoveryNonce: 0, lastInitiatedAt: 0, guardianRecoveryRequests: [], finishLoginRequests: [], revocationCount: 0, block: 100, anchorHistory: [], receipts: new Map() };
}

/** The world as it is now, for `behind`. */
export const snapshot = (world: World): World => ({ ...world, owners: [...world.owners], pendingRecovery: world.pendingRecovery && { ...world.pendingRecovery }, anchorHistory: [...world.anchorHistory] });

function nextBlock(world: World) {
  world.anchorHistory.push({ until: world.block, anchor: world.anchor, generation: world.generation });
  world.block += 1;
}

/** Applies one transaction in a block of its own, with `first` before it in the same block. */
function inOneBlock(world: World, transaction: string, apply: () => void, first?: () => void) {
  nextBlock(world);
  world.blockOpen = true;
  try {
    first?.();
    const receipt = { block: world.block, events: [] as unknown[] };
    world.receipts.set(transaction, receipt);
    openReceipt = receipt.events;
    apply();
  } finally {
    openReceipt = undefined;
    world.blockOpen = false;
  }
}
let openReceipt: unknown[] | undefined;

/**
 * A change of the owners, with the contract's own anchor (`_changed` in owners.cairo): in the block
 * of the transaction being applied, or in a block of its own.
 */
export function ownersChanged(world: World, change: { what: 'added' | 'removed'; key: string } = { what: 'removed', key: '0xdead' }, keepSessions = false) {
  if (!world.blockOpen) nextBlock(world);
  world.generation += 1;
  world.anchor = BigInt(hash.computePoseidonHashOnElements([shortStringFelt('kamui.owners'), hex(world.anchor), shortStringFelt(change.what), change.key, hex(world.generation)]));
  openReceipt?.push({ from_address: ACCOUNT, keys: [hex(hash.starknetKeccak(change.what === 'added' ? 'OwnerAdded' : 'OwnerRemoved')), change.key], data: [] });
  // A pending recovery was made for the owners before (`after_owners_changed` in account.cairo).
  world.pendingOverride = undefined;
  if (world.pendingRecovery) world.pendingRecovery.active = false;
  if (world.loginDelay) world.loginDelay.next = undefined;
  if (keepSessions) return;
  world.epoch += 1;
  world.sessions.clear();
}

/** Version 2 of the account class on Sepolia (contracts/account-classes-v2.txt); playwright.config.ts serves it. */
export const CLASS_V2 = '0x6976c1714a94a14c464dfc28f6e954391e127761ecf9145ccfb6073c1c671c7';
/** The account runs version 2 of the class, with this waiting period. */
export function runVersion2(world: World, delay = 0) {
  Object.assign(world, { reportedClass: CLASS_V2, classVersion: 2, loginDelay: { delay } });
}

const fixtureRsa = generateKeyPairSync('rsa', {modulusLength:2048});
const fixtureModulus = BigInt('0x' + Buffer.from(fixtureRsa.publicKey.export({format:'jwk'}).n!, 'base64url').toString('hex'));

/** A test issuer token, signed only to exercise real browser RSA witness construction. */
export function token(nonce: string, claims: { iss: string; aud: string | string[]; sub: string } = CLAIMS, key = fixtureRsa.privateKey): string {
  const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const message = `${b64({ alg: 'RS256', kid: 'test' })}.${b64({ ...claims, nonce, iat: now - 5, exp: now + 3600 })}`;
  return `${message}.${sign('RSA-SHA256', Buffer.from(message), key).toString('base64url')}`;
}

/** The fake chain has one account's state, reachable at the Google, the Apple and the legacy-class address. */
const isAccount = (contract: string) => same(contract, ACCOUNT) || same(contract, APPLE_ACCOUNT) || same(contract, DISCORD_ACCOUNT) || same(contract, FACEBOOK_ACCOUNT) || same(contract, TWITCH_ACCOUNT) || same(contract, LEGACY_ACCOUNT);
/** Whether the account at `contract` exists on the fake chain. */
/**
 * Whether a contract exists: the legacy account by its own flag; the Google and Apple accounts and
 * the wallet contracts by `deployed`; any other address, such as a sign-in's address under a class
 * it never used, does not, as on a real chain.
 */
const deployedAt = (world: World, contract: string) => {
  if (same(contract, LEGACY_ACCOUNT)) return world.legacyDeployed;
  return (isAccount(contract) || world.walletContracts.has(BigInt(contract)) || world.tokens.has(BigInt(contract))) && world.deployed;
};
const balanceOf = (world: World, token: bigint, holder: bigint) => world.balances.get(token)?.get(holder) ?? 0n;
/** The owners anchor of the account at `contract`. */
export const anchorOf = (world: World, contract: string) => same(contract, LEGACY_ACCOUNT) ? world.legacyAnchor : world.anchor;
const u256 = (value: bigint) => [hex(value & ((1n << 128n) - 1n)), hex(value >> 128n)];

/** Whether `[r, s]` is the signature of `messageHash` by the key whose public x coordinate is `publicKey`. */
export function signedBy(messageHash: string, r: string, s: string, publicKey: string): boolean {
  for (const bit of [0, 1]) {
    try {
      // @scure/starknet 2 (starknet.js 11) takes the hash as bytes only; a hex string throws.
      const hash = Uint8Array.from(Buffer.from(BigInt(messageHash).toString(16).padStart(64, '0'), 'hex'));
      const point = new ec.starkCurve.Signature(BigInt(r), BigInt(s)).addRecoveryBit(bit).recoverPublicKey(hash);
      if (BigInt(`0x${point.toHex(true).slice(2)}`) === BigInt(publicKey)) return true;
    } catch { /* no point for this recovery bit */ }
  }
  return false;
}

/** The Stark owner keys of the account at `contract`: the legacy account keeps its own list. */
const starkOwnersOf = (world: World, contract?: string) => (contract && same(contract, LEGACY_ACCOUNT) ? world.legacyOwners : world.owners);

/** Every owner by slot: Stark keys first, then the other kinds, as the fake account fills its slots. */
function slots(world: World, contract?: string): { kind: string; pubkey: string[] }[] {
  const legacy = !!contract && same(contract, LEGACY_ACCOUNT);
  return [...starkOwnersOf(world, contract).map((key) => ({ kind: OWNER_KINDS.STARK, pubkey: [key] })), ...(legacy ? [] : world.kindOwners)];
}

/** Cairo's ByteArray felts back to bytes. */
function byteArrayBytes(felts: string[], at: number): { bytes: Buffer; next: number } {
  const full = Number(BigInt(felts[at]!));
  const words = felts.slice(at + 1, at + 1 + full).map((word) => Buffer.from(BigInt(word).toString(16).padStart(62, '0'), 'hex'));
  const pendingLength = Number(BigInt(felts[at + 2 + full]!));
  const pending = pendingLength ? Buffer.from(BigInt(felts[at + 1 + full]!).toString(16).padStart(pendingLength * 2, '0'), 'hex') : Buffer.alloc(0);
  return { bytes: Buffer.concat([...words, pending]), next: at + 3 + full };
}

/**
 * The verifier's checks, as far as the fake needs them: the payload is authenticator data,
 * client data and `(r, s)`; the challenge is the hash; the signature verifies under the owner's
 * P-256 key. UP and UV flags and the low-s rule are checked like the contract does.
 */
export function passkeySigned(messageHash: string, payload: string[], pubkey: string[]): boolean {
  try {
    const auth = byteArrayBytes(payload, 0);
    const client = byteArrayBytes(payload, auth.next);
    const [rl, rh, sl, sh] = payload.slice(client.next).map(BigInt);
    if (payload.length !== client.next + 4) return false;
    if ((auth.bytes[32]! & 0x05) !== 0x05) return false;
    const challenge = Buffer.from(BigInt(messageHash).toString(16).padStart(64, '0'), 'hex').toString('base64url');
    if (client.bytes.toString().slice(36, 79) !== challenge) return false;
    const s = (sh! << 128n) | sl!;
    if (s > 0x7fffffff800000007fffffffffffffffde737d56d38bcf4279dce5617e3192a8n) return false;
    const [xl, xh, yl, yh] = pubkey.map(BigInt);
    const coordinate = (low: bigint, high: bigint) => Buffer.from(((high << 128n) | low).toString(16).padStart(64, '0'), 'hex');
    const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: coordinate(xl!, xh!).toString('base64url'), y: coordinate(yl!, yh!).toString('base64url') }, format: 'jwk' });
    const data = Buffer.concat([auth.bytes, createHash('sha256').update(client.bytes).digest()]);
    const signature = Buffer.concat([coordinate(rl!, rh!), coordinate(sl!, sh!)]);
    return verifyWithKey('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, signature);
  } catch {
    return false;
  }
}

/** The account's answer for an owner envelope: the slot's kind must match and the payload verify. */
function envelopeSigned(world: World, messageHash: string, signature: string[], contract?: string): boolean {
  if (signature.length < 5 || signature.length > 128 || BigInt(signature[0]!) !== BigInt(OWNER_ENVELOPE_TAG)) return false;
  const owner = slots(world, contract)[Number(BigInt(signature[1]!))];
  if (!owner || BigInt(owner.kind) !== BigInt(signature[2]!)) return false;
  const payload = signature.slice(3);
  if (BigInt(owner.kind) === BigInt(OWNER_KINDS.STARK)) return payload.length === 2 && signedBy(messageHash, payload[0]!, payload[1]!, owner.pubkey[0]!);
  if (BigInt(owner.kind) === BigInt(OWNER_KINDS.WEBAUTHN_P256)) return passkeySigned(messageHash, payload, owner.pubkey);
  return false;
}

/** `is_valid_outside_execution_nonce`: true until an outside execution has used the nonce. */
function nonceAvailable(world: World, nonce: string): string {
  return world.usedNonces.has(hex(BigInt(nonce))) ? '0x0' : '0x1';
}

const ERC721_ID = 0x33eb2f84c309543403fd69f0d0f363781ef06ef6faeb0131ff16ea3175bd943n;

/** The class list's `ready_at(from, to)`: it lists the move from the legacy class to the current one. */
const listReadyAt = (world: World, [from, to]: string[]) =>
  same(from!, LEGACY_CLASS_HASH) && same(to!, CLASS_HASH) ? hex(world.upgradeListedAt ?? 0) : '0x0';

const ACCOUNT_INTERFACE = 0x2ceccef7f994940b3962a6c67e0ba4fcd37df7d131417c604f91e03caecc1cdn;
const id256 = (low: string, high: string) => BigInt(low) + (BigInt(high) << 128n);

function collectionCall(collection: FakeCollection, entry: bigint, calldata: string[]): string[] {
  if (entry === selector('name')) return collection.name;
  if (collection.standard === 'erc1155' && entry === selector('balance_of')) return u256(collection.holdings.get(BigInt(calldata[0]!))?.get(id256(calldata[1]!, calldata[2]!)) ?? 0n);
  if (collection.standard === 'erc721' && entry === selector('balance_of')) return u256(BigInt(collection.holdings.get(BigInt(calldata[0]!))?.size ?? 0));
  if (collection.standard === 'erc721' && entry === selector('owner_of')) {
    const holder = [...collection.holdings].find(([, ids]) => ids.has(id256(calldata[0]!, calldata[1]!)));
    if (!holder) throw { code: 40, message: 'Contract error', data: { revert_error: 'ERC721: invalid token ID' } };
    return [hex(holder[0])];
  }
  throw { code: 21, message: 'Requested entry point does not exist in the contract' };
}

/** The standard transfer events of a collection to the holder the filter names. */
function collectionEvents(world: World, filter: any): unknown[] {
  const collection = world.collections?.get(BigInt(filter.address ?? 0));
  if (!collection) return [];
  const to = BigInt(filter.keys.at(-1)[0]);
  const ids = [...(collection.holdings.get(to)?.keys() ?? [])].filter((id) => !collection.unannounced?.has(id));
  return ids.map((id) => collection.standard === 'erc721'
    ? { keys: [hex(selector('Transfer')), '0x0', hex(to), ...u256(id)], data: [] }
    : { keys: [hex(selector('TransferSingle')), '0x1', '0x0', hex(to)], data: [...u256(id), '0x1', '0x0'] });
}

/** `transfer_from` or `safe_transfer_from`, refused as the real contracts refuse it. */
function transferNft(collection: FakeCollection, from: bigint, call: { selector: bigint; data: string[] }) {
  const wanted = collection.standard === 'erc721' ? 'transfer_from' : 'safe_transfer_from';
  if (call.selector !== selector(wanted) || BigInt(call.data[0]!) !== from) throw new Error('NFT: unauthorized caller');
  if (collection.ignoresTransfers) return;
  const [to, id] = [BigInt(call.data[1]!), id256(call.data[2]!, call.data[3]!)];
  const amount = collection.standard === 'erc721' ? 1n : id256(call.data[4]!, call.data[5]!);
  const held = collection.holdings.get(from)?.get(id) ?? 0n;
  if (held < amount) throw new Error('NFT: insufficient balance');
  if (held === amount) collection.holdings.get(from)!.delete(id);
  else collection.holdings.get(from)!.set(id, held - amount);
  const theirs = collection.holdings.get(to) ?? new Map<bigint, bigint>();
  collection.holdings.set(to, theirs.set(id, (theirs.get(id) ?? 0n) + amount));
}

/** A token's `symbol`, `decimals` and `balance_of`. */
function tokenCall(world: World, token: FakeToken, contract: string, entry: bigint, calldata: string[]): string[] {
  if (entry === selector('symbol')) return [`0x${Buffer.from(token.symbol).toString('hex')}`];
  if (entry === selector('decimals')) return [hex(token.decimals)];
  if (entry === selector('balance_of') && world.balancesUnreadable?.has(BigInt(contract))) throw new Error('fake chain: the balance cannot be read');
  if (entry === selector('balance_of')) return u256(balanceOf(world, BigInt(contract), BigInt(calldata[0]!)));
  throw { code: 21, message: 'Requested entry point does not exist in the contract' };
}

/** A call to a contract other than the account: a wallet's `get_owner`, a token's `symbol`, `decimals` and `balance_of`. */
function otherContractCall(world: World, contract: string, entry: bigint, calldata: string[]): string[] {
  if (world.unreadableContracts?.has(BigInt(contract))) throw new Error('fake chain: the node did not answer');
  const collection = world.collections?.get(BigInt(contract));
  if (collection) return collectionCall(collection, entry, calldata);
  if (world.walletContracts.has(BigInt(contract)) && entry === selector('supports_interface')) return [BigInt(calldata[0]!) === ACCOUNT_INTERFACE ? '0x1' : '0x0'];
  if (world.nfts?.has(BigInt(contract)) && entry === selector('supports_interface')) return [BigInt(calldata[0]!) === ERC721_ID ? '0x1' : '0x0'];
  if (same(contract, CLASS_LIST_ADDRESSES.SN_SEPOLIA) && entry === selector('ready_at')) return [listReadyAt(world, calldata)];
  const walletKey = world.walletContracts.get(BigInt(contract));
  if (walletKey && entry === selector('get_owner')) return [walletKey];
  const token = world.tokens.get(BigInt(contract));
  if (token) return tokenCall(world, token, contract, entry, calldata);
  throw { code: 21, message: 'Requested entry point does not exist in the contract' };
}

/** Owner signatures, as the real account checks them: `[r, s]` by any owner key, or an owner envelope. */
function isValidSignature(world: World, calldata: string[], contract?: string): string[] {
  const [messageHash, length, ...signature] = calldata as [string, string, ...string[]];
  world.signatureChecks.push({ hash: messageHash, signature });
  if (BigInt(length) !== BigInt(signature.length)) throw new Error('signature length prefix does not match');
  const valid = signature.length === 2
    ? starkOwnersOf(world, contract).some((owner) => signedBy(messageHash, signature[0]!, signature[1]!, owner))
    : envelopeSigned(world, messageHash, signature, contract);
  return [valid ? '0x56414c4944' : '0x0']; // 'VALID'
}

function verifierClass(world: World, calldata: string[]): string[] {
  const kind = hex(BigInt(calldata[0]!));
  if (same(OWNER_KINDS.EIP191_SECP256K1, kind)) {
    if (world.eip191Lookup === 'failed') throw new Error('EIP-191 verifier lookup failed');
    if (world.eip191Lookup === 'unavailable') return ['0x0'];
  }
  const seeded = [OWNER_KINDS.STARK, OWNER_KINDS.WEBAUTHN_P256, OWNER_KINDS.STARK_SNIP12, OWNER_KINDS.EIP191_SECP256K1].some((k) => same(k, kind));
  return [seeded ? '0x40e71e4c847683ac7cc83c4d102b1406f323d1556db5bf2a2c84bb0d03b192b' : '0x0'];
}

function pendingOp(world: World, calldata: string[]): string[] {
  const op = world.pendingOps.get(hex(BigInt(calldata[0]!)));
  if (!op) return ['0x0', '0x0', '0x0', '0x0', '0x0', '0x0', '0x0', '0x0'];
  return [op.kind, op.payload, hex(op.proposedAt), hex(op.validAfter), hex(op.expiresAt), op.executed ? '0x1' : '0x0', op.cancelled ? '0x1' : '0x0', hex(op.generation)];
}

function spendingPolicy(world: World, calldata: string[]): string[] {
  const policy = world.sessions.get(hex(BigInt(calldata[0]!)))?.policies.get(BigInt(calldata[1]!));
  if (!policy) return ['0x0', '0x0', '0x0', '0x0', '0x0', '0x0', '0x0', '0x0'];
  return [...u256(policy.maxPerCall), ...u256(policy.maxPerWindow), hex(policy.windowSeconds), '0x0', '0x0', '0x0'];
}

/** The account's view entry points, by selector. The third argument is the address called: the Google and Apple accounts share one owner state and differ in identity; the legacy-class account has its own Stark owners and anchor. */
const ACCOUNT_ENTRIES: [string, (world: World, calldata: string[], contract: string) => string[]][] = [
  ['identity', (_world, _calldata, contract) => [identity(same(contract, TWITCH_ACCOUNT) ? TWITCH_CLAIMS : same(contract, FACEBOOK_ACCOUNT) ? FACEBOOK_CLAIMS : same(contract, DISCORD_ACCOUNT) ? DISCORD_CLAIMS : same(contract, APPLE_ACCOUNT) ? APPLE_CLAIMS : CLAIMS, PEPPER)]],
  ['is_owner', (world, calldata, contract) => [slots(world, contract).some((o) => same(ownerKey(o.kind, o.pubkey), calldata[0]!)) ? '0x1' : '0x0']],
  ['is_valid_signature', isValidSignature],
  ['get_owners', (world, _calldata, contract) => {
    if (world.ownersUnreadable) throw new Error('fake chain: the owners cannot be read');
    const all = slots(world, contract).map((o) => ownerKey(o.kind, o.pubkey));
    return [hex(all.length), ...all];
  }],
  ['get_owner_at', (world, calldata, contract) => {
    if (world.ownersUnreadable) throw new Error('fake chain: the owners cannot be read');
    const owner = slots(world, contract)[Number(BigInt(calldata[0]!))];
    return owner ? [owner.kind, hex(owner.pubkey.length), ...owner.pubkey] : ['0x0', '0x0'];
  }],
  ['get_verifier_class', verifierClass],
  ['get_guardian_count', (world) => [hex(world.guardians.filter(Boolean).length)]],
  ['get_guardian', (world, calldata) => {
    const g = world.guardians[Number(BigInt(calldata[0]!))];
    return g ? [g.kind, hex(g.pubkey.length), ...g.pubkey, hex(g.weight)] : ['0x0', '0x0', '0x0'];
  }],
  ['get_guardian_threshold', (world) => [hex(world.guardianThreshold)]],
  ['get_guardians_version', () => ['0x1']],
  ['get_recovery_nonce', (world) => [hex(world.recoveryNonce)]],
  ['guardian_recovery_hash', (world, calldata) => [hash.computePoseidonHashOnElements([shortStringFelt('recovery'), hex(world.anchor), hex(world.recoveryNonce), ...calldata.map((f) => hex(BigInt(f)))])]],
  ['get_pending_guardian_recovery', (world, _calldata, contract) => {
    const r = world.pendingRecovery;
    return r && r.active && !same(contract, LEGACY_ACCOUNT) ? [hex(r.readyAt), r.newKind, r.newCommitment, hex(world.anchor), '0x1', '0x1'] : ['0x0', '0x0', '0x0', '0x0', '0x0', '0x0'];
  }],
  ['initiate_guardian_recovery', checkInitiation],
  ['get_pending_op', pendingOp],
  ['get_login_delay', (world, _calldata, contract) => {
    if (!world.loginDelay || same(contract, LEGACY_ACCOUNT)) throw { code: 21, message: 'Requested entry point does not exist in the contract' };
    const { delay, next } = world.loginDelay;
    return [hex(delay), hex(next?.delay ?? 0), hex(next?.at ?? 0), world.pendingOverride?.isLogin ? '0x1' : '0x0'];
  }],
  ['get_pending_override_recovery', (world) => {
    const pending = world.pendingOverride;
    return pending ? [hex(pending.readyAt), hash.computePoseidonHashOnElements([pending.newKey, hex(world.anchor)]), '0x1'] : ['0x0', '0x0', '0x0'];
  }],
  ['account_class_version', (world) => {
    if (world.classVersion === undefined) throw { code: 21, message: 'Requested entry point does not exist in the contract' };
    return [ACCOUNT_CLASS_MAGIC, hex(world.classVersion)];
  }],
  ['get_owners_anchor', (world, _calldata, contract) => [hex(anchorOf(world, contract))]],
  ['get_session_epoch', (world) => [hex(world.epoch)]],
  ['get_session_data', (world, calldata) => {
    const session = world.sessions.get(hex(BigInt(calldata[0]!)));
    return session ? [hex(session.validUntil), hex(session.maxCalls), hex(session.maxFee), hex(session.scope.length)] : ['0x0', '0x0', '0x0', '0x0'];
  }],
  ['is_valid_outside_execution_nonce', (world, calldata) => [nonceAvailable(world, calldata[0]!)]],
  ['is_session_call_allowed', (world, calldata) => {
    const session = world.sessions.get(hex(BigInt(calldata[0]!)));
    const allowed = session?.scope.some((entry) => entry.to === BigInt(calldata[1]!) && entry.selector === BigInt(calldata[2]!));
    return [allowed ? '0x1' : '0x0'];
  }],
  ['get_spending_policy', spendingPolicy],
];

function contractCall(world: World, contract: string, entry: bigint, calldata: string[]): string[] {
  if (!isAccount(contract)) return otherContractCall(world, contract, entry, calldata);
  if (world.unreadableAccount) throw new Error('fake chain: the node did not answer');
  const handler = ACCOUNT_ENTRIES.find(([name]) => selector(name) === entry)?.[1];
  if (!handler) throw new Error(`unexpected entry point ${hex(entry)}`);
  return handler(world, calldata, contract);
}

/** The storage of a recovery started by a sign-in in another app; undefined for any other key. */
function overrideStorage(world: World, contract: string, key: bigint): string | undefined {
  const override = same(contract, LEGACY_ACCOUNT) ? world.legacyPendingOverride : world.pendingOverride;
  // The fields have a prefix from the next class on.
  const is = (name: string) => key === hash.starknetKeccak(name) || key === hash.starknetKeccak(`Social_${name}`);
  if (is('pending_recovery')) {
    if (world.recoveryUnreadable) throw new Error('fake chain: the recovery cannot be read');
    return override ? hash.computePoseidonHashOnElements([override.newKey, hex(anchorOf(world, contract))]) : '0x0';
  }
  if (is('pending_is_login')) return override?.isLogin ? '0x1' : '0x0';
  if (is('pending_ready_at')) return hex(override?.readyAt ?? 0);
  // The account keeps the count of the last recovery after it is cancelled.
  if (is('pending_revocation_count')) return hex(override?.count ?? 0);
  return undefined;
}

function storageAt(world: World, params: any): string {
  // The PendingOps storage the reader reads directly: the generation, and the live pointer
  // per (kind, payload), which names the op proposed last for it until it executes or is cancelled.
  const [contract, key] = [params.contract_address ?? params[0], BigInt(params.key ?? params[1])];
  if (!isAccount(contract)) return '0x0';
  const recovery = overrideStorage(world, contract, key);
  if (recovery) return recovery;
  if (key === hash.starknetKeccak('Owners_counter')) return hex((pastBlock(world, params) ?? world).generation);
  if (key === hash.starknetKeccak('Pending_generation')) return hex(world.generation);
  if (key === hash.starknetKeccak('Pending_count')) return hex(world.proposalCount);
  if (key === hash.starknetKeccak('Guardians_last_initiated_at')) return hex(world.lastInitiatedAt);
  let live = '0x0';
  for (const [opId, op] of world.pendingOps) {
    if (BigInt(pendingLiveStorageKey(op.kind, op.payload)) === key && !op.executed && !op.cancelled) live = opId;
  }
  return live;
}

/** The latest block's hash: 0x1 until the first change of the owners. */
const blockHash = (world: World) => hex(world.block - 99);

function receiptOf(world: World, transaction: string) {
  const lagging = (world.laggingReceipts ?? 0) > 0;
  if (lagging) world.laggingReceipts!--;
  return {
    type: 'INVOKE',
    transaction_hash: transaction,
    actual_fee: { amount: '0x0', unit: 'FRI' },
    finality_status: lagging ? 'PRE_CONFIRMED' : 'ACCEPTED_ON_L2',
    execution_status: 'SUCCEEDED',
    ...(lagging ? {} : { block_hash: blockHash(world) }),
    block_number: world.receipts.get(transaction)?.block ?? world.block,
    messages_sent: [],
    events: world.receipts.get(transaction)?.events ?? [],
    execution_resources: { l1_gas: 0, l1_data_gas: 0, l2_gas: 0 },
  };
}

const upgradeEvents = (world: World) =>
  world.upgradeEvents.map(({ opId, newClass, data, transactionHash }) => ({ from_address: LEGACY_ACCOUNT, keys: [hash.getSelectorFromName('UpgradeProposed'), opId, newClass], data: [hex(data.length), ...data], block_hash: '0x1', block_number: 90, transaction_hash: transactionHash }));

const transactionOf = (world: World, params: any, transaction = params.transaction_hash ?? params[0]) => ({ type: 'INVOKE', version: '0x3', transaction_hash: transaction, sender_address: '0x1', calldata: world.transactions.get(transaction) ?? [], signature: [] });

function lagBehind(world: World, read: 'nonce' | 'key') {
  if (!world.laggingBlocks?.[read]) return;
  world.laggingBlocks[read]--;
  throw { code: 24, message: 'Block not found' };
}

/** The registry each class has compiled in, asked for its revocation count. */
const isRevocationCount = (request: any) =>
  BigInt(request.entry_point_selector) === selector('revocation_count') &&
  Object.values(PENDING_RECOVERY_CLASSES).some(({ registry }) => same(registry, request.contract_address));

/** The event that started the recovery in flight, for the kind the filter asks for. */
function recoveryEvents(world: World, filter: any): unknown[] {
  const wanted = BigInt(filter.keys[0][0]);
  const event = (data: string[], transaction: string) => [{ from_address: filter.address, keys: [hex(wanted)], data, block_hash: '0x1', block_number: 90, transaction_hash: transaction }];
  const override = same(filter.address, LEGACY_ACCOUNT) ? world.legacyPendingOverride : world.pendingOverride;
  if (wanted === selector('PendingOverrideRecovery') && override) return event([override.newKey, hex(override.readyAt)], '0xf00d');
  const guardians = world.pendingRecovery;
  if (wanted === selector('GuardianRecoveryInitiated') && guardians?.active) return event([guardians.newKind, guardians.newCommitment, hex(guardians.readyAt)], '0xbeef');
  return [];
}

/** What an earlier block, named by its number, ended with; undefined for the latest state. */
function pastBlock(world: World, params: any) {
  const at = params.block_id?.block_number;
  if (at === undefined) return undefined;
  if (at > world.block) throw { code: 24, message: 'Block not found' };
  if (at === world.block && (world.missingBlockReads ?? 0) > 0) {
    world.missingBlockReads!--;
    throw { code: 24, message: 'Block not found' };
  }
  return world.anchorHistory.find(({ until }) => until >= at);
}

function call(world: World, params: any): unknown {
  const request = params.request ?? params[0];
  if (BigInt(request.entry_point_selector) === selector('get_key')) lagBehind(world, 'key');
  if (BigInt(request.entry_point_selector) === selector('get_key')) return Array.from({length:24}, (_,i) => hex(fixtureModulus >> (96n*BigInt(i)) & ((1n<<96n)-1n)));
  if (BigInt(request.entry_point_selector) === selector('get_key_hash_4096')) return [world.discordKeyHash ?? '0x0'];
  if (isRevocationCount(request)) return [hex(world.revocationCount)];
  // An earlier block by number: only the owners anchor is remembered.
  const past = pastBlock(world, params);
  if (past && same(request.contract_address, ACCOUNT) && BigInt(request.entry_point_selector) === selector('get_owners_anchor')) return [hex(past.anchor)];
  return contractCall(world, request.contract_address, BigInt(request.entry_point_selector), request.calldata ?? []);
}

function rpc(world: World, method: string, params: any): unknown {
  switch (method) {
    case 'starknet_chainId':
      return CHAIN_ID;
    case 'starknet_specVersion':
      return '0.10.0';
    case 'starknet_getBlockWithTxHashes': return { block_hash: blockHash(world), block_number: world.block, transactions: [], timestamp: Math.floor(Date.now()/1000) + (world.chainTimeOffset ?? 0), status: 'ACCEPTED_ON_L2' };
    case 'starknet_getNonce': lagBehind(world, 'nonce'); return '0x0';
    case 'starknet_blockNumber':
      return world.block;
    case 'starknet_getClassHashAt': {
      const address = String(params.contract_address ?? params[1] ?? params[0]);
      if (world.classHashUnreadable) throw { code: -32000, message: 'fake chain: the node is unavailable' };
      if (!deployedAt(world, address) || (world.onlyDeployed && BigInt(address) !== BigInt(world.onlyDeployed))) throw { code: 20, message: 'Contract not found' };
      if (same(address, LEGACY_ACCOUNT) && !world.legacyUpgraded) return LEGACY_CLASS_HASH;
      return world.reportedClass ?? CLASS_HASH;
    }
    case 'starknet_call':
      return call(world, params);
    case 'starknet_getEvents':
      return { events: [...recoveryEvents(world, params.filter ?? params[0]), ...upgradeEvents(world), ...collectionEvents(world, params.filter ?? params[0])] };
    case 'starknet_getStorageAt':
      return storageAt(world, params);
    case 'starknet_getTransactionByHash':
      return transactionOf(world, params);
    case 'starknet_getTransactionStatus':
      return { finality_status: 'ACCEPTED_ON_L2', execution_status: 'SUCCEEDED' };
    case 'starknet_getTransactionReceipt':
      return receiptOf(world, params.transaction_hash ?? params[0]);
    case 'starknet_estimateFee':
      world.feeEstimates += 1;
      // 0.4 STRK: 40 million units of L2 gas at 10 gwei of STRK.
      return [{ l1_gas_consumed: '0x0', l1_gas_price: '0x1', l2_gas_consumed: hex(40_000_000n), l2_gas_price: hex(10_000_000_000n), l1_data_gas_consumed: '0x0', l1_data_gas_price: '0x1', overall_fee: hex(4n * 10n ** 17n), unit: 'FRI' }];
    case 'starknet_addInvokeTransaction':
      return ownTransaction(world, params.invoke_transaction ?? params[0]);
    default:
      throw { code: -32601, message: `fake chain: ${method} is not implemented` };
  }
}

/**
 * A transaction the account sends and pays for: its own calls, or one call to itself with the
 * outside execution its owner signed (`nonce` then).
 */
function ownTransaction(world: World, sent: { sender_address: string; signature: string[]; nonce: string; tip: string; calldata: string[]; resource_bounds: Record<string, { max_amount: string; max_price_per_unit: string }> }) {
  let calls: World['ownTransactions'][number]['calls'] = [];
  for (let i = 0, at = 1; i < Number(BigInt(sent.calldata[0]!)); i++) {
    const length = Number(BigInt(sent.calldata[at + 2]!));
    calls.push({ to: sent.calldata[at]!, selector: BigInt(sent.calldata[at + 1]!), data: sent.calldata.slice(at + 3, at + 3 + length) });
    at += 3 + length;
  }
  let nonce: string | undefined;
  if (calls[0]!.selector === selector('execute_from_outside_v2')) {
    const { to, data } = calls[0]!;
    if (calls.length !== 1 || !same(to, sent.sender_address)) throw { code: 41, message: 'fake chain: not the account itself' };
    nonce = hex(BigInt(data[1]!));
    if (world.usedNonces.has(nonce)) throw { code: 41, message: 'Kamui: duplicated nonce' };
    calls = outsideCalls(data);
  }
  const maxFee = Object.values(sent.resource_bounds).reduce((sum, bound) => sum + BigInt(bound.max_amount) * BigInt(bound.max_price_per_unit), 0n);
  world.ownTransactions.push({ sender: sent.sender_address, signature: sent.signature, maxFee, tip: BigInt(sent.tip), nonce, calls });
  inOneBlock(world, '0xccc', () => applySponsored(world, calls, sent.sender_address));
  if (nonce) world.usedNonces.add(nonce);
  world.transactions.set('0xccc', sent.calldata);
  for (const proposed of world.upgradeEvents) if (proposed.transactionHash === '0xbbb') proposed.transactionHash = '0xccc';
  if (world.ownTransactionUncertain) {
    world.ownTransactionUncertain = undefined;
    throw { code: -32000, message: 'fake chain: the answer was lost' };
  }
  return { transaction_hash: '0xccc' };
}

/** Splits `execute_from_outside_v2` calldata into its calls. */
function outsideCalls(calldata: string[]) {
  const calls: { to: string; selector: bigint; data: string[] }[] = [];
  let at = 5;
  for (let i = 0; i < Number(BigInt(calldata[4]!)); i++) {
    const length = Number(BigInt(calldata[at + 2]!));
    calls.push({ to: calldata[at]!, selector: BigInt(calldata[at + 1]!), data: calldata.slice(at + 3, at + 3 + length) });
    at += 3 + length;
  }
  return calls;
}

/** The signature at the end of `execute_from_outside_v2` calldata: `[r, s]` or an owner envelope. */
function outsideSignature(calldata: string[]): string[] {
  let at = 5;
  for (let i = 0; i < Number(BigInt(calldata[4]!)); i++) at += 3 + Number(BigInt(calldata[at + 2]!));
  return calldata.slice(at + 1, at + 1 + Number(BigInt(calldata[at]!)));
}

/** The network takes the transaction the relayer left pending (`sponsorUncertain: 'pending'`). */
export function landPending(world: World) {
  const pending = world.pendingSponsored;
  if (!pending) throw new Error('nothing pending');
  world.pendingSponsored = undefined;
  inOneBlock(world, '0xbbb', () => applySponsored(world, pending.calls, pending.account));
  world.usedNonces.add(pending.nonce);
}

/** What a sponsored call does to the world, by the account entry point it calls. */
const SPONSORED_ENTRIES: [string, (world: World, data: string[]) => void][] = [
  ['add_or_update_scoped_session_key', (world, data) => {
    const scope = [];
    for (let i = 0; i < Number(BigInt(data[4]!)); i++) scope.push({ to: BigInt(data[5 + 2 * i]!), selector: BigInt(data[6 + 2 * i]!) });
    world.sessions.set(hex(BigInt(data[0]!)), {
      validUntil: BigInt(data[1]!),
      maxCalls: BigInt(data[2]!),
      maxFee: BigInt(data[3]!),
      scope,
      policies: new Map(),
    });
  }],
  ['set_spending_policy', (world, data) => {
    const [low, high, windowLow, windowHigh] = data.slice(2, 6).map((felt) => BigInt(felt));
    world.sessions.get(hex(BigInt(data[0]!)))?.policies.set(BigInt(data[1]!), {
      maxPerCall: (high! << 128n) + low!,
      maxPerWindow: (windowHigh! << 128n) + windowLow!,
      windowSeconds: BigInt(data[6]!),
    });
  }],
  ['revoke_session_key', (world, data) => {
    world.sessions.delete(hex(BigInt(data[0]!)));
  }],
  ['revoke_all_sessions', (world) => {
    world.epoch += 1;
    world.sessions.clear();
  }],
  ['remove_owner', (world, data) => {
    world.owners = world.owners.filter((o) => !same(o, data[0]!));
    world.kindOwners = world.kindOwners.filter((o) => !same(ownerKey(o.kind, o.pubkey), data[0]!));
    ownersChanged(world, { what: 'removed', key: data[0]! });
  }],
  ['propose_add_guardian', (world, data) => {
    const [kind, length] = [hex(BigInt(data[0]!)), Number(BigInt(data[1]!))];
    const pubkey = data.slice(2, 2 + length).map((f) => hex(BigInt(f)));
    const weight = Number(BigInt(data[2 + length]!));
    propose(world, hex(BigInt(guardianOpId({ add: { kind, pubkey, weight } }, world.proposalCount))), 'ADD_GUARDIAN', hash.computePoseidonHashOnElements([shortStringFelt('add'), ownerCommitment(kind, pubkey), hex(weight)]));
  }],
  ['execute_add_guardian', (world, data) => {
    const [kind, length] = [hex(BigInt(data[1]!)), Number(BigInt(data[2]!))];
    const pubkey = data.slice(3, 3 + length).map((f) => hex(BigInt(f)));
    executeOp(world, hex(BigInt(data[0]!)));
    // The first empty slot, as execute_add_guardian picks it.
    const slot = world.guardians.findIndex((g) => !g);
    world.guardians[slot === -1 ? world.guardians.length : slot] = { kind, pubkey, weight: Number(BigInt(data[3 + length]!)) };
    if (world.guardianThreshold === 0) world.guardianThreshold = 1;
    if (world.pendingRecovery) world.pendingRecovery.active = false;
  }],
  ['propose_remove_guardian', (world, data) => {
    const id = Number(BigInt(data[0]!));
    const g = world.guardians[id]!;
    propose(world, hex(BigInt(guardianOpId({ remove: { guardianId: id, kind: g.kind, pubkey: g.pubkey } }, world.proposalCount))), 'REMOVE_GUARDIAN', hash.computePoseidonHashOnElements([shortStringFelt('remove'), hex(id), ownerCommitment(g.kind, g.pubkey)]));
  }],
  ['execute_remove_guardian', (world, data) => {
    const left = world.guardians.filter((g, i) => g && i !== Number(BigInt(data[1]!)));
    if (left.length && world.guardianThreshold > left.reduce((sum, g) => sum + g!.weight, 0)) throw new Error('Guardians: threshold too high');
    executeOp(world, hex(BigInt(data[0]!)));
    // The slot is emptied, the others stay where they are (execute_remove_guardian).
    world.guardians[Number(BigInt(data[1]!))] = undefined;
    world.guardianThreshold = Math.min(world.guardianThreshold, world.guardians.reduce((sum, g) => sum + (g?.weight ?? 0), 0));
  }],
  ['propose_guardian_threshold', (world, data) => {
    const t = Number(BigInt(data[0]!));
    propose(world, hex(BigInt(guardianOpId({ threshold: t }, world.proposalCount))), 'GUARDIAN_THRESHOLD', hash.computePoseidonHashOnElements([shortStringFelt('threshold'), hex(t)]));
  }],
  ['execute_guardian_threshold', (world, data) => {
    executeOp(world, hex(BigInt(data[0]!)));
    world.guardianThreshold = Number(BigInt(data[1]!));
    if (world.pendingRecovery) world.pendingRecovery.active = false;
  }],
  ['propose_upgrade', (world, data) => proposeUpgrade(world, { newClass: data[0]!, data: data.slice(2), transactionHash: '0xbbb' })],
  ['cancel_upgrade', (world, data) => {
    world.pendingOps.get(hex(BigInt(data[0]!)))!.cancelled = true;
  }],
  // Accepted with nothing pending too, as in component.cairo.
  ['cancel_override_recovery', (world) => {
    world.pendingOverride = undefined;
  }],
  ['cancel_guardian_recovery', (world, data) => {
    if (!world.pendingRecovery?.active) throw new Error('cancel_guardian_recovery: nothing pending');
    world.pendingRecovery.active = false;
    world.recoveryNonce += 1;
  }],
  ['set_login_delay', (world, data) => {
    const [state, asked] = [world.loginDelay!, Number(BigInt(data[0]!))];
    state.next = asked === state.delay ? undefined : { delay: asked, at: Math.floor(Date.now() / 1000) + Math.max(172_800, state.delay) };
  }],
  ['add_owner_of_kind', (world, data) => addOwner(world, data, false)],
  ['add_owner_keep_sessions', (world, data) => addOwner(world, data, true)],
];

function addOwner(world: World, data: string[], keepSessions: boolean) {
  // kind, pubkey span, acceptance span. The acceptance is the new owner's own payload over
  // the acceptance hash; the fake records the owner and checks the shape, as the account would
  // have checked the signature.
  const length = Number(BigInt(data[1]!));
  const pubkey = data.slice(2, 2 + length).map((felt) => hex(BigInt(felt)));
  const acceptance = data.slice(3 + length);
  if (Number(BigInt(data[2 + length]!)) !== acceptance.length || acceptance.length < 2) throw new Error('add_owner_of_kind: bad calldata');
  world.kindOwners.push({ kind: hex(BigInt(data[0]!)), pubkey });
  ownersChanged(world, { what: 'added', key: ownerKey(hex(BigInt(data[0]!)), pubkey) }, keepSessions);
}

/** Runs the calls of an outside execution from `from` (the account that signed it) on the fake chain. */
function applySponsored(world: World, calls: ReturnType<typeof outsideCalls>, from?: string) {
  for (const call of calls) {
    if (isAccount(call.to)) {
      SPONSORED_ENTRIES.find(([name]) => selector(name) === call.selector)?.[1](world, call.data);
    } else if (world.tokens.has(BigInt(call.to)) && call.selector === selector('transfer') && from) {
      // A token transfer from the account, as a move to a new account makes them.
      transferToken(world, BigInt(call.to), BigInt(from), call.data);
    } else if (world.collections?.has(BigInt(call.to)) && from) {
      transferNft(world.collections.get(BigInt(call.to))!, BigInt(from), call);
    }
    // A site's own call (a game move) changes nothing the fake tracks.
  }
}

/** ERC20 `transfer(to, amount)` out of `from`, over the world's balances. */
function transferToken(world: World, token: bigint, from: bigint, data: string[]) {
  const [to, low, high] = data.map((felt) => BigInt(felt)) as [bigint, bigint, bigint];
  const amount = (high << 128n) | low;
  const holders = world.balances.get(token) ?? new Map<bigint, bigint>();
  const held = holders.get(from) ?? 0n;
  if (held < amount) throw new Error('ERC20: insufficient balance');
  holders.set(from, held - amount);
  holders.set(to, (holders.get(to) ?? 0n) + amount);
  world.balances.set(token, holders);
}

/** Records a timelocked proposal the way the account's PendingOps does, 48 h unless the world says the timelock has elapsed. */
function propose(world: World, opId: string, kind: string, payload: string) {
  world.proposalCount++;
  const now = Math.floor(Date.now() / 1000);
  const same = [...world.pendingOps.values()].some((op) => BigInt(op.kind) === BigInt(shortStringFelt(kind)) && BigInt(op.payload) === BigInt(payload) && !op.executed && !op.cancelled && op.generation === world.generation && op.expiresAt >= now);
  if (same) throw new Error('Ops: already pending');
  const validAfter = world.timelockElapsed ? now - 1 : now + GUARDIAN_ADD_TIMELOCK_SECONDS;
  world.pendingOps.set(opId, { kind: hex(BigInt(shortStringFelt(kind))), payload: hex(BigInt(payload)), proposedAt: now, validAfter, expiresAt: validAfter + 14 * 86400, executed: false, cancelled: false, generation: world.generation });
}
/** An owner of the legacy-class account proposes an upgrade. Without a known transaction, it is another device's. */
export function proposeUpgrade(world: World, { newClass = CLASS_HASH, data = [], transactionHash = '0xf00' }: { newClass?: string; data?: string[]; transactionHash?: string } = {}): FakePendingOp {
  const payload = hash.computePoseidonHashOnElements([shortStringFelt('upgrade'), LEGACY_CLASS_HASH, newClass, hash.computePoseidonHashOnElements(data)]);
  const opId = hex(BigInt(hash.computePoseidonHashOnElements([shortStringFelt('UPGRADE'), payload, hex(world.proposalCount)])));
  propose(world, opId, 'UPGRADE', payload);
  world.upgradeEvents.push({ opId, newClass, data, transactionHash });
  return world.pendingOps.get(opId)!;
}
function executeOp(world: World, opId: string) {
  const op = world.pendingOps.get(opId);
  if (!op || op.executed || op.cancelled || op.validAfter > Math.floor(Date.now() / 1000)) throw new Error('execute: not executable');
  op.executed = true;
}

const cors = { 'access-control-allow-origin': KEYCHAIN, 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'POST, OPTIONS' };
const json = (route: Route, body: unknown, status = 200, headers: Record<string, string> = {}) =>
  route.fulfill({ status, contentType: 'application/json', headers, body: JSON.stringify(body) });

/** `initiate_guardian_recovery` as a call that is not sent: the contract's checks, in its order. */
function checkInitiation(world: World, calldata: string[]): string[] {
  const refuse = (reason: string): never => {
    throw { code: 40, message: 'Contract error', data: { revert_error: `0x${Buffer.from(`Guardians: ${reason}`).toString('hex')}` } };
  };
  const now = Math.floor(Date.now() / 1000) + (world.chainTimeOffset ?? 0);
  let at = 2 + Number(BigInt(calldata[1]!));
  const expiresAt = Number(BigInt(calldata[at++]!));
  if (world.pendingRecovery?.active) refuse('recovery pending');
  if (world.lastInitiatedAt && now < world.lastInitiatedAt + 43_200) refuse('too soon');
  if (expiresAt <= now) refuse('approval expired');
  if (expiresAt > now + 86_400) refuse('approval too long');
  let weight = 0;
  let left = Number(BigInt(calldata[at++]!));
  while (left--) {
    const guardian = world.guardians[Number(BigInt(calldata[at++]!))];
    if (!guardian) refuse('unknown guardian');
    const length = Number(BigInt(calldata[at++]!));
    // The page checks a wallet's signature itself; here a bad one is one with a zero in it.
    if (length < 2 || calldata.slice(at, at + length).slice(0, 2).some((felt) => BigInt(felt) === 0n)) refuse('bad approval');
    at += length;
    weight += guardian!.weight;
  }
  if (weight < world.guardianThreshold) refuse('below threshold');
  return [];
}

/** The guardian recovery route's `initiate`: the approvals reach the threshold, and a recovery starts. */
function initiateGuardianRecovery(world: World, route: Route, body: any) {
  // parseGuardianRecovery refuses a guardian named twice before anything else.
  const ids = (body.approvals as { guardianId: number }[]).map((a) => a.guardianId);
  if (new Set(ids).size !== ids.length) return json(route, { error: 'GUARDIAN_BAD_REQUEST' }, 400);
  const weight = (body.approvals as { guardianId: number; signature: string[] }[]).reduce((n, a) => n + (world.guardians[a.guardianId]?.weight ?? 0), 0);
  if (weight < world.guardianThreshold || !body.approvals.every((a: any) => Array.isArray(a.signature) && a.signature.length >= 2)) return json(route, { error: 'GUARDIAN_REFUSED' }, 400);
  if (world.initiationHeld) {
    world.initiationHeld = false;
    world.heldInitiation = body;
    return json(route, { error: 'BAD_GATEWAY' }, 502);
  }
  startRecovery(world, body);
  if (world.initiationAnswerLost) {
    world.initiationAnswerLost = false;
    return json(route, { error: 'BAD_GATEWAY' }, 502);
  }
  return json(route, { transaction_hash: '0xccc' });
}

/** The guardian recovery route's `clear`: a recovery past its finalize window ends. */
function clearGuardianRecovery(world: World, route: Route, now: number) {
  const r = world.pendingRecovery;
  if (!r?.active || now <= r.readyAt + GUARDIAN_FINALIZE_WINDOW_SECONDS) return json(route, { error: 'GUARDIAN_REFUSED' }, 400);
  r.active = false;
  world.recoveryNonce += 1;
  return json(route, { transaction_hash: '0xeee' });
}

/** The guardian recovery route's `finalize`: inside the window, the new owner is added. */
function finalizeGuardianRecovery(world: World, route: Route, body: any, now: number) {
  const r = world.pendingRecovery;
  if (!r?.active || r.readyAt > now || now > r.readyAt + GUARDIAN_FINALIZE_WINDOW_SECONDS || !same(r.newCommitment, ownerCommitment(body.newKind, body.newPubkey))) return json(route, { error: 'GUARDIAN_REFUSED' }, 400);
  r.active = false;
  world.recoveryNonce += 1;
  if (same(body.newKind, OWNER_KINDS.STARK)) world.owners.push(hex(BigInt(body.newPubkey[0])));
  else world.kindOwners.push({ kind: hex(BigInt(body.newKind)), pubkey: body.newPubkey.map((f: string) => hex(BigInt(f))) });
  inOneBlock(world, '0xddd', () => ownersChanged(world, { what: 'added', key: ownerKey(body.newKind, body.newPubkey) }));
  return json(route, { transaction_hash: '0xddd' });
}

/**
 * The registry's check of a request, as the protocol describes it: a fresh timestamp, and
 * exactly two signature elements that are an owner key's signature over the request's hash.
 * The real server asks the account's `is_valid_signature`; here the owners are at hand.
 */
function registryRefusal(world: World, action: RegistryAction, body: any, subject: string | undefined): string | null {
  if (typeof body?.nonce !== 'string' || !/^0x[0-9a-f]+$/i.test(body.nonce)) return 'no nonce';
  if (!isAccount(String(body?.account))) return 'unknown account';
  if (!Number.isInteger(body.timestamp) || Math.abs(Date.now() / 1000 - body.timestamp) > 300) return 'stale timestamp';
  if (!Array.isArray(body.signature) || (body.signature.length !== 2 && (body.signature.length < 5 || BigInt(body.signature[0]) !== BigInt(OWNER_ENVELOPE_TAG)))) return 'bad signature';
  if (action !== 'list' && typeof subject !== 'string') return 'no session key';
  const message = registryMessageHash({ chainId: CHAIN_ID, account: body.account, action, timestamp: body.timestamp, nonce: body.nonce, subject, session: action === 'put' ? body.session : undefined });
  if (body.signature.length !== 2) return envelopeSigned(world, message, body.signature) ? null : 'bad signature';
  const digest = BigInt(message).toString(16).padStart(64, '0');
  const signature = new ec.starkCurve.Signature(BigInt(body.signature[0]), BigInt(body.signature[1]));
  // An owner key is the x coordinate of a point; either of the two points with that x will do.
  const signed = world.owners.some((owner) =>
    ['02', '03'].some((prefix) => {
      try {
        return ec.starkCurve.verify(signature, digest, prefix + BigInt(owner).toString(16).padStart(64, '0'));
      } catch {
        return false;
      }
    }),
  );
  return signed ? null : 'bad signature';
}

/**
 * The issuer's page sending the user back. A page that navigates, not a 302: WebKit cannot be
 * given a redirect as a faked answer.
 */
const sendBack = (route: Route, to: string, headers: Record<string, string> = {}) =>
  route.fulfill({ status: 200, contentType: 'text/html', headers, body: `<!doctype html><title>issuer</title><script>location.replace(${JSON.stringify(to)})</script>` });

/** Replaces the outside world for every page of `context`. */
export async function installFakes(context: BrowserContext, world: World) {
  await installProverFake(context, world);
  // Playwright's WebKit for Linux has no `navigator.credentials`, which Safari has, so the page would
  // hide everything about passkeys. Never called: passkey tests install software-authenticator.ts.
  await context.addInitScript(() => {
    if (navigator.credentials) return;
    const unavailable = () => Promise.reject(new DOMException('No authenticator in this test', 'NotAllowedError'));
    Object.defineProperty(navigator, 'credentials', { value: { get: unavailable, create: unavailable }, configurable: true });
  });
  await context.route(url => url.href.startsWith(`${RPC}/`) || url.href === 'https://sepolia.nodes.starknet.org/rpc/v0_10', async (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const body = route.request().postDataJSON();
    if (world.recoveryDelayMs && Array.isArray(body) && body.some((call) => call.method === 'starknet_call' && isRevocationCount(call.params.request))) {
      await new Promise((resolve) => setTimeout(resolve, world.recoveryDelayMs));
    }
    if (world.blockReadsHeld && !Array.isArray(body) && body.params?.block_id?.block_number !== undefined) return;
    // Only the check for pending recoveries sends its reads as a batch.
    const node = Array.isArray(body) ? (world.behind ?? world) : world;
    const one = (call: any) => {
      try {
        return { jsonrpc: '2.0', id: call.id, result: rpc(node, call.method, call.params ?? {}) };
      } catch (error) {
        return { jsonrpc: '2.0', id: call.id, error: (error as any).code ? error : { code: -32000, message: String((error as Error).message) } };
      }
    };
    return json(route, Array.isArray(body) ? body.map(one) : one(body), 200, cors);
  });

  await context.route(`${PEPPER_SERVICE}/**`, async (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    world.pepperRequests.push(route.request().postDataJSON());
    if (world.pepperDown) return json(route, { error: 'unavailable' }, 503, cors);
    return json(route, { pepper: world.pepper ?? PEPPER, key_version: 1 }, 200, cors);
  });

  await context.route(`${KEYCHAIN}/api/deploy/authenticated`, async route => {
    const r = route.request().postDataJSON();
    // The backend never deploys an account of a legacy class (LEGACY_CLASS_NOT_DEPLOYABLE).
    if (same(String(r.account), LEGACY_ACCOUNT)) return json(route, { error: 'LEGACY_CLASS_NOT_DEPLOYABLE' }, 400);
    world.deployed = true;
    return json(route, {jobId:r.jobId}, 202);
  });

  await context.route(`${KEYCHAIN}/api/relay`, async (route) => {
    const request = route.request().postDataJSON();
    world.recoverRequests.push(request);
    // The same key may already own the account (a move keeps the device key): no second slot.
    const owners = starkOwnersOf(world, String(request.account));
    if (same(String(request.account), LEGACY_ACCOUNT)) {
      if (!owners.some((owner) => same(owner, request.newPubkey))) owners.push(request.newPubkey);
      world.legacyDeployed = true;
      world.legacyAnchor += 1n;
    } else if (world.loginDelay?.delay && world.deployed && !owners.some((owner) => same(owner, request.newPubkey))) {
      world.pendingOverride = { readyAt: Math.floor(Date.now() / 1000) + world.loginDelay.delay, newKey: request.newPubkey, count: world.revocationCount, isLogin: true };
    } else if (!owners.some((owner) => same(owner, request.newPubkey))) {
      world.deployed = true;
      // A full set: the account replaces the owner `get_owners` lists first (`_add` in owners.cairo).
      if (slots(world).length >= MAX_OWNERS) {
        if (world.owners.length) world.owners.shift();
        else world.kindOwners.shift();
      }
      world.owners.push(request.newPubkey);
      inOneBlock(world, '0xaaa', () => ownersChanged(world, { what: 'added', key: request.newPubkey }));
    } else {
      world.deployed = true;
      inOneBlock(world, '0xaaa', () => ownersChanged(world, { what: 'added', key: request.newPubkey }));
    }
    return json(route, { jobId: request.jobId }, 202);
  });

  await context.route(`${KEYCHAIN}/api/health/api`, async (route) =>
    json(route, { ok: true, chain: 'SN_SEPOLIA', deploys: true, sponsor: true, sponsor_without_credential: world.oneOffsPaid ?? true, wallet: world.walletChangesPaid ?? true, proving: 'browser' }),
  );

  await context.route(`${KEYCHAIN}/api/recover/status`, async (route) => {
    return json(route, { status: 'succeeded', result: { transaction_hash: '0xaaa' } });
  });

  await context.route(new RegExp(`^${KEYCHAIN}/api/(wallet/)?sponsor$`), async (route) => {
    const request = route.request().postDataJSON();
    // The page that asked may close after the request reaches the relayer.
    const reply = (body: unknown, status = 200) => json(route, body, status).catch(() => {});
    if (world.sponsorError) {
      const error = world.sponsorError;
      world.sponsorError = undefined;
      return reply({ error }, 400);
    }
    if (world.budgetSpent) {
      const { code, retryAfter } = world.budgetSpent;
      return route.fulfill({ status: 429, contentType: 'application/json', headers: { 'retry-after': String(retryAfter) }, body: JSON.stringify({ error: code }) });
    }
    const uncertain = world.sponsorUncertain;
    world.sponsorUncertain = undefined;
    const nonce = hex(BigInt(request.calldata[1]));
    const calls = outsideCalls(request.calldata);
    world.sponsorRequests.push({ endpoint: new URL(route.request().url()).pathname, account: request.account, nonce, calls, signature: outsideSignature(request.calldata) });
    if (world.sponsorDelayMs) await new Promise((resolve) => setTimeout(resolve, world.sponsorDelayMs));
    if (uncertain === 'dropped') return reply({ error: 'WALLET_SUBMISSION_UNCERTAIN' }, 502);
    if (uncertain === 'pending') {
      world.pendingSponsored = { nonce, calls, account: request.account };
      return reply({ error: 'WALLET_SUBMISSION_UNCERTAIN' }, 502);
    }
    if (world.pendingSponsored?.nonce === nonce) return reply({ error: 'REVERTED: Kamui: duplicated nonce' }, 400);
    // The account takes a nonce once; the relayer's preflight sees the second use revert, as the chain would.
    if (world.usedNonces.has(nonce)) return reply({ error: 'REVERTED: Kamui: duplicated nonce' }, 400);
    world.beforeSponsored?.();
    world.beforeSponsored = undefined;
    try {
      inOneBlock(world, '0xbbb', () => applySponsored(world, calls, request.account), world.inSameBlock);
    } catch (error) {
      // The relayer's preflight sees it revert.
      return reply({ error: `REVERTED: ${(error as Error).message}` }, 400);
    }
    world.inSameBlock = undefined;
    // The relayer's transaction: one call, to the account's `execute_from_outside_v2`.
    if (calls.some((call) => call.selector === selector('propose_upgrade'))) world.transactions.set('0xbbb', ['0x1', request.account, hash.getSelectorFromName('execute_from_outside_v2'), hex(request.calldata.length), ...request.calldata]);
    world.usedNonces.add(nonce);
    if (uncertain === 'applied') return reply({ error: 'WALLET_SUBMISSION_UNCERTAIN' }, 502);
    return reply({ transaction_hash: '0xbbb' });
  });

  // Anyone may finish an upgrade: the relayer sends it unsigned.
  await context.route(`${KEYCHAIN}/api/wallet/upgrade/execute`, async (route) => {
    const body = route.request().postDataJSON();
    world.upgradeExecutions.push(body);
    executeOp(world, hex(BigInt(body.opId)));
    world.legacyUpgraded = true;
    world.classVersion! += 1;
    return json(route, { transaction_hash: '0xabc' });
  });

  // The backend's guardian recovery route: anyone's call, relayed; the fake account checks the
  // threshold and the approvals' shapes and moves the recovery the way the contract would.
  await context.route(`${KEYCHAIN}/api/recovery/guardian`, async (route) => {
    const body = route.request().postDataJSON();
    world.guardianRecoveryRequests.push(body);
    const now = Math.floor(Date.now() / 1000);
    if (body.action === 'initiate') return initiateGuardianRecovery(world, route, body);
    if (body.action === 'clear') return clearGuardianRecovery(world, route, now);
    if (body.action === 'finalize') return finalizeGuardianRecovery(world, route, body, now);
    return json(route, { error: 'GUARDIAN_BAD_REQUEST' }, 400);
  });

  // Anyone may finish a sign-in whose time is up; the new key's signature is over the owners anchor.
  await context.route(`${KEYCHAIN}/api/recovery/login`, async (route) => {
    const body = route.request().postDataJSON();
    world.finishLoginRequests.push(body);
    const pending = world.pendingOverride;
    if (!pending?.isLogin || !same(pending.newKey, body.newPubkey)) return json(route, { error: 'LOGIN_NOT_WAITING' }, 409);
    if (pending.readyAt > Math.floor(Date.now() / 1000)) return json(route, { error: 'LOGIN_NOT_READY' }, 409);
    if (!signedBy(newOwnerMessageHash(body.account, hex(world.anchor)), body.signature[0], body.signature[1], body.newPubkey)) return json(route, { error: 'LOGIN_REFUSED' }, 400);
    world.owners.push(body.newPubkey);
    inOneBlock(world, '0xfff', () => ownersChanged(world, { what: 'added', key: body.newPubkey }));
    return json(route, { transaction_hash: '0xfff' });
  });

  const registry = (path: string, action: RegistryAction, handle: (body: any) => unknown, subjectOf: (body: any) => string | undefined) =>
    context.route(`${KEYCHAIN}/api/registry/sessions${path}`, async (route) => {
      const body = route.request().postDataJSON();
      world.registryRequests.push({ action, body });
      if (world.registryDown) return json(route, { error: 'unavailable' }, 503);
      const refusal = registryRefusal(world, action, body, subjectOf(body));
      if (refusal) return json(route, { error: refusal }, 401);
      return json(route, handle(body));
    });
  await context.route(`${KEYCHAIN}/api/registry/sessions`, async (route) => {
    const body = route.request().postDataJSON();
    world.registryRequests.push({ action: 'put', body });
    if (world.registryDown) return json(route, { error: 'unavailable' }, 503);
    const refusal = registryRefusal(world, 'put', body, body.session?.publicKey);
    if (refusal) return json(route, { error: refusal }, 401);
    // The backend's choices where the spec is silent: no expired sessions, at most 50 records
    // for an account, and keys answered as lower-case hex without leading zeros.
    if (body.session.validUntil <= Date.now() / 1000) return json(route, { error: 'SESSION_EXPIRED' }, 400);
    const key = hex(BigInt(body.session.publicKey));
    if (world.registryFull && !world.registry.has(key)) return json(route, { error: 'REGISTRY_FULL' }, 409);
    world.registry.set(key, { ...body.session, publicKey: key, createdAt: Math.floor(Date.now() / 1000) });
    return json(route, { ok: true });
  });
  await registry('/list', 'list', () => ({ sessions: [...world.registry.values()].reverse() }), () => undefined);
  await registry('/remove', 'remove', (body) => {
    world.registry.delete(hex(BigInt(body.publicKey)));
    return { ok: true };
  }, (body) => body.publicKey);

  // Apple answers in the fragment when asked with response_mode=fragment, and sends a code
  // along with the token.
  await context.route('https://appleid.apple.com/**', async (route) => {
    const url = new URL(route.request().url());
    world.appleVisits.push(Object.fromEntries(url.searchParams));
    if (world.appleError) return sendBack(route, `${url.searchParams.get('redirect_uri')}#error=${world.appleError}&state=${url.searchParams.get('state')}`);
    const back = `${url.searchParams.get('redirect_uri')}#code=fake-code&id_token=${token(url.searchParams.get('nonce')!, APPLE_CLAIMS)}&state=${url.searchParams.get('state')}`;
    return sendBack(route, back);
  });

  await context.route('https://accounts.google.com/**', async (route) => {
    world.issuerVisits += 1;
    const url = new URL(route.request().url());
    const back = `${url.searchParams.get('redirect_uri')}#id_token=${token(url.searchParams.get('nonce')!)}&state=${url.searchParams.get('state')}`;
    return sendBack(route, back, world.issuerIsolatesOpener ? { 'cross-origin-opener-policy': 'same-origin' } : {});
  });
}

/** Serves a blank page for an app origin, so tests can start requests from it. */
export async function installApp(context: BrowserContext, origin: string) {
  await context.route(`${origin}/**`, (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>app</title><p>app</p>' }),
  );
}

export const selectorOf = selector;


/**
 * Opens a folded part of a page by the words of its line, as a person would, if it is closed. A
 * click while an action draws the page again is lost, and a person clicks again.
 */
export async function unfold(within: Page | Locator, words: string | RegExp): Promise<void> {
  const line = within.locator('summary').filter({ hasText: words });
  const open = () => line.evaluate((node) => (node.parentElement as HTMLDetailsElement).open);
  await expect(async () => {
    if (!(await open())) await line.click();
    expect(await open()).toBe(true);
  }).toPass();
}

/** Goes to the end of a request, as a person would: what is asked is seen before it can be approved. */
export async function readToTheEnd(page: Page): Promise<void> {
  await page.locator('.actions').waitFor();
  await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
}

/** Opens the sign-in options for guardians and recovery files. */
export async function moreWaysToSignIn(page: Page): Promise<void> {
  const details = page.locator('details.more');
  if (!(await details.evaluate((node) => (node as HTMLDetailsElement).open))) await details.locator('summary').click();
}
