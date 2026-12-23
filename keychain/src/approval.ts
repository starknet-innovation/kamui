// The three requests a site can make: a session (connect), one transaction (execute) and one
// signed message (sign).
import { shortStringText } from '../../sdk/src/utils';
import {
  KamuiReader,
  describeAmount,
  typedDataFields,
  typedDataHash,
  verifyMessageSignature,
  type ConnectRequest,
  type ExecuteRequest,
  type ScopedCall,
  type SignMessageRequest,
} from '../../sdk/src';
import type { AccountRecord } from './vault';
import type { Signing } from './owner';
import { messageApproval, sessionApproval, transactionApproval, type SendOnce } from './approval-controller';
import { config, presets, provider } from './context';
import { scopeNodes } from './presets';
import { answer, refusalLink } from './request';
import { recordSession, recordedOrigin, recordedSessionsFor, type RecordedLiveSession } from './sessions';
import { denialFor, reconcileSubmissions, sendOnce, signForSite, type RequestIdentity } from './submissions';
import { readTokenKind, uncoveredWarning } from './token-calls';
import { limitRows, lookUpTokens, spendingLimits, tokenCaution, tokenCell } from './tokens';
import { localTime, localTimeWithZone, plural, relative } from './time';
import { addressCode, button, code, el, networkName, sameFelt, show, status, table } from './ui';
import { explainProblem } from './explain';

//
// What every request screen starts with, and how a refused one is shown. Above it goes what the
// account's owner must know whatever is asked (`notice`, src/recovery-notice.ts); it blocks nothing.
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
 * on it); the person reading gets `items`. `notice` is about the account, not the request.
 */
function showRefused(notice: Node, nodes: Node[], heading: string, items: string[], request: { id: string; redirectUri: string }, problems: string[]) {
  const list = el('ul');
  for (const item of items) list.append(el('li', item));
  const box = el('div', '', 'error');
  box.append(el('p', heading), list);
  show(
    notice,
    ...nodes.slice(0, HEAD),
    box,
    refusalLink(request, `refused by the keychain: ${problems[0]}`),
    el('p', 'Below is what the site asked for. None of it was approved.', 'note'),
    ...nodes.slice(HEAD),
  );
}

/** Show earlier approvals whose site may have missed the answer. */
async function earlierNotes(record: AccountRecord, reader: KamuiReader, request: RequestIdentity, renewal = false): Promise<{ notes: Node[]; sessionKeys: string[] }> {
  const earlier = await reconcileSubmissions(record, reader, request);
  const lost = "went through, but the site may never have received Kamui's answer: the window was closed before it could be sent back.";
  const notes = earlier.map((notice) => {
    const { at, session, pendingUntil } = notice;
    if (pendingUntil !== undefined && notice.handedBack) {
      return el('p', `Your earlier transaction for this site (${localTime(at)}) was signed and given back to the site, which may still send it until ${localTimeWithZone(pendingUntil)}. If this request asks for the same thing, wait until then and reload this page: approving now could do it twice.`, 'warn');
    }
    if (pendingUntil !== undefined) {
      const thing = session ? 'session approval' : 'transaction';
      return el('p', `Your earlier ${thing} for this site (${localTime(at)}) was sent, but the window was closed before Starknet confirmed it, and it may still go through until ${localTimeWithZone(pendingUntil)}. If this request asks for the same thing, wait until then and reload this page: approving now could do it twice.`, 'warn');
    }
    const { liveUntil } = notice;
    if (!session) return el('p', `Your earlier transaction for this site (${localTime(at)}) ${lost} What it did is visible from the site.`, 'warn');
    const active = liveUntil === undefined ? '' : ` That session is on your account until ${localTimeWithZone(liveUntil)}; it is listed on your account page, where you can revoke it.`;
    const extra = active && request.kind === 'connect' && !renewal ? ' Approving this request creates a second one.' : '';
    return el('p', `Your earlier approval for this site (${localTime(at)}) ${lost}${active}${extra}`, 'warn');
  });
  return { notes, sessionKeys: earlier.flatMap((notice) => notice.pendingUntil === undefined && notice.session && notice.liveUntil !== undefined ? [notice.session.publicKey] : []) };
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

export async function showApproval(request: ConnectRequest, signing: Signing, record: AccountRecord, notice: Promise<Node>) {
  status('Reading the request…');
  const reader = new KamuiReader(provider, record.account);
  const submissionRequest = { ...request, kind: 'connect' as const };
  const { origin, resolution, reviewed, session, problems, uncovered, limits, tokenOf, renewal, approvedFor, approve: submit } =
    await sessionApproval(request, record, presets, {
      lookUpTokens,
      tokenKind: (address) => readTokenKind(provider, address),
      readSession: (key) => reader.session(key),
      recordedOrigin: (key) => recordedOrigin(signing, record, key),
      recordSession: (session) => recordSession(signing, record, session),
      submit: (calls, endpoint, recorded) => sendOnce(record, submissionRequest, signing, reader, calls, `${config.apiUrl}${endpoint}`, 'Approving the session…', 'the session', recorded),
    });
  // What was sent for this site earlier and never answered, then (B16) a first connection from a
  // site that already has a session here: the site may have lost its key, or be asking twice.
  const earlier = await earlierNotes(record, reader, submissionRequest, renewal);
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
      ? [el('p', `Reviewed by Kamui: its maintainers checked what "${reviewed.preset.name}" may call. The names below come from that review; the addresses are shown with them.`, 'reviewed')]
      : resolution?.status === 'chain'
        ? [el('p', `Kamui's review of "${request.preset}" does not cover this Starknet network. What follows is the site's own request.`, 'warn')]
        : resolution?.status === 'ok'
          ? [el('p', 'This site asked for more than Kamui reviewed for it. What follows is unverified.', 'warn')]
          : []),
    ...scopeNodes(session.calls, reviewed?.chain ?? null),
    ...(reviewed ? uncovered.map((entry) => el('p', uncoveredWarning(entry), 'warn')) : []),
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

  if (problems.length) return showRefused(await notice, nodes, 'Kamui will not approve this request:', problems.map(explainProblem), request, problems);

  const approve = button('Approve', async () => {
    answer(request, await submit());
  }, true);
  nodes.push(approve, button('Deny', async () => answer(request, { ok: false, error: await denialFor(record, submissionRequest, reader) })));
  show(await notice, ...nodes);
}

