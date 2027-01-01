// POST /relay: submits `recover` with a proof the browser generated. The JWT is not sent to this route. Everything below runs before the relayer pays: shape, markers, a base block old enough to have a stored hash, one relay
// per account at a time, the account's class and keys, and that the facts bind exactly the
// recovery requested (account, identity, new key, owners anchor, no override). What slips past
// still reverts at the free fee estimate in relayRecover.
import { isKnownClass } from '@kamui/shared/account-classes';
import { mainnetClassRegistry, SN_MAIN_CLASS_REGISTRIES, type ClassRegistry } from '@kamui/shared/class-registry';
import { RpcError } from 'starknet';
import { recoverMessageHash } from '../../social-account';
import { HttpError } from '../../http';
import { log } from '../../log';
import { isServedAddress, knownClasses } from './account-class';
import type { RecoveryJournal } from './jobs';
import { relayRecover, type RecoverContext } from './recover';
import { readPass } from '../sponsor/passes';
import { shortStringFelt } from '../../short-string';

export type RelayRequest = {
  account: string;
  newPubkey: string;
  signature: string[];
  /** The SNIP-36 proof, base64. */
  proof: string;
  /** 9 felts: PROOF2, VIRTUAL_SNOS, program hash, VIRTUAL_SNOS0, base block, base hash, config hash, 1, message hash. */
  proofFacts: string[];
  override?: boolean;
  /** A sign-up pass of the app the user came from (sponsor/passes.ts). */
  pass?: string;
};
export type RelayResult = { address: string; identity: string; transaction_hash: string; override: boolean };

/** Decoded proof cap enforced by the gateway (max_proof_size on 0.14.5). */
export const MAX_PROOF_BYTES = 480_000;
/**
 * The chain only accepts a proof whose base block has a stored hash: at least this many blocks
 * old (STORED_BLOCK_HASH_BUFFER in the blockifier). The contract caps the age at
 * PROOF_VALIDITY_BLOCKS for both recovery paths; the relay does not, and an old proof reverts
 * at the free fee estimate.
 */
export const MIN_PROOF_AGE_BLOCKS = 10;
const FIELD_PRIME = 2n ** 251n + 17n * 2n ** 192n + 1n;
const felt = (v: unknown): v is string => typeof v === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(v) && BigInt(v) < FIELD_PRIME;
// The version bytes and circuit root a proof starts with. A network accepts one circuit at a time
// and changes it without a version change, so both are relayed and Starknet decides: a proof of
// the circuit it does not use is refused at admission (INVALID_PROOF), and the recovery is not paid.
const V2_HEADERS = [
  '020400098446bd35fd2272efe19bf43aac7037b3b7e25e86d94170d95198245bbb8dc7', // starkware-libs/proving e0035ffc
  '0204006052890aece04a870f0e959ad885e4bbe66150fc6fbd45393f37aee6a77caf82', // starkware-libs/proving 9ec459a7
].map((header) => Buffer.from(header, 'hex'));
// V4 OS config hashes (Starknet >= 0.14.3). Upstream OsChainInfo hashes only
// [StarknetOsConfig4, chain_id, STRK fee token] with Blake2s (no public keys for the virtual OS),
// independent of block number/hash. Both networks use the same STRK token address. The SDK's
// test/client-proving.test.ts recomputes both pins from that formula; a change of network
// version, program or circuit must review them.
const SEPOLIA_V2_CONFIG = BigInt('0x57ed4d5e20d617d8cc087a5882eae4f71d005172326be6439b2e1fd8b4dc57');
const MAINNET_V2_CONFIG = BigInt('0x5b3bc83b3a47231aa5f15e73309ef7e09e087bd4ace767656fe5d713f6e2d7a');
// The OS config hash a proof must commit to, by the API's configured chain.
const V2_CONFIG_BY_CHAIN: Record<string, bigint> = { SN_SEPOLIA: SEPOLIA_V2_CONFIG, SN_MAIN: MAINNET_V2_CONFIG };
const tag = (s: string) => BigInt(shortStringFelt(s));
const MARKERS: [number, bigint][] = [[0, tag('PROOF2')], [1, tag('VIRTUAL_SNOS')], [3, tag('VIRTUAL_SNOS0')], [7, 1n]];

