// Durable owner approvals, kept in this device's vault (IndexedDB, sealed). A request can only
// change its outside nonce after an accepted block shows that the old nonce is unused and its
// execution window is closed. An answered record is kept a day, so a replayed request id is not
// sent twice, then dropped. An unannounced session is kept while its on-chain grant is live.
import type { Call } from 'starknet';
import { type KamuiReader, type RegistrySession, sponsor } from '../../sdk/src';
import { config, provider } from './context';
import { mayHaveBeenSent } from './explain';
import type { Signing } from './owner';
import { guardLeaving, status } from './ui';
import { type AccountRecord, queueSession, readSubmission, submissionKeys, writeSubmission } from './vault';

const WINDOW_SECONDS = 600;
/** How long an answered submission is kept, so a replay of the same request id is not sent again. */
const KEEP_ANSWERED_SECONDS = 24 * 60 * 60;
/** How long an unannounced non-session submission is kept. */
const KEEP_UNANNOUNCED_SECONDS = 30 * 24 * 60 * 60;

/** What the site is told when the user denies a request that had already gone out. */
export const DENIED_AFTER_SENT = 'denied by the user, but the request had already been sent';
/** What the site is told when the user denies a request that may still go through. */
export const DENIED_MAY_LAND = 'denied by the user, but the request may still go through';

export type RequestIdentity = { kind: 'connect' | 'execute' | 'signMessage'; id: string; redirectUri: string };
type Submission = {
  origin: string;
  at: number;
  intent: string;
  session?: RegistrySession;
  nonce: string;
  executeBefore: number;
  call?: Call;
  hashes: string[];
  /** Older records used this as a conservative marker for a submission with an unknown outcome. */
  handedOver?: boolean;
  /** Senders whose outcome is not yet known, including senders interrupted by a closed tab. */
  activeSends?: string[];
  /** A landed session was put in this device's upload queue; it is not queued a second time. */
  queued?: boolean;
  /** The signed call was given back to the site (`send: 'app'`): its landing needs no later notice. */
  handedBack?: boolean;
  settlement?: { transaction: string | null; reported: boolean };
};
type PendingDecision =
  | { phase: 'signing'; at: number; intent: string; token: string; until: number }
  | { phase: 'denied'; at: number };
type ApprovalRecord = Submission | PendingDecision;
type Entry = { revision: string; value: ApprovalRecord };
const SIGNING_LEASE_SECONDS = 600;

function isSubmission(value: ApprovalRecord): value is Submission {
  return !('phase' in value);
}

function prefix(record: AccountRecord): string {
  return `submission:${BigInt(record.chainId)}:${BigInt(record.account)}:`;
}

function submissionKey(record: AccountRecord, request: RequestIdentity): string {
  return prefix(record) + JSON.stringify([request.kind, new URL(request.redirectUri).origin, request.id]);
}

async function acceptedBlock() {
  const block = await provider.getBlockWithTxHashes('latest');
  if (!('block_hash' in block) || !block.block_hash)
    throw new Error('Cannot check the earlier approval at an accepted block. Try again.');
  return block;
}

type Receipt = Awaited<ReturnType<typeof provider.getTransactionReceipt>>;

export function accepted(receipt: Receipt): boolean {
  return (
    'finality_status' in receipt &&
    (receipt.finality_status === 'ACCEPTED_ON_L2' || receipt.finality_status === 'ACCEPTED_ON_L1')
  );
}

function succeeded(receipt: Receipt): boolean {
  return accepted(receipt) && 'execution_status' in receipt && receipt.execution_status === 'SUCCEEDED';
}

/** How often a receipt that is behind the transaction's status is read again, `pollMs` apart. */
const RECEIPT_REREADS = 5;

/**
 * The receipt once the network accepted the transaction. starknet.js reads the status and the
 * receipt in two requests, and a public endpoint can answer them from two nodes: the receipt may
 * still be the one from before acceptance. That one is read again a few times, then returned as it is.
 */
