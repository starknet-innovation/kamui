import { expect, test } from 'bun:test';
import { OWNER_KINDS } from '../sdk/src';
import { acceptanceCode, checkCode, guardianLink, readGuardianLinks, type GuardianLink } from './src/guardian-links';

const ORIGIN = 'https://kamui.example';
const felt = (seed: string) => `0x${(BigInt(`0x${seed.repeat(62).slice(0, 62)}`) | 1n).toString(16)}`;
const who = { chainId: '0x534e5f5345504f4c4941', account: felt('6d') };
const request: GuardianLink = {
  kind: 'request',
  ...who,
  newKey: felt('3a'),
  expiresAt: 1_800_000_000,
  code: '0058 5923 4040 8965',
};
const approval: GuardianLink = {
  kind: 'approval',
  ...who,
  code: '6458 5923 4040 8965',
  guardianId: 0,
  signature: ['0x0', felt('b'), felt('c'), felt('d'), '0x1'],
};
const invitation: GuardianLink = { kind: 'invitation', ...who };
const acceptance: GuardianLink = {
  kind: 'acceptance',
  ...who,
  guardianKind: `0x${BigInt(OWNER_KINDS.STARK_SNIP12).toString(16)}`,
  pubkey: [felt('7'), felt('4')],
};
const ALL = [request, approval, invitation, acceptance];

test('each kind of link is read back as it was made, with zeros in it too', () => {
  for (const link of ALL) expect(readGuardianLinks(guardianLink(ORIGIN, link))).toEqual([link]);
});

test('a link fits in a chat message', () => {
  expect(guardianLink('', request).length).toBeLessThan(160);
  expect(guardianLink('', approval).length).toBeLessThan(260);
});

test('links are found inside whole messages, several at once, and next to punctuation', () => {
  const [a, b] = [guardianLink(ORIGIN, approval), guardianLink(ORIGIN, invitation)];
  expect(readGuardianLinks(`I approved. Open this:\n${a}.\n\n[10:22] Ana: (${b})`)).toEqual([approval, invitation]);
  // A fragment alone, as the page reads its own address.
  expect(readGuardianLinks(new URL(a).hash)).toEqual([approval]);
});

test('a cut or changed link is unreadable, wherever it was cut or changed', () => {
  const link = guardianLink(ORIGIN, approval);
  const start = link.indexOf('.', link.indexOf('#')) + 1;
  for (let end = start + 1; end < link.length; end++)
    expect(readGuardianLinks(link.slice(0, end)), String(end)).toEqual([{ kind: 'unreadable' }]);
  for (let at = start; at < link.length - 1; at++) {
    const changed = link.slice(0, at) + (link[at] === 'A' ? 'B' : 'A') + link.slice(at + 1);
    expect(readGuardianLinks(changed), String(at)).toEqual([{ kind: 'unreadable' }]);
  }
  for (const text of ['', 'hello', 'https://kamui.example/guardian', '#request.', 'x'.repeat(20_001)])
    expect(readGuardianLinks(text)).toEqual([{ kind: 'unreadable' }]);
});

test('the data of one kind is not read as another, and an unknown kind is a newer link', () => {
  const link = guardianLink(ORIGIN, request);
  expect(readGuardianLinks(link.replace('#request.', '#approval.'))).toEqual([{ kind: 'unreadable' }]);
  expect(readGuardianLinks(link.replace('#request.', '#session.'))).toEqual([{ kind: 'newer' }]);
});

test('the code is sixteen digits in groups of four, zeros kept', () => {
  expect(checkCode('0x1')).toBe('0000 0000 0000 0001');
  expect(checkCode(`0x${(123_456_789_012_345_678_901n).toString(16)}`)).toBe('6789 0123 4567 8901');
});

test('the code of an acceptance changes with the account, the kind and the key', () => {
  const codes = [
    acceptance,
    { ...acceptance, account: '0x1' },
    { ...acceptance, chainId: '0x1' },
    { ...acceptance, guardianKind: '0x1' },
    { ...acceptance, pubkey: [felt('7'), felt('5')] },
  ].map((link) => acceptanceCode(link));
  expect(new Set(codes).size).toBe(codes.length);
});
