// An app registers itself: POST /apps/signup, and /apps/token/reset for a lost or stolen token.
// Off unless SPONSOR_APPS_SIGNUP=true.
//
// The owner is a Starknet account, any wallet, deployed on this network. It signs SNIP-12 typed
// data that names the action, the app, a time and a random nonce, and the account itself is
// asked whether the signature is good. The chain id and the account are part of the signed hash,
// so a message for one network or one account is useless on another, and each is accepted once.
//
// Signing up proves control of an address and no more. The app starts without a budget: an
// operator gives it one (scripts/sponsor-apps.ts), and only with a total.
import { constants, RpcError, type TypedData, typedData } from 'starknet';
import { isKnownClass } from '@kamui/shared/account-classes';
import { HttpError } from '../../http';
import { shortStringFelt } from '../../short-string';
import { isOwnerSignature, ownerSignatureCalldata } from '../owner-signature';
import { knownClasses } from '../recovery/account-class';
import { MAX_CLOCK_SKEW_SECONDS, type RegistryContext } from '../registry/registry';
import { APP_KEY } from './accounting';
import { isAppName } from './apps';
import type { FundingController } from './funding';

export type SignedAppRequest = {
  account: string;
  name?: unknown;
  appKey?: unknown;
  timestamp?: unknown;
  nonce?: unknown;
  signature?: unknown;
};
export type SignupContext = RegistryContext & { funding: FundingController };
export type AppAction = 'create app' | 'reset token';

const VALID = BigInt(shortStringFelt('VALID'));
/** Room for a passkey or a multisig wallet, and a bound on what one request makes a node do. */
const MAX_SIGNATURE_FELTS = 300;

const isFelt = (value: unknown): value is string =>
  typeof value === 'string' && /^(0x[0-9a-fA-F]{1,64}|[0-9]{1,77})$/.test(value) && BigInt(value) < constants.PRIME;
const felt = (value: string) => `0x${BigInt(value).toString(16)}`;

/** What the owner signs. `docs/snippets/node/register-app.ts` builds the same; a test compares them. */
export function appRequestTypedData(
  chainId: string,
  action: AppAction,
  app: string,
  timestamp: number,
  nonce: string,
): TypedData {
  return {
    types: {
      StarknetDomain: [
        { name: 'name', type: 'shortstring' },
        { name: 'version', type: 'shortstring' },
        { name: 'chainId', type: 'shortstring' },
        { name: 'revision', type: 'shortstring' },
      ],
      KamuiApp: [
        { name: 'Action', type: 'shortstring' },
        { name: 'App', type: 'string' },
        { name: 'Timestamp', type: 'timestamp' },
        { name: 'Nonce', type: 'felt' },
      ],
    },
    primaryType: 'KamuiApp',
    domain: { name: 'Kamui apps', version: '1', chainId, revision: '1' },
    message: { Action: action, App: app, Timestamp: timestamp, Nonce: nonce },
  };
}

/** The class of the account, or ACCOUNT_NOT_DEPLOYED: an undeployed one cannot be asked. */
async function classOf(account: string, ctx: SignupContext): Promise<string> {
  try {
    return await ctx.provider.getClassHashAt(account);
  } catch (e) {
    if (e instanceof RpcError && e.isType('CONTRACT_NOT_FOUND')) throw new HttpError(400, 'ACCOUNT_NOT_DEPLOYED');
    throw e;
  }
}

async function assertSigned(account: string, message: string, signature: string[], ctx: SignupContext): Promise<void> {
  // A legacy Kamui class also accepts a session key here, which any connected app may hold.
  if (isKnownClass(await classOf(account, ctx), knownClasses(ctx)) && !isOwnerSignature(signature)) {
    throw new HttpError(400, 'BAD_SIGNATURE_FORMAT');
  }
  let answer: string[];
  try {
    answer = await ctx.provider.callContract({
      contractAddress: account,
      entrypoint: 'is_valid_signature',
      calldata: ownerSignatureCalldata(message, signature),
    });
  } catch (e) {
    // Many accounts panic on a wrong signature, and a contract that is no account has no such
    // function; both are refusals, not an outage.
    if (e instanceof RpcError && (e.isType('CONTRACT_ERROR') || e.isType('ENTRYPOINT_NOT_FOUND')))
      throw new HttpError(401, 'BAD_SIGNATURE');
    throw e;
  }
  if (answer.length !== 1 || !isFelt(answer[0]) || BigInt(answer[0]) !== VALID)
    throw new HttpError(401, 'BAD_SIGNATURE');
}

/** The owner, once the account confirmed that it signed exactly this and had not sent it before. */
async function authorisedOwner(
  body: SignedAppRequest,
  action: AppAction,
  app: string,
  ctx: SignupContext,
): Promise<string> {
  const { timestamp, nonce, signature } = body;
  if (!isFelt(body.account) || BigInt(body.account) === 0n) throw new HttpError(400, 'BAD_ACCOUNT');
  if (typeof timestamp !== 'number' || !Number.isSafeInteger(timestamp) || timestamp <= 0)
    throw new HttpError(400, 'BAD_TIMESTAMP');
  if (!isFelt(nonce)) throw new HttpError(400, 'BAD_NONCE');
  if (
    !Array.isArray(signature) ||
    signature.length === 0 ||
    signature.length > MAX_SIGNATURE_FELTS ||
    !signature.every(isFelt)
  )
    throw new HttpError(400, 'BAD_SIGNATURE_FORMAT');
  const now = (ctx.now ?? (() => Math.floor(Date.now() / 1000)))();
  if (Math.abs(now - timestamp) > MAX_CLOCK_SKEW_SECONDS) throw new HttpError(401, 'STALE_TIMESTAMP');

  const owner = felt(body.account);
  const message = felt(
    typedData.getMessageHash(appRequestTypedData(ctx.chainId, action, app, timestamp, felt(nonce)), owner),
  );
  await assertSigned(owner, message, signature.map(felt), ctx);
  if (!(await ctx.store.useOnce(message, timestamp + MAX_CLOCK_SKEW_SECONDS, now)))
    throw new HttpError(401, 'REPLAYED');
  return owner;
}

/** POST /apps/signup {account, name, timestamp, nonce, signature} => { appKey, token } */
export async function signUp(body: SignedAppRequest, ctx: SignupContext): Promise<{ appKey: string; token: string }> {
  if (!isAppName(body.name)) throw new HttpError(400, 'BAD_APP_NAME');
  const owner = await authorisedOwner(body, 'create app', body.name, ctx);
  return ctx.funding.registerApp!(owner, body.name);
}

/** POST /apps/token/reset {account, appKey, timestamp, nonce, signature} => { token } */
export async function resetToken(body: SignedAppRequest, ctx: SignupContext): Promise<{ token: string }> {
  if (typeof body.appKey !== 'string' || !APP_KEY.test(body.appKey)) throw new HttpError(400, 'BAD_APP_KEY');
  const owner = await authorisedOwner(body, 'reset token', body.appKey, ctx);
  return ctx.funding.resetAppToken!(owner, body.appKey);
}
