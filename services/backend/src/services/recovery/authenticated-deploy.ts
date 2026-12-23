// Authenticate a first deployment, without executing or proving the token on the server.
import { discord } from '@kamui/shared/discord';
import { sameClass } from '@kamui/shared/account-classes';
import { accountAddress, deployCall, extractIdentity } from '../../social-account';
import { knownClasses } from './account-class';
import { verifyJwt } from '../../jwk/verification';
import { storedKey } from '../../jwk/modulus';
import { HttpError } from '../../http';
import { HOUR } from '../../limiter';
import { errorCode } from '../../log';
import { assertPepperShape, confirmPepper } from './pepper';
import { isDeployed, precheckRecover, type RecoverContext, type RecoverRequest } from './recover';
import type { RecoveryJournal } from './jobs';
import { journaledTransaction, waitForAcceptedTransaction } from './transaction';

async function requireRegisteredKey(ctx: RecoverContext, token: { iss: string; kid: string }, modulus: string) {
  if (ctx.registryAddress) {
    const limbs = await storedKey(
      { provider: ctx.provider, registryContractAddress: ctx.registryAddress },
      token.iss,
      token.kid,
    );
    if (!limbs) throw new HttpError(409, 'KEY_NOT_IN_REGISTRY');
    if (token.iss === discord.iss) {
      const n = BigInt('0x' + Buffer.from(modulus, 'base64url').toString('hex'));
      if (limbs.some((l, i) => l !== ((n >> BigInt(i * 96)) & ((1n << 96n) - 1n))))
        throw new HttpError(409, 'KEY_NOT_IN_REGISTRY');
    }
  }
}

export async function prepareDeployment(req: RecoverRequest, ip: string, ctx: RecoverContext) {
  if (req.override) throw new HttpError(400, 'OVERRIDE_NOT_SUPPORTED');
  const token = precheckRecover(req, ctx);
  if (
    token.iss === discord.iss &&
    (ctx.chain !== 'SN_SEPOLIA' ||
      !sameClass(ctx.classHash, discord.account) ||
      !sameClass(ctx.registryAddress, discord.registry))
  )
    throw new HttpError(400, 'WRONG_CLASS');
  let signingKey;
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
    await requireRegisteredKey(ctx, token, signingKey.n);
    await confirmPepper(req, ctx.pepper);
    if (!(await ctx.limiter.take(`deploy:${ip}`, 3, HOUR))) throw new HttpError(429, 'RATE_LIMITED');
    if (!(await ctx.limiter.take('deploy', ctx.deploysPerHour, HOUR))) throw new HttpError(429, 'DEPLOY_CAP');
    const transaction_hash = await journaledTransaction(ctx, deployCall(token.aud, identity, ctx.classHash), {}, journal, 'prepare', { address, identity });
    await waitForAcceptedTransaction(ctx.provider, transaction_hash);
    return { address, identity, transaction_hash };
  };
}
