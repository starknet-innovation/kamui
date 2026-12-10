import type { RpcProvider, TypedData } from 'starknet';
import { KamuiReader, ownerSignTypedDataWith, walletOwnerSigner, type OwnerSigner } from '@starknetfoundation/kamui-sdk';

// The injected wallet object (get-starknet), reduced to what the signer needs.
type InjectedWallet = { request: (call: { type: string; params?: unknown }) => Promise<unknown> };

// A Starknet wallet (Ready, Braavos) that owns `account` with `starkPublicKey` from `walletAddress`.
export function walletOwner(wallet: InjectedWallet, chainId: string, account: string, starkPublicKey: string, walletAddress: string): OwnerSigner {
  return walletOwnerSigner({
    account,
    chainId,
    starkPublicKey,
    walletAddress,
    signTypedData: (data: TypedData) => wallet.request({ type: 'wallet_signTypedData', params: data }) as Promise<string[]>,
    // Checked against walletAddress before and after signing: a switch mid-flow is refused.
    selectedAddress: async () => ((await wallet.request({ type: 'wallet_requestAccounts' })) as string[])[0]!,
  });
}

// The wallet signs a message as the Kamui account; `is_valid_signature` accepts the envelope.
export async function signAsWallet(provider: RpcProvider, account: string, signer: OwnerSigner, typedData: TypedData): Promise<string[]> {
  const slot = await new KamuiReader(provider, account).ownerSlot(signer.kind, signer.pubkey);
  if (slot === null) throw new Error('this wallet is no longer an owner');
  return ownerSignTypedDataWith(typedData, account, signer, slot);
}
