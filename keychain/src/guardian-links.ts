// What a guardian and the person they help send each other: a link to this keychain's /guardian
// page, through whatever chat they use. The data is in the fragment, which a browser does not send
// to a server. Nothing in a link is secret and nothing in it is believed: the page that opens it
// reads the account itself, and the two people compare a code (`checkCode`).
//
//   request      a device that lost every owner asks for a guardian's approval
//   approval     a guardian's answer to it: their signature
//   invitation   an owner asks somebody to be a guardian
//   acceptance   that person's answer: their wallet's key
import { hash, num } from 'starknet';

export type GuardianRequest = {
  kind: 'request';
  chainId: string;
  account: string;
  /** The Stark key made on the device that asks. */
  newKey: string;
  /** Unix seconds: the approvals end then. */
  expiresAt: number;
  /** `checkCode` of the recovery hash when it was made, to tell a guardian that the account changed since. */
  code: string;
};
export type GuardianApprovalLink = {
  kind: 'approval';
  chainId: string;
  account: string;
  /** `checkCode` of the hash that was signed, to tell an answer to an earlier request. */
  code: string;
  guardianId: number;
  signature: string[];
};
export type GuardianInvitation = { kind: 'invitation'; chainId: string; account: string };
export type GuardianAcceptance = {
  kind: 'acceptance';
  chainId: string;
  account: string;
  guardianKind: string;
  pubkey: string[];
};
export type GuardianLink = GuardianRequest | GuardianApprovalLink | GuardianInvitation | GuardianAcceptance;
/** `newer`: a format this page does not know. `unreadable`: not a whole link. */
export type LinkProblem = { kind: 'newer' } | { kind: 'unreadable' };

const VERSION = 1;
const PATH = '/guardian';
/** More text than this is not a chat message with a link in it. */
const MAX_TEXT = 20_000;
/** A wallet's signature is 2 felts (Starknet) or 5 (Ethereum), a key 2 or 4. */
const MAX_LIST = 16;
const FIELD_PRIME = 2n ** 251n + 17n * 2n ** 192n + 1n;

const CODE_DIGITS = 16;
/**
 * Sixteen digits (53 bits) of a hash, in groups of four, for two people to compare on a call. Fewer
 * would let somebody search, within the day a request lives, for another key with the same code.
 */
export function checkCode(value: string): string {
  const digits = (BigInt(value) % 10n ** BigInt(CODE_DIGITS)).toString().padStart(CODE_DIGITS, '0');
  return digits.match(/\d{4}/g)!.join(' ');
}

/** The code of an acceptance: it names the account and the friend's key, so neither can be swapped. */
export function acceptanceCode({ chainId, account, guardianKind, pubkey }: Omit<GuardianAcceptance, 'kind'>): string {
  return checkCode(hash.computePoseidonHashOnElements([chainId, account, guardianKind, ...pubkey]));
}

//
// The data: a version byte, each value as its length in bytes and its bytes, and four bytes of
// Keccak over the kind and all of that, which tell a cut or mistyped link from a whole one.
//

const codeNumber = (code: string) => code.replaceAll(' ', '');

function values(link: GuardianLink): (string | number)[] {
  const who = [link.chainId, link.account];
  switch (link.kind) {
    case 'request':
      return [...who, link.newKey, link.expiresAt, codeNumber(link.code)];
    case 'approval':
      return [...who, codeNumber(link.code), link.guardianId, ...link.signature];
    case 'invitation':
      return who;
    case 'acceptance':
      return [...who, link.guardianKind, ...link.pubkey];
  }
}

function bytesOf(value: string | number): number[] {
  const hex = BigInt(value).toString(16);
  const even = hex.length % 2 ? `0${hex}` : hex;
  const bytes = BigInt(value) === 0n ? [] : even.match(/../g)!.map((byte) => parseInt(byte, 16));
  return [bytes.length, ...bytes];
}

function checksum(kind: string, bytes: readonly number[]): number[] {
  const text = `${kind}.${bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  const low = Number(hash.starknetKeccak(text) & 0xffffffffn);
  return [low >>> 24, (low >>> 16) & 255, (low >>> 8) & 255, low & 255];
}

/** The link, on the keychain at `origin`. */
export function guardianLink(origin: string, link: GuardianLink): string {
  const body = [VERSION, ...values(link).flatMap(bytesOf)];
  const data = btoa(String.fromCharCode(...body, ...checksum(link.kind, body)));
  return `${origin}${PATH}#${link.kind}.${data.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')}`;
}

function decode(kind: string, data: string): bigint[] | LinkProblem {
  let bytes: number[];
  try {
    bytes = [...atob(data.replaceAll('-', '+').replaceAll('_', '/'))].map((char) => char.charCodeAt(0));
  } catch {
    return { kind: 'unreadable' };
  }
  const body = bytes.slice(0, -4);
  if (body.length < 1 || checksum(kind, body).some((byte, index) => byte !== bytes[body.length + index]))
    return { kind: 'unreadable' };
  // Read after the checksum: a damaged link is not called a newer one.
  if (body[0] !== VERSION) return { kind: 'newer' };
  const felts: bigint[] = [];
  for (let at = 1; at < body.length; ) {
    const length = body[at]!;
    const field = body.slice(at + 1, at + 1 + length);
    if (field.length !== length) return { kind: 'unreadable' };
    const value = field.reduce((sum, byte) => sum * 256n + BigInt(byte), 0n);
    if (value >= FIELD_PRIME) return { kind: 'unreadable' };
    felts.push(value);
    at += 1 + length;
  }
  return felts;
}

function build(kind: string, [chain, address, ...rest]: bigint[]): GuardianLink | LinkProblem {
  if (!chain || !address) return { kind: 'unreadable' };
  const who = { chainId: num.toHex(chain), account: num.toHex(address) };
  const hex = (list: bigint[]) => list.map((value) => num.toHex(value));
  const code = (value: bigint) => checkCode(num.toHex(value));
  const tail = rest.length > 0 && rest.length <= MAX_LIST;
  if (kind === 'invitation' && rest.length === 0) return { kind, ...who };
  if (kind === 'request' && rest.length === 3 && rest[0]! > 0n && rest[1]! < 2n ** 40n)
    return { kind, ...who, newKey: num.toHex(rest[0]!), expiresAt: Number(rest[1]), code: code(rest[2]!) };
  if (kind === 'approval' && tail && rest.length >= 3 && rest[1]! < 256n)
    return { kind, ...who, code: code(rest[0]!), guardianId: Number(rest[1]), signature: hex(rest.slice(2)) };
  if (kind === 'acceptance' && tail && rest.length >= 2)
    return { kind, ...who, guardianKind: num.toHex(rest[0]!), pubkey: hex(rest.slice(1)) };
  return { kind: 'unreadable' };
}

const KINDS = ['request', 'approval', 'invitation', 'acceptance'];

/**
 * Every guardian link in `text`, in order: an address, a whole chat message or several of them.
 * One problem when there is none, or for each link that cannot be read.
 */
export function readGuardianLinks(text: string): (GuardianLink | LinkProblem)[] {
  if (text.length > MAX_TEXT) return [{ kind: 'unreadable' }];
  const found = [...text.matchAll(/#([a-z]+)\.([A-Za-z0-9_-]+)/g)].map(([, kind, data]) => {
    if (!KINDS.includes(kind!)) return { kind: 'newer' } as const;
    const felts = decode(kind!, data!);
    return Array.isArray(felts) ? build(kind!, felts) : felts;
  });
  return found.length ? found : [{ kind: 'unreadable' }];
}
