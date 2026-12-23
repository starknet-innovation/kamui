// Login: from an issuer sign-in to a device key that owns the account.
//
// The steps, in order:
//   1. beginLogin        pick a blinding value; the token's nonce binds the device key to it
//   2. authUrl           send the user to the issuer with that nonce
//   3. parseLoginRedirect or exchangeDiscordCode checks the response and device nonce
//   4. fetchPepper       ask the pepper service (with a key proof), or use a recovery file
//   5. completeLogin     find the account; if this device is not an owner yet, use the supplied
//                        recovery adapter (browser proving with browserRecoverBackend)
//
// The flow follows keep-starknet-strange/social-account's client (MIT), changed for Kamui: an
// owner set instead of one key, a pepper, and no proof at all when the device already owns
// the account. Storing the attempt across the redirect and doing the redirect itself are left
// to the caller (the keychain).
import { sha256 } from '@noble/hashes/sha2.js';
import { toBase64Url } from './signers/encoding.js';
import { hash, type ProviderInterface } from 'starknet';
import { accountAddressFromLogin, type LoginClaims } from './address.js';
import { signNewOwner } from './owners.js';
import { MAX_PEPPER, pepperFileMatchesLogin, type PepperFile } from './pepper.js';
import { KamuiServiceError, serviceRefusal } from './service-error.js';
import { KamuiReader } from './reader.js';
import { type KeyPair, randomFelt, sameFelt, shortStringFelt, signHash, toHex } from './utils.js';

export type LoginProvider = 'google' | 'apple' | 'discord';

const AUTH_URLS: Record<LoginProvider, string> = {
  google: 'https://accounts.google.com/o/oauth2/v2/auth',
  discord: 'https://discord.com/api/oauth2/authorize',
  apple: 'https://appleid.apple.com/auth/authorize',
};

/** What must survive the redirect to the issuer and back. Keep the single-use PKCE verifier private. */
export type LoginAttempt = {
  provider: LoginProvider;
  verifier?: string;
  /** Random value hidden in the nonce; needed again for the pepper and the proof. */
  blinding: string;
  /** `poseidon(device_public_key, blinding)`, lowercase hex. Sent to the issuer as the nonce. */
  nonce: string;
  /** Random value echoed by the issuer, against login CSRF. */
  state: string;
};

/** The nonce the account contract and the pepper service expect in the token. */
export function loginNonce(devicePublicKey: string, blinding: string): string {
  return toHex(hash.computePoseidonHashOnElements([devicePublicKey, blinding]));
}

export function beginLogin(provider: LoginProvider, devicePublicKey: string): LoginAttempt {
  const blinding = randomFelt();
  const verifier = provider === 'discord' ? toBase64Url(crypto.getRandomValues(new Uint8Array(32))) : undefined;
  return {
    provider,
    ...(verifier ? { verifier } : {}),
    blinding,
    nonce: loginNonce(devicePublicKey, blinding),
    state: randomFelt(),
  };
}

/** Where to send the user. Discord returns a query code. Google and Apple return a fragment. */
export function authUrl(attempt: LoginAttempt, clientId: string, redirectUri: string): string {
  const url = new URL(AUTH_URLS[attempt.provider]);
  if (attempt.provider === 'discord') {
    if (!attempt.verifier) throw Error('login: missing PKCE verifier');
    url.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      state: attempt.state,
      nonce: attempt.nonce,
      scope: 'openid',
      response_type: 'code',
      code_challenge_method: 'S256',
      code_challenge: toBase64Url(sha256(new TextEncoder().encode(attempt.verifier))),
    }).toString();
    return url.href;
  }
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    nonce: attempt.nonce,
    state: attempt.state,
    ...(attempt.provider === 'google'
      ? { response_type: 'id_token', scope: 'openid', prompt: 'select_account' }
      // Apple refuses a bare id_token, and any scope forces form_post. Without a scope the token
      // lands in the fragment like Google's. The code that comes with it is ignored.
      : { response_type: 'code id_token', response_mode: 'fragment' }),
  }).toString();
  return url.toString();
}

