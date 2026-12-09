import { expect, test } from 'bun:test';
import { validatedRelayerDetails } from './transaction';

const bounds = { l1_gas: { max_amount: 1n, max_price_per_unit: 2n }, l2_gas: { max_amount: 36_801_931n, max_price_per_unit: 3n }, l1_data_gas: { max_amount: 4n, max_price_per_unit: 5n } };
const call = { contractAddress: '0x1', entrypoint: 'deploy' };

test('relayer bounds come from an estimate that runs __validate__ (skipValidate: false)', async () => {
  const seen: any[] = [];
  const relayer = { estimateInvokeFee: async (_call: unknown, details: any) => { seen.push(details); return { overall_fee: 10n, resourceBounds: bounds } as any; } };
  const details = await validatedRelayerDetails(relayer as any, call, { proof: 'p' } as any);
  expect(seen).toEqual([{ proof: 'p', skipValidate: false, tip: 0n }]);
  expect(details).toEqual({ proof: 'p', resourceBounds: bounds, tip: 0n } as any);
});

test('caller-supplied bounds are kept and nothing is estimated', async () => {
  let estimated = 0;
  const relayer = { estimateInvokeFee: async () => { estimated++; return { overall_fee: 1n, resourceBounds: bounds } as any; } };
  expect(await validatedRelayerDetails(relayer as any, call, { resourceBounds: bounds } as any)).toEqual({ resourceBounds: bounds, tip: 0n } as any);
  expect(estimated).toBe(0);
});

test('an estimate without every signed bound is refused before signing', async () => {
  const relayer = { estimateInvokeFee: async () => ({ overall_fee: 1n, resourceBounds: { l2_gas: bounds.l2_gas } }) as any };
  await expect(validatedRelayerDetails(relayer as any, call, {})).rejects.toThrow('SIGNED_FEE_BOUNDS_REQUIRED');
});
