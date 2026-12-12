// The three requests a site can make: a session (connect), one transaction (execute) and one
// signed message (sign).
import type { Call } from 'starknet';
import { shortStringText } from '../../sdk/src/utils';
import {
  KamuiReader,
  callsFromWire,
  createSessionCalls,
  describeAmount,
  describeCall,
  executeProblems,
  presetScope,
  resolvePreset,
  sessionFromWire,
  sessionProblems,
  signMessageProblems,
  sponsor,
  typedDataFields,
  typedDataHash,
  verifyMessageSignature,
  type ConnectRequest,
  type ExecuteRequest,
  type ScopedCall,
  type SignMessageRequest,
  type WireSession,
} from '../../sdk/src';
import type { AccountRecord } from './vault';
import type { Signing } from './owner';
import { config, presets, provider } from './context';
import { scopeNodes } from './presets';
import { answer, forgetCommitted, noteCommitted, refusalLink } from './request';
import { recordSession, recordedOrigin, recordedSessionsFor, settleCommitted, type RecordedLiveSession } from './sessions';
import { limitRows, lookUpTokens, spendingLimits, tokenCaution, tokenCell } from './tokens';
import { localTime, localTimeWithZone, plural, relative } from './time';
import { addressCode, button, code, el, guardLeaving, networkName, sameFelt, short, show, status, table } from './ui';
import { explainProblem, mayHaveBeenSent } from './explain';

//
// What every request screen starts with, and how a refused one is shown
//

/**
 * The first lines of a request screen: who asks, and which account on which network would
 * answer (A2, A3). The address is shown short with the full value as its title, as everywhere.
 */
function requestHead(title: string, origin: string, request: { appName?: string }, record: AccountRecord): Node[] {
  return [
    el('h2', title),
    el('p', origin, 'origin'),
    el('p', request.appName ? `It calls itself "${request.appName}". Trust the address above, not the name.` : 'Check that this is the site you came from.', 'note'),
    table([], [
      ['Your account', addressCode(record.account)],
      ['Network', networkName(record.chainId)],
    ]),
  ];
}
/** How many nodes `requestHead` makes: a refusal goes right after them. */
const HEAD = 4;

/**
 * A refused request: the refusal and the way back to the site come first, right under the head,
 * and what was asked stays below for the record. The site gets the raw first reason (it switches
 * on it); the person reading gets `items`.
 */
function showRefused(nodes: Node[], heading: string, items: string[], request: { id: string; redirectUri: string }, problems: string[]) {
  const list = el('ul');
  for (const item of items) list.append(el('li', item));
  const box = el('div', '', 'error');
  box.append(el('p', heading), list);
  show(
    ...nodes.slice(0, HEAD),
    box,
    refusalLink(request, `refused by the keychain: ${problems[0]}`),
    el('p', 'Below is what the site asked for. None of it was approved.', 'note'),
    ...nodes.slice(HEAD),
  );
}

//
// Sending, at most once
//

/** How long a signed call stays valid, in seconds. */
const WINDOW_SECONDS = 600;
/**
 * How long after its window a signed call is still treated as able to land, in seconds: block
 * time can trail the clock of this device, and a fresh signature made in that margin could land
 * next to the old one.
 */
const WINDOW_MARGIN_SECONDS = 60;

/** One signed `execute_from_outside_v2` call, kept between presses of Approve, with what came of it so far. */
type Attempt = { call: Call; nonce: string; executeBefore: number; transaction?: string };
type Kept = { attempt?: Attempt };

function attemptOf(call: Call): Attempt {
  // outsideExecutionCall (sdk/src/outside.ts): caller, nonce, execute_after, execute_before, ...
  const calldata = call.calldata as string[];
  return { call, nonce: calldata[1]!, executeBefore: Number(BigInt(calldata[3]!)) };
}