export type IdTokenClaims = LoginClaims & { nonce: string; exp: number; iat: number };

/**
 * Reads an id_token's claims WITHOUT checking its signature. That is deliberate: the pepper
 * service, the backend and the account contract each verify the token. Nothing here may be
 * trusted for a security decision on the client's side.
 */
export function decodeIdToken(idToken: string): IdTokenClaims {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('login: the id_token is not a JWT');
  let payload: any;
  try {
    const base64 = parts[1]!.replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    payload = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error('login: the id_token payload cannot be read');
  }
  if (payload?.iss === 'https://discord.com') {
    const { aud, azp } = payload;
    if (!Array.isArray(aud) || aud.length !== 1 || (azp !== undefined && azp !== aud[0]))
      throw Error('login: invalid Discord audience');
    payload.aud = aud[0];
  }
  for (const field of ['iss', 'aud', 'sub', 'nonce'] as const) {
    if (typeof payload[field] !== 'string' || payload[field] === '') throw new Error(`login: the id_token has no ${field}`);
  }
  for (const field of ['exp', 'iat'] as const) {
    if (typeof payload[field] !== 'number') throw new Error(`login: the id_token has no ${field}`);
  }
  return { iss: payload.iss, aud: payload.aud, sub: payload.sub, nonce: payload.nonce, exp: payload.exp, iat: payload.iat };
}

/**
 * Reads the issuer's answer from the redirect URL fragment (`#id_token=...&state=...`).
 * Returns null when the fragment is not a login answer. Throws on an issuer error, a state
 * that does not match the attempt, or a token issued for another nonce.
 */
export function parseLoginRedirect(
  fragment: string,
  attempt: LoginAttempt,
): { idToken: string; claims: IdTokenClaims } | null {
  if (attempt.provider === 'discord') throw Error('login: Discord requires a code exchange');
  const params = new URLSearchParams(fragment.replace(/^#/, ''));
  if (!params.has('id_token') && !params.has('error')) return null;
  if (params.has('error')) throw new Error(`login: ${attempt.provider} answered ${params.get('error')}`);
  if (params.get('state') !== attempt.state) throw new Error('login: state mismatch');
  const idToken = params.get('id_token')!;
  const claims = decodeIdToken(idToken);
  if (claims.iss === 'https://discord.com') throw Error('login: unexpected Discord token');
  if (claims.nonce !== attempt.nonce) throw new Error('login: the token was issued for another nonce');
  return { idToken, claims };
}

/** 'kamui.pepper.v1' as a short string: separates this signature from any other use of the key. */
const KEY_PROOF_DOMAIN = shortStringFelt('kamui.pepper.v1');

export type KeyProof = { public_key: string; blinding: string; signature: [string, string] };

/**
 * Proof for the pepper service that the caller holds the device key the token was issued for:
 * the key and blinding behind the nonce, and the key's signature over
 * `poseidon('kamui.pepper.v1', nonce)`. A token captured on its own cannot produce it.
 */
export function keyProof(attempt: LoginAttempt, device: KeyPair): KeyProof {
  if (!sameFelt(loginNonce(device.publicKey, attempt.blinding), attempt.nonce)) {
    throw new Error('login: this device key is not the one the attempt was started with');
  }
  const message = hash.computePoseidonHashOnElements([KEY_PROOF_DOMAIN, attempt.nonce]);
  return { public_key: device.publicKey, blinding: attempt.blinding, signature: signHash(message, device.privateKey) };
}

export type Pepper = { pepper: string; keyVersion: number };

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<Response>;

/** Settles with `work`, or rejects with `onTimeout()` after `ms`, even if `work` never settles. */
async function within<T>(ms: number, work: (signal: AbortSignal) => Promise<T>, onTimeout: () => Error): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(onTimeout());
    }, ms);
  });
  try {
    return await Promise.race([timedOut, work(controller.signal)]);
  } finally {
    clearTimeout(timer!);
  }
}

