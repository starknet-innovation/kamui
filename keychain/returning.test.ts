import { expect, test } from 'bun:test';
import { KNOWN_SIGN_INS_MAX, accountLeftBehind, signInSubject, withSignIn, type KnownSignIn } from './src/returning';

const GOOGLE = 'https://accounts.google.com';
const deployedOnly =
  (...accounts: string[]) =>
  async (account: string) =>
    accounts.some((a) => BigInt(a) === BigInt(account));

test('the subject is a hash: stable, different per issuer and subject, and never the subject itself', async () => {
  const one = await signInSubject(GOOGLE, '1234');
  expect(one).toMatch(/^[0-9a-f]{64}$/);
  expect(await signInSubject(GOOGLE, '1234')).toBe(one);
  expect(await signInSubject(GOOGLE, '12345')).not.toBe(one);
  expect(await signInSubject('https://appleid.apple.com', '1234')).not.toBe(one);
  expect(one).not.toContain('1234');
});

test('a sign-in replaces its own entry on the same network, keeps the others, and the list is capped', () => {
  const a: KnownSignIn = { subject: 's1', chainId: '0x1', account: '0xa' };
  let known = withSignIn([], a);
  known = withSignIn(known, { ...a, chainId: '0x2', account: '0xb' });
  known = withSignIn(known, { ...a, account: '0xc' });
  expect(known).toEqual([
    { ...a, chainId: '0x2', account: '0xb' },
    { ...a, account: '0xc' },
  ]);
  for (let i = 0; i < KNOWN_SIGN_INS_MAX + 5; i++)
    known = withSignIn(known, { subject: `x${i}`, chainId: '0x1', account: '0x1' });
  expect(known).toHaveLength(KNOWN_SIGN_INS_MAX);
  expect(known.at(-1)!.subject).toBe(`x${KNOWN_SIGN_INS_MAX + 4}`);
});

test('the account left behind is named only when this sign-in opened another, existing account, and the new one does not exist', async () => {
  const known: KnownSignIn[] = [{ subject: 's1', chainId: '0x534e', account: '0xa' }];
  const entry: KnownSignIn = { subject: 's1', chainId: '0x534e', account: '0xb' };
  expect(await accountLeftBehind(known, entry, deployedOnly('0xa'))).toBe('0xa');
  // The same account, written another way, is not another account.
  expect(
    await accountLeftBehind([{ ...known[0]!, account: '0x00a' }], { ...entry, account: '0xa' }, deployedOnly('0xa')),
  ).toBeNull();
  // Never seen here, another subject or another network: nothing to say.
  expect(await accountLeftBehind([], entry, deployedOnly('0xa'))).toBeNull();
  expect(await accountLeftBehind(known, { ...entry, subject: 's2' }, deployedOnly('0xa'))).toBeNull();
  expect(await accountLeftBehind(known, { ...entry, chainId: '0x1' }, deployedOnly('0xa'))).toBeNull();
  // The new address already has an account (it signs in there), or the old one is gone.
  expect(await accountLeftBehind(known, entry, deployedOnly('0xa', '0xb'))).toBeNull();
  expect(await accountLeftBehind(known, entry, deployedOnly())).toBeNull();
  // A read that fails is not "no account there": the error reaches the caller, which asks to retry.
  await expect(
    accountLeftBehind(known, entry, async () => {
      throw new Error('rpc');
    }),
  ).rejects.toThrow('rpc');
  // Only the old account's read failing is the same: the caller must not guess either way.
  await expect(
    accountLeftBehind(known, entry, async (account) => {
      if (BigInt(account) === BigInt('0xa')) throw new Error('rpc');
      return false;
    }),
  ).rejects.toThrow('rpc');
  // Without a remembered sign-in for this subject nothing is read, so a dead node changes nothing.
  expect(
    await accountLeftBehind([], entry, async () => {
      throw new Error('rpc');
    }),
  ).toBeNull();
});
