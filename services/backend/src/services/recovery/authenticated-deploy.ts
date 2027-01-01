// Authenticate a first deployment, without executing or proving the token on the server.
import { sameClass } from '@kamui/shared/account-classes';
import { accountAddress, deployCall, extractIdentity } from '../../social-account';
import { knownClasses } from './account-class';
import { verifyJwt, type Jwk, type Jwt } from '../../jwk/verification';
import { filterEligibleKeys, modulusHash, storedKeyHash } from '../../jwk/modulus';
import { HttpError } from '../../http';
import { HOUR } from '../../limiter';
import { errorCode } from '../../log';
import { assertPepperShape, confirmPepper } from './pepper';
import { isDeployed, precheckRecover, type RecoverContext, type RecoverRequest } from './recover';
import type { RecoveryJournal } from './jobs';
import { readPass } from '../sponsor/passes';
import { journaledTransaction, waitForAcceptedTransaction } from './transaction';

/** The registry must hold the very key that signed this token: the proof is checked against it. */
async function requireRegisteredKey(ctx: RecoverContext, token: Jwt, signingKey: Jwk): Promise<void> {
  if (!ctx.registryAddress) return;
  const stored = await storedKeyHash({ provider: ctx.provider, registryContractAddress: ctx.registryAddress }, token.iss, token.kid);
  const signing = filterEligibleKeys([signingKey], token.iss).get(token.kid);
  if (stored === null || !signing || stored !== modulusHash(signing)) throw new HttpError(409, 'KEY_NOT_IN_REGISTRY');
}

export async function prepareDeployment(req: RecoverRequest & { pass?: string }, ip: string, ctx: RecoverContext) {
  if (req.override) throw new HttpError(400, 'OVERRIDE_NOT_SUPPORTED');
  const token = precheckRecover(req, ctx);
  let signingKey: Jwk;
  try {
    signingKey = await verifyJwt(token, await ctx.jwks.keys(token.iss, token.kid));
  } catch (e) {
    // The token's own faults are the client's: 400 with the verifier's name for it. A JWKS
    // fetch failure already carries its 502; anything else is a server failure.
    const code = errorCode(e);
    if (!(e instanceof HttpError) && ['UNKNOWN_KID', 'BAD_SIGNATURE', 'WRONG_ISSUER', 'TOKEN_EXPIRED'].includes(code)) throw new HttpError(400, code);
    throw e;
  }
  assertPepperShape(req.pepper, ctx.pepper);
  const identity = extractIdentity(token, req.pepper);
  // The account named must be this user's address under a class this deployment serves: the
  // current class for a new account, or a legacy class for one deployed before a class change.
  const classHash = knownClasses(ctx).find((candidate) => BigInt(accountAddress(token.aud, identity, candidate)) === BigInt(req.account));
  if (!classHash) throw new HttpError(400, 'WRONG_ACCOUNT');
  const address = accountAddress(token.aud, identity, classHash);
  return async (journal: RecoveryJournal) => {
    // Existing accounts never need a token/pepper service call in the normal client flow.
    if (await isDeployed(ctx.provider, address)) return { address, identity, transaction_hash: '0x0' };
    // Only the current class is deployed. A legacy address that is not deployed stays that way:
    // the user signs in to the current class's address instead.
    if (!sameClass(classHash, ctx.classHash)) throw new HttpError(400, 'LEGACY_CLASS_NOT_DEPLOYABLE');
    if (ctx.deploysPerHour === 0) throw new HttpError(403, 'DEPLOY_DISABLED');
    // A key the issuer signs with but the registry does not hold yet (a rotation not written yet)
    // verifies here and fails the proof: refuse before paying for the deployment.
    await requireRegisteredKey(ctx, token, signingKey);
    await confirmPepper(req, ctx.pepper);
    // The limits of everyone's new accounts. Players of one game can share an address, and their
    // app has limits of its own, so a deployment that its pass pays for does not count here.
    const takeShared = async () => {
      if (!(await ctx.limiter.take(`deploy:${ip}`, 3, HOUR))) throw new HttpError(429, 'RATE_LIMITED');
      if (!(await ctx.limiter.take('deploy', ctx.deploysPerHour, HOUR))) throw new HttpError(429, 'DEPLOY_CAP');
    };
    const pass = readPass(req.pass);
    const covered = pass !== null && ((await ctx.funding?.passCovers?.(pass, address, 'deployment')) ?? false);
    if (!covered) await takeShared();
    const payment = covered ? { pass, beforeShared: takeShared } : undefined;
    const transaction_hash = await journaledTransaction(ctx, deployCall(token.aud, identity, ctx.classHash), {}, journal, 'prepare', { address, identity }, payment);
    await waitForAcceptedTransaction(ctx.provider, transaction_hash);
    return { address, identity, transaction_hash };
  };
}
