import { afterPublicKey, bad, uint } from './shapes';

export function addOwner(data: bigint[]): void {
  if (data.length !== 4 || !data[0] || data[1] !== 2n || !data[2] || !data[3]) bad();
}

export function addOwnerOfKind(data: bigint[]): void {
  const offset = afterPublicKey(data);
  const acceptanceLength = data[offset]!;
  if (!uint(acceptanceLength, 8, true) || acceptanceLength < 2n || data.length !== offset + 1 + Number(acceptanceLength)) bad();
}
