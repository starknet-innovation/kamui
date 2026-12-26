// The execution Worker's transport while a node does not have the newest block yet.
import { describe, expect, test } from 'bun:test';
import { patientTransport } from './src/new-block';

const missing = { error: { code: 24, message: 'Block not found' } };

function node(answers: object[]) {
  const asked: unknown[] = [];
  const waits: number[] = [];
  const read = patientTransport(
    async (method, params) => {
      asked.push([method, params]);
      return answers[Math.min(asked.length, answers.length) - 1]!;
    },
    async (ms) => {
      waits.push(ms);
    },
  );
  return { read, asked, waits };
}

describe('a transport that waits for a new block', () => {
  test('repeats the same request until the node has the block', async () => {
    const { read, asked } = node([missing, missing, { result: '0x5' }]);
    expect(await read('starknet_getNonce', ['b', 'a'])).toEqual({ result: '0x5' });
    expect(asked).toEqual(Array(3).fill(['starknet_getNonce', ['b', 'a']]));
  });
  test('gives the answer back after about 8 seconds', async () => {
    const { read, asked, waits } = node([missing]);
    expect(await read('starknet_getNonce', [])).toEqual(missing);
    expect(asked).toHaveLength(7);
    expect(waits.reduce((a, b) => a + b, 0)).toBe(8000);
  });
  test('gives any other error back at once', async () => {
    const other = { error: { code: 20, message: 'Contract not found' } };
    const { read, asked, waits } = node([other]);
    expect(await read('starknet_getNonce', [])).toEqual(other);
    expect([asked.length, waits.length]).toEqual([1, 0]);
  });
});
