import { expect, test } from 'bun:test';
import { guardianReason } from './src/guardian-reason';

const hex = (text: string) => `0x${Buffer.from(text).toString('hex')}`;
const failed = (data: unknown, message = '') => Object.assign(new Error(message), { baseError: { code: 40, data } });

test('the rule a call was refused by is read as text or as a felt, as nodes give it', () => {
  // Both shapes were answered by Sepolia nodes for the same call.
  const felt = hex('Guardians: no guardians');
  expect(guardianReason(failed({ revert_error: { error: `${felt} ('Guardians: no guardians')` } }))).toBe(
    'no guardians',
  );
  expect(guardianReason(failed({ revert_error: { contract_address: '0x1', error: { error: felt } } }))).toBe(
    'no guardians',
  );
  expect(guardianReason(failed({ revert_error: hex('Guardians: below threshold') }))).toBe('below threshold');
});

test('a reason spelled by what was sent is not a reason', () => {
  expect(
    guardianReason(failed({ revert_error: 'out of gas' }, `calldata: ${hex('Guardians: below threshold')}`)),
  ).toBeNull();
  expect(guardianReason(new Error('Guardians: below threshold'))).toBeNull();
  for (const nothing of [null, undefined, {}, new TypeError('failed to fetch')])
    expect(guardianReason(nothing)).toBeNull();
});
