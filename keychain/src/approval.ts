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
  type SignMessageRequest,
} from '../../sdk/src';
import type { AccountRecord } from './vault';
import type { Signing } from './owner';
import { messageApproval, sessionApproval, transactionApproval } from './approval-controller';
import { ownerSubmission } from './owner-submission';
import { presets, provider } from './context';
import { scopeNodes } from './presets';
import { answer } from './request';
import { recordSession, recordedOrigin } from './sessions';
import { limitRows, lookUpTokens, spendingLimits, tokenCaution, tokenCell } from './tokens';
import { button, code, el, show, status, table } from './ui';
import { explainProblem } from './explain';

const waiting = () => status('Waiting for the network…');

//
// Session approval
//

export async function showApproval(request: ConnectRequest, signing: Signing, record: AccountRecord) {
  status('Reading the request…');
  const reader = new KamuiReader(provider, record.account);
  const { origin, resolution, reviewed, session, problems, limits, tokenOf, renewal, approvedFor, approve: submit } =
    await sessionApproval(request, record, presets, {
      lookUpTokens,
      readSession: (key) => reader.session(key),
      recordedOrigin: (key) => recordedOrigin(signing, record, key),
      recordSession: (session) => recordSession(signing, record, session),
      submit: ownerSubmission(signing, waiting),
    });

  const nodes: Node[] = [
    el('h2', renewal ? 'Session renewal' : 'Connection request'),
    el('p', origin, 'origin'),
    el('p', request.appName ? `It calls itself "${request.appName}". Trust the address above, not the name.` : 'Check that this is the site you came from.', 'note'),
    el(
      'p',
      renewal
        ? 'It asks to renew a session your account already has: permission to act for your account without asking you each time. Approving replaces that session with the limits below; its count of transactions and its spending periods start again.'
        : 'It asks for a session: permission to act for your account without asking you each time, within these limits.',
    ),
    ...(renewal && approvedFor === null
      ? [el('p', 'Kamui could not check which site this session was first approved for. Approve only if you came from the site above.', 'warn')]
      : []),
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

  if (problems.length) {
    // The site gets the raw reason (it switches on it); the person reading gets a sentence.
    const list = el('ul');
    for (const problem of problems) list.append(el('li', explainProblem(problem)));
    const box = el('div', '', 'error');
    box.append(el('p', 'Kamui will not approve this request:'), list);
    nodes.push(box, button('Go back', () => answer(request, { ok: false, error: `refused by the keychain: ${problems[0]}` }), true));
    show(...nodes);
    return;
  }

  const approve = button('Approve', async () => {
    status('Approving the session…');
    answer(request, await submit());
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
  const { problems, described, tokenOf, approve: submit } =
    await transactionApproval(request, record.account, lookUpTokens, ownerSubmission(signing, waiting));

  const nodes: Node[] = [
    el('h2', 'Transaction request'),
    el('p', origin, 'origin'),
    el('p', request.appName ? `It calls itself "${request.appName}". Trust the address above, not the name.` : 'Check that this is the site you came from.', 'note'),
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

  if (problems.length) {
    const list = el('ul');
    for (const problem of problems) list.append(el('li', problem));
    const box = el('div', '', 'error');
    box.append(el('p', 'Kamui will not approve this request. Device keys, sessions and limits can only be changed here in Kamui, never by a site.'), list);
    nodes.push(box, button('Go back', () => answer(request, { ok: false, error: `refused by the keychain: ${problems[0]}` }), true));
    show(...nodes);
    return;
  }

  const approve = button('Approve', async () => {
    status('Sending the transaction…');
    answer(request, await submit());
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
  const { problems, approve } = messageApproval(request, record, signing,
    (signature) => verifyMessageSignature(provider, record.account, data, signature));
  const domain = data.domain as Record<string, unknown>;

  const nodes: Node[] = [
    el('h2', 'Signature request'),
    el('p', origin, 'origin'),
    el('p', request.appName ? `It calls itself "${request.appName}". Trust the address above, not the name.` : 'Check that this is the site you came from.', 'note'),
    el('p', 'It asks you to sign one message as your account. Nothing is sent to the network and no fee is paid, but a signature can commit you to what the message says. Sign only what you understand, for a site you trust.', 'warn'),
    el('h2', 'Who the message is for'),
    el('p', 'These values are written by the site. Kamui cannot check them.', 'note'),
    table([], Object.keys(domain).map((key) => [key, code(domainText(domain[key]))])),
    el('h2', `Message (${data.primaryType})`),
    table(['Field', 'Type', 'Value'], typedDataFields(data).map((field) => [code(field.path), field.type, code(field.value)])),
    el('h2', 'Signed as'),
    table([], [
      ['Account', code(record.account)],
      ['Message hash', code(typedDataHash(data, record.account))],
    ]),
  ];

  // Everything that goes into the hash, as the site wrote it, for anyone who wants to check.
  const raw = el('details');
  raw.append(el('summary', 'Full typed data'), el('pre', JSON.stringify(data, null, 2)));
  nodes.push(raw);

  if (problems.length) {
    const list = el('ul');
    for (const problem of problems) list.append(el('li', problem));
    const box = el('div', '', 'error');
    box.append(el('p', 'Kamui will not sign this message:'), list);
    nodes.push(box, button('Go back', () => answer(request, { ok: false, error: `refused by the keychain: ${problems[0]}` }), true));
    show(...nodes);
    return;
  }

  const sign = button('Sign', async () => {
    status('Signing…');
    answer(request, await approve());
  }, true);
  nodes.push(sign, button('Deny', () => answer(request, { ok: false, error: 'denied by the user' })));
  show(...nodes);
}
