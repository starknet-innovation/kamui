// Client-proof orchestration. Only first deployment authentication sends a JWT to the API.
import { hash, type RpcProvider } from 'starknet';
import { httpRecoverBackend, type RecoverBackend, type RecoverRequest, type RecoveryPollingOptions } from './login.js';
import { KamuiReader } from './reader.js';
import { identity, accountAddress } from './address.js';
import { decodeIdToken } from './login.js';
import { sameFelt, shortStringFelt } from './utils.js';

export const V2_PROGRAM = '0x1c7be3225dfb33359b3ba9ffbe1542b7da27879b6d89f47b967e512463fd324';
// V4 OS config hashes (StarknetOsConfig4, Starknet >= 0.14.3): Blake2s over
// ['StarknetOsConfig4', chain id, STRK fee token], as OsChainInfo::compute_virtual_os_config_hash
// in starkware-libs/sequencer computes them. The program and header above do not depend on the
// chain; only this hash does. test/client-proving.test.ts recomputes both from the formula.
export const V2_SEPOLIA_CONFIG = '0x57ed4d5e20d617d8cc087a5882eae4f71d005172326be6439b2e1fd8b4dc57';
export const V2_MAINNET_CONFIG = '0x5b3bc83b3a47231aa5f15e73309ef7e09e087bd4ace767656fe5d713f6e2d7a';
const V2_CONFIGS: Record<string, string> = {
  [BigInt('0x534e5f5345504f4c4941').toString()]: V2_SEPOLIA_CONFIG,
  [BigInt('0x534e5f4d41494e').toString()]: V2_MAINNET_CONFIG,
};
/** The OS config hash a proof for `chainId` (felt) must carry, or null where Kamui has no proving profile. */
export function v2ConfigFor(chainId: string): string | null {
  try { return V2_CONFIGS[BigInt(chainId).toString()] ?? null; } catch { return null; }
}
/** The version bytes and circuit root of a proof made with starkware-libs/proving e0035ffc. */
export const V2_HEADER = '020400098446bd35fd2272efe19bf43aac7037b3b7e25e86d94170d95198245bbb8dc7';
/** The same for proving 9ec459a7. A network accepts one circuit at a time; the prover must match it. */
export const V2_HEADER_9EC459A7 = '0204006052890aece04a870f0e959ad885e4bbe66150fc6fbd45393f37aee6a77caf82';
const V2_HEADERS = [V2_HEADER, V2_HEADER_9EC459A7].map((header) => Uint8Array.from(header.match(/../g)!, (b) => Number.parseInt(b, 16)));
export type ClientProof = { proof: string; proofFacts: string[] };
const FIELD = (1n << 251n) + 17n * (1n << 192n) + 1n;
const felt = (v: unknown): v is string => typeof v === 'string' && /^0x[0-9a-f]{1,64}$/i.test(v) && BigInt(v) < FIELD;
const outputMismatch = () => new Error('prover: recovery output mismatch');
export type ClientProver = (request: RecoverRequest, anchor: string) => Promise<ClientProof>;

export function recoveryMessage(account: string, accountIdentity: string, newKey: string, anchor: string): string {
  return hash.computePoseidonHashOnElements([account, '0x0', '0x5', account, accountIdentity, newKey, anchor, '0x0']);
}

/** Validate the bootloader preimage before any proof reaches the paid submission endpoint. */
export function clientProofFacts(preimage: string[], expectedMessage: string, chainId: string): string[] {
  const config = v2ConfigFor(chainId);
  if (!config) throw new Error('prover: no proving profile for this network');
  if (!Array.isArray(preimage) || preimage.length !== 9 || !preimage.every(felt)) throw outputMismatch();
  const facts = [shortStringFelt('PROOF2'), shortStringFelt('VIRTUAL_SNOS'), ...preimage.slice(2)];
  if (BigInt(preimage[0]!) !== 1n || BigInt(preimage[1]!) !== 8n ||
      !sameFelt(facts[2]!, V2_PROGRAM) ||
      !sameFelt(facts[3]!, shortStringFelt('VIRTUAL_SNOS0')) ||
      BigInt(facts[4]!) > BigInt(Number.MAX_SAFE_INTEGER) ||
      !sameFelt(facts[6]!, config) ||
      BigInt(facts[7]!) !== 1n || !sameFelt(facts[8]!, expectedMessage)) throw outputMismatch();
  return facts;
}