/**
 * Whether this API may relay and pay for proofs. On mainnet only for a class marked production in
 * class-registry.ts: a non-production class (Carlos's proof class) trusts a test registry whose
 * owner can load any key, so its recoveries are refused here, as the keychain refuses to prove them.
 */
export function assertProofProfileAvailable(chain: string, classHash: string, table: Readonly<Record<string, ClassRegistry>> = SN_MAIN_CLASS_REGISTRIES): void {
  if (V2_CONFIG_BY_CHAIN[chain] === undefined) throw new HttpError(400, 'PROOF_PROFILE_UNAVAILABLE');
  if (chain === 'SN_MAIN' && !mainnetClassRegistry(classHash, table)?.production) throw new HttpError(400, 'PROOF_PROFILE_UNAVAILABLE');
}

/**
 * Whether any class this API serves may relay proofs: the check a relay makes before it reads
 * which class the account runs. The account's own class is checked once it is read.
 */
export function assertAnyProofProfileAvailable(chain: string, classHashes: readonly string[], table: Readonly<Record<string, ClassRegistry>> = SN_MAIN_CLASS_REGISTRIES): void {
  let refusal: HttpError | undefined;
  for (const classHash of classHashes) {
    try { assertProofProfileAvailable(chain, classHash, table); return; }
    catch (error) { if (!(error instanceof HttpError)) throw error; refusal = error; }
  }
  throw refusal ?? new HttpError(400, 'PROOF_PROFILE_UNAVAILABLE');
}

export type ParsedRelay = RelayRequest & { baseBlock: number; proofBytes: number };

function assertNoOverride(override: unknown): void {
  if (override !== undefined && typeof override !== 'boolean') throw new HttpError(400, 'BAD_OVERRIDE');
  // Refused for now: no Kamui client sends it.
  if (override) throw new HttpError(400, 'OVERRIDE_NOT_SUPPORTED');
}

export function parseRelayRequest(req: RelayRequest, chain: string): ParsedRelay {
  const config = V2_CONFIG_BY_CHAIN[chain];
  if (config === undefined) throw new HttpError(400, 'PROOF_PROFILE_UNAVAILABLE');
  if (!felt(req.account) || BigInt(req.account) === 0n) {
    throw new HttpError(400, 'BAD_ACCOUNT');
  }
  if (!felt(req.newPubkey) || BigInt(req.newPubkey) === 0n) {
    throw new HttpError(400, 'BAD_PUBLIC_KEY');
  }
  if (!Array.isArray(req.signature) || req.signature.length !== 2 || !req.signature.every(felt)) {
    throw new HttpError(400, 'BAD_SIGNATURE_FORMAT');
  }
  if (!Array.isArray(req.proofFacts) || req.proofFacts.length !== 9 || !req.proofFacts.every(felt)) {
    throw new HttpError(400, 'BAD_PROOF_FACTS');
  }
  assertNoOverride(req.override);
  if (typeof req.proof !== 'string' || req.proof.length > Math.ceil(MAX_PROOF_BYTES / 3) * 4 || req.proof.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(req.proof)) {
    throw new HttpError(400, 'BAD_PROOF');
  }

  const bytes = Buffer.from(req.proof, 'base64');
  if (bytes.toString('base64') !== req.proof) throw new HttpError(400, 'BAD_PROOF');
  if (!V2_HEADERS.some((header) => bytes.length > header.length && bytes.subarray(0, header.length).equals(header))) throw new HttpError(400, 'BAD_PROOF_PROFILE');
  const proofBytes = bytes.length;
  if (BigInt(req.proofFacts[2]) !== BigInt('0x1c7be3225dfb33359b3ba9ffbe1542b7da27879b6d89f47b967e512463fd324') || BigInt(req.proofFacts[6]) !== config) throw new HttpError(400, 'BAD_PROOF_FACTS');
  if (proofBytes < 1 || proofBytes > MAX_PROOF_BYTES) {
    throw new HttpError(400, 'BAD_PROOF');
  }

  for (const [i, value] of MARKERS) {
    if (BigInt(req.proofFacts[i]) !== value) {
      throw new HttpError(400, 'BAD_PROOF_FACTS');
    }
  }

  const baseBlock = Number(BigInt(req.proofFacts[4]));
  if (!Number.isSafeInteger(baseBlock)) {
    throw new HttpError(400, 'BAD_PROOF_FACTS');
  }

  return { ...req, baseBlock, proofBytes };
}