export async function acceptedReceipt(transaction: string): Promise<Receipt> {
  let receipt: Receipt = await provider.waitForTransaction(transaction, { errorStates: ['REVERTED'] });
  for (let left = RECEIPT_REREADS; left > 0 && !accepted(receipt); left--) {
    await new Promise((resolve) => setTimeout(resolve, config.pollMs));
    // A failed read tells nothing new: the receipt in hand stays the answer.
    receipt = await provider.getTransactionReceipt(transaction).catch(() => receipt);
  }
  return receipt;
}

async function verifiedHash(hashes: string[]): Promise<string | null> {
  const confirmed = await Promise.all(
    hashes.map(async (hash) => {
      try {
        return succeeded(await provider.getTransactionReceipt(hash)) ? hash : null;
      } catch {
        return null;
      }
    }),
  );
  return confirmed.find((hash) => hash !== null) ?? null;
}

function settled(submission: Submission, transaction: string | null): Submission {
  return {
    ...submission,
    call: undefined,
    hashes: transaction === null ? submission.hashes : [],
    activeSends: [],
    settlement: { transaction, reported: submission.settlement?.reported ?? Boolean(submission.handedBack) },
  };
}

async function update(key: string, nonce: string, apply: (submission: Submission) => Submission): Promise<Submission> {
  while (true) {
    const current = await readSubmission<ApprovalRecord>(key);
    if (!current || !isSubmission(current.value) || current.value.nonce !== nonce)
      throw new Error('This approval changed in another window. Try again.');
    const next = apply(current.value);
    if (next === current.value || (await writeSubmission(key, current.revision, next))) return next;
  }
}

/** A settled attempt, with its transaction hash confirmed from a receipt when it was not known. */
async function settledAttempt(key: string, attempt: Submission): Promise<Submission> {
  if (attempt.settlement?.transaction !== null || attempt.hashes.length === 0) return attempt;
  const transaction = await verifiedHash(attempt.hashes);
  return transaction === null ? attempt : update(key, attempt.nonce, (current) => settled(current, transaction));
}

/**
 * An earlier attempt for this request: the attempt itself when it landed or may still land, or
 * the accepted block's time when it did not and its window is closed, so a new one can be signed.
 */
async function resume(
  key: string,
  attempt: Submission,
  intent: string,
  reader: KamuiReader,
): Promise<Submission | number> {
  if (attempt.intent !== intent)
    throw new Error(
      'This request matches an earlier approval ID but asks for different actions. Return to the site for a new request.',
    );
  if (attempt.settlement) return settledAttempt(key, attempt);
  status('Checking whether the earlier attempt went through…');
  const block = await acceptedBlock();
  if (!(await reader.isOutsideNonceAvailable(attempt.nonce, block.block_hash))) {
    const transaction = await verifiedHash(attempt.hashes);
    return update(key, attempt.nonce, (current) => (current.settlement ? current : settled(current, transaction)));
  }
  return block.timestamp < attempt.executeBefore ? attempt : block.timestamp;
}

async function signingTime(
  key: string,
  previous: Entry | null,
  intent: string,
  reader: KamuiReader,
): Promise<number | Submission> {
  const now = Math.floor(Date.now() / 1000);
  if (!previous) return now;
  const value = previous.value;
  if (!isSubmission(value)) {
    if (value.phase === 'denied')
      throw new Error('This request was already denied. Return to the site for a new request.');
    if (value.intent !== intent)
      throw new Error('This request changed in another window. Return to the site for a new request.');
    if (value.until > now)
      throw new Error('This approval is being signed in another window. Try again after it finishes.');
    return now;
  }
  const resumed = await resume(key, value, intent, reader);
  return typeof resumed === 'number' ? Math.max(now, resumed) : resumed;
}

async function signAndStore(
  key: string,
  marker: Extract<PendingDecision, { phase: 'signing' }>,
  request: RequestIdentity,
  signing: Signing,
  calls: Call[],
  session?: RegistrySession,
): Promise<Submission> {
  let call: Call;
  try {
    call = await signing.outside(calls, marker.at + WINDOW_SECONDS);
  } catch (error) {
    const current = await readSubmission<ApprovalRecord>(key);
    if (
      current &&
      !isSubmission(current.value) &&
      current.value.phase === 'signing' &&
      current.value.token === marker.token
    )
      await writeSubmission(key, current.revision, null);
    throw error;
  }
  const calldata = call.calldata as string[];
  const next: Submission = {
    origin: new URL(request.redirectUri).origin,
    at: marker.at,
    intent: marker.intent,
    session,
    call,
    nonce: calldata[1]!,
    executeBefore: Number(BigInt(calldata[3]!)),
    hashes: [],
  };
  const current = await readSubmission<ApprovalRecord>(key);
  if (
    !current ||
    isSubmission(current.value) ||
    current.value.phase !== 'signing' ||
    current.value.token !== marker.token
  )
    throw new Error('This approval changed in another window. Return to the site for a new request.');
  if (await writeSubmission(key, current.revision, next)) return next;
  throw new Error('This approval changed in another window. Return to the site for a new request.');
}