/** Defense in depth for adapters: reject incompatible profiles and extra prover-owned data. */
function checkedProof(proof: ClientProof, expectedMessage: string, chainId: string): ClientProof {
  if (!proof || typeof proof.proof !== 'string' || proof.proof.length % 4 !== 0 ||
      proof.proof.length > 640_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(proof.proof)) throw new Error('prover: incompatible proof profile');
  let bytes: Uint8Array;
  try { bytes = Uint8Array.from(atob(proof.proof), c => c.charCodeAt(0)); }
  catch { throw new Error('prover: incompatible proof profile'); }
  if (bytes.length > 480_000 || !V2_HEADERS.some((header) => bytes.length > header.length && header.every((b, i) => bytes[i] === b))) throw new Error('prover: incompatible proof profile');
  if (!Array.isArray(proof.proofFacts) || proof.proofFacts.length !== 9 || !proof.proofFacts.every(felt) ||
      !sameFelt(proof.proofFacts[0]!, shortStringFelt('PROOF2')) ||
      !sameFelt(proof.proofFacts[1]!, shortStringFelt('VIRTUAL_SNOS'))) throw outputMismatch();
  const proofFacts = clientProofFacts(['0x1', '0x8', ...proof.proofFacts.slice(2)], expectedMessage, chainId);
  return { proof: proof.proof, proofFacts };
}

/**
 * The token must still be valid at the block the proof is based on. Asks for 15 minutes, or for half
 * the token's life when that is shorter: Twitch's tokens live 15 minutes in all.
 */
export function assertTokenLastsForProving(claims: { iat: number; exp: number }, now = Date.now() / 1000): void {
  const needed = Math.min(15 * 60, (claims.exp - claims.iat) / 2);
  if (claims.exp - now < needed) throw new Error('Sign in again: this token expires too soon for browser proving.');
}

export function browserRecoverBackend(args: {
  apiUrl: string; provider: RpcProvider; prove: ClientProver;
  /** The class the account is deployed with (its class at birth), which gives its address. */
  classHash: string;
  /** The network the caller is configured for (chain id felt). The provider must report the same one. */
  chainId: string;
  polling?: RecoveryPollingOptions; send?: Parameters<typeof httpRecoverBackend>[1];
  onStatus?: (message: string) => void;
  /** Local proving is complete; submission may now broadcast and cannot be cancelled. */
  onSubmitting?: () => void;
  /** A sign-up pass of the app the user came from: sent with what Kamui is asked to pay for. */
  pass?: string;
  /** Called before any first-deployment authentication or paid work. */
  assertSupported?: () => void;
}): RecoverBackend {
  const pass = args.pass === undefined ? {} : { pass: args.pass };
  return { async recover(request) {
    args.assertSupported?.();
    if (!v2ConfigFor(args.chainId)) throw new Error('prover: no proving profile for this network');
    const claims = decodeIdToken(request.jwt);
    assertTokenLastsForProving(claims);
    const id = identity(claims, request.pepper);
    if (!sameFelt(accountAddress(args.classHash, claims.aud, id), request.account)) throw new Error('prover: account mismatch');
    if (!sameFelt(await args.provider.getChainId(), args.chainId)) throw new Error('prover: the RPC is on another network than this keychain');
    const reader = new KamuiReader(args.provider, request.account);
    if (!(await reader.isDeployed())) {
      args.onStatus?.('Deploying your account…');
      const deployed = await httpRecoverBackend<typeof request & { pass?: string }>(args.apiUrl, args.send, args.polling, '/deploy/authenticated').recover({ ...request, ...pass });
      if (BigInt(deployed.transaction_hash) !== 0n) await args.provider.waitForTransaction(deployed.transaction_hash);
    }
    const anchor = await reader.ownersAnchor();
    // A changed owner set invalidates the ownership signature prepared by completeLogin.
    if (request.ownersAnchor !== undefined && (!felt(request.ownersAnchor) || !sameFelt(request.ownersAnchor, anchor))) {
      throw new Error('prover: owners changed; start a fresh sign-in before proving');
    }
    const expected = recoveryMessage(request.account, id, request.newPubkey, anchor);
    const proof = checkedProof(await args.prove(request, anchor), expected, args.chainId);
    args.onSubmitting?.();
    args.onStatus?.('Submitting your proof…');
    return httpRecoverBackend<ClientProof & { account: string; newPubkey: string; signature: string[]; override: false; pass?: string }>(args.apiUrl, args.send, args.polling, '/relay').recover({
      account: request.account, newPubkey: request.newPubkey, signature: request.signature, override: false, ...proof, ...pass,
    });
  } };
}