/**
 * Asks the pepper service for this user's pepper. Never falls back to pepper 0, and refuses a
 * pepper above 2^250 - 1 (`MAX_PEPPER`), which no recovery file could hold. The request and the
 * reading of the answer are bounded by `timeoutMs` (default 15 s): past it the result is a
 * `KamuiServiceError` with code `TIMEOUT`.
 */
export async function fetchPepper(args: {
  serviceUrl: string;
  idToken: string;
  attempt: LoginAttempt;
  device: KeyPair;
  fetch?: Fetch;
  timeoutMs?: number;
}): Promise<Pepper> {
  const send = args.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = args.timeoutMs ?? 15_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new KamuiServiceError('pepper', 'INVALID_TIMEOUT', 0, { message: 'pepper service: timeoutMs must be a positive number' });
  const request = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jwt: args.idToken, ...keyProof(args.attempt, args.device) }),
  };
  const { response, body } = await within(
    timeoutMs,
    async (signal) => {
      const response = await send(`${args.serviceUrl.replace(/\/$/, '')}/v1/pepper`, { ...request, signal });
      const body = (await response.json().catch(() => ({}))) as { pepper?: unknown; key_version?: unknown; error?: unknown };
      return { response, body };
    },
    () => new KamuiServiceError('pepper', 'TIMEOUT', 0, { message: `pepper service: no answer within ${timeoutMs} ms` }),
  );
  if (!response.ok) throw serviceRefusal('pepper', response, body?.error);
  if (typeof body?.pepper !== 'string' || !/^0x[0-9a-f]{1,64}$/.test(body.pepper) || BigInt(body.pepper) === 0n) {
    throw new KamuiServiceError('pepper', 'INVALID_PEPPER', response.status, { message: 'pepper service: no usable pepper in the answer' });
  }
  if (BigInt(body.pepper) > MAX_PEPPER) {
    throw new KamuiServiceError('pepper', 'INVALID_PEPPER', response.status, { message: 'pepper service: the pepper is out of range (above 2^250 - 1); a recovery file could not hold it' });
  }
  if (typeof body.key_version !== 'number') throw new KamuiServiceError('pepper', 'MISSING_KEY_VERSION', response.status, { message: 'pepper service: no key version in the answer' });
  return { pepper: body.pepper, keyVersion: body.key_version };
}

/**
 * Takes the pepper from a recovery file, after checking the file belongs to this login. Pass
 * `classHash` (the account class in use) to also refuse a file made for another class: such a
 * file is consistent with itself, so only the caller can tell.
 */
export function pepperFromFile(file: PepperFile, claims: LoginClaims, chainId: string, classHash?: string): Pepper {
  if (!pepperFileMatchesLogin(file, claims, chainId) || (classHash !== undefined && !sameFelt(file.classHash, classHash))) {
    throw new Error('login: this recovery file is for another user, application, class or network');
  }
  return { pepper: file.pepper, keyVersion: file.keyVersion };
}

/** Private login input passed locally to the recovery adapter, not necessarily to an API. */
export type RecoverRequest = {
  jwt: string;
  account: string;
  newPubkey: string;
  /** The new key's signature accepting ownership, bound to the account's owners anchor. */
  signature: [string, string];
  /** Local signature anchor, checked again before browser proving; omitted by older callers. */
  ownersAnchor?: string;
  blinding: string;
  pepper: string;
  /**
   * The key proof signature, so the backend can confirm the pepper with the pepper service
   * before it pays for a deployment or a proof.
   */
  keyProof: [string, string];
  override: false;
};