/** `classHash` is the class the account runs now, which may not be the one it was deployed with. */
export type ChainView = { head: number; classHash: string; identity: string; currentPubkey: string };

export function checkRelay(req: ParsedRelay, chain: ChainView, ctx: Pick<RecoverContext, 'classHash' | 'knownClassHashes' | 'audiences'>): string {
  if (chain.head - req.baseBlock < MIN_PROOF_AGE_BLOCKS) {
    throw new HttpError(400, 'PROOF_TOO_RECENT');
  }

  if (!isKnownClass(chain.classHash, knownClasses(ctx))) {
    throw new HttpError(400, 'WRONG_CLASS');
  }

  const expected = recoverMessageHash(req.account, chain.identity, req.newPubkey, chain.currentPubkey, false);
  if (BigInt(req.proofFacts[8]) !== expected) {
    throw new HttpError(400, 'PROOF_MISMATCH');
  }

  // The address commits to the class the account was deployed with. An upgraded account runs
  // another one, so any class served here may be the one at birth.
  if (!isServedAddress(req.account, chain.identity, Object.values(ctx.audiences), knownClasses(ctx))) {
    throw new HttpError(400, 'WRONG_AUDIENCE');
  }

  return chain.identity;
}

const inFlight = new Set<string>();

export async function relayProof(body: RelayRequest, ctx: RecoverContext, journal: RecoveryJournal): Promise<RelayResult> {
  // Validate the request. Which class the account runs is read below; here the API must serve
  // at least one class that may relay proofs on this chain.
  assertAnyProofProfileAvailable(ctx.chain, knownClasses(ctx));
  const req = parseRelayRequest(body, ctx.chain);
  const head = await ctx.provider.getBlockNumber();

  // Avoid duplicate requests
  const key = BigInt(req.account).toString(16);
  if (inFlight.has(key)) {
    throw new HttpError(409, 'IN_PROGRESS');
  }

  inFlight.add(key);

  try {
    let classHash: string;
    try {
      classHash = await ctx.provider.getClassHashAt(req.account);
    } catch (e) {
      if (e instanceof RpcError && e.isType('CONTRACT_NOT_FOUND')) throw new HttpError(400, 'ACCOUNT_NOT_DEPLOYED');
      throw e;
    }
    if (!isKnownClass(classHash, knownClasses(ctx))) throw new HttpError(400, 'WRONG_CLASS');
    // A legacy class on mainnet relays only if it is production too (a class bound to a test
    // registry never is), whatever the current class allows.
    assertProofProfileAvailable(ctx.chain, classHash);

    const [[identity], [currentPubkey]] = await Promise.all([
      ctx.provider.callContract({ contractAddress: req.account, entrypoint: 'identity' }),
      // Kamui: the proof binds the owners anchor where upstream bound the account's single key.
      ctx.provider.callContract({ contractAddress: req.account, entrypoint: 'get_owners_anchor' }),
    ]);

    checkRelay(req, { head, classHash, identity, currentPubkey }, ctx);

    const transaction_hash = await relayRecover({ address: req.account, identity }, req.newPubkey, req.signature, req.proof, req.proofFacts, ctx, journal, readPass(req.pass));
    log('info', 'recovered', { account: req.account, tx: transaction_hash, proving: 'browser', bytes: req.proofBytes });

    return {
      address: req.account,
      identity,
      transaction_hash,
      override: false
    };
  } finally {
    inFlight.delete(key);
  }
}