//
// Transaction approval
//

export async function showTransaction(request: ExecuteRequest, signing: Signing, record: AccountRecord, notice: Promise<Node>) {
  status('Reading the request…');
  const origin = new URL(request.redirectUri).origin;
  const reader = new KamuiReader(provider, record.account);
  const send: SendOnce = (calls, endpoint) => sendOnce(record, request, signing, reader, calls, `${config.apiUrl}${endpoint}`, 'Sending the transaction…', 'the transaction');
  const handBack = (calls: Parameters<typeof signForSite>[4]) => signForSite(record, request, signing, reader, calls, 'Signing the transaction…');
  const { problems, described, tokenOf, approve: submit } = await transactionApproval(request, record.account, lookUpTokens, send, handBack);
  const earlier = await earlierNotes(record, reader, request);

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

  if (problems.length) return showRefused(await notice, nodes, 'Kamui will not approve this request. Device keys, sessions and limits can only be changed here in Kamui, never by a site.', problems, request, problems);

  if (request.send === 'app') {
    nodes.push(el('p', `If you approve, Kamui signs this transaction and gives it back to ${origin}, which sends it and pays the network fee. It can go through once, exactly as shown, within 10 minutes.`, 'note'));
  }

  const approve = button('Approve', async () => {
    const result = await submit();
    if ('calldata' in result || !result.ok) {
      answer(request, result);
      return;
    }
    const { transactionHash } = result;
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
  nodes.push(approve, button('Deny', async () => answer(request, { ok: false, error: await denialFor(record, request, reader) })));
  show(await notice, ...nodes);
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

export async function showMessage(request: SignMessageRequest, signing: Signing, record: AccountRecord, notice: Promise<Node>) {
  status('Reading the request…');
  const origin = new URL(request.redirectUri).origin;
  const data = request.typedData;
  const { problems, approve } = messageApproval(request, record, signing,
    (signature) => verifyMessageSignature(provider, record.account, data, signature));
  const domain = data.domain as Record<string, unknown>;
  const earlier = await earlierNotes(record, new KamuiReader(provider, record.account), request);

  const nodes: Node[] = [
    ...requestHead('Signature request', origin, request, record),
    ...earlier.notes,
    el('p', 'It asks you to sign one message as your account. Nothing is sent to Starknet and no fee is paid, but a signature can commit you to what the message says. Sign only what you understand, for a site you trust.', 'warn'),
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

  if (problems.length) return showRefused(await notice, nodes, 'Kamui will not sign this message:', problems, request, problems);

  const sign = button('Sign', async () => {
    status('Signing…');
    answer(request, await approve());
  }, true);
  nodes.push(sign, button('Deny', () => answer(request, { ok: false, error: 'denied by the user' })));
  show(await notice, ...nodes);
}