async function prepare(
  key: string,
  request: RequestIdentity,
  signing: Signing,
  reader: KamuiReader,
  calls: Call[],
  saying: string,
  session?: RegistrySession,
): Promise<Submission> {
  const intentBytes = new TextEncoder().encode(JSON.stringify([request.redirectUri, calls]));
  const intent = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', intentBytes))).join(',');
  while (true) {
    const previous = await readSubmission<ApprovalRecord>(key);
    const time = await signingTime(key, previous, intent, reader);
    if (typeof time !== 'number') return time;

    status(saying);
    const marker: PendingDecision = {
      phase: 'signing',
      at: time,
      intent,
      token: crypto.randomUUID(),
      until: time + SIGNING_LEASE_SECONDS,
    };
    if (!(await writeSubmission(key, previous?.revision ?? null, marker))) continue;
    return signAndStore(key, marker, request, signing, calls, session);
  }
}

export async function sendOnce(
  record: AccountRecord,
  request: RequestIdentity,
  signing: Signing,
  reader: KamuiReader,
  calls: Call[],
  url: string,
  saying: string,
  what: string,
  session?: RegistrySession,
): Promise<{ transaction: string | null; markAnswered: () => Promise<void> }> {
  const key = submissionKey(record, request);
  const attempt = await prepare(key, request, signing, reader, calls, saying, session);
  const markAnswered = async () => {
    await update(key, attempt.nonce, (current) =>
      current.settlement && !current.settlement.reported
        ? { ...current, settlement: { ...current.settlement, reported: true } }
        : current,
    );
  };
  if (attempt.settlement) return { transaction: attempt.settlement.transaction, markAnswered };

  status(saying);
  const again =
    'When you are ready, press Approve again: Kamui first checks whether it went through, and never sends it twice.';
  const unguard = guardLeaving();
  try {
    const call = attempt.call;
    if (!call) throw new Error('The saved approval is missing its signed transaction.');
    // Keep each sender separate. One tab's definite refusal cannot erase another tab's
    // in-flight send or an earlier uncertain outcome.
    const sender = crypto.randomUUID();
    const active = await update(key, attempt.nonce, (current) =>
      current.settlement ? current : { ...current, activeSends: [...(current.activeSends ?? []), sender] },
    );
    if (active.settlement) return { transaction: active.settlement.transaction, markAnswered };
    const finishSend = async (uncertain: boolean): Promise<boolean> => {
      const current = await update(key, attempt.nonce, (value) =>
        value.settlement
          ? value
          : {
              ...value,
              activeSends: (value.activeSends ?? []).filter((id) => id !== sender),
              handedOver: value.handedOver || uncertain,
            },
      );
      return !!(current.settlement || current.handedOver || current.activeSends?.length);
    };
    let transaction: string;
    try {
      transaction = await sponsor(url, call);
    } catch (error) {
      if (await finishSend(mayHaveBeenSent(error)))
        throw new Error(
          `Kamui's service did not confirm that ${what} was sent, so it may or may not have gone through. ${again}`,
          { cause: error },
        );
      throw error;
    }
    await update(key, attempt.nonce, (current) =>
      current.settlement?.transaction || current.hashes.includes(transaction)
        ? current
        : { ...current, hashes: [...current.hashes, transaction] },
    );
    status('Waiting for the network…');
    try {
      if (!succeeded(await acceptedReceipt(transaction)))
        throw new Error('The receipt does not yet show a successful accepted transaction.');
    } catch (error) {
      if (await finishSend(mayHaveBeenSent(error)))
        throw new Error(`Starknet has not confirmed ${what} yet, so it may or may not have gone through. ${again}`, {
          cause: error,
        });
      throw error;
    }
    await update(key, attempt.nonce, (current) => settled(current, transaction));
    return { transaction, markAnswered };
  } finally {
    unguard();
  }
}

