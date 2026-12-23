import { discord } from '@kamui/shared/discord';
import { Account, CallData, RpcError, RpcProvider } from 'starknet';
import { HttpError } from '../../http';
import { ISSUERS, extractJwt, type Jwk, type Jwt } from '../../jwk/verification';
import type { Limiter } from '../../limiter';
import { errorCode, log } from '../../log';
import { metrics } from '../../metrics';
import { expectedNonce } from '../../social-account';
import type { RecoveryJournal } from './jobs';
import type { FundingController } from '../sponsor/funding';
import { journaledTransaction, waitForAcceptedTransaction } from './transaction';
import type { PepperSettings } from './pepper';

export type RecoverContext = {
  provider: RpcProvider;
  /** A proof broadcast transport that performs one request and follows no redirects. */
  proofBroadcast?: Pick<RpcProvider, 'invokeSignedTx'>;
  funding?: FundingController;
  assertPaidAvailable?: () => void | Promise<void>;
  /** Funded. Deploys accounts and submits recover. */
  relayer: Account;
  /** The configured chain name (SN_SEPOLIA, SN_MAIN). Selects the proof profile a relay accepts. */
  chain: string;
  /** The class new accounts deploy with. */
  classHash: string;
  /**
   * Every class this deployment serves, current first: the current class and the legacy ones
   * (packages/shared/src/account-classes.ts). Accounts of a legacy class sign in, manage
   * themselves and move funds, but are never deployed. Unset means the current class alone.
   */
  knownClassHashes?: readonly string[];
  /** The `aud` this backend serves per `iss`. A token from an issuer not listed here is refused. */
  audiences: Record<string, string>;
  /**
   * The JwkRegistry the class trusts, when it is known in code (SN_MAIN: class-registry.ts). A
   * first deployment is paid for only if the token's key is in it: otherwise the proof that follows
   * fails with UNKNOWN_KID, after the account was deployed.
   */
  registryAddress?: string;
  /** Cap on relayer-paid deployments through POST /deploy/authenticated. 0 disables the route. */
  deploysPerHour: number;
  /** Kamui: how the pepper in a request is confirmed before anything is paid for. */
  pepper: PepperSettings;
  /** Kamui: the issuers' keys, cached (jwk/verification.ts). */
  jwks: { keys(iss: string, kid?: string): Promise<Jwk[]> };
  /** Kamui: the limiter behind every cap in these routes (limiter.ts). */
  limiter: Limiter;
};
export type RecoverRequest = {
  jwt: string;
  account: string;
  newPubkey: string;
  blinding: string;
  /** Secret input of the identity hash, see `extractIdentity`. Confirmed with the pepper service. */
  pepper: string;
  /** Kamui: the device key's signature for the pepper service. Required when one is configured. */
  keyProof?: string[];
  signature: string[];
  /** 
   * This flag is used to denote that a recovery override is requested
   * 
   * The JWT's aud is a whitelisted recovery aud, not the one `account` 
   * was created with. 
   */
  override?: boolean;
};
export type RecoverResult = { address: string; identity: string; transaction_hash: string };

export const HEX = /^0x[0-9a-fA-F]+$/;

/** Longer than any Google or Apple ID token; bounds what is parsed before anything is verified. */
export const MAX_JWT_LENGTH = 8_192;

/**
 * Kamui (audit finding #3): everything that can be checked from the request alone, before any
 * outbound call. The claims are not trusted yet; a token that fails here would fail later too.
 */
