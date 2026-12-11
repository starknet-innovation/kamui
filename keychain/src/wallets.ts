// Wallets as owners, from the account page: a Starknet wallet extension (Ready, Braavos, Bramble)
// under the STARK_SNIP12 kind, and an Ethereum wallet (MetaMask, Rabby, Coinbase Wallet) under
// the EIP191_SECP256K1 kind. The device signed in here sends the change through wallet
// sponsorship; the wallet only signs the ownership acceptance.
//
// Current KamuiAccount classes ship with STARK_SNIP12 and EIP191_SECP256K1 pinned, so both
// Starknet and Ethereum wallets can be added at once. Accounts deployed on the previous class
// still adopt EIP191_SECP256K1 through their timelocked registry when configured: the device
// proposes the class, 48 hours pass, anyone executes the proposal, and only then does
// `add_owner_of_kind` accept the kind.
import {
  KamuiReader,
  OWNER_KINDS,
  VERIFIER_TIMELOCK_SECONDS,
  addOwnerOfKindCall,
  evmOwnerSigner,
  executeVerifierClassCall,
  ownerKey,
  proposeVerifierClassCall,
  readStarkPublicKey,
  signNewOwnerWith,
  walletOwnerSigner,
  type Eip1193Provider,
  type OwnerRecord,
  type OwnerSigner,
  type PendingOp,
} from '../../sdk/src';
import type { TypedData } from 'starknet';
import { config, provider } from './context';
import { sameFelt } from './ui';

/** What an injected Starknet wallet exposes (get-starknet's window object), reduced to what is used here. */
export type InjectedStarknetWallet = {
  id: string;
  name: string;
  icon?: string | { dark: string; light: string };
  request: (call: { type: string; params?: unknown }) => Promise<unknown>;
};

/**
 * The Starknet wallets injected in this browser: every `window.starknet_*` object, plus the ones
 * that answer `starknet:requestWallets` with `starknet:announceWallet`. Wallets announce within a
 * tick; the listener waits 200 ms.
 */
export async function starknetWallets(): Promise<InjectedStarknetWallet[]> {
  const found = new Map<string, InjectedStarknetWallet>();
  const consider = (candidate: unknown) => {
    const wallet = candidate as Partial<InjectedStarknetWallet> | null;
    if (wallet && typeof wallet.request === 'function' && typeof wallet.id === 'string' && typeof wallet.name === 'string' && !found.has(wallet.id)) found.set(wallet.id, wallet as InjectedStarknetWallet);
  };
  for (const key of Object.keys(window)) if (key.startsWith('starknet_')) consider((window as unknown as Record<string, unknown>)[key]);
  await new Promise<void>((resolve) => {
    const onAnnounce = (event: Event) => consider((event as CustomEvent).detail);
    window.addEventListener('starknet:announceWallet', onAnnounce);
    window.dispatchEvent(new Event('starknet:requestWallets'));
    setTimeout(() => {
      window.removeEventListener('starknet:announceWallet', onAnnounce);
      resolve();
    }, 200);
  });
  return [...found.values()];
}

/** The Ethereum provider this browser injects, if any. */
export function ethereumProvider(): Eip1193Provider | null {
  const ethereum = (window as unknown as { ethereum?: Eip1193Provider }).ethereum;
  return ethereum && typeof ethereum.request === 'function' ? ethereum : null;
}

/** The class hash the operator configured for the EIP-191 kind on this network, or null. */
export function eip191Class(): string | null {
  const value = config.verifierClasses?.EIP191_SECP256K1;
  return value && BigInt(value) !== 0n ? value : null;
}

const refuseIfOwner = (owners: OwnerRecord[], signer: OwnerSigner, what: string) => {
  const key = ownerKey(signer.kind, signer.pubkey);
  if (owners.some((owner) => sameFelt(ownerKey(owner.kind, owner.pubkey), key))) throw new Error(`${what} is already an owner of your account.`);
};

/**
 * A Starknet wallet accepts ownership. The wallet must be on this account's network; its signing
 * key is read from the wallet contract, and the signature it returns is checked against that key
 * before anything is sent. Returns the call for `add_owner_of_kind` and the signer.
 */
