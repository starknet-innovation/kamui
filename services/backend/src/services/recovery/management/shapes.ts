import { HttpError } from '../../../http';

export const CONTRACT_BOUND = 1n << 251n;
const MAX_PUBKEY_FELTS = 8n;

export function bad(): never {
  throw new HttpError(400, 'WALLET_CALL_NOT_ALLOWED');
}

export function uint(value: bigint, bits: number, positive = false): boolean {
  return value >= (positive ? 1n : 0n) && value < (1n << BigInt(bits));
}

export function empty(data: bigint[]): void {
  if (data.length) bad();
}

export function singleId(data: bigint[]): void {
  if (data.length !== 1 || !data[0]) bad();
}

// A timelocked execution prepends the operation ID to the original proposal.
export function executionOf(proposal: (data: bigint[]) => void) {
  return (data: bigint[]): void => {
    if (!data[0]) bad();
    proposal(data.slice(1));
  };
}

// Owners and guardians share a kind and a length-prefixed key, followed by domain-specific data.
export function afterPublicKey(data: bigint[]): number {
  if (data.length < 3 || !data[0] || !uint(data[1]!, 8, true) || data[1]! > MAX_PUBKEY_FELTS) bad();
  const end = 2 + Number(data[1]);
  if (data.length <= end || data.slice(2, end).every(v => !v)) bad();
  return end;
}
