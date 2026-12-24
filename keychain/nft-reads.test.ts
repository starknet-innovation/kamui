import { describe, expect, test } from 'bun:test';
import { RpcError, getChecksumAddress, hash } from 'starknet';
import {
  cleanName,
  parseRecipient,
  parseWhole,
  readHolding,
  recipientIsAccount,
  type NftReader,
} from './src/nft-reads';

const ME = '0x00abc';
const ART = { address: '0x721', standard: 'erc721' } as const;
const ITEMS = { address: '0x1155', standard: 'erc1155' } as const;
const rpcError = (code: number, message: string) => new RpcError({ code, message } as never, 'starknet_call', {});
const missing = () => rpcError(21, 'Requested entrypoint does not exist in the contract');
const selector = (name: string) => `0x${BigInt(hash.getSelectorFromName(name)).toString(16)}`;

/** A node on which each entry point answers what `calls` says, and `pages` are the event pages. */
function node(
  calls: Record<string, (data: string[]) => string[]>,
  pages: { keys: string[]; data: string[] }[][] = [[]],
  { height = 100, deployedAt = 0 } = {},
) {
  const filters: any[] = [];
  const provider = {
    callContract: async ({ entrypoint, calldata }: { entrypoint: string; calldata: string[] }) => {
      if (!calls[entrypoint]) throw missing();
      return calls[entrypoint]!(calldata);
    },
    getEvents: async (filter: any) => {
      filters.push(filter);
      const page = Number(filter.continuation_token ?? 0);
      return {
        events: pages[page] ?? [],
        ...(page + 1 < pages.length ? { continuation_token: String(page + 1) } : {}),
      };
    },
    getBlockNumber: async () => height,
    getClassHashAt: async (_address: string, block = height) => {
      if (Number(block) < deployedAt) throw rpcError(20, 'Contract not found');
      return '0x1';
    },
  } as unknown as NftReader;
  return { provider, filters };
}
const received = (id: string) => ({ keys: [selector('Transfer'), '0x0', '0xabc', id, '0x0'], data: [] });

describe('what the account holds', () => {
  test('ERC-721 by event: every page is read, an NFT sent on is dropped, a missing one is said', async () => {
    const { provider, filters } = node(
      {
        name: () => ['0x417274'],
        balance_of: () => ['0x3', '0x0'],
        owner_of: ([id]) => {
          if (id === '0x9') throw rpcError(40, 'Contract error');
          return [id === '0x2' ? '0xdead' : '0xabc'];
        },
      },
      [
        [received('0x1'), received('0x2'), received('0x9')],
        [received('0x3'), received('0x1')],
      ],
    );
    const held = await readHolding(provider, ART, ME);
    expect(held).toMatchObject({ name: 'Art', incomplete: true });
    expect(held.nfts!.map(({ id }) => id)).toEqual([1n, 3n]);
    expect(filters).toHaveLength(2);
    // The node compares keys as text: no padding in the address asked for.
    expect(filters[0].keys).toEqual([[selector('Transfer')], [], ['0xabc']]);
  });

  test('ERC-721 with the enumerable extension needs no events', async () => {
    const { provider, filters } = node({
      balance_of: () => ['0x2', '0x0'],
      token_of_owner_by_index: ([, index]) => [index === '0x0' ? '0x5' : '0x6', '0x0'],
      owner_of: () => ['0xabc'],
    });
    const held = await readHolding(provider, ART, ME);
    expect(held).toMatchObject({ name: 'Unnamed collection', incomplete: false });
    expect(held.nfts!.map(({ id }) => id)).toEqual([5n, 6n]);
    expect(filters).toHaveLength(0);
  });

  test('ERC-721 whose list gives each id as one felt', async () => {
    const id = (0x1542n << 128n) + 0x5n;
    const asked: string[][] = [];
    const { provider, filters } = node({
      balance_of: () => ['0x1', '0x0'],
      token_of_owner_by_index: () => [`0x${id.toString(16)}`],
      owner_of: (calldata) => {
        asked.push(calldata);
        return ['0xabc'];
      },
    });
    expect(await readHolding(provider, ART, ME)).toMatchObject({ nfts: [{ id, amount: 1n }], incomplete: false });
    expect(asked).toEqual([['0x5', '0x1542']]);
    expect(filters).toHaveLength(0);
  });

  test('ERC-1155 from single and batch events, with the balance read for each id', async () => {
    const single = { keys: [selector('TransferSingle'), '0x1', '0x0', '0xabc'], data: ['0x1', '0x0', '0x4', '0x0'] };
    const batch = {
      keys: [selector('TransferBatch'), '0x1', '0x0', '0xabc'],
      data: ['0x2', '0x2', '0x0', '0x3', '0x1', '0x2', '0x1', '0x0', '0x1', '0x0'],
    };
    const { provider } = node({ balance_of: ([, low]) => [low === '0x2' ? '0x0' : '0x7', '0x0'] }, [[single, batch]]);
    expect(await readHolding(provider, ITEMS, ME)).toMatchObject({
      nfts: [
        { id: 1n, amount: 7n },
        { id: (1n << 128n) + 3n, amount: 7n },
      ].sort((a, b) => (a.id < b.id ? 1 : -1)),
      incomplete: false,
    });
  });

  test('a node that fails is unknown, not empty; an endless history is said to be incomplete', async () => {
    const failing = node({
      balance_of: () => {
        throw rpcError(-32000, 'too many requests');
      },
    });
    expect(await readHolding(failing.provider, ART, ME)).toMatchObject({ nfts: null, incomplete: true });
    const endless = node({ balance_of: () => ['0x0', '0x0'] }, Array(30).fill([]));
    expect(await readHolding(endless.provider, ITEMS, ME)).toMatchObject({ nfts: [], incomplete: true });
    expect(endless.filters).toHaveLength(10);
  });

  test('a long chain is read in the pieces a node answers at once, newest first, back to the first block of the collection', async () => {
    const balance_of = () => ['0x1', '0x0'];
    const at = (height: number, deployedAt: number) => node({ balance_of }, [[]], { height, deployedAt });
    const recent = at(20_000_000, 18_000_000);
    expect(await readHolding(recent.provider, ITEMS, ME)).toMatchObject({ nfts: [], incomplete: false });
    expect(recent.filters).toHaveLength(40);
    expect(recent.filters[0]).toMatchObject({
      from_block: { block_number: 244 * 81_920 },
      to_block: { block_number: 20_000_000 },
    });
    expect(recent.filters[1].to_block).toEqual({ block_number: 244 * 81_920 - 1 });
    const first = at(200_000, 0);
    expect(await readHolding(first.provider, ITEMS, ME)).toMatchObject({ incomplete: false });
    expect(first.filters.map((f) => f.from_block.block_number)).toEqual([163_840, 81_920, 0]);
    const old = at(40_000_000, 0);
    expect(await readHolding(old.provider, ITEMS, ME)).toMatchObject({ nfts: [], incomplete: true });
    expect(old.filters).toHaveLength(300);
  });

  test('the reading stops once every ERC-721 the collection counts is found', async () => {
    const { provider, filters } = node(
      { balance_of: () => ['0x1', '0x0'], owner_of: () => ['0xabc'] },
      [[received('0x1')]],
      { height: 20_000_000 },
    );
    expect(await readHolding(provider, ART, ME)).toMatchObject({ nfts: [{ id: 1n }], incomplete: false });
    expect(filters).toHaveLength(20);
  });

  test('a long name in a byte array is cut; a malformed one is not shown', async () => {
    const word = `0x${Buffer.from('A'.repeat(31)).toString('hex')}`;
    const long = node({ name: () => ['0x2', word, word, '0x4242', '0x2'], balance_of: () => ['0x0', '0x0'] });
    expect((await readHolding(long.provider, ART, ME)).name).toBe(`${'A'.repeat(39)}…`);
    const bad = node({ name: () => ['0x5', word, '0x0', '0x0'], balance_of: () => ['0x0', '0x0'] });
    expect((await readHolding(bad.provider, ART, ME)).name).toBe('Unnamed collection');
  });
});

