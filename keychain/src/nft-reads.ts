// What the account page reads about NFTs, and what it checks before one is sent. A collection is a
// contract Kamui lists but does not run: its name is text it chose, cleaned here, and what it says
// after a transfer is read again. Its pictures and descriptions are never loaded: fetching one
// would tell whoever hosts it that this account is being looked at, and from where.
import { hash, validateChecksumAddress, type Call, type ProviderInterface } from 'starknet';
import type { NftCollection } from '@kamui/shared/nft-collections';
import { sameFelt, u256Calldata } from '../../sdk/src/utils';
import { t } from './i18n';

export type NftReader = Pick<ProviderInterface, 'callContract' | 'getEvents' | 'getClassHashAt' | 'getBlockNumber'>;
/** An NFT the account holds. `amount` is 1 for ERC-721. */
export type Nft = { id: bigint; amount: bigint };
export type Holding = {
  collection: NftCollection;
  name: string;
  /** Null when the collection could not be read: unknown, not empty. */
  nfts: Nft[] | null;
  /** Whether the account may hold more here than `nfts` says. */
  incomplete: boolean;
};

/** The most NFTs of one collection the page lists; any other is reached by its id. */
export const MAX_LISTED = 50;
/** The most ids asked about in one collection: most of those received may be long gone. */
const MAX_CHECKED = 4 * MAX_LISTED;
const EVENTS_PER_PAGE = 1000;
const MAX_EVENT_PAGES = 10;
/**
 * A node looks for events through a limited number of blocks per request, whatever it finds: the
 * public ones stop at each multiple of this. Asked for all blocks at once, it answers one empty
 * page after another, so the blocks are asked for in these pieces, some at a time, newest first.
 */
const BLOCKS_PER_READ = 81_920;
const READS_AT_ONCE = 20;
/** Then the older blocks are left out, and said to be: about 25 million blocks. */
const MAX_ROUNDS = 15;
/** Contract addresses are below 2^251 - 256. */
const ADDRESS_BOUND = (1n << 251n) - 256n;
/** SNIP-6: what an account contract answers `supports_interface` for. */
const ACCOUNT_INTERFACE = '0x2ceccef7f994940b3962a6c67e0ba4fcd37df7d131417c604f91e03caecc1cd';

const hex = (value: bigint) => `0x${value.toString(16)}`;
const selector = (name: string) => hex(BigInt(hash.getSelectorFromName(name)));

function u256(result: string[]): bigint {
  if (result.length !== 2) throw new Error('nft: not a u256');
  return BigInt(result[0]!) + (BigInt(result[1]!) << 128n);
}

/** The typed check, not the message: a rate limit must never read as "no such function". */
const isRpcError = (error: unknown, type: string): boolean =>
  typeof (error as { isType?: unknown } | null)?.isType === 'function' &&
  (error as { isType(name: string): boolean }).isType(type);

/** `name()` as text: one short string, or a Cairo byte array. */
function decodeText(result: string[]): string {
  const bytes = (felt: string, length?: number) => {
    const digits = BigInt(felt) === 0n && !length ? '' : BigInt(felt).toString(16);
    const padded = length
      ? digits.padStart(length * 2, '0')
      : digits.padStart(digits.length + (digits.length % 2), '0');
    return (padded.match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16));
  };
  if (result.length === 1) return new TextDecoder().decode(new Uint8Array(bytes(result[0]!)));
  const words = result.slice(1, -2);
  const pending = Number(BigInt(result.at(-1)!));
  if (words.length > 8 || BigInt(result[0]!) !== BigInt(words.length) || pending > 30)
    throw new Error('nft: not a name');
  const all = [...words.flatMap((word) => bytes(word, 31)), ...(pending ? bytes(result.at(-2)!, pending) : [])];
  return new TextDecoder().decode(new Uint8Array(all));
}

/** A name fit to show: no control, invisible or direction-changing characters, on one line, at most 40 long. */
export function cleanName(text: string): string {
  const clean = [...text.replace(/[\p{C}\p{Z}\uFFFD]+/gu, ' ').trim()];
  return clean.length > 40 ? `${clean.slice(0, 39).join('')}…` : clean.join('');
}

async function readName(provider: NftReader, address: string): Promise<string> {
  try {
    const name = decodeText(
      await provider.callContract({ contractAddress: address, entrypoint: 'name', calldata: [] }),
    );
    return cleanName(name) || t.nftUnnamed;
  } catch {
    return t.nftUnnamed;
  }
}

/** How much of `id` the account holds: 0 or 1 for ERC-721. An id that does not exist is not held. */
export async function readHeld(
  provider: NftReader,
  { address, standard }: NftCollection,
  account: string,
  id: bigint,
): Promise<bigint> {
  if (standard === 'erc1155')
    return u256(
      await provider.callContract({
        contractAddress: address,
        entrypoint: 'balance_of',
        calldata: [account, ...u256Calldata(id)],
      }),
    );
  try {
    const [owner] = await provider.callContract({
      contractAddress: address,
      entrypoint: 'owner_of',
      calldata: u256Calldata(id),
    });
    return owner && sameFelt(owner, account) ? 1n : 0n;
  } catch (error) {
    // `owner_of` reverts for an id nobody holds.
    if (isRpcError(error, 'CONTRACT_ERROR')) return 0n;
    throw error;
  }
}

