// Each controller prepares the request for display and binds the approval action to
// that same scope. The view decides when to ask for approval and where to redirect.
import type { Call } from 'starknet';
import {
  callsFromWire,
  createSessionCalls,
  describeCall,
  describeRequestProblem,
  executeRequestProblems,
  presetScope,
  resolvePreset,
  sessionFromWire,
  sessionProblems,
  signMessageRequestProblems,
  type ConnectRequest,
  type ExecuteRequest,
  type PresetRegistry,
  type RegistrySession,
  type RequestProblem,
  type SignMessageRequest,
  type WireSession,
} from '../../sdk/src';
import type { AccountRecord } from './vault';
import type { Signing } from './owner';
import { uncoveredProblem, uncoveredTokenCalls, type TokenKind } from './token-calls';
import type { lookUpTokens } from './tokens';
import { t } from './i18n';
import { ltr } from './bidi';

/** A refused execute or sign request's problem, in the page's language. */
export function explainRequestProblem(problem: RequestProblem): string {
  switch (problem.code) {
    case 'TARGETS_ACCOUNT':
      return t.requestTargetsAccount(ltr(problem.entrypoint));
    case 'OUTSIDE_EXECUTION_AS_MESSAGE':
      return t.requestOutsideExecution;
    case 'NO_NETWORK':
      return t.requestNoNetwork;
    case 'OTHER_NETWORK':
      return t.requestOtherNetwork;
  }
}

/**
 * The problems of a refused request twice over: `problems` in English, as the site is told
 * (`refused by the keychain: ...`, which apps switch on), and `reasons` in the page's language,
 * for the person reading.
 */
function refusal(found: RequestProblem[]) {
  return { problems: found.map(describeRequestProblem), reasons: found.map(explainRequestProblem) };
}

/**
 * Sends the calls at most once for this request (submissions.ts). `transaction` is null when it
 * landed on an attempt whose hash the service never handed over. `markAnswered` records that the
 * site is being told, so the next screen for this site does not report it as lost.
 */
export type SendOnce = (
  calls: Call[],
  endpoint: '/wallet/sponsor' | '/sponsor',
  session?: RegistrySession,
) => Promise<{ transaction: string | null; markAnswered: () => Promise<void> }>;

/**
 * Signs the calls at most once for this request and hands the signed call back unsent
 * (submissions.ts `signForSite`). `transaction` instead when an earlier attempt already landed.
 */
export type SignForSite = (
  calls: Call[],
  session?: RegistrySession,
) => Promise<
  | { call: Call; transaction?: never; markAnswered: () => Promise<void> }
  | { call?: never; transaction: string | null; markAnswered: () => Promise<void> }
>;

type SessionDependencies = {
  lookUpTokens: typeof lookUpTokens;
  tokenKind(address: string): Promise<TokenKind>;
  readSession(key: string): Promise<{ exists: boolean }>;
  recordedOrigin(key: string): Promise<string | null>;
  recordSession(session: RegistrySession): Promise<void>;
  submit: SendOnce;
  handBack: SignForSite;
};