/**
 * Sends `calls` from the account, signed by this owner and paid by Kamui, and waits for the
 * network: on chain at most once, however many times Approve is pressed. The signed call is
 * kept in `kept` between presses. When the service does not answer, or the network does not
 * confirm, it is not known whether the attempt landed, and the next press asks the account
 * whether the call's nonce was used before anything is sent. A used nonce means it landed, and
 * nothing is sent again; an unused one means it did not, and the same signed call goes again.
 * The account takes a nonce once, so two attempts can never both take effect, and a passkey
 * owner is not asked to sign again. A fresh signature is made only once the kept call's window
 * has closed and it can no longer land.
 *
 * `what` names the thing sent in the sentences shown ("the session", "the transaction"). Returns
 * the transaction's hash, or null when an earlier attempt landed without the service ever handing
 * its hash over.
 */
async function sendOnce(signing: Signing, reader: KamuiReader, kept: Kept, calls: Call[], url: string, saying: string, what: string, onSigned: (attempt: Attempt) => void): Promise<string | null> {
  const now = Math.floor(Date.now() / 1000);
  let attempt = kept.attempt && now <= kept.attempt.executeBefore + WINDOW_MARGIN_SECONDS ? kept.attempt : undefined;
  if (attempt) {
    status('Checking whether the earlier attempt went through…');
    if (!(await reader.isOutsideNonceAvailable(attempt.nonce))) return attempt.transaction ?? null;
  }
  status(saying);
  if (!attempt) {
    attempt = attemptOf(await signing.outside(calls, now + WINDOW_SECONDS));
    kept.attempt = attempt;
    // Noted before it goes out: if this tab is closed before the site gets its answer, the next
    // request from the site finds the note (request.ts).
    onSigned(attempt);
  }
  const again = 'When you are ready, press Approve again: Kamui first checks whether it went through, and never sends it twice.';
  const unguard = guardLeaving();
  try {
    try {
      attempt.transaction = await sponsor(url, attempt.call);
    } catch (error) {
      if (mayHaveBeenSent(error)) throw new Error(`Kamui's service did not confirm that ${what} was sent, so it may or may not have gone through. ${again}`, { cause: error });
      throw error;
    }
    status('Waiting for the network…');
    try {
      await provider.waitForTransaction(attempt.transaction, { errorStates: ['REVERTED'] });
    } catch (error) {
      if (mayHaveBeenSent(error)) throw new Error(`Starknet has not confirmed ${what} yet, so it may or may not have gone through. ${again}`, { cause: error });
      throw error;
    }
  } finally {
    unguard();
  }
  return attempt.transaction;
}

/**
 * What this keychain sent for `origin` earlier and could not answer, because the tab or popup
 * was closed first (request.ts, sessions.ts): one line per call that landed, said once. Returns
 * the lines and the keys of the sessions among them, so the page does not name them twice.
 */
async function earlierNotes(reader: KamuiReader, origin: string, screen: 'connect' | 'other'): Promise<{ notes: Node[]; sessionKeys: string[] }> {
  const landed = await settleCommitted(reader, origin);
  const lost = 'went through, but the site may never have received Kamui\'s answer: the window was closed before it could be sent back.';
  const notes = landed.map((record) =>
    record.kind === 'connect'
      ? el('p', `Your earlier approval for this site (${localTime(record.at)}) ${lost} That session is on your account until ${localTimeWithZone(record.session.validUntil)}; it is listed on your account page, where you can revoke it.${screen === 'connect' ? ' Approving this request creates a second one.' : ''}`, 'warn')
      : el('p', `Your earlier transaction for this site (${localTime(record.at)}) ${lost} What it did is visible from the site.`, 'warn'),
  );
  return { notes, sessionKeys: landed.flatMap((record) => (record.kind === 'connect' ? [record.session.publicKey] : [])) };
}

//
// Session approval
//

/**
 * What to say when the site already has a session on this account: a new key is a new session,
 * and the protocol has no way to hand the site the old one, so approving adds a second. Whether
 * the one session there is already allows the request is read from the account.
 */