/** The ids of a standard transfer event. Older contracts put them elsewhere: those answer none. */
function eventIds(standard: NftCollection['standard'], keys: string[], data: string[]): bigint[] {
  if (standard === 'erc721') return keys.length === 5 ? [u256(keys.slice(3))] : [];
  if (sameFelt(keys[0]!, selector('TransferSingle'))) return data.length === 4 ? [u256(data.slice(0, 2))] : [];
  const count = Number(BigInt(data[0] ?? '0x0'));
  if (data.length !== 2 + 4 * count) return [];
  return Array.from({ length: count }, (_, i) => u256(data.slice(1 + 2 * i, 3 + 2 * i)));
}

/** The ids sent to the account in one piece of the chain, newest first. */
async function idsReceivedIn(
  provider: NftReader,
  { address, standard }: NftCollection,
  account: string,
  from: number,
  until: number,
): Promise<{ ids: bigint[]; all: boolean }> {
  const to = hex(BigInt(account));
  const keys =
    standard === 'erc721'
      ? [[selector('Transfer')], [], [to]]
      : [[selector('TransferSingle'), selector('TransferBatch')], [], [], [to]];
  const ids: bigint[] = [];
  let token: string | undefined;
  for (let page = 0; page < MAX_EVENT_PAGES; page++) {
    const { events, continuation_token } = await provider.getEvents({
      address,
      keys,
      from_block: { block_number: from },
      to_block: { block_number: until },
      chunk_size: EVENTS_PER_PAGE,
      ...(token ? { continuation_token: token } : {}),
    });
    for (const event of events) ids.push(...eventIds(standard, event.keys, event.data));
    token = continuation_token;
    if (!token) break;
  }
  return { ids: ids.reverse(), all: !token };
}

/** Whether the collection is known not to exist yet at a block: nothing older is worth reading. */
async function notYetDeployed(provider: NftReader, address: string, block: number): Promise<boolean> {
  try {
    await provider.getClassHashAt(address, block);
    return false;
  } catch (error) {
    // A node that keeps no old state says something else, and the reading goes on.
    return isRpcError(error, 'CONTRACT_NOT_FOUND');
  }
}

/**
 * The held ones among the ids ever sent to the account, newest first, until `enough` are found.
 * `all` is whether everything back to the collection's first block was read and checked.
 */
async function heldByEvents(
  provider: NftReader,
  collection: NftCollection,
  account: string,
  enough = MAX_LISTED,
): Promise<{ nfts: Nft[]; all: boolean }> {
  const seen = new Set<bigint>();
  const nfts: Nft[] = [];
  let all = true;
  const newest = await provider.getBlockNumber();
  let piece = Math.floor(newest / BLOCKS_PER_READ);
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const pieces = Array.from({ length: Math.min(READS_AT_ONCE, piece + 1) }, (_, i) => piece - i);
    const reads = await Promise.all(
      pieces.map((n) => {
        const from = n * BLOCKS_PER_READ;
        // Never past the newest block: some nodes answer nothing then.
        return idsReceivedIn(provider, collection, account, from, Math.min(from + BLOCKS_PER_READ - 1, newest));
      }),
    );
    const fresh = [...new Set(reads.flatMap(({ ids }) => ids))].filter((id) => !seen.has(id));
    const room = MAX_CHECKED - seen.size;
    for (const id of fresh) seen.add(id);
    const found = await confirmed(provider, collection, account, fresh.slice(0, room), enough - nfts.length);
    nfts.push(...found.nfts);
    all &&= found.checkedAll && fresh.length <= room && reads.every((read) => read.all);
    piece -= pieces.length;
    if (piece < 0) return { nfts, all };
    if (nfts.length >= enough || seen.size >= MAX_CHECKED) break;
    if (await notYetDeployed(provider, collection.address, (piece + 1) * BLOCKS_PER_READ)) return { nfts, all };
  }
  return { nfts, all: false };
}

/** An id from the enumerable extension: a u256, or one felt in some contracts. `confirmed` checks each one. */
const listedId = (result: string[]): bigint => (result.length === 1 ? BigInt(result[0]!) : u256(result));

/** The ids an ERC-721 with the enumerable extension lists for the account, or null without it. */
async function enumeratedIds(
  provider: NftReader,
  { address }: NftCollection,
  account: string,
  count: number,
): Promise<bigint[] | null> {
  try {
    return await Promise.all(
      Array.from({ length: count }, async (_, index) =>
        listedId(
          await provider.callContract({
            contractAddress: address,
            entrypoint: 'token_of_owner_by_index',
            calldata: [account, ...u256Calldata(BigInt(index))],
          }),
        ),
      ),
    );
  } catch (error) {
    if (isRpcError(error, 'ENTRYPOINT_NOT_FOUND')) return null;
    throw error;
  }
}

