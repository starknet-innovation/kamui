import { afterPublicKey, bad, uint } from './shapes';

export function addGuardian(data: bigint[]): void {
  const weightIndex = afterPublicKey(data);
  if (data.length !== weightIndex + 1 || !uint(data[weightIndex]!, 8, true)) bad();
}

export function removeGuardian(data: bigint[]): void {
  if (data.length !== 1 || !uint(data[0]!, 32)) bad();
}

export function guardianThreshold(data: bigint[]): void {
  if (data.length !== 1 || !uint(data[0]!, 8, true)) bad();
}