export function precheckRecover(req: RecoverRequest, ctx: Pick<RecoverContext, 'audiences'>, now = Date.now()): Jwt {
  if (!Array.isArray(req.signature) || req.signature.length !== 2 || !req.signature.every((s) => typeof s === 'string' && HEX.test(s)))
    throw new HttpError(400, 'BAD_SIGNATURE_FORMAT');
  if (!HEX.test(req.newPubkey)) throw new HttpError(400, 'BAD_PUBLIC_KEY');
  if (!HEX.test(req.blinding)) throw new HttpError(400, 'BAD_BLINDING');
  if (!HEX.test(req.pepper)) throw new HttpError(400, 'BAD_PEPPER');
  if (!HEX.test(req.account)) throw new HttpError(400, 'BAD_ACCOUNT');
  if (req.jwt.length > MAX_JWT_LENGTH) throw new HttpError(400, 'BAD_JWT');

  let token: Jwt;
  try {
    token = extractJwt(req.jwt);
  } catch (e) {
    // A JSON error would echo part of the token; only our own codes pass.
    const code = errorCode(e);
    throw new HttpError(400, ['BAD_JWT', 'UNSUPPORTED_ALG', 'BAD_PAYLOAD'].includes(code) ? code : 'BAD_JWT');
  }
  if (token.iss !== discord.iss && !ISSUERS.some((i) => i.iss === token.iss)) throw new HttpError(400, 'WRONG_ISSUER');
  if (token.aud !== ctx.audiences[token.iss]) throw new HttpError(400, 'WRONG_AUDIENCE');
  if (typeof token.exp !== 'number' || token.exp <= now / 1000) throw new HttpError(400, 'TOKEN_EXPIRED');
  if (typeof token.nonce !== 'string' || !/^0x[0-9a-f]{1,64}$/.test(token.nonce)) throw new HttpError(400, 'BAD_NONCE');
  if (BigInt(token.nonce) !== expectedNonce(req.newPubkey, req.blinding)) throw new HttpError(400, 'NONCE_MISMATCH');
  return token;
}

/**
 * Submits `recover(newPubkey, signature)` from the relayer with the proof attached and waits for it.
 * starknet.js estimates the fee first with the facts attached, so a `recover` that would revert
 * throws here at no cost; that revert comes back as a 400 with the contract's reason.
 */
export async function relayRecover(
  result: Omit<RecoverResult, 'transaction_hash'>,
  newPubkey: string,
  signature: string[],
  proof: string,
  proofFacts: string[],
  ctx: Pick<RecoverContext, 'relayer' | 'provider' | 'proofBroadcast' | 'funding' | 'assertPaidAvailable'>,
  journal: RecoveryJournal,
): Promise<string> {
  const { address } = result;
  // The gateway rejects a decoded proof above max_proof_size (480,000 bytes on 0.14.5).
  log('debug', 'proof_ready', { account: address, bytes: Buffer.from(proof, 'base64').length, facts: proofFacts.length });
  let transaction_hash: string;
  try {
    const call = { contractAddress: address, entrypoint: 'recover', calldata: CallData.compile([newPubkey, signature]) };
    transaction_hash = await journaledTransaction(ctx, call, { proof, proofFacts }, journal, 'recover', result);
  } catch (e) {
    if (e instanceof RpcError) throw new HttpError(400, `REVERTED: ${revertReason(e)}`);
    throw e;
  }
  metrics.relayerTransactions.inc({ kind: 'recover' });
  await waitForAcceptedTransaction(ctx.provider, transaction_hash);
  return transaction_hash;
}

/** The contract's failure reason out of an estimate error, without the request echo (which carries the proof). */
function revertReason(e: RpcError): string {
  const { data } = e.baseError as { data?: unknown };
  const text = typeof data === 'string' ? data : JSON.stringify(data ?? e.baseError.message);
  const felts = [...text.matchAll(/'([A-Za-z0-9_/-]+)'/g)].map((m) => m[1]).filter((s) => s !== 'ENTRYPOINT_FAILED');
  return felts.length ? felts.join(', ') : text.slice(0, 300);
}

/** True when a contract lives at `address`. Only "contract not found" counts as no. */
export async function isDeployed(provider: RpcProvider, address: string): Promise<boolean> {
  try {
    await provider.getClassHashAt(address);
    return true;
  } catch (e) {
    if (e instanceof RpcError && e.isType('CONTRACT_NOT_FOUND')) return false;
    throw e;
  }
}
