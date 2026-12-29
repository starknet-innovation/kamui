import { expect, test } from 'bun:test';
import { KamuiServiceError, KamuiSponsorError } from '../sdk/src';
import { declined, explain, mayHaveBeenSent, neverSent } from './src/explain';

test('service fields take priority over message text, and raw details survive', () => {
  const message = 'user rejected request';
  const errors = [
    [
      new KamuiSponsorError('REVERTED', 400, { detail: 'Kamui: invalid session', message }),
      'sponsor: REVERTED: Kamui: invalid session',
    ],
    [new KamuiSponsorError('HTTP_ERROR', 503, { message }), 'sponsor: 503'],
    [new KamuiSponsorError('NO_TRANSACTION_HASH', 200, { message }), 'sponsor: no transaction hash in the answer'],
    [
      new KamuiServiceError('recovery', 'RECOVERY_INTERRUPTED', 409, { message }),
      'recover API: RECOVERY_INTERRUPTED; more advice',
    ],
    [
      new KamuiServiceError('recovery', 'POLL_TIMEOUT', 0, { message }),
      'recover API: polling timed out; recovery may still complete',
    ],
    [
      new KamuiServiceError('recovery', 'SUBMISSION_UNAVAILABLE', 0, { message }),
      'recover API: submission unavailable; recovery may still complete',
    ],
    [new KamuiServiceError('pepper', 'RATE_LIMITED', 429, { message }), 'pepper service: RATE_LIMITED'],
    [
      new KamuiServiceError('pepper', 'INVALID_PEPPER', 200, { message }),
      'pepper service: no usable pepper in the answer',
    ],
    [new KamuiServiceError('registry', 'REGISTRY_FULL', 409, { message }), 'registry: REGISTRY_FULL'],
  ] as const;
  for (const [error, legacy] of errors) {
    expect(explain(error)).toEqual({ title: explain(new Error(legacy)).title, raw: message });
  }
});

test('a sign-in key the registry does not hold yet stops account creation, and says nothing was created', () => {
  const expected =
    'Kamui cannot create your account yet: your sign-in service is using a new key that Kamui has not registered. Nothing was created. Try again later.';
  expect(
    explain(
      new KamuiServiceError('recovery', 'KEY_NOT_IN_REGISTRY', 409, { message: 'recover API: KEY_NOT_IN_REGISTRY' }),
    ).title,
  ).toBe(expected);
  expect(explain(new Error('recover API: KEY_NOT_IN_REGISTRY')).title).toBe(expected);
});

test('a confirmation the user declined is shown as their choice, with the sentence as it was written', () => {
  const sentence = 'Nothing was changed: this device was not added and no owner was removed.';
  expect(explain(declined(sentence))).toEqual({ title: sentence, raw: sentence, cancelled: true });
  // The same sentence as a plain error is a failure, not a cancellation.
  expect(explain(new Error(sentence)).cancelled).toBeUndefined();
});

test('a sign-in that timed out says whether to wait or to sign in again', () => {
  const sent = new Error(
    'login: the recovery transaction 0x1234 was sent but not confirmed within 300 s; it may still land, sign in again later',
  );
  expect(explain(sent).title).toBe(
    "Kamui's service is taking too long to add this device. It may still complete: wait a few minutes, then reload the page before signing in again.",
  );
  const lookup = new KamuiServiceError('pepper', 'TIMEOUT', 0, {
    message: 'pepper service: no answer within 15000 ms',
  });
  expect(explain(lookup).title).toBe(
    "Kamui's account lookup did not answer in time. Nothing was changed. Sign in again. If you have a recovery file, choose it on the sign-in page and sign in again.",
  );
});

test('a sentence in a script without capitals is shown as is, not hidden under a generic message', () => {
  // The keychain throws its own sentences (`throw new Error(t.notAnAddress)`); in Arabic they start
  // with a letter that has no case, which must still count as a sentence.
  const arabic = 'هذا ليس عنوان Starknet.';
  expect(explain(new Error(arabic)).title).toBe(arabic);
  expect(explain(new Error('Esa no es una dirección de Starknet.')).title).toBe('Esa no es una dirección de Starknet.');
  // A technical message in lowercase still gets the generic sentence with the raw text kept.
  expect(explain(new Error('fetch failed')).title).not.toBe('fetch failed');
  expect(explain(new Error('fetch failed')).raw).toBe('fetch failed');
});