/**
 * For a site that sends the transaction itself (`send: 'app'`): the signed call, kept like any
 * other approval, so the same request answers with the same call (the same outside nonce) until
 * it lands or its window closes. It is marked as handed over: the keychain cannot know whether
 * the site sent it, so a later Deny does not tell the site a plain no. An attempt that already
 * landed answers with its transaction instead, as `sendOnce` does.
 */
export async function signForSite(
  record: AccountRecord,
  request: RequestIdentity,
  signing: Signing,
  reader: KamuiReader,
  calls: Call[],
  saying: string,
): Promise<
  | { call: Call; transaction?: never; markAnswered: () => Promise<void> }
  | { call?: never; transaction: string | null; markAnswered: () => Promise<void> }
> {
  const key = submissionKey(record, request);
  const attempt = await prepare(key, request, signing, reader, calls, saying);
  const markAnswered = async () => {
    await update(key, attempt.nonce, (current) =>
      current.settlement && !current.settlement.reported
        ? { ...current, settlement: { ...current.settlement, reported: true } }
        : current,
    );
  };
  if (attempt.settlement) return { transaction: attempt.settlement.transaction, markAnswered };
  const call = attempt.call;
  if (!call) throw new Error('The saved approval is missing its signed transaction.');
  const current = await update(key, attempt.nonce, (value) =>
    value.settlement || value.handedOver ? value : { ...value, handedOver: true },
  );
  if (current.settlement) return { transaction: current.settlement.transaction, markAnswered };
  const markHandedBack = async () => {
    await update(key, attempt.nonce, (value) =>
      value.settlement || value.handedBack ? value : { ...value, handedBack: true },
    );
  };
  return { call, markAnswered: markHandedBack };
}

/**
 * What the site is told when the user presses Deny. Before anything went out it is the usual
 * 'denied by the user', and the saved call is dropped. After an uncertain answer the signed call
 * can still land inside its window, so the site is not told a plain no: the account is asked
 * whether it already took the call. The record stays, so the site's next request names a grant
 * that landed and the account page lists it.
 */
async function sentDenial(value: Submission, reader: KamuiReader): Promise<string | null> {
  if (value.settlement) return DENIED_AFTER_SENT;
  if (!value.handedOver && !value.activeSends?.length) return null;
  const block = await acceptedBlock();
  return (await reader.isOutsideNonceAvailable(value.nonce, block.block_hash)) ? DENIED_MAY_LAND : DENIED_AFTER_SENT;
}

export async function denialFor(record: AccountRecord, request: RequestIdentity, reader: KamuiReader): Promise<string> {
  const key = submissionKey(record, request);
  try {
    while (true) {
      const current = await readSubmission<ApprovalRecord>(key);
      const denied: PendingDecision = { phase: 'denied', at: Math.floor(Date.now() / 1000) };
      if (!current) {
        if (await writeSubmission(key, null, denied)) return 'denied by the user';
        continue;
      }
      const value = current.value;
      if (!isSubmission(value)) {
        if (value.phase === 'denied') return 'denied by the user';
        if (await writeSubmission(key, current.revision, denied)) return 'denied by the user';
        continue;
      }
      const sent = await sentDenial(value, reader);
      if (sent) return sent;
      if (await writeSubmission(key, current.revision, denied)) return 'denied by the user';
    }
  } catch {
    return DENIED_MAY_LAND;
  }
}

type Notice =
  | { at: number; session?: RegistrySession; liveUntil?: number; pendingUntil?: never; handedBack?: never }
  | { at: number; session?: RegistrySession; pendingUntil: number; handedBack?: boolean };
type Reconciling = { reader: KamuiReader; origin?: string; block: () => ReturnType<typeof acceptedBlock> };

/**
 * Drops answered records and obsolete signing or denial markers. A session whose site did not
 * return remains until reconciliation checks whether the grant is still live.
 */
