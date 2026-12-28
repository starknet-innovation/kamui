import { expect, test } from 'bun:test';
import { feeCeiling, likelyFee, roundedUp, windowOpen } from './src/fees';

test('the ceiling adds up every kind of gas at its highest price', () => {
  const bound = (max_amount: bigint, max_price_per_unit: bigint) => ({ max_amount, max_price_per_unit });
  expect(feeCeiling({ l1_gas: bound(2n, 3n), l2_gas: bound(5n, 7n), l1_data_gas: bound(11n, 13n) })).toBe(184n);
});

test('an amount is never shown below what is signed', () => {
  expect(roundedUp(0n)).toBe(0n);
  expect(roundedUp(1n)).toBe(10n ** 15n);
  expect(roundedUp(10n ** 15n)).toBe(10n ** 15n);
  expect(roundedUp(450_100_000_000_000_001n)).toBe(451_000_000_000_000_000n);
});

test('a signed call is not sent in its last minute, when it could run too late and still cost a fee', () => {
  const call = {
    contractAddress: '0x1',
    entrypoint: 'execute_from_outside_v2',
    calldata: ['0x1', '0x2', '0x0', '0x3e8'],
  };
  expect(windowOpen(call, 939)).toBe(true);
  expect(windowOpen(call, 940)).toBe(false);
  expect(windowOpen(call, 2000)).toBe(false);
});

test('the likely fee takes the margins off, and keeps the gas added for the signature as it is', () => {
  const none = { max_amount: 0n, max_price_per_unit: 0n };
  // 40 units at a price of 10, each raised by half: 60 at 15.
  const bounds = (added: bigint) => ({
    l1_gas: none,
    l2_gas: { max_amount: 60n + added, max_price_per_unit: 15n },
    l1_data_gas: none,
  });
  expect(likelyFee(bounds(0n))).toBe(400n);
  expect(likelyFee(bounds(7n), 7n)).toBe(470n);
});
