import { expect, test } from 'bun:test';
import { KamuiServiceError, KamuiSponsorError } from '../sdk/src';
import { declined, explain } from './src/explain';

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
  expect(title('UPGRADES_DISABLED')).toStartWith('Kamui is not paying for account upgrades');
  expect(title('UPGRADE_NOT_READY')).toStartWith('The waiting period is not over');
  expect(title('REVERTED: Upgrade: list delay not met')).toStartWith('The waiting period is not over');
  expect(title('REVERTED: Upgrade: class not listed')).toBe(
    'Your account cannot be upgraded to this version. It stays on its current version.',
  );
});