export interface RecoverBackend {
  /** Deploys if needed, generates a proof and submits recovery using the chosen adapter. */
  recover(request: RecoverRequest): Promise<{ transaction_hash: string }>;
}

export type RecoveryPollingOptions = {
  pollIntervalMs?: number;
  timeoutMs?: number;
  requestTimeoutMs?: number;
};

function failRecovery(answer: { error?: unknown } | null, response: Response, jobStatus?: unknown): never {
  const status = typeof jobStatus === 'number' ? jobStatus : response.status;
  const advice: Record<string, string> = {
    RECOVERY_INTERRUPTED: '; recovery was interrupted. Start a fresh sign-in to continue',
    RECOVERY_SUPERSEDED: '; the recovery transaction was replaced. Start a fresh sign-in to continue',
    RECOVERY_REVERTED: '; the recovery transaction reverted. Start a fresh sign-in to continue',
    RECOVERY_JOB_NOT_FOUND: '; recovery may still have completed. Check account ownership before signing in again',
  };
  const hint = typeof answer?.error === 'string' && Object.hasOwn(advice, answer.error) ? advice[answer.error] : '';
  throw serviceRefusal('recovery', response, answer?.error, status, hint);
}

/** Posts JSON and reads the answer, both bounded by `ms`, even if an injected transport ignores the signal. */
async function postRecoveryJson(send: Fetch, url: string, body: unknown, ms: number) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('recover API: request timed out'));
    }, ms);
  });
  try {
    return await Promise.race([timedOut, (async () => {
      const response = await send(url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: controller.signal,
      });
      return { response, answer: await response.json() };
    })()]);
  } finally {
    clearTimeout(timer!);
  }
}

type RecoveryPost = (path: string, body: unknown) => ReturnType<typeof postRecoveryJson>;
type RecoveryPause = (ms?: number) => Promise<void>;

const retryableRecoveryStatus = (status: number) => [429, 502, 503, 504].includes(status);
const recoveryRetryDelay = (status: number, interval: number) => (status === 429 ? 60_000 : interval);

/** Submits the job, retrying a lost or throttled submission twice with the same job id. */
async function submitRecoveryJob<T>(
  post: RecoveryPost, pause: RecoveryPause, interval: number, submissionPath: string, request: T, jobId: string,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    let reply;
    try { reply = await post(submissionPath, { ...request, jobId }); }
    catch {
      if (attempt >= 2) throw new KamuiServiceError('recovery', 'SUBMISSION_UNAVAILABLE', 0, { message: 'recover API: submission unavailable; recovery may still complete' });
      await pause(); continue;
    }
    const { response, answer } = reply;
    if (response.status === 202 && answer?.jobId === jobId) return;
    if (!retryableRecoveryStatus(response.status) || attempt >= 2) failRecovery(answer, response);
    await pause(recoveryRetryDelay(response.status, interval));
  }
}

/** Polls the job until it succeeds, fails or the deadline passes. */
async function pollRecoveryJob(
  post: RecoveryPost, pause: RecoveryPause, interval: number, jobId: string,
): Promise<{ transaction_hash: string }> {
  for (;;) {
    let reply;
    try { reply = await post('/recover/status', { jobId }); }
    catch { await pause(); continue; }
    const { response, answer } = reply;
    if (!response.ok) {
      if (!retryableRecoveryStatus(response.status)) failRecovery(answer, response);
      await pause(recoveryRetryDelay(response.status, interval)); continue;
    }
    if (answer?.status === 'failed') failRecovery(answer, response, answer.httpStatus);
    if (answer?.status === 'succeeded' && typeof answer.result?.transaction_hash === 'string') {
      return { transaction_hash: answer.result.transaction_hash };
    }
    if (answer?.status !== 'running') throw new KamuiServiceError('recovery', 'MALFORMED_JOB_STATUS', response.status, { message: 'recover API: malformed job status' });
    await pause();
  }
}

