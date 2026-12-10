// The read-only check behind "Sign in with a Starknet wallet": is this wallet a current
// STARK_SNIP12 owner of the Kamui account the user named, on this network, and is there room for
// one more owner? Everything here is a read; nothing is signed or sent. Kept free of the page's
// modules (context.ts fetches the configuration at import) so it can be tested on its own.
import { KamuiReader, MAX_OWNERS, OWNER_KINDS, ownerKey, readStarkPublicKey, type OwnerRecord } from '../../sdk/src';

const FELT = /^0x[0-9a-fA-F]{1,64}$/;
const ADDRESS_BOUND = 1n << 251n;

/** What the check reads: a Starknet node, as starknet.js's RpcProvider. */
export type OwnerCheckProvider = {
  getClassHashAt(address: string): Promise<string>;
  callContract(call: { contractAddress: string; entrypoint: string; calldata?: string[] }): Promise<string[]>;
};

export type WalletOwnership = {
  /** The account, as the user typed it, normalised. */
  account: string;
  /** The wallet's signing key, read from the wallet contract. */
  starkPublicKey: string;
  /** The slot the wallet owns. Read again right before signing. */
  slot: number;
  owners: OwnerRecord[];
};

/** The user typed something that is not a Starknet contract address. */
export function parseAccountAddress(text: string): string {
  const value = text.trim();
  if (!FELT.test(value) || BigInt(value) === 0n || BigInt(value) >= ADDRESS_BOUND) throw new Error('Enter your Kamui account address: 0x followed by up to 64 hexadecimal digits.');
  return '0x' + BigInt(value).toString(16);
}

const same = (a: string, b: string) => BigInt(a) === BigInt(b);

/**
 * Refuses, with a message the page shows as is, unless `walletAddress` is a STARK_SNIP12 owner of
 * `account`, `account` is a Kamui account of the configured class, and the account has room for
 * the device key this sign-in adds.
 */
export async function checkWalletOwnership(args: {
  provider: OwnerCheckProvider;
  account: string;
  walletAddress: string;
  walletName: string;
  classHash: string;
}): Promise<WalletOwnership> {
  const account = parseAccountAddress(args.account);
  let classHash: string;
  try {
    classHash = await args.provider.getClassHashAt(account);
  } catch {
    throw new Error('No account is deployed at this address on this network. Check the address, and that it is your Kamui account, not your wallet\'s own address.');
  }
  if (!same(classHash, args.classHash)) throw new Error('This address is not a Kamui account this keychain serves (another account type or version). Check the address.');
  if (same(account, args.walletAddress)) throw new Error(`That is ${args.walletName}'s own address. Enter the address of the Kamui account the wallet owns.`);
  const starkPublicKey = await readStarkPublicKey(args.provider, args.walletAddress);
  if (!starkPublicKey) throw new Error(`${args.walletName}'s account does not expose a single signing key, so it cannot be an owner. A wallet with a guardian or several signers is not supported.`);
  const owners = await new KamuiReader(args.provider as ConstructorParameters<typeof KamuiReader>[0], account).ownersDetailed();
  const key = ownerKey(OWNER_KINDS.STARK_SNIP12, [starkPublicKey, args.walletAddress]);
  const mine = owners.find((owner) => same(owner.kind, OWNER_KINDS.STARK_SNIP12) && same(ownerKey(owner.kind, owner.pubkey), key));
  if (!mine) throw new Error(`${args.walletName} is not an owner of this account. Only a Starknet wallet already added as an owner can sign in here; check the address, or that the wallet has the right account selected.`);
  if (owners.length >= MAX_OWNERS) throw new Error(`This account has ${MAX_OWNERS} owners, the most it can hold, so no key can be added for this browser. Remove an owner from another device first.`);
  return { account, starkPublicKey, slot: mine.slot, owners };
}
