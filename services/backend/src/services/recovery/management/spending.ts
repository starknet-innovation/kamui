import { CONTRACT_BOUND, bad, uint } from './shapes';

export function removeSpendingPolicy(data: bigint[]): void {
  if (data.length !== 2 || !data[0] || !data[1] || data[1]! >= CONTRACT_BOUND) bad();
}

export function setSpendingPolicy(data: bigint[]): void {
  if (data.length !== 7 || !data[0] || !data[1] || data[1]! >= CONTRACT_BOUND
    || !data.slice(2, 6).every(v => uint(v, 128)) || !(data[4]! || data[5]!) || !uint(data[6]!, 64)) bad();
}