/** Submit once, then poll. Lost submissions are retried with the same random job capability. */
export function httpRecoverBackend<T = RecoverRequest>(
  apiUrl: string,
  send: Fetch = (url, init) => fetch(url, init),
  options: RecoveryPollingOptions = {},
  submissionPath: '/recover' | '/relay' | '/deploy/authenticated' = '/recover',
): { recover(request: T): Promise<{ transaction_hash: string }> } {
  const base = apiUrl.replace(/\/$/, '');
  const interval = options.pollIntervalMs ?? 2000;
  const timeout = options.timeoutMs ?? 20 * 60_000;
  const requestTimeout = options.requestTimeoutMs ?? 15_000;
  if (interval < 0 || timeout <= 0 || requestTimeout <= 0 || ![interval, timeout, requestTimeout].every(Number.isFinite)) {
    throw new KamuiServiceError('recovery', 'INVALID_POLLING_OPTIONS', 0, { message: 'recover API: invalid polling options' });
  }
  return {
    async recover(request) {
      const jobId = randomFelt();
      const deadline = Date.now() + timeout;
      const remaining = () => {
        const ms = deadline - Date.now();
        if (ms <= 0) throw new KamuiServiceError('recovery', 'POLL_TIMEOUT', 0, { message: 'recover API: polling timed out; recovery may still complete' });
        return ms;
      };
      const pause = async (ms = interval) => {
        await new Promise((resolve) => setTimeout(resolve, Math.min(ms, remaining())));
      };
      const post: RecoveryPost = async (path, body) => {
        const ms = Math.max(1, Math.min(requestTimeout, remaining()));
        return postRecoveryJson(send, `${base}${path}`, body, ms);
      };
      await submitRecoveryJob(post, pause, interval, submissionPath, request, jobId);
      return pollRecoveryJob(post, pause, interval, jobId);
    },
  };
}

export type LoginResult = {
  account: string;
  /**
   * 'already-owner': this device's key was already an owner; nothing was sent.
   * 'added': the key was added by a recovery. Every session on the account was revoked.
   */
  status: 'already-owner' | 'added';
  /** Whether the account existed before this login. */
  existed: boolean;
  transactionHash?: string;
  pepper: string;
  keyVersion: number;
};

/** How long `completeLogin` waits for the recovery transaction to be accepted (5 minutes). */
export const DEFAULT_LOGIN_CONFIRM_TIMEOUT_MS = 5 * 60_000;

/**
 * Step 5: makes this device an owner of the user's account, if it is not one already.
 *
 * A returning device costs two reads and no proof. A new device (or a first login) costs a
 * proof: the recovery adapter deploys if needed, proves the token and submits `recover`,
 * which adds the device key. If the account already has the maximum number of owners, the
 * oldest key is replaced.
 *
 * The wait for the recovery transaction is bounded by `confirmTimeoutMs` (default
 * `DEFAULT_LOGIN_CONFIRM_TIMEOUT_MS`): past it the login fails with `login: the recovery
 * transaction <hash> was sent but not confirmed within ...`. The transaction may still land;
 * a later login on the same device then finds the key already an owner and sends nothing.
 */