/** The held ones among `ids`, up to `most`, each confirmed with the collection. */
async function confirmed(
  provider: NftReader,
  collection: NftCollection,
  account: string,
  ids: bigint[],
  most: number,
): Promise<{ nfts: Nft[]; checkedAll: boolean }> {
  const nfts: Nft[] = [];
  let next = 0;
  // In small groups: a public node limits its callers.
  while (next < ids.length && nfts.length < most) {
    const group = ids.slice(next, next + 10);
    next += group.length;
    const amounts = await Promise.all(group.map((id) => readHeld(provider, collection, account, id)));
    group.forEach((id, i) => {
      if (amounts[i]! > 0n) nfts.push({ id, amount: amounts[i]! });
    });
  }
  return { nfts, checkedAll: next >= ids.length };
}

async function readErc721(provider: NftReader, collection: NftCollection, account: string) {
  const balance = u256(
    await provider.callContract({ contractAddress: collection.address, entrypoint: 'balance_of', calldata: [account] }),
  );
  if (balance === 0n) return { nfts: [], incomplete: false };
  const count = balance > BigInt(MAX_LISTED) ? MAX_LISTED : Number(balance);
  const ids = await enumeratedIds(provider, collection, account, count);
  const { nfts } = ids
    ? await confirmed(provider, collection, account, ids, count)
    : await heldByEvents(provider, collection, account, count);
  return { nfts, incomplete: BigInt(nfts.length) < balance };
}

async function readErc1155(provider: NftReader, collection: NftCollection, account: string) {
  const { nfts, all } = await heldByEvents(provider, collection, account);
  return { nfts, incomplete: !all };
}

/** What the account holds in one collection. Never throws: a failed read is a holding without a list. */
export async function readHolding(provider: NftReader, collection: NftCollection, account: string): Promise<Holding> {
  const read = collection.standard === 'erc721' ? readErc721 : readErc1155;
  const [name, held] = await Promise.all([
    readName(provider, collection.address),
    read(provider, collection, account).catch(() => ({ nfts: null, incomplete: true })),
  ]);
  return { collection, name, ...held };
}

/** A whole number as typed: an NFT's id, or an amount. Null when it is not one, or does not fit a u256. */
export function parseWhole(text: string): bigint | null {
  const value = text.trim();
  if (!/^(\d{1,78}|0x[0-9a-fA-F]{1,64})$/.test(value)) return null;
  const number = BigInt(value);
  return number < 1n << 256n ? number : null;
}

/** The address typed as the recipient, or an error saying why the NFT cannot go there. */
export function parseRecipient(text: string, account: string, collection: string): string {
  const value = text.trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(value) || BigInt(value) === 0n || BigInt(value) >= ADDRESS_BOUND)
    throw new Error(t.nftNotAnAddress);
  // Mixed case carries a checksum. Some wallets drop leading zeros, which the checksum counts.
  const digits = value.slice(2);
  const mixed = digits !== digits.toLowerCase() && digits !== digits.toUpperCase();
  if (mixed && !validateChecksumAddress(`0x${digits.padStart(64, '0')}`)) throw new Error(t.nftAddressTypo);
  if (sameFelt(value, account)) throw new Error(t.nftToYourself);
  if (sameFelt(value, collection)) throw new Error(t.nftToCollection);
  return `0x${BigInt(value).toString(16).padStart(64, '0')}`;
}

/** Whether the recipient says it is an account. Throws when nothing exists at that address. */
export async function recipientIsAccount(provider: NftReader, recipient: string): Promise<boolean> {
  try {
    await provider.getClassHashAt(recipient);
  } catch (error) {
    if (isRpcError(error, 'CONTRACT_NOT_FOUND')) throw new Error(t.nftToNobody);
    throw error;
  }
  try {
    const [answer] = await provider.callContract({
      contractAddress: recipient,
      entrypoint: 'supports_interface',
      calldata: [ACCOUNT_INTERFACE],
    });
    return !!answer && BigInt(answer) === 1n;
  } catch (error) {
    if (isRpcError(error, 'ENTRYPOINT_NOT_FOUND') || isRpcError(error, 'CONTRACT_ERROR')) return false;
    throw error;
  }
}

/** The one call that sends the NFT, in the exact shape the API pays for. */
export function nftTransferCall(collection: NftCollection, from: string, to: string, { id, amount }: Nft): Call {
  const moved = [from, to, ...u256Calldata(id)];
  return collection.standard === 'erc721'
    ? { contractAddress: collection.address, entrypoint: 'transfer_from', calldata: moved }
    : {
        contractAddress: collection.address,
        entrypoint: 'safe_transfer_from',
        calldata: [...moved, ...u256Calldata(amount), '0x0'],
      };
}