async function existingSessionNote(reader: KamuiReader, existing: RecordedLiveSession[], calls: ScopedCall[]): Promise<Node | null> {
  if (existing.length === 0) return null;
  const latest = existing.reduce((a, b) => (b.validUntil > a.validUntil ? b : a));
  const until = `until ${localTimeWithZone(latest.validUntil)} (${relative(latest.validUntil)})`;
  if (existing.length > 1) {
    return el('p', `This site already has ${plural(existing.length, 'session')} on your account, the latest ${until}. Approving creates another; they keep working until they expire or you revoke them from your account page.`, 'warn');
  }
  const allowed = await Promise.all(calls.map((call) => reader.isSessionCallAllowed(latest.publicKey, call.to, call.entrypoint).catch(() => false)));
  const covers = allowed.every(Boolean) ? 'and it already allows everything asked for here' : 'which does not allow everything asked for here';
  return el('p', `This site already has a session on your account ${until}, ${covers}. Approving creates a second one; the first keeps working until it expires or you revoke it from your account page.`, 'warn');
}

export async function showApproval(request: ConnectRequest, signing: Signing, record: AccountRecord) {
  status('Reading the request…');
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
  const tokenOf = await lookUpTokens(limits.map((limit) => limit.token));
  const reader = new KamuiReader(provider, record.account);

  // A request for a key the account already has a session for is a renewal: approving it
  // replaces that session. Only the site the session was approved for may ask for that; the
  // flag is read from the account, not from the request.
  const renewal = (await reader.session(session.publicKey)).exists;
  const approvedFor = renewal ? await recordedOrigin(signing, record, session.publicKey) : null;
  if (approvedFor !== null && approvedFor !== origin) {
    problems.push(`this session key already belongs to a session approved for ${approvedFor}`);
  }
  // What was sent for this site earlier and never answered, then (B16) a first connection from a
  // site that already has a session here: the site may have lost its key, or be asking twice.
  const earlier = await earlierNotes(reader, origin, 'connect');
  const existing = renewal
    ? null
    : await existingSessionNote(
        reader,
        (await recordedSessionsFor(signing, record, reader, origin, session.publicKey)).filter((live) => !earlier.sessionKeys.some((key) => sameFelt(key, live.publicKey))),
        session.calls,
      );

  const nodes: Node[] = [
    ...requestHead(renewal ? 'Session renewal' : 'Connection request', origin, request, record),
    el(
      'p',
      renewal
        ? 'It asks to renew a session your account already has: permission to act for your account without asking you each time. Approving replaces that session with the limits below; its count of transactions and its spending periods start again.'
        : 'It asks for a session: permission to act for your account without asking you each time, within these limits.',
    ),
    ...(renewal && approvedFor === null
      ? [el('p', 'Kamui could not check which site this session was first approved for. Approve only if you came from the site above.', 'warn')]
      : []),
    ...earlier.notes,
    ...(existing ? [existing] : []),
    el('h2', 'What it may call'),
    ...(reviewed
      ? [el('p', `Reviewed: the maintainers of Kamui checked this scope for "${reviewed.preset.name}". The names below come from that review; the addresses are shown with them.`, 'reviewed')]
      : resolution?.status === 'chain'
        ? [el('p', `The preset "${request.preset}" has no reviewed scope for this network. What follows is the site's own request.`, 'warn')]
        : resolution?.status === 'ok'
          ? [el('p', 'The site asked for its own scope instead of its reviewed preset. What follows is unverified.', 'warn')]
          : []),
    ...scopeNodes(session.calls, reviewed?.chain ?? null),
    el('h2', 'Limits'),
    table([], limitRows(session.validUntil, session.maxCalls, BigInt(session.maxFeePerTx))),
  ];

  if (limits.length) {
    nodes.push(
      el('h2', 'Spending limits'),
      ...spendingLimits(
        limits.map((limit) => ({ token: limit.token, maxPerCall: BigInt(limit.maxPerCall), maxPerWindow: BigInt(limit.maxPerWindow), windowSeconds: limit.windowSeconds })),
        tokenOf,
      ),
    );
  }

  nodes.push(
    el('p', 'While the session lasts, this site can also sign messages as your account. It ends when it expires, when you add or remove a device, or when you revoke it.', 'note'),
  );

  if (problems.length) return showRefused(nodes, 'Kamui will not approve this request:', problems.map(explainProblem), request, problems);

  const kept: Kept = {};
  const approve = button('Approve', async () => {
    const calls = createSessionCalls(record.account, params, limits);
    const recorded = { ...session, origin, ...(request.appName ? { appName: request.appName } : {}) };
    await sendOnce(signing, reader, kept, calls, `${config.apiUrl}/wallet/sponsor`, 'Approving the session…', 'the session', (attempt) =>
      noteCommitted({ kind: 'connect', origin, nonce: attempt.nonce, executeBefore: attempt.executeBefore, at: Math.floor(Date.now() / 1000), session: recorded }));
    const stored = await reader.session(session.publicKey);
    if (!stored.exists) throw new Error('The session was sent but the account does not show it.');
    await recordSession(signing, record, recorded);
    forgetCommitted(kept.attempt!.nonce);
    // With a preset, the site learns what the session covers: it did not choose it.
    answer(request, { ok: true, account: record.account, chainId: record.chainId, classHash: record.classHash, ...(reviewed ? { calls: session.calls } : {}) });
  }, true);
  nodes.push(approve, button('Deny', () => answer(request, { ok: false, error: 'denied by the user' })));
  show(...nodes);
}

