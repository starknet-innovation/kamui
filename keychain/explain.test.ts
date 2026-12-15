import { expect, test } from 'bun:test';
import { KamuiServiceError, KamuiSponsorError } from '../sdk/src';
import { explain } from './src/explain';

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
