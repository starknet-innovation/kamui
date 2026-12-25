import { afterPublicKey, bad, uint } from './shapes';

export function addOwner(data: bigint[]): void {
  if (data.length !== 4 || !data[0] || data[1] !== 2n || !data[2] || !data[3]) bad();
}

export function addOwnerOfKind(data: bigint[]): void {
  const offset = afterPublicKey(data);
  const acceptanceLength = data[offset]!;
  if (!uint(acceptanceLength, 8, true) || acceptanceLength < 2n || data.length !== offset + 1 + Number(acceptanceLength)) bad();
}

/** `set_login_delay(delay)`: 0, or MIN_LOGIN_DELAY to MAX_LOGIN_DELAY of contracts/src/social/component.cairo. */
export function loginDelay(data: bigint[]): void {
  if (data.length !== 1 || (data[0] !== 0n && (data[0]! < 86_400n || data[0]! > 604_800n))) bad();
}
