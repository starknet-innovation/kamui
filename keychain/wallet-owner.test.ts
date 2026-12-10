import { describe, expect, test } from 'bun:test';
import { MAX_OWNERS, OWNER_KINDS } from '../sdk/src';
import { checkWalletOwnership, parseAccountAddress, type OwnerCheckProvider } from './src/wallet-owner';

const CLASS = '0x10af11fa59a86e922eb295d89e70b49f98ef23a5afdab11ba0fa25b0e6152d0';
const ACCOUNT = '0x61bb2843377c6ad3c6f7810d1b87ac1dbd47b9eafc1c1c1f680ca481aaae377';
const WALLET = '0xee050f367057fc9dda2358dd3c06febe1ebbc0d170fc8b762f66c79cb46c';
const WALLET_KEY = '0x29be635b0fbd8af16dfc41fe2dca3ebcce02e38b60a413bf94870ca4b9a090';

type Owner = { kind: string; pubkey: string[] };
const stark: Owner = { kind: OWNER_KINDS.STARK, pubkey: ['0x79fd347cb12254c463071f2b5c59ad80f88f577e330f8a06e8c7f2be2643083'] };
const wallet: Owner = { kind: OWNER_KINDS.STARK_SNIP12, pubkey: [WALLET_KEY, WALLET] };

function node(options: { owners?: Owner[]; classHash?: string | null; walletKey?: string | null } = {}) {
  const owners = options.owners ?? [stark, wallet];
  const calls: string[] = [];
  const provider: OwnerCheckProvider = {
    async getClassHashAt(address) {
      calls.push(`class:${address}`);
      if (options.classHash === null) throw new Error('Contract not found');
      return options.classHash ?? CLASS;
    },
    async callContract({ contractAddress, entrypoint, calldata = [] }) {
      calls.push(`${entrypoint}:${contractAddress}`);
      if (BigInt(contractAddress) === BigInt(WALLET)) {
        if (entrypoint === 'get_owner' && options.walletKey !== null) return [options.walletKey ?? WALLET_KEY];
        throw new Error('not this interface');
      }
      if (entrypoint === 'get_owner_at') {
        const owner = owners[Number(BigInt(calldata[0]!))];
        return owner ? [owner.kind, '0x' + owner.pubkey.length.toString(16), ...owner.pubkey] : ['0x0', '0x0'];
      }
      throw new Error(`unexpected ${entrypoint}`);
    },
  };
  return { provider, calls };
}

const check = (provider: OwnerCheckProvider, over: Partial<{ account: string; walletAddress: string }> = {}) =>
  checkWalletOwnership({ provider, account: ACCOUNT, walletAddress: WALLET, walletName: 'Fake Wallet', classHash: CLASS, ...over });

describe('account address', () => {
  test('a contract address is normalised', () => {
    expect(parseAccountAddress(`  ${ACCOUNT}\n`)).toBe(ACCOUNT);
    expect(parseAccountAddress('0x00ABC')).toBe('0xabc');
  });
  test('anything else is refused before any read', () => {
    for (const text of ['', 'abc', '0x', '0x0', '0xg1', '0x' + (1n << 251n).toString(16), '0x' + '1'.repeat(65)]) expect(() => parseAccountAddress(text)).toThrow('Enter your Kamui account address');
  });
});

describe('wallet ownership', () => {
  test('a STARK_SNIP12 owner of the account passes, with its slot and key', async () => {
    const { provider, calls } = node();
    const found = await check(provider);
    expect(found).toMatchObject({ account: ACCOUNT, starkPublicKey: WALLET_KEY, slot: 1 });
    expect(found.owners).toHaveLength(2);
    expect(calls.every((call) => /^(class|get_owner|get_owner_at):/.test(call))).toBe(true);
  });

  test('a wallet that is not an owner is refused', async () => {
    const { provider } = node({ owners: [stark] });
    await expect(check(provider)).rejects.toThrow('Fake Wallet is not an owner of this account');
  });

  test('the same key under another kind is not this wallet', async () => {
    const { provider } = node({ owners: [stark, { kind: OWNER_KINDS.STARK, pubkey: [WALLET_KEY] }] });
    await expect(check(provider)).rejects.toThrow('is not an owner');
  });

  test('a wallet key paired with another wallet address is not this wallet', async () => {
    const { provider } = node({ owners: [stark, { kind: OWNER_KINDS.STARK_SNIP12, pubkey: [WALLET_KEY, '0x1234'] }] });
    await expect(check(provider)).rejects.toThrow('is not an owner');
  });

  test('a wrong address: nothing deployed, another class, or the wallet itself', async () => {
    await expect(check(node({ classHash: null }).provider)).rejects.toThrow('No account is deployed at this address');
    await expect(check(node({ classHash: '0x12c59107b7a3e42524a0c034a5d500a28c31bcdc512c1d8b3dfb76ecb20f649' }).provider)).rejects.toThrow('not a Kamui account this keychain serves');
    await expect(check(node().provider, { account: WALLET })).rejects.toThrow("That is Fake Wallet's own address");
    await expect(check(node().provider, { account: 'not an address' })).rejects.toThrow('Enter your Kamui account address');
  });

  test('a malformed address is refused before any read', async () => {
    const { provider, calls } = node();
    await expect(check(provider, { account: '0x0' })).rejects.toThrow('Enter your Kamui account address');
    expect(calls).toHaveLength(0);
  });

  test('a wallet without a single signing key is refused', async () => {
    await expect(check(node({ walletKey: null }).provider)).rejects.toThrow('does not expose a single signing key');
  });

  test('a full owner set is refused: there is no room for this browser\'s key', async () => {
    const owners = [wallet, ...Array.from({ length: MAX_OWNERS - 1 }, (_, i) => ({ kind: OWNER_KINDS.STARK, pubkey: ['0x' + (i + 10).toString(16)] }))];
    await expect(check(node({ owners }).provider)).rejects.toThrow(`This account has ${MAX_OWNERS} owners`);
  });
});