async function pruned(key: string, current: Entry): Promise<boolean> {
  const value = current.value;
  if (!isSubmission(value)) {
    const expired =
      value.phase === 'denied'
        ? Math.floor(Date.now() / 1000) - value.at > KEEP_ANSWERED_SECONDS
        : Math.floor(Date.now() / 1000) > value.until;
    if (expired) await writeSubmission(key, current.revision, null);
    return true;
  }
  const { settlement, at } = value;
  if (!settlement) return false;
  const age = Math.floor(Date.now() / 1000) - at;
  if (!settlement.reported && value.session) return false;
  if (!settlement.reported && age <= KEEP_UNANNOUNCED_SECONDS) return false;
  if (age > (settlement.reported ? KEEP_ANSWERED_SECONDS : KEEP_UNANNOUNCED_SECONDS))
    await writeSubmission(key, current.revision, null);
  return true;
}

/**
 * The outcome at an accepted block. A live, unused nonce can still land. Once its window
 * closes, the record is dropped.
 */
async function reconcileOutcome(
  key: string,
  revision: string,
  value: Submission,
  context: Reconciling,
): Promise<Submission | 'pending' | null> {
  if (value.settlement) return value;
  const snapshot = await context.block();
  if (!(await context.reader.isOutsideNonceAvailable(value.nonce, snapshot.block_hash)))
    return settled(value, await verifiedHash(value.hashes));
  if (snapshot.timestamp < value.executeBefore) return 'pending';
  await writeSubmission(key, revision, null);
  return null;
}

/** Until when a landed session is on the account, putting it in the registry queue once. */
async function liveSession(
  value: Submission,
  next: Submission,
  reader: KamuiReader,
): Promise<{ liveUntil?: number; next: Submission }> {
  const session = value.session;
  if (!session) return { next };
  const live = await reader.session(session.publicKey);
  if (!live.exists || live.validUntil < Math.floor(Date.now() / 1000)) return { next };
  // Queued once: after the registry has it, the queue forgets it, and queueing it again
  // would send it again on every visit until the site comes back.
  if (value.queued || live.validUntil !== session.validUntil) return { liveUntil: live.validUntil, next };
  await queueSession(session, true);
  return { liveUntil: live.validUntil, next: { ...next, queued: true } };
}

async function reconcileOne(key: string, context: Reconciling): Promise<Notice | null> {
  const current = await readSubmission<ApprovalRecord>(key);
  if (!current || (await pruned(key, current))) return null;
  const value = current.value;
  if (!isSubmission(value)) return null;
  const outcome = await reconcileOutcome(key, current.revision, value, context);
  if (!outcome) return null;
  if (outcome === 'pending')
    return value.origin === context.origin
      ? {
          at: value.at,
          session: value.session,
          pendingUntil: value.executeBefore,
          ...(value.handedBack ? { handedBack: true } : {}),
        }
      : null;
  const { liveUntil, next } = await liveSession(value, outcome, context.reader);
  if (value.session && liveUntil === undefined && Math.floor(Date.now() / 1000) - value.at > KEEP_UNANNOUNCED_SECONDS) {
    await writeSubmission(key, current.revision, null);
    return null;
  }
  // Another site's record, or a landing the site was already answered for (a handed-back call).
  if (value.origin !== context.origin || next.settlement?.reported) {
    if (next !== value) await writeSubmission(key, current.revision, next);
    return null;
  }
  const reported = { ...next, settlement: { ...next.settlement!, reported: true } };
  if (!(await writeSubmission(key, current.revision, reported))) return null;
  return { at: value.at, session: value.session, liveUntil };
}

export async function reconcileSubmissions(
  record: AccountRecord,
  reader: KamuiReader,
  request?: RequestIdentity,
): Promise<Notice[]> {
  const activeKey = request && submissionKey(record, request);
  let block: ReturnType<typeof acceptedBlock> | undefined;
  const context: Reconciling = {
    reader,
    origin: request && new URL(request.redirectUri).origin,
    block: () => (block ??= acceptedBlock()),
  };
  try {
    const keys = await submissionKeys(prefix(record));
    const notices = await Promise.all(
      keys.filter((key) => key !== activeKey).map((key) => reconcileOne(key, context).catch(() => null)),
    );
    return notices.filter((notice) => notice !== null);
  } catch {
    return [];
  }
}