test('names lose control, invisible and direction-changing characters', () => {
  expect(cleanName('  Kamui\u202E\u200B\nArt\u0000 ')).toBe('Kamui Art');
  expect(cleanName('Été 東京 🎨')).toBe('Été 東京 🎨');
  expect(cleanName('\u200B\u202E')).toBe('');
});

test('ids and amounts are whole numbers that fit a u256', () => {
  expect(parseWhole(' 12 ')).toBe(12n);
  expect(parseWhole('0x1f')).toBe(31n);
  expect(parseWhole(String((1n << 256n) - 1n))).toBe((1n << 256n) - 1n);
  for (const wrong of ['', '-1', '1.5', '1e3', '1,000', String(1n << 256n), 'abc'])
    expect(parseWhole(wrong)).toBeNull();
});

describe('the recipient', () => {
  const address = getChecksumAddress('0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d');

  test('an address passes with its checksum, or in one case without', () => {
    for (const good of [address, address.toLowerCase(), ` ${address} `, address.replace('0x0', '0x')])
      expect(BigInt(parseRecipient(good, ME, ART.address))).toBe(BigInt(address));
  });

  test('a mistyped, foreign or pointless address is refused', () => {
    const at = [...address].findIndex((c, i) => i > 1 && /[a-f]/i.test(c));
    const letter = address[at]!;
    const flipped =
      address.slice(0, at) +
      (letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()) +
      address.slice(at + 1);
    expect(() => parseRecipient(flipped, ME, ART.address)).toThrow('typing mistake');
    for (const wrong of ['', '0x', '0x0', 'name.stark', address.slice(2), `0x${'f'.repeat(64)}`, `${address}0`])
      expect(() => parseRecipient(wrong, ME, ART.address)).toThrow('not a Starknet address');
    expect(() => parseRecipient('0xabc', ME, ART.address)).toThrow('your own account');
    expect(() => parseRecipient('0x0721', ME, ART.address)).toThrow('NFT collection');
  });

  test('nothing deployed there is refused, a contract that is no account is said, a failed read is neither', async () => {
    const at = (getClassHashAt: () => Promise<string>, answers = {}) =>
      ({ ...node(answers).provider, getClassHashAt }) as unknown as NftReader;
    const deployed = async () => '0x1';
    const absent = at(async () => {
      throw rpcError(20, 'Contract not found');
    });
    await expect(recipientIsAccount(absent, '0x5')).rejects.toThrow('No account exists at that address');
    expect(await recipientIsAccount(at(deployed, { supports_interface: () => ['0x1'] }), '0x5')).toBe(true);
    expect(await recipientIsAccount(at(deployed, { supports_interface: () => ['0x0'] }), '0x5')).toBe(false);
    expect(await recipientIsAccount(at(deployed), '0x5')).toBe(false);
    const down = at(deployed, {
      supports_interface: () => {
        throw rpcError(-32000, 'too many requests');
      },
    });
    await expect(recipientIsAccount(down, '0x5')).rejects.toThrow('too many requests');
  });
});
