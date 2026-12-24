import { describe, expect, test } from 'bun:test';
import { hash } from 'starknet';
import { nftCollections } from '@kamui/shared/nft-collections';
import { assertListedNft, parseNftTransfer } from './nft-transfer';

const ACCOUNT = 0x123n;
const call = (entrypoint: string, Calldata: string[], To = '0x721') => ({
  To,
  Selector: hash.getSelectorFromName(entrypoint),
  Calldata,
});
const erc721 = (data = ['0x123', '0x9', '0x0', '0x0'], to?: string) => call('transfer_from', data, to);
const erc1155 = (data = ['0x123', '0x9', '0x7', '0x0', '0x2', '0x0', '0x0']) =>
  call('safe_transfer_from', data, '0x1155');

describe('the shape of an NFT transfer', () => {
  test('one ERC-721 or ERC-1155 transfer out of the account; token id zero is valid', () => {
    expect(parseNftTransfer(ACCOUNT, [erc721()])).toEqual({ collection: 0x721n, standard: 'erc721', recipient: 9n });
    expect(parseNftTransfer(ACCOUNT, [erc1155()])).toEqual({ collection: 0x1155n, standard: 'erc1155', recipient: 9n });
  });

  test('anything else is left to the management allow-list', () => {
    expect(parseNftTransfer(ACCOUNT, [call('transfer', ['0x9', '0x1', '0x0'])])).toBeNull();
    expect(parseNftTransfer(ACCOUNT, [erc721(undefined, '0x123')])).toBeNull();
  });

  const half = `0x${(1n << 128n).toString(16)}`;
  test.each([
    ['from another holder', [erc721(['0x5', '0x9', '0x0', '0x0'])]],
    ['to nobody', [erc721(['0x123', '0x0', '0x0', '0x0'])]],
    ['to the account itself', [erc721(['0x123', '0x123', '0x0', '0x0'])]],
    ['to the collection', [erc721(['0x123', '0x721', '0x0', '0x0'])]],
    ['to a value that is no address', [erc721(['0x123', `0x${(1n << 251n).toString(16)}`, '0x0', '0x0'])]],
    ['an id half over 128 bits', [erc721(['0x123', '0x9', half, '0x0'])]],
    ['a missing felt', [erc721(['0x123', '0x9', '0x0'])]],
    ['no calldata', [erc721([])]],
    ['two transfers', [erc721(), erc1155()]],
    ['a second call', [erc721(), call('revoke_all_sessions', [], '0x123')]],
    ['an amount of zero', [erc1155(['0x123', '0x9', '0x7', '0x0', '0x0', '0x0', '0x0'])]],
    ['an amount half over 128 bits', [erc1155(['0x123', '0x9', '0x7', '0x0', '0x1', half, '0x0'])]],
    ['data for the recipient', [erc1155(['0x123', '0x9', '0x7', '0x0', '0x1', '0x0', '0x1', '0x5'])]],
    ['a data length without data', [erc1155(['0x123', '0x9', '0x7', '0x0', '0x1', '0x0', '0x1'])]],
  ])('refuses %s', (_name, calls) => {
    expect(() => parseNftTransfer(ACCOUNT, calls)).toThrow('WALLET_CALL_NOT_ALLOWED');
  });
});

describe('the operator list', () => {
  const listed = nftCollections('SN_SEPOLIA', { SN_SEPOLIA_NFT_COLLECTIONS: 'erc721:0x0721, erc1155:0x1155' });

  test('a listed collection passes with its own standard only', () => {
    assertListedNft({ collection: 0x721n, standard: 'erc721', recipient: 9n }, listed);
    assertListedNft({ collection: 0x1155n, standard: 'erc1155', recipient: 9n }, listed);
    expect(() => assertListedNft({ collection: 0x1155n, standard: 'erc721', recipient: 9n }, listed)).toThrow(
      'NFT_COLLECTION',
    );
    expect(() => assertListedNft({ collection: 0x5n, standard: 'erc721', recipient: 9n }, listed)).toThrow(
      'NFT_COLLECTION',
    );
    expect(() => assertListedNft({ collection: 0x721n, standard: 'erc721', recipient: 9n })).toThrow('NFT_COLLECTION');
  });

  test('is empty by default, and the generic setting wins over the chain one, even empty', () => {
    expect(nftCollections('SN_MAIN', {})).toEqual([]);
    expect(nftCollections('SN_MAIN', { NFT_COLLECTIONS: '', SN_MAIN_NFT_COLLECTIONS: 'erc721:0x1' })).toEqual([]);
  });

  test.each([
    '0x721',
    'erc20:0x1',
    'erc721:0x0',
    'erc721:721',
    `erc721:0x${(1n << 251n).toString(16)}`,
    'erc721:0x1,erc1155:0x01',
  ])('refuses to start with %s', (value) =>
    expect(() => nftCollections('SN_MAIN', { NFT_COLLECTIONS: value })).toThrow('NFT_COLLECTIONS'));
});