test('a sign-in proof that Starknet refused says the problem may be on our side', () => {
  const { title } = explain(new KamuiServiceError('recovery', 'RECOVERY_INVALID_PROOF', 400, {}));
  expect(title).toBe(
    "Starknet did not accept Kamui's check of your sign-in, so this device was not added. The problem may be on Kamui's side: if signing in again fails too, try later.",
  );
});

test('an earlier sign-in still being processed does not promise a minute, and a reused job id only asks to sign in again', () => {
  const title = (code: string) => explain(new KamuiServiceError('recovery', code, 409, {})).title;
  expect(title('IN_PROGRESS')).toBe(
    'Kamui is still processing an earlier sign-in to your account. This can take 10 minutes or more. Try signing in again later.',
  );
  expect(title('JOB_CONFLICT')).toBe('Kamui could not match this request to your sign-in. Sign in again.');
});

test('a refused account upgrade says why, from the service or from the account', () => {
  const title = (code: string) => explain(new KamuiServiceError('sponsor', code, 400)).title;
  expect(title('UPGRADES_DISABLED')).toBe(
    'Kamui is not paying for account upgrades on this network right now. Nothing was sent.',
  );
  expect(title('UPGRADE_NOT_PENDING')).toBe('This upgrade is no longer open. Reload the page.');
  expect(title('UPGRADE_STATE_UNREADABLE')).toBe(
    'Kamui could not read your account on Starknet. Nothing was sent. Try again in a few minutes.',
  );
  const notOver = 'The waiting period is not over on Starknet yet. Try again in a few minutes.';
  expect(title('UPGRADE_NOT_READY')).toBe(notOver);
  expect(title('REVERTED: Upgrade: list delay not met')).toBe(notOver);
  expect(title('REVERTED: Upgrade: class not listed')).toBe(
    'Your account cannot be upgraded to this version. It stays on its current version.',
  );
});

test('a refused guardian change says whether to wait or to propose it again', () => {
  const title = (code: string) => explain(new KamuiServiceError('sponsor', code, 400)).title;
  expect(title('REVERTED: Guardians: last one waits 48h')).toBe(
    'This is your last guardian, so removing it takes 48 hours from when you proposed it. Try again then.',
  );
  expect(title('REVERTED: Guardians: older than a change')).toBe(
    'Your guardians changed since this was proposed, so it can no longer be completed. Propose it again.',
  );
});

test('a spent budget says when to try again: the wait the service named, or later when it named none', () => {
  const spent = 'Kamui has paid for as many transactions from your account as it allows for now.';
  const refusal = (retryAfterMs?: number) =>
    explain(new KamuiSponsorError('ACCOUNT_FUNDING_CAP', 429, { retryAfterMs })).title;
  // Half a minute short of the boundary, so a second that passes during the test changes nothing.
  expect(refusal((19 * 3600 - 30) * 1000)).toBe(`${spent} Try again in 19 hours.`);
  expect(refusal((12 * 60 - 30) * 1000)).toBe(`${spent} Try again in 12 minutes.`);
  expect(refusal()).toBe(`${spent} Try again later.`);
  expect(explain(new Error('sponsor: ACCOUNT_FUNDING_CAP')).title).toBe(`${spent} Try again later.`);
  expect(explain(new KamuiSponsorError('FUNDING_CAP', 429, { retryAfterMs: 3_570_000 })).title).toBe(
    'Kamui has paid for as many transactions as it can for now. Try again in 60 minutes.',
  );
});

test('an error from before anything went out is certain, whatever it says', () => {
  const cancelled = new Error('The operation either timed out or was not allowed.');
  expect(mayHaveBeenSent(cancelled)).toBe(true);
  expect(mayHaveBeenSent(neverSent(cancelled))).toBe(false);
});