export async function starknetWalletAcceptance(wallet: InjectedStarknetWallet, chainId: string, account: string, owners: OwnerRecord[], anchor: string) {
  const accounts = (await wallet.request({ type: 'wallet_requestAccounts' })) as string[];
  const walletAddress = accounts?.[0];
  if (!walletAddress) throw new Error(`${wallet.name} gave no account.`);
  const walletChain = (await wallet.request({ type: 'wallet_requestChainId' })) as string;
  if (!sameFelt(walletChain, chainId)) throw new Error(`${wallet.name} is on another network. Switch it to this account's network and try again.`);
  const starkPublicKey = await readStarkPublicKey(provider, walletAddress);
  if (!starkPublicKey) throw new Error(`${wallet.name}'s account does not expose a single signing key, so it cannot be an owner. A wallet with a guardian or several signers is not supported.`);
  const signer = walletOwnerSigner({
    account,
    chainId,
    starkPublicKey,
    walletAddress,
    signTypedData: (data: TypedData) => wallet.request({ type: 'wallet_signTypedData', params: data }) as Promise<string[]>,
    selectedAddress: async () => ((await wallet.request({ type: 'wallet_requestAccounts' })) as string[])[0]!,
  });
  refuseIfOwner(owners, signer, 'This wallet');
  const acceptance = await signNewOwnerWith(signer, account, anchor);
  return { signer, call: addOwnerOfKindCall(account, signer.kind, signer.pubkey, acceptance) };
}

/**
 * An Ethereum wallet accepts ownership through `personal_sign`. Its public key is not known until
 * it signs, so the acceptance signature is what reveals it; the signer checks that the signature
 * came from the selected address. Returns the call for `add_owner_of_kind` and the signer.
 */
export async function ethereumWalletAcceptance(ethereum: Eip1193Provider, account: string, owners: OwnerRecord[], anchor: string) {
  const accounts = (await ethereum.request({ method: 'eth_requestAccounts' })) as string[];
  const address = accounts?.[0];
  if (!address) throw new Error('The Ethereum wallet gave no account.');
  const signer = evmOwnerSigner({ provider: ethereum, address });
  const acceptance = await signNewOwnerWith(signer, account, anchor);
  refuseIfOwner(owners, signer, 'This wallet');
  return { signer, call: addOwnerOfKindCall(account, signer.kind, signer.pubkey, acceptance) };
}

/** Where the account stands with the EIP-191 kind: accepted, proposed (and when it can run), or neither. */
export type Eip191Status =
  | { state: 'unconfigured' }
  | { state: 'accepted' }
  | { state: 'proposed'; opId: string; op: PendingOp; ready: boolean }
  | { state: 'none' };

export async function eip191Status(reader: KamuiReader): Promise<Eip191Status> {
  if (BigInt(await reader.verifierClass(OWNER_KINDS.EIP191_SECP256K1)) !== 0n) return { state: 'accepted' };
  const classHash = eip191Class();
  if (!classHash) return { state: 'unconfigured' };
  const proposal = await reader.verifierProposal(OWNER_KINDS.EIP191_SECP256K1, classHash);
  if (!proposal) return { state: 'none' };
  return { ...proposal, state: 'proposed', ready: proposal.op.validAfter <= Math.floor(Date.now() / 1000) };
}

export const proposeEip191Call = (account: string) => proposeVerifierClassCall(account, OWNER_KINDS.EIP191_SECP256K1, eip191Class()!);
export const executeEip191Call = (account: string, opId: string) => executeVerifierClassCall(account, opId, OWNER_KINDS.EIP191_SECP256K1, eip191Class()!);

/** "in 47 hours", "in 3 minutes", "now". */
export function inWords(validAfter: number): string {
  const seconds = validAfter - Math.floor(Date.now() / 1000);
  if (seconds <= 0) return 'now';
  if (seconds < 3600) return `in ${Math.max(1, Math.ceil(seconds / 60))} minutes`;
  return `in ${Math.ceil(seconds / 3600)} hours`;
}

export const TIMELOCK_HOURS = VERIFIER_TIMELOCK_SECONDS / 3600;
