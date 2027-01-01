// The three requests a site can make: a session (connect), one transaction (execute) and one
// signed message (sign).
import { shortStringText } from '../../sdk/src/utils';
import {
  KamuiReader,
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
import { healthSays } from './api-health';
import { NOT_PAID, messageApproval, sessionApproval, transactionApproval, type SendOnce } from './approval-controller';
import { config, presets, provider } from './context';
import { scopeNodes } from './presets';
import { answer, refusalLink } from './request';
import { recordSession, recordedOrigin, recordedSessionsFor, type RecordedLiveSession } from './sessions';
import { denialFor, reconcileSubmissions, sendOnce, signForSite, type RequestIdentity } from './submissions';
import { readTokenKind, uncoveredWarning } from './token-calls';
import { amountText, limitRows, lookUpTokens, spendingLimits, tokenCaution, tokenCell } from './tokens';
import { isolate, ltr } from './bidi';
import { count, formatNumber, localTime, localTimeWithZone, relative } from './time';
import { t } from './i18n';
import { actions, addressCode, button, code, el, fold, holdUntilSeen, networkName, raw, sameFelt, show, status, table } from './ui';
import { explainProblem } from './explain';

//
// What every request screen starts with, and how a refused one is shown. Above it goes what the
// account's owner must know whatever is asked (`notice`, src/recovery-notice.ts); it blocks nothing.
//

/** The first lines of a request screen: who asks (A2). */
function requestHead(title: string, origin: string, request: { appName?: string }): Node[] {
  return [
    el('h2', title, 'kind'),
    el('p', ltr(origin), 'origin'),
    el('p', request.appName ? t.callsItself(isolate(request.appName)) : t.checkTheSite, 'note checks'),
  ];
}
/** How many nodes `requestHead` makes: a refusal goes right after them. */
const HEAD = 3;

/**
 * Which account on which network would answer (A3), folded at the end of what is asked. The
 * address is shown short with the full value as its title, as everywhere.
 */
const requestDetails = (record: AccountRecord): Node =>
  fold(t.details, [
    table([], [
      [t.rowYourAccount, addressCode(record.account)],
      [t.rowNetwork, networkName(record.chainId)],
    ]),
  ]);

/**
 * A refused request: the refusal comes first, right under the head, the way back to the site is
 * the page's one action, and what was asked stays below for the record. The site gets the raw first reason (it switches
 * on it); the person reading gets `items`. `notice` is about the account, not the request.
 */
function showRefused(notice: Node, nodes: Node[], heading: string, items: string[], request: { id: string; redirectUri: string }, problems: string[]) {
  const list = el('ul');
  for (const item of items) list.append(el('li', item));
  const box = el('div', '', 'error');
  box.append(el('p', heading), ...(items.length ? [list] : []));
  show(
    notice,
    ...nodes.slice(0, HEAD),
    box,
    el('p', t.belowIsWhatWasAsked, 'note'),
    ...nodes.slice(HEAD),
    actions(refusalLink(request, `refused by the keychain: ${problems[0]}`)),
  );
}

/** Show earlier approvals whose site may have missed the answer. */
async function earlierNotes(record: AccountRecord, reader: KamuiReader, request: RequestIdentity, renewal = false): Promise<{ notes: Node[]; sessionKeys: string[] }> {
  const earlier = await reconcileSubmissions(record, reader, request);
  const notes = earlier.map((notice) => {
    const { at, session, pendingUntil } = notice;
    if (pendingUntil !== undefined && notice.handedBack) {
      const words = session ? t.earlierHandedBackSession : t.earlierHandedBack;
      return el('p', words(localTime(at), localTimeWithZone(pendingUntil)), 'warn');
    }
    if (pendingUntil !== undefined) {
      const words = session ? t.earlierMayLandSession : t.earlierMayLandTransaction;
      return el('p', words(localTime(at), localTimeWithZone(pendingUntil)), 'warn');
    }
    const { liveUntil } = notice;
    if (!session) return el('p', t.earlierLostTransaction(localTime(at)), 'warn');
    const active = liveUntil === undefined ? '' : ` ${t.earlierSessionActive(localTimeWithZone(liveUntil))}`;
    const extra = active && request.kind === 'connect' && !renewal ? ` ${t.earlierCreatesSecond}` : '';
    return el('p', `${t.earlierLostApproval(localTime(at))}${active}${extra}`, 'warn');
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
  const until = t.untilMoment(localTimeWithZone(latest.validUntil), relative(latest.validUntil));
  if (existing.length > 1) {
    return el('p', t.existingSessions(count(existing.length, t.sessionCount), until), 'warn');
  }
  const allowed = await Promise.all(calls.map((call) => reader.isSessionCallAllowed(latest.publicKey, call.to, call.entrypoint).catch(() => false)));
  const words = allowed.every(Boolean) ? t.existingSessionCovers : t.existingSessionNotCovers;
  return el('p', words(until), 'warn');
}

export async function showApproval(request: ConnectRequest, signing: Signing, record: AccountRecord, notice: Promise<Node>) {
  status(t.readingRequest);
  const reader = new KamuiReader(provider, record.account);
  const submissionRequest = { ...request, kind: 'connect' as const };
  const { origin, resolution, reviewed, session, problems, uncovered, limits, tokenOf, renewal, approvedFor, approve: submit } =
    await sessionApproval(request, record, presets, {
      lookUpTokens,
      tokenKind: (address) => readTokenKind(provider, address),
      readSession: (key) => reader.session(key),
      recordedOrigin: (key) => recordedOrigin(signing, record, key),
      recordSession: (session) => recordSession(signing, record, session),
      submit: (calls, endpoint, recorded) => sendOnce(record, submissionRequest, signing, reader, calls, `${config.apiUrl}${endpoint}`, t.approvingSession, 'session', recorded),
      handBack: (calls, recorded) => signForSite(record, submissionRequest, signing, reader, calls, t.approvingSession, recorded),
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

  const limitNodes = spendingLimits(
    limits.map((limit) => ({ token: limit.token, maxPerCall: BigInt(limit.maxPerCall), maxPerWindow: BigInt(limit.maxPerWindow), windowSeconds: limit.windowSeconds })),
    tokenOf,
  );
  const nodes: Node[] = [
    ...requestHead(renewal ? t.sessionRenewal : t.connectionRequest, origin, request),
    el(
      'p',
      renewal
        ? t.renewalAsks
        : t.sessionAsks,
    ),
    ...(renewal && approvedFor === null
      ? [el('p', t.renewalUnchecked, 'warn')]
      : []),
    ...earlier.notes,
    ...(existing ? [existing] : []),
    ...(limits.length ? [el('h2', t.spendingLimitsHeading), ...limitNodes] : []),
    el('p', t.sessionCanSign),
    el('h2', t.whatItMayCall),
    ...(reviewed
      ? [fold(t.reviewedByKamui(isolate(reviewed.preset.name)), [el('p', t.reviewedPreset(isolate(reviewed.preset.name)))], 'reviewed')]
      : resolution?.status === 'chain'
        ? [el('p', t.presetOtherNetwork(ltr(request.preset!)), 'warn')]
        : resolution?.status === 'ok'
          ? [el('p', t.presetOverride, 'warn')]
          : []),
    ...scopeNodes(session.calls, reviewed?.chain ?? null, limits.map((limit) => limit.token)),
    ...(reviewed ? uncovered.map((entry) => el('p', uncoveredWarning(entry), 'warn')) : []),
    el('h2', t.limitsHeading),
    table([], limitRows(session.validUntil, session.maxCalls, BigInt(session.maxFeePerTx))),
    ...(request.send === 'app' && !problems.length ? [el('p', t.handBackSessionNote(ltr(origin)), 'note')] : []),
    requestDetails(record),
  ];

  if (problems.length) return showRefused(await notice, nodes, t.willNotApprove, problems.map(explainProblem), request, problems);

  const approve = button(t.approve, async () => {
    answer(request, await submit());
  }, true);
  const deny = button(t.deny, async () => answer(request, { ok: false, error: await denialFor(record, submissionRequest, reader) }));
  show(await notice, ...nodes, actions(deny, approve));
  // The limits bound a session, so it can be approved before all of it is read, but not before the
  // last of them is, or its last warning: a token no limit covers, a request that is not the reviewed one.
  const mustSee = nodes.filter((node): node is Element => node instanceof Element && (limitNodes.includes(node) || node.matches('.warn') || !!node.querySelector('.warn')));
  holdUntilSeen(approve, mustSee.at(-1));
}

//
// Transaction approval
//

/** The end of what a call does. The last row of a token call only says again, in full, the amount of the line above the table. */
const lastFact = (facts: HTMLTableElement, kind: string): Element | undefined => [...facts.rows].at(kind === 'other' ? -1 : -2);

export async function showTransaction(request: ExecuteRequest, signing: Signing, record: AccountRecord, notice: Promise<Node>) {
  status(t.readingRequest);
  const origin = new URL(request.redirectUri).origin;
  const reader = new KamuiReader(provider, record.account);
  const send: SendOnce = (calls, endpoint) => sendOnce(record, request, signing, reader, calls, `${config.apiUrl}${endpoint}`, t.sendingTransaction, 'transaction');
  const handBack = (calls: Parameters<typeof signForSite>[4]) => signForSite(record, request, signing, reader, calls, t.signingTransaction);
  const { problems, reasons, unpaid, described, tokenOf, approve: submit } = await transactionApproval(request, record.account, lookUpTokens, send, handBack, () => healthSays('sponsor_without_credential', config.apiUrl));
  const earlier = await earlierNotes(record, reader, request);

  const nodes: Node[] = [
    ...requestHead(t.transactionRequest, origin, request),
    ...earlier.notes,
    el('p', t.fullAuthority, 'warn'),
  ];

  let lastCall: Element | undefined;
  request.calls.forEach((call, index) => {
    nodes.push(el('h2', request.calls.length > 1 ? t.callOf(formatNumber(index + 1), formatNumber(request.calls.length)) : t.columnWhatItDoes));
    const what = described[index]!;
    const rows: (string | Node)[][] = [
      [t.columnContract, code(call.to)],
      [t.columnFunction, code(call.entrypoint)],
    ];
    if (what.kind === 'other') {
      rows.push([t.rowArguments, call.calldata.length ? code(call.calldata.join(', ')) : t.none]);
    } else {
      const info = tokenOf(what.token);
      const amount = amountText(what.amount, info);
      const unknown = info.status === 'unknown';
      nodes.push(
        el(
          'p',
          what.kind === 'transfer' ? t.sendsAmount(amount, unknown) : t.approvesAmount(amount, unknown),
          'warn',
        ),
      );
      const caution = tokenCaution(info);
      if (caution) nodes.push(caution);
      rows.push(
        [t.columnToken, tokenCell(info)],
        [what.kind === 'transfer' ? t.rowTo : t.rowSpender, code(what.kind === 'transfer' ? what.recipient : what.spender)],
        [t.rowAmount, t.amountSmallestUnit(amount, ltr(what.amount.toString()))],
      );
    }
    const facts = table([], rows);
    lastCall = lastFact(facts, what.kind);
    nodes.push(facts);
  });
  nodes.push(requestDetails(record));

  if (problems.length) return showRefused(await notice, nodes, t.willNotApproveTransaction, reasons, request, problems);
  if (unpaid) return showRefused(await notice, nodes, t.appNotSetUp, [], request, [NOT_PAID]);

  if (request.send === 'app') {
    nodes.splice(-1, 0, el('p', t.handBackNote(ltr(origin)), 'note'));
  }

  const approve = button(t.approve, async () => {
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
        el('h2', t.transactionSent),
        el('p', t.transactionNoReference(ltr(origin))),
        actions(refusalLink(request, 'the transaction was sent but the keychain could not get its hash')),
      );
      return;
    }
    answer(request, { ok: true, transactionHash });
  }, true);
  const deny = button(t.deny, async () => answer(request, { ok: false, error: await denialFor(record, request, reader) }));
  show(await notice, ...nodes, actions(deny, approve));
  // Nothing bounds a transaction: every call is seen first, down to who the last one pays.
  holdUntilSeen(approve, lastCall);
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
  status(t.readingRequest);
  const origin = new URL(request.redirectUri).origin;
  const data = request.typedData;
  const { problems, reasons, approve } = messageApproval(request, record, signing,
    (signature) => verifyMessageSignature(provider, record.account, data, signature));
  const domain = data.domain as Record<string, unknown>;
  const earlier = await earlierNotes(record, new KamuiReader(provider, record.account), request);

  const message = table([t.columnField, t.columnType, t.columnValue], typedDataFields(data).map((field) => [code(field.path), raw('span', field.type), code(field.value)]));
  const nodes: Node[] = [
    ...requestHead(t.signatureRequest, origin, request),
    ...earlier.notes,
    el('p', t.signMessageWarning, 'warn'),
    el('h2', t.whoMessageIsFor),
    el('p', t.siteWrittenValues, 'note'),
    table([], Object.keys(domain).map((key) => [raw('span', key), code(domainText(domain[key]))])),
    el('h2', t.messageHeading(ltr(String(data.primaryType)))),
    message,
    el('h2', t.messageHash),
    el('p', t.messageHashNote, 'note'),
    table([], [[t.rowHash, code(typedDataHash(data, record.account))]]),
  ];

  // Everything that goes into the hash, as the site wrote it, for anyone who wants to check.
  nodes.push(fold(t.fullTypedData, [raw('pre', JSON.stringify(data, null, 2))]), requestDetails(record));

  if (problems.length) return showRefused(await notice, nodes, t.willNotSign, reasons, request, problems);

  const sign = button(t.sign, async () => {
    status(t.signing);
    answer(request, await approve());
  }, true);
  const deny = button(t.deny, () => answer(request, { ok: false, error: 'denied by the user' }));
  show(await notice, ...nodes, actions(deny, sign));
  holdUntilSeen(sign, message);
}
