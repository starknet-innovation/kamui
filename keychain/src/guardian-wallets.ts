// The wallets in this browser as guardians: which guardians are here, and their approvals.
import {
  evmOwnerSigner,
  OWNER_KINDS,
  ownerKey,
  readStarkPublicKey,
  signGuardianApprovalWith,
  walletOwnerSigner,
  type GuardianApproval,
  type GuardianRecord,
  type OwnerSigner,
} from '../../sdk/src';
import type { TypedData } from 'starknet';
import { isolate } from './bidi';
import { provider } from './context';
import { t } from './i18n';
import { sameFelt } from './ui';
import { ethereumProvider, starknetWallets, type InjectedStarknetWallet } from './wallets';

export type Present = { guardian: GuardianRecord; signer: OwnerSigner; label: string };

/** The guardian with this key, if the account has it. */
const guardianOf = (guardians: GuardianRecord[], kind: string, pubkey: readonly string[]) =>
  guardians.find((g) => sameFelt(g.kind, kind) && sameFelt(ownerKey(g.kind, g.pubkey), ownerKey(kind, [...pubkey])));

const starknetSigner = (
  wallet: InjectedStarknetWallet,
  account: string,
  chainId: string,
  address: string,
  starkPublicKey: string,
) =>
  walletOwnerSigner({
    account,
    chainId,
    starkPublicKey,
    walletAddress: address,
    signTypedData: (data: TypedData) =>
      wallet.request({ type: 'wallet_signTypedData', params: data }) as Promise<string[]>,
  });

/** The guardian a Starknet wallet extension can sign for, if it is one. Throws when the wallet is not usable. */
async function starknetGuardian(
  wallet: InjectedStarknetWallet,
  account: string,
  chainId: string,
  guardians: GuardianRecord[],
): Promise<Present | null> {
  const [address] = (await wallet.request({ type: 'wallet_requestAccounts' })) as string[];
  if (!address || !sameFelt((await wallet.request({ type: 'wallet_requestChainId' })) as string, chainId)) return null;
  const starkPublicKey = await readStarkPublicKey(provider, address);
  if (!starkPublicKey) return null;
  const guardian = guardianOf(guardians, OWNER_KINDS.STARK_SNIP12, [starkPublicKey, address]);
  return guardian
    ? {
        guardian,
        label: t.walletLabel(isolate(wallet.name)),
        signer: starknetSigner(wallet, account, chainId, address, starkPublicKey),
      }
    : null;
}

/** The same for the Ethereum wallet. */
async function ethereumGuardian(account: string, guardians: GuardianRecord[]): Promise<Present | null> {
  const ethereum = ethereumProvider();
  if (!ethereum || !guardians.some((g) => sameFelt(g.kind, OWNER_KINDS.EIP191_SECP256K1))) return null;
  const [address] = (await ethereum.request({ method: 'eth_requestAccounts' })) as string[];
  if (!address) return null;
  const signer = evmOwnerSigner({ provider: ethereum, address });
  // The key is only known from a signature: sign a statement bound to the account once.
  await signer.sign(account);
  const guardian = guardianOf(guardians, signer.kind, signer.pubkey);
  return guardian ? { guardian, label: t.kindEthereumWallet, signer } : null;
}

/** The guardians of `account` this browser can sign for. A wallet that is not usable here is passed over. */
export async function presentGuardians(
  account: string,
  chainId: string,
  guardians: GuardianRecord[],
): Promise<Present[]> {
  const present: Present[] = [];
  const add = (found: Present | null) => {
    // Two extensions can expose the same account: one guardian is one approval and one weight.
    if (found && !present.some((p) => p.guardian.id === found.guardian.id)) present.push(found);
  };
  for (const wallet of await starknetWallets())
    add(await starknetGuardian(wallet, account, chainId, guardians).catch(() => null));
  add(await ethereumGuardian(account, guardians).catch(() => null));
  return present;
}

type Request = { account: string; chainId: string; recoveryHash: string; guardians: GuardianRecord[] };

/** One guardian's approval with the wallet they chose, or the reason that wallet cannot give it. */
export async function approveWithStarknet(
  wallet: InjectedStarknetWallet,
  { account, chainId, recoveryHash, guardians }: Request,
): Promise<GuardianApproval> {
  const name = isolate(wallet.name);
  const [address] = (await wallet.request({ type: 'wallet_requestAccounts' })) as string[];
  if (!address) throw new Error(t.walletGaveNoAccount(name));
  if (!sameFelt((await wallet.request({ type: 'wallet_requestChainId' })) as string, chainId))
    throw new Error(t.walletOnOtherNetwork(name));
  const starkPublicKey = await readStarkPublicKey(provider, address);
  const guardian = starkPublicKey && guardianOf(guardians, OWNER_KINDS.STARK_SNIP12, [starkPublicKey, address]);
  if (!guardian) throw new Error(t.notAGuardian);
  const signer = starknetSigner(wallet, account, chainId, address, starkPublicKey);
  return { guardianId: guardian.id, signature: await signGuardianApprovalWith(signer, recoveryHash) };
}

/** The same with an Ethereum wallet. Its key is known from the approval itself, so it signs once. */
export async function approveWithEthereum({ recoveryHash, guardians }: Request): Promise<GuardianApproval> {
  const ethereum = ethereumProvider();
  const [address] = ((await ethereum?.request({ method: 'eth_requestAccounts' })) ?? []) as string[];
  if (!ethereum || !address) throw new Error(t.ethereumGaveNoAccount);
  const signer = evmOwnerSigner({ provider: ethereum, address });
  const signature = await signGuardianApprovalWith(signer, recoveryHash);
  const guardian = guardianOf(guardians, signer.kind, signer.pubkey);
  if (!guardian) throw new Error(t.notAGuardian);
  return { guardianId: guardian.id, signature };
}
