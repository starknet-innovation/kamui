// An owner's signature as the account accepts it: `[r, s]` from a device key, or the envelope
// `['KAMUI_SIGNER_V1', slot, kind, payload...]` of an owner of any kind, 5 to 128 felts. A
// session signature has four elements and is never an owner's; the account would accept it in
// `is_valid_signature`, so the server refuses it before asking. See contracts/src/owners.cairo.
import { shortStringFelt } from '../short-string';

export const OWNER_ENVELOPE_TAG = BigInt(shortStringFelt('KAMUI_SIGNER_V1'));
export const OWNER_ENVELOPE_MIN_LEN = 5;
export const OWNER_ENVELOPE_MAX_LEN = 128;

const isHex = (value: unknown): value is string => typeof value === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(value);

/** Whether `signature` has one of the two shapes an owner signs with. Pure; no RPC. */
export function isOwnerSignature(signature: unknown): signature is string[] {
  if (!Array.isArray(signature) || !signature.every(isHex)) return false;
  if (signature.length === 2) return true;
  if (signature.length < OWNER_ENVELOPE_MIN_LEN || signature.length > OWNER_ENVELOPE_MAX_LEN) return false;
  return BigInt(signature[0]!) === OWNER_ENVELOPE_TAG;
}

/** The `is_valid_signature` calldata for a signature `isOwnerSignature` accepted: hash, length, felts. */
export function ownerSignatureCalldata(messageHash: string, signature: readonly string[]): string[] {
  return [messageHash, '0x' + signature.length.toString(16), ...signature];
}
