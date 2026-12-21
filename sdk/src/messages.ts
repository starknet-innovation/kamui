// SNIP-12 owner signatures use SRC-6. Session messages use a separate account entry point and digest.
import { hash, typedData as snip12, type ProviderInterface, type TypedData } from 'starknet';
import { sessionSignature } from './sessions.js';
import { ownerEnvelope, type OwnerSigner } from './signers.js';
import { sameFelt, shortStringFelt, signHash, toHex } from './utils.js';

/** The hash `account` signs for `data`. It commits to the account, so a signature is not valid for another one. */
export function typedDataHash(data: TypedData, account: string): string {
  return snip12.getMessageHash(data, account);
}

function sessionMessageHash(data: TypedData, account: string): string {
  return hash.computePoseidonHashOnElements([shortStringFelt('KAMUI_SESSION_MESSAGE_V1'), account, typedDataHash(data, account)]);
}

/**
 * Signs typed data with a session key in the app-authentication domain.
 * Returns `[session_pubkey, r, s, valid_until]`, without opening the keychain.
 */
export function sessionSignTypedData(
  connection: { account: string; session: { privateKey: string; publicKey: string; validUntil: number } },
  data: TypedData,
): string[] {
  return sessionSignature(sessionMessageHash(data, connection.account), connection.session);
}

/** Signs typed data with an owner key: `[r, s]`. The keychain does this for a sign-message request. */
export function ownerSignTypedData(data: TypedData, account: string, ownerPrivateKey: string): [string, string] {
  return signHash(typedDataHash(data, account), ownerPrivateKey);
}

/**
 * Signs typed data with an owner of any kind, as the envelope `[tag, slot, kind, payload...]`,
 * which `is_valid_signature` accepts like an owner's `[r, s]`.
 */
export async function ownerSignTypedDataWith(data: TypedData, account: string, signer: OwnerSigner, slot: number): Promise<string[]> {
  return ownerEnvelope(slot, signer.kind, await signer.sign(typedDataHash(data, account)));
}

/** `starknet::VALIDATED`, what `is_valid_signature` returns for a signature it accepts. */
const VALIDATED = shortStringFelt('VALID');

/** Verifies owner authorization through SRC-6. */
export async function verifyMessageSignature(
  provider: ProviderInterface, account: string, data: TypedData, signature: string[],
): Promise<boolean> {
  if (signature.length === 4) return false;
  return verifyTypedDataSignature(provider, account, data, signature, 'is_valid_signature');
}

/** Verifies app authentication through the account's dedicated session-message entry point. */
export async function verifySessionMessageSignature(
  provider: ProviderInterface, account: string, data: TypedData, signature: string[],
): Promise<boolean> {
  if (signature.length !== 4) return false;
  return verifyTypedDataSignature(provider, account, data, signature, 'is_valid_session_message');
}

async function verifyTypedDataSignature(
  provider: ProviderInterface, account: string, data: TypedData, signature: string[], entrypoint: string,
): Promise<boolean> {
  const answer = await provider.callContract({
    contractAddress: account,
    entrypoint,
    calldata: [typedDataHash(data, account), toHex(signature.length), ...signature],
  });
  return answer.length === 1 && sameFelt(answer[0]!, VALIDATED);
}

/** A felt as SNIP-12 reads it: a number, a numeric string, or else a short string. */
export function typedDataFelt(value: unknown): bigint | null {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') return null;
  try {
    return BigInt(value);
  } catch {
    try {
      return BigInt(shortStringFelt(String(value)));
    } catch {
      return null;
    }
  }
}

/** One value of a message, with where it sits and the type it is hashed as. */
export type TypedDataField = { path: string; type: string; value: string };

const own = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);
const leaf = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value) ?? String(value));

/** Throws if `value` has a key its type `type` does not declare: it would be shown but not signed. */
function checkDeclaredKeys(type: string, declared: { name: string }[], value: object, path: string): void {
  for (const key of Object.keys(value)) {
    if (!declared.some((field) => field.name === key)) throw new Error(`typed data: '${path ? `${path}.` : ''}${key}' is not declared in ${type}`);
  }
}

/**
 * The message of `data` as a flat list, following its types: exactly the values that are hashed,
 * each with its declared type. Throws if the message has a field its type does not declare (it
 * would be shown but not signed) or lacks one it does.
 */
export function typedDataFields(data: TypedData, maxFields = Infinity): TypedDataField[] {
  const types = data.types as Record<string, { name: string; type: string }[]>;
  const fields: TypedDataField[] = [];
  const push = (field: TypedDataField) => {
    if (fields.length >= maxFields) throw new Error(`typed data: more than ${maxFields} values`);
    fields.push(field);
  };

  const walkList = (type: string, value: unknown, path: string) => {
    if (!Array.isArray(value)) throw new Error(`typed data: '${path}' is not a list`);
    if (value.length === 0) push({ path, type, value: '(empty list)' });
    value.forEach((item, index) => walk(type.slice(0, -1), item, `${path}[${index}]`));
  };

  const walkStruct = (type: string, value: unknown, path: string) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`typed data: '${path}' is not a ${type}`);
    const declared = types[type]!;
    checkDeclaredKeys(type, declared, value, path);
    for (const field of declared) {
      const inner = path ? `${path}.${field.name}` : field.name;
      if (!own(value, field.name)) throw new Error(`typed data: '${inner}' is missing`);
      const item = (value as Record<string, unknown>)[field.name];
      // Enums and Merkle trees have their own encodings: shown whole, as written.
      if (field.type === 'enum' || field.type === 'merkletree') push({ path: inner, type: field.type, value: leaf(item) });
      else walk(field.type, item, inner);
    }
  };

  const walk = (type: string, value: unknown, path: string) => {
    if (type.endsWith('*')) {
      walkList(type, value, path);
      return;
    }
    if (!own(types, type)) {
      // A basic or preset type (felt, shortstring, u128, TokenAmount, …): one value.
      push({ path, type, value: leaf(value) });
      return;
    }
    walkStruct(type, value, path);
  };

  walk(data.primaryType, data.message, '');
  return fields;
}