export async function sessionApproval(
  request: ConnectRequest,
  record: AccountRecord,
  presets: PresetRegistry,
  deps: SessionDependencies,
) {
  const origin = new URL(request.redirectUri).origin;
  // A reviewed preset (presets/README.md). When the request names one that this keychain has,
  // for this origin and this network, its scope and spending limits replace the request's and
  // the screen shows its names. A preset the keychain does not have, or that is not for this
  // origin, refuses the request: the site asked for something the keychain cannot vouch for.
  const resolution = request.preset ? resolvePreset(presets, request.preset, origin, record.chainId) : null;
  const reviewed = resolution?.status === 'ok' && !request.override ? resolution : null;
  const session: WireSession = reviewed ? { ...request.session, ...presetScope(reviewed.chain) } : request.session;
  const problems = sessionProblems(record.account, session);
  if (resolution?.status === 'unknown') problems.unshift(`the keychain has no preset named "${request.preset}"`);
  if (resolution?.status === 'origin') problems.unshift(`the preset "${request.preset}" is not for ${origin}`);
  // Token calls no spending limit protects. Only a reviewed preset may list one, and the screen
  // then warns about it; `override` and a preset without this network are not reviewed.
  const uncovered = await uncoveredTokenCalls(session.calls, deps.tokenKind);
  if (!reviewed) problems.push(...uncovered.map(uncoveredProblem));
  const { params, limits } = sessionFromWire(session);
  const tokenOf = await deps.lookUpTokens(limits.map((limit) => limit.token));

  // A request for a key the account already has a session for is a renewal: approving it
  // replaces that session. Only the site the session was approved for may ask for that; the
  // flag is read from the account, not from the request.
  const renewal = (await deps.readSession(session.publicKey)).exists;
  const approvedFor = renewal ? await deps.recordedOrigin(session.publicKey) : null;
  if (approvedFor !== null && approvedFor !== origin) {
    problems.push(`this session key already belongs to a session approved for ${approvedFor}`);
  }

  async function approve() {
    if (problems.length) throw new Error(problems[0]);
    const calls = createSessionCalls(record.account, params, limits);
    const recorded: RegistrySession = { ...session, origin, ...(request.appName ? { appName: request.appName } : {}) };
    // With a preset, the site learns what the session covers: it did not choose it.
    const answer = {
      ok: true as const,
      account: record.account,
      chainId: record.chainId,
      classHash: record.classHash,
      ...(reviewed ? { calls: session.calls } : {}),
    };
    // With `send: 'app'` the site sends the approval through its own sponsor route and pays for it.
    const { call, markAnswered } =
      request.send === 'app'
        ? await deps.handBack(calls, recorded)
        : { call: undefined, ...(await deps.submit(calls, '/wallet/sponsor', recorded)) };
    if (call) {
      // Not on the account yet, and this page will not see it land. It is recorded now, so that
      // the account page can list and revoke it as soon as it is.
      await deps.recordSession(recorded);
      await markAnswered();
      return { ...answer, calldata: call.calldata as string[] };
    }
    const stored = await deps.readSession(session.publicKey);
    if (!stored.exists) throw new Error(t.sessionNotShown);
    await deps.recordSession(recorded);
    await markAnswered();
    return answer;
  }
  return { origin, resolution, reviewed, session, problems, uncovered, limits, tokenOf, renewal, approvedFor, approve };
}

/** What a site is told when a transaction it was handed back has already gone through. */
export const ALREADY_WENT_THROUGH = 'the approved transaction already went through';

/** What a site is told when it asked the keychain to send a transaction nobody pays for. */
export const NOT_PAID =
  "Kamui does not pay for this transaction, ask with send: 'app' and send it through your own sponsor route";

export async function transactionApproval(
  request: ExecuteRequest,
  account: string,
  tokens: typeof lookUpTokens,
  submit: SendOnce,
  handBack: SignForSite,
  /** Whether Kamui's `/sponsor` pays for a transaction that carries no app credential. */
  paidWithoutCredential: () => Promise<boolean> = async () => true,
) {
  const { problems, reasons } = refusal(executeRequestProblems(account, request.calls));
  // Without `send: 'app'` the keychain sends it, and it holds no app's credential. Where nobody
  // pays for that, refuse before the user approves something that cannot go through.
  const unpaid = request.send !== 'app' && !(await paidWithoutCredential());
  const described = request.calls.map(describeCall);
  const tokenOf = await tokens(described.flatMap((what) => (what.kind === 'other' ? [] : [what.token])));
  async function approve(): Promise<
    | { ok: true; transactionHash: string | null }
    | { ok: true; account: string; calldata: string[] }
    | { ok: false; error: string }
  > {
    if (problems.length) throw new Error(problems[0]);
    if (unpaid) throw new Error(NOT_PAID);
    if (request.send === 'app') {
      // The site sends it through its own sponsor route and pays for it: Kamui holds no app's
      // credential, and pays only for the account's own management calls (/wallet/sponsor).
      const signed = await handBack(callsFromWire(request.calls));
      await signed.markAnswered();
      if (signed.call) return { ok: true as const, account, calldata: signed.call.calldata as string[] };
      // The site sent it earlier: the keychain never saw its hash, and has nothing to hand back.
      return { ok: false as const, error: ALREADY_WENT_THROUGH };
    }
    const { transaction, markAnswered } = await submit(callsFromWire(request.calls), '/sponsor');
    await markAnswered();
    // Null when it landed on an attempt whose hash the service never handed over: the view tells
    // the person, and the site is told it was sent without one.
    return { ok: true as const, transactionHash: transaction };
  }
  return { problems, reasons, unpaid, described, tokenOf, approve };
}

export function messageApproval(
  request: SignMessageRequest,
  record: AccountRecord,
  signing: Pick<Signing, 'typedData'>,
  verify: (signature: string[]) => Promise<boolean>,
) {
  const { problems, reasons } = refusal(signMessageRequestProblems(record.chainId, request.typedData));
  async function approve() {
    if (problems.length) throw new Error(problems[0]);
    const signature = await signing.typedData(request.typedData);
    // Check exactly what the site's verifier will ask the account before returning the signature.
    if (!(await verify(signature))) {
      throw new Error(t.signatureNotAccepted);
    }
    return { ok: true as const, account: record.account, chainId: record.chainId, signature };
  }
  return { problems, reasons, approve };
}
