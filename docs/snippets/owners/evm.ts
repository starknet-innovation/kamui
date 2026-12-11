import type { RpcProvider } from 'starknet';
import { KamuiReader, OWNER_KINDS, addOwnerOfKindCall, evmOwnerSigner, signNewOwnerWith, type Eip1193Provider } from '@starknetfoundation/kamui-sdk';

// MetaMask, Rabby or Coinbase Wallet becomes an owner of `account` through `personal_sign`.
// The wallet's public key is not known up front: the acceptance signature reveals it.
export async function addEthereumOwner(provider: RpcProvider, account: string, ethereum: Eip1193Provider) {
  const reader = new KamuiReader(provider, account);
  if (BigInt(await reader.verifierClass(OWNER_KINDS.EIP191_SECP256K1)) === 0n) {
    throw new Error('This account does not accept EIP-191 Ethereum wallet signatures.');
  }
  const [address] = (await ethereum.request({ method: 'eth_requestAccounts' })) as string[];
  const signer = evmOwnerSigner({ provider: ethereum, address: address! });
  const acceptance = await signNewOwnerWith(signer, account, await reader.ownersAnchor());
  // After the first signature, `pubkey` is the recovered point and `publicKey()` its coordinates.
  return addOwnerOfKindCall(account, signer.kind, signer.pubkey, acceptance);
}
