// Each controller prepares the request for display and binds the approval action to
// that same scope. The view decides when to ask for approval and where to redirect.
import {
  callsFromWire,
  createSessionCalls,
  describeCall,
  executeProblems,
  presetScope,
  resolvePreset,
  sessionFromWire,
  sessionProblems,
  signMessageProblems,
  type ConnectRequest,
  type ExecuteRequest,
  type PresetRegistry,
  type RegistrySession,
  type SignMessageRequest,
  type WireSession,
} from '../../sdk/src';
import type { AccountRecord } from './vault';
import type { Signing } from './owner';
import type { Submit } from './owner-submission';
import type { lookUpTokens } from './tokens';

type SessionDependencies = {
  lookUpTokens: typeof lookUpTokens;
  readSession(key: string): Promise<{ exists: boolean }>;
  recordedOrigin(key: string): Promise<string | null>;
  recordSession(session: RegistrySession): Promise<void>;
  submit: Submit;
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
    await deps.submit(calls, '/wallet/sponsor');
    const stored = await deps.readSession(session.publicKey);
    if (!stored.exists) throw new Error('The session was sent but the account does not show it.');
    await deps.recordSession({ ...session, origin, ...(request.appName ? { appName: request.appName } : {}) });
    // With a preset, the site learns what the session covers: it did not choose it.
    return {
      ok: true as const,
      account: record.account,
      chainId: record.chainId,
      classHash: record.classHash,
      ...(reviewed ? { calls: session.calls } : {}),
    };
  }
  return { origin, resolution, reviewed, session, problems, limits, tokenOf, renewal, approvedFor, approve };
}

export async function transactionApproval(
  request: ExecuteRequest,
  account: string,
  tokens: typeof lookUpTokens,
  submit: Submit,
) {
  const problems = executeProblems(account, request.calls);
  const described = request.calls.map(describeCall);
  const tokenOf = await tokens(described.flatMap((what) => (what.kind === 'other' ? [] : [what.token])));
  async function approve() {
    if (problems.length) throw new Error(problems[0]);
    const transactionHash = await submit(callsFromWire(request.calls), '/sponsor');
    return { ok: true as const, transactionHash };
  }
  return { problems, described, tokenOf, approve };
}

export function messageApproval(
  request: SignMessageRequest,
  record: AccountRecord,
  signing: Pick<Signing, 'typedData'>,
  verify: (signature: string[]) => Promise<boolean>,
) {
  const problems = signMessageProblems(record.chainId, request.typedData);
  async function approve() {
    if (problems.length) throw new Error(problems[0]);
    const signature = await signing.typedData(request.typedData);
    // Check exactly what the site's verifier will ask the account before returning the signature.
    if (!(await verify(signature))) {
      throw new Error("Your account does not accept this device's signature. Sign in again and retry.");
    }
    return { ok: true as const, account: record.account, chainId: record.chainId, signature };
  }
  return { problems, approve };
}