//
// Transaction approval
//

export async function showTransaction(request: ExecuteRequest, signing: Signing, record: AccountRecord) {
  status('Reading the request…');
  const origin = new URL(request.redirectUri).origin;
  const problems = executeProblems(record.account, request.calls);
  const described = request.calls.map(describeCall);
  const tokenOf = await lookUpTokens(described.flatMap((what) => (what.kind === 'other' ? [] : [what.token])));
  const reader = new KamuiReader(provider, record.account);
  const earlier = await earlierNotes(reader, origin, 'other');

  const nodes: Node[] = [
    ...requestHead('Transaction request', origin, request, record),
    ...earlier.notes,
    el('p', 'It asks you to approve one transaction from your account. This uses your full authority: no session limit or spending limit applies to it.', 'warn'),
  ];

  request.calls.forEach((call, index) => {
    nodes.push(el('h2', request.calls.length > 1 ? `Call ${index + 1} of ${request.calls.length}` : 'What it does'));
    const what = described[index]!;
    const rows: (string | Node)[][] = [
      ['Contract', code(call.to)],
      ['Function', code(call.entrypoint)],
    ];
    if (what.kind === 'other') {
      rows.push(['Arguments', call.calldata.length ? code(call.calldata.join(', ')) : 'none']);
    } else {
      const info = tokenOf(what.token);
      const amount = describeAmount(what.amount, info);
      const of = info.status === 'unknown' ? ' of an unidentified token' : '';
      nodes.push(
        el(
          'p',
          what.kind === 'transfer' ? `Sends ${amount}${of} out of your account.` : `Lets another address spend up to ${amount}${of} from your account.`,
          'warn',
        ),
      );
      const caution = tokenCaution(info);
      if (caution) nodes.push(caution);
      rows.push(
        ['Token', tokenCell(info)],
        [what.kind === 'transfer' ? 'To' : 'Spender', code(what.kind === 'transfer' ? what.recipient : what.spender)],
        ['Amount', `${amount} (${what.amount} in the smallest unit)`],
      );
    }
    nodes.push(table([], rows));
  });

  if (problems.length) return showRefused(nodes, 'Kamui will not approve this request. Device keys, sessions and limits can only be changed here in Kamui, never by a site.', problems, request, problems);

  const kept: Kept = {};
  const approve = button('Approve', async () => {
    const transactionHash = await sendOnce(signing, reader, kept, callsFromWire(request.calls), `${config.apiUrl}/sponsor`, 'Sending the transaction…', 'the transaction', (attempt) =>
      noteCommitted({ kind: 'execute', origin, nonce: attempt.nonce, executeBefore: attempt.executeBefore, at: Math.floor(Date.now() / 1000) }));
    forgetCommitted(kept.attempt!.nonce);
    if (transactionHash === null) {
      // It landed on an attempt whose hash the service never handed over, so there is none to give
      // the site. The site is told it was sent; what it did is visible from the site itself.
      show(
        el('h2', 'Transaction sent'),
        el('p', `Your transaction went through on Starknet, but Kamui's service never handed over its reference, so Kamui cannot pass it to ${origin}. Go back to the site: what the transaction did is visible there.`),
        refusalLink(request, 'the transaction was sent but the keychain could not get its hash'),
      );
      return;
    }
    answer(request, { ok: true, transactionHash });
  }, true);
  nodes.push(approve, button('Deny', () => answer(request, { ok: false, error: 'denied by the user' })));
  show(...nodes);
}

