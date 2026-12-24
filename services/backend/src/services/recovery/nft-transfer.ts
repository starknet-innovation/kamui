// An NFT transfer: the one call of an owner-signed outside execution that sends an NFT from the
// user's account to an address they chose. Paid through /wallet/sponsor, within its limits, and
// only for the collections the operator lists (NFT_COLLECTIONS), since Kamui pays to run their code.
import { hash } from 'starknet';
import { nftCollection, type NftCollection, type NftStandard } from '@kamui/shared/nft-collections';
import { HttpError } from '../../http';
import { CONTRACT_BOUND, bad, uint } from './management/shapes';

const STANDARD_OF = new Map<bigint, NftStandard>([
  [BigInt(hash.getSelectorFromName('transfer_from')), 'erc721'],
  [BigInt(hash.getSelectorFromName('safe_transfer_from')), 'erc1155'],
]);

export type NftTransfer = { collection: bigint; standard: NftStandard; recipient: bigint };

type OutsideCall = { To: string; Selector: string; Calldata: string[] };

/**
 * The calls as one NFT transfer, or null when none of them is one (the allow-list then decides).
 *   ERC-721   transfer_from(from, to, id: u256)
 *   ERC-1155  safe_transfer_from(from, to, id: u256, value: u256, data: empty)
 * `from` must be the account itself. An ERC-20 `transfer_from` has the ERC-721 shape, so the
 * listed standard, not the call, says what a contract is (`assertListedNft`).
 */
export function parseNftTransfer(account: bigint, calls: OutsideCall[]): NftTransfer | null {
  const call = calls.find(({ To, Selector }) => STANDARD_OF.has(BigInt(Selector)) && BigInt(To) !== account);
  if (!call) return null;
  if (calls.length !== 1) bad();
  const standard = STANDARD_OF.get(BigInt(call.Selector))!;
  const collection = BigInt(call.To);
  const [from, recipient, ...rest] = call.Calldata.map(BigInt);
  if (from !== account || !recipient || recipient >= CONTRACT_BOUND) bad();
  if (recipient === account || recipient === collection) bad();
  if (rest.length !== (standard === 'erc721' ? 2 : 5)) bad();
  const [idLow, idHigh, valueLow, valueHigh, data] = rest;
  if (!uint(idLow!, 128) || !uint(idHigh!, 128)) bad();
  if (standard === 'erc1155') {
    if (!uint(valueLow!, 128) || !uint(valueHigh!, 128) || (!valueLow && !valueHigh) || data !== 0n) bad();
  }
  return { collection, standard, recipient };
}

/** The contract must be a listed collection of the standard the call is for. Before any RPC. */
export function assertListedNft(transfer: NftTransfer, listed: readonly NftCollection[] = []): void {
  if (nftCollection(transfer.collection, listed)?.standard !== transfer.standard)
    throw new HttpError(400, 'NFT_COLLECTION');
}
