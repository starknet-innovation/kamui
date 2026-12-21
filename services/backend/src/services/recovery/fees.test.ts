import { expect, test } from 'bun:test';
import { config } from 'starknet';
import {
  applyMargins,
  DEFAULT_WALLET_FEE_MARGINS,
  maxFee,
  requireSignedFeeBounds,
  starknetEstimateOverhead,
  walletFeeMargins,
  withFeeMargins,
} from './fees';

// What starknet.js hands back for 100 l1 gas at 200, 1,000,000 l2 gas at 200 and no data gas.
const node = {
  l1_gas: { max_amount: 150n, max_price_per_unit: 300n },
  l2_gas: { max_amount: 1_500_000n, max_price_per_unit: 300n },
  l1_data_gas: { max_amount: 0n, max_price_per_unit: 300n },
};
const consumed = 100n * 200n + 1_000_000n * 200n;

test('starknet.js adds 50 percent to every amount and price of a parsed estimate, which is what applyMargins removes', () => {
  const half = { max_amount: 50, max_price_per_unit: 50 };
  expect(starknetEstimateOverhead()).toEqual({ l1_gas: half, l2_gas: half, l1_data_gas: half });
  expect(starknetEstimateOverhead()).toEqual(config.get('resourceBoundsOverhead'));
});

test('applyMargins rescales each bound from the applied margin to the target one, rounding up', () => {
  const wallet = applyMargins(node, DEFAULT_WALLET_FEE_MARGINS);
  expect(wallet).toEqual({
    l1_gas: { max_amount: 115n, max_price_per_unit: 250n },
    l2_gas: { max_amount: 1_150_000n, max_price_per_unit: 250n },
    l1_data_gas: { max_amount: 0n, max_price_per_unit: 250n },
  });
  // 3 is 2 consumed plus 50 percent; 2 plus 15 or 25 percent rounds up to 3, never down to 2.
  expect(applyMargins({ l2_gas: { max_amount: 3n, max_price_per_unit: 3n } }, DEFAULT_WALLET_FEE_MARGINS)).toEqual({
    l2_gas: { max_amount: 3n, max_price_per_unit: 3n },
  });
  // Strings and numbers are read as the RPC gives them; the same margins give the same bounds back.
  expect(applyMargins({ l1_gas: { max_amount: '0x96', max_price_per_unit: 300 } }, DEFAULT_WALLET_FEE_MARGINS)).toEqual(
    {
      l1_gas: { max_amount: 115n, max_price_per_unit: 250n },
    },
  );
  expect(applyMargins(node, { amountPercent: 50, pricePercent: 50 })).toEqual(node);
  // An estimate without margins (a provider built with resourceBoundsOverhead: false) gets the whole target.
  const raw = { l1_gas: { max_amount: 100n, max_price_per_unit: 200n } };
  expect(applyMargins(raw, DEFAULT_WALLET_FEE_MARGINS, false)).toEqual({
    l1_gas: { max_amount: 115n, max_price_per_unit: 250n },
  });
  // Margins are per resource and per field; a resource the applied overhead does not name counts as unmargined.
  const even = { max_amount: 100n, max_price_per_unit: 100n };
  const applied = { l1_gas: { max_amount: 100, max_price_per_unit: 0 } };
  expect(applyMargins({ l1_gas: even, l2_gas: even }, { amountPercent: 10, pricePercent: 10 }, applied)).toEqual({
    l1_gas: { max_amount: 55n, max_price_per_unit: 110n },
    l2_gas: { max_amount: 110n, max_price_per_unit: 110n },
  });
  // A missing bound is dropped, never invented; requireSignedFeeBounds refuses the result.
  const partial: Record<string, { max_amount: bigint; max_price_per_unit: bigint } | undefined> = {
    l1_gas: node.l1_gas,
    l2_gas: undefined,
  };
  expect(applyMargins(partial, DEFAULT_WALLET_FEE_MARGINS)).toEqual({
    l1_gas: { max_amount: 115n, max_price_per_unit: 250n },
  });
});

test('withFeeMargins gives the route one estimate whose maxFee is the worst case of the signed bounds', () => {
  const estimate = withFeeMargins(
    { overall_fee: consumed, resourceBounds: node, unit: 'FRI' },
    DEFAULT_WALLET_FEE_MARGINS,
  );
  expect(estimate.resourceBounds).toEqual(applyMargins(node, DEFAULT_WALLET_FEE_MARGINS));
  expect(estimate.overall_fee).toBe(115n * 250n + 1_150_000n * 250n);
  expect(estimate.unit).toBe('FRI');
  expect(maxFee(estimate)).toBe(estimate.overall_fee);
  expect(() => requireSignedFeeBounds(estimate)).not.toThrow();
  // Against what was consumed: starknet.js signs 2.25 times, the wallet route 1.4375 times.
  expect((maxFee({ overall_fee: 0n, resourceBounds: node }) * 10_000n) / consumed).toBe(22_500n);
  expect((maxFee(estimate) * 10_000n) / consumed).toBe(14_375n);
});

test('wallet fee margins come from the environment, with defaults and startup refusals', () => {
  expect(DEFAULT_WALLET_FEE_MARGINS).toEqual({ amountPercent: 15, pricePercent: 25 });
  expect(walletFeeMargins({})).toEqual(DEFAULT_WALLET_FEE_MARGINS);
  expect(walletFeeMargins({ WALLET_FEE_MARGIN_AMOUNT_PERCENT: '', WALLET_FEE_MARGIN_PRICE_PERCENT: '' })).toEqual(
    DEFAULT_WALLET_FEE_MARGINS,
  );
  expect(walletFeeMargins({ WALLET_FEE_MARGIN_AMOUNT_PERCENT: '0', WALLET_FEE_MARGIN_PRICE_PERCENT: '1000' })).toEqual({
    amountPercent: 0,
    pricePercent: 1000,
  });
  for (const value of ['-1', '1001', '1.5', '15%', 'x']) {
    expect(() => walletFeeMargins({ WALLET_FEE_MARGIN_AMOUNT_PERCENT: value })).toThrow(
      'WALLET_FEE_MARGIN_AMOUNT_PERCENT',
    );
    expect(() => walletFeeMargins({ WALLET_FEE_MARGIN_PRICE_PERCENT: value })).toThrow(
      'WALLET_FEE_MARGIN_PRICE_PERCENT',
    );
  }
});