export async function completeLogin(args: {
  provider: ProviderInterface;
  backend: RecoverBackend;
  chainId: string;
  classHash: string;
  idToken: string;
  attempt: LoginAttempt;
  device: KeyPair;
  pepper: Pepper;
  confirmTimeoutMs?: number;
}): Promise<LoginResult> {
  const confirmTimeoutMs = args.confirmTimeoutMs ?? DEFAULT_LOGIN_CONFIRM_TIMEOUT_MS;
  if (!Number.isFinite(confirmTimeoutMs) || confirmTimeoutMs <= 0) throw new Error('login: confirmTimeoutMs must be a positive number');
  const claims = decodeIdToken(args.idToken);
  if (claims.nonce !== args.attempt.nonce) throw new Error('login: the token was issued for another nonce');
  if (!sameFelt(loginNonce(args.device.publicKey, args.attempt.blinding), args.attempt.nonce)) {
    throw new Error('login: this device key is not the one the attempt was started with');
  }
  if (BigInt(args.pepper.pepper) === 0n && args.chainId === shortStringFelt('SN_MAIN')) {
    throw new Error('login: pepper 0 is not allowed on mainnet');
  }

  const account = accountAddressFromLogin(args.classHash, claims, args.pepper.pepper);
  const reader = new KamuiReader(args.provider, account);
  const result = { account, pepper: args.pepper.pepper, keyVersion: args.pepper.keyVersion };

  const existed = await reader.isDeployed();
  if (existed && (await reader.isOwner(args.device.publicKey))) {
    return { ...result, status: 'already-owner', existed };
  }

  // An account on a class without owner slots can be recovered, but this SDK cannot sign for it
  // afterwards. Refuse before the proof and the sponsored `recover`, which would be wasted.
  if (existed && !(await reader.supportsOwnerSlots())) {
    throw new Error('login: this account runs an older Kamui account class that this app cannot use; nothing was proved or sent');
  }

  // A fresh account has no owners and anchor 0. The signature is bound to the anchor, so it is
  // useless once the owners change; if they change before `recover` lands, the proof is refused
  // and the login has to be retried.
  const anchor = existed ? await reader.ownersAnchor() : '0x0';
  const { transaction_hash } = await args.backend.recover({
    jwt: args.idToken,
    account,
    newPubkey: args.device.publicKey,
    signature: signNewOwner(account, anchor, args.device.privateKey),
    ownersAnchor: anchor,
    blinding: args.attempt.blinding,
    pepper: args.pepper.pepper,
    keyProof: keyProof(args.attempt, args.device).signature,
    override: false,
  });
  // starknet.js polls until the node reports a terminal state, which a dropped transaction or a
  // stalled sequencer never does; the deadline turns that into an error the caller can show.
  await within(
    confirmTimeoutMs,
    () => args.provider.waitForTransaction(transaction_hash),
    () => new Error(`login: the recovery transaction ${transaction_hash} was sent but not confirmed within ${Math.round(confirmTimeoutMs / 1000)} s; it may still land, sign in again later`),
  );
  if (!(await reader.isOwner(args.device.publicKey))) {
    throw new Error('login: the recovery was sent but this device is not an owner of the account');
  }
  return { ...result, status: 'added', existed, transactionHash: transaction_hash };
}

/** Redeem a Discord response once, after removing the attempt and query from the tab. */
export async function exchangeDiscordCode(
  query: string,
  attempt: LoginAttempt,
  client: string,
  redirect: string,
  send: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
  const params = new URLSearchParams(query);
  const code = params.get('code');
  if (
    attempt.provider !== 'discord' ||
    !attempt.verifier ||
    !code ||
    params.has('error') ||
    params.get('iss') !== 'https://discord.com' ||
    params.get('state') !== attempt.state ||
    new Set(params.keys()).size !== params.size
  )
    throw Error('login: invalid Discord callback');
  const res = await send('https://discord.com/api/oauth2/token', {
    method: 'POST',
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(15000),
    body: new URLSearchParams({
      client_id: client,
      redirect_uri: redirect,
      code,
      code_verifier: attempt.verifier,
      grant_type: 'authorization_code',
    }),
  });
  if (!res.ok) throw Error('login: Discord code exchange failed');
  const body = (await res.json()) as { id_token?: unknown };
  if (typeof body?.id_token !== 'string') throw Error('login: Discord returned no ID token');
  const claims = decodeIdToken(body.id_token);
  if (claims.iss !== 'https://discord.com' || claims.aud !== client || claims.nonce !== attempt.nonce)
    throw Error('login: invalid Discord token');
  return { idToken: body.id_token, claims };
}