//
// Message approval
//

/** A domain value as the user should read it: the text a felt spells, if it spells one. */
function domainText(value: unknown): string {
  if (typeof value === 'number') return String(value);
  if (typeof value !== 'string') return JSON.stringify(value) ?? '';
  if (!/^0x[0-9a-fA-F]+$/.test(value)) return value;
  try {
    const text = shortStringText(value);
    return /^[\x20-\x7e]+$/.test(text) ? `${text} (${value})` : value;
  } catch {
    return value;
  }
}

export async function showMessage(request: SignMessageRequest, signing: Signing, record: AccountRecord) {
  status('Reading the request…');
  const origin = new URL(request.redirectUri).origin;
  const data = request.typedData;
  const problems = signMessageProblems(record.chainId, data);
  const domain = data.domain as Record<string, unknown>;
  const earlier = await earlierNotes(new KamuiReader(provider, record.account), origin, 'other');

  const nodes: Node[] = [
    ...requestHead('Signature request', origin, request, record),
    ...earlier.notes,
    el('p', 'It asks you to sign one message as your account. Nothing is sent to the network and no fee is paid, but a signature can commit you to what the message says. Sign only what you understand, for a site you trust.', 'warn'),
    el('h2', 'Who the message is for'),
    el('p', 'These values are written by the site. Kamui cannot check them.', 'note'),
    table([], Object.keys(domain).map((key) => [key, code(domainText(domain[key]))])),
    el('h2', `Message (${data.primaryType})`),
    table(['Field', 'Type', 'Value'], typedDataFields(data).map((field) => [code(field.path), field.type, code(field.value)])),
    el('h2', 'Message hash'),
    el('p', 'What your account signs, for the account and network named above.', 'note'),
    table([], [['Hash', code(typedDataHash(data, record.account))]]),
  ];

  // Everything that goes into the hash, as the site wrote it, for anyone who wants to check.
  const raw = el('details');
  raw.append(el('summary', 'Full typed data'), el('pre', JSON.stringify(data, null, 2)));
  nodes.push(raw);

  if (problems.length) return showRefused(nodes, 'Kamui will not sign this message:', problems, request, problems);

  const sign = button('Sign', async () => {
    status('Signing…');
    const signature = await signing.typedData(data);
    // What the site's verifier will ask the account. If it says no, do not hand the site a
    // signature that will not verify.
    if (!(await verifyMessageSignature(provider, record.account, data, signature))) {
      throw new Error('Your account does not accept this device\'s signature. Sign in again and retry.');
    }
    answer(request, { ok: true, account: record.account, chainId: record.chainId, signature });
  }, true);
  nodes.push(sign, button('Deny', () => answer(request, { ok: false, error: 'denied by the user' })));
  show(...nodes);
}
