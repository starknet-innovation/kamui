// The NFT collections the keychain shows, and whose transfers the backend pays for: the
// operator's list in NFT_COLLECTIONS or <CHAIN>_NFT_COLLECTIONS, comma separated
// `erc721:<address>` or `erc1155:<address>`. None is the default, and turns the feature off.
// Listing one is a decision: Kamui pays to run that contract's code. An NFT from any other
// contract, such as one sent unasked to advertise a site, is never shown.
// Shared by keychain and services/backend via @kamui/shared/nft-collections.

export type NftStandard = 'erc721' | 'erc1155';
export type NftCollection = { address: string; standard: NftStandard };

const ENTRY = /^(erc721|erc1155):(0x[0-9a-fA-F]{1,64})$/;
/** Contract addresses are below 2^251 - 256. */
const ADDRESS_BOUND = (1n << 251n) - 256n;

/** The collections configured for `chain`: the generic setting when present, else the chain's. */
export function nftCollections(chain: string, vars: Record<string, string | undefined>): NftCollection[] {
  const generic = 'NFT_COLLECTIONS';
  const name = vars[generic] !== undefined ? generic : `${chain}_${generic}`;
  const out: NftCollection[] = [];
  for (const raw of (vars[name] ?? '').split(',')) {
    const value = raw.trim();
    if (!value) continue;
    const [, standard, address] = ENTRY.exec(value) ?? [];
    if (!standard || !address || !BigInt(address) || BigInt(address) >= ADDRESS_BOUND)
      throw new Error(`${name} holds a value that is not erc721:<address> or erc1155:<address>`);
    if (nftCollection(address, out)) throw new Error(`${name} lists a collection twice`);
    out.push({ address, standard: standard as NftStandard });
  }
  return out;
}

/** The listed collection at `address`, whatever its zero padding or letter case. */
export function nftCollection(address: string | bigint, listed: readonly NftCollection[]): NftCollection | undefined {
  return listed.find((collection) => BigInt(collection.address) === BigInt(address));
}
