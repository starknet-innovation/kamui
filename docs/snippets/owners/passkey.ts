import type { Call, RpcProvider } from 'starknet';
import {
  KamuiReader,
  addOwnerOfKindCall,
  createOwnerAccount,
  ownerOutsideExecutionWith,
  passkeyOwnerSigner,
  registerPasskey,
  signNewOwnerWith,
  type OwnerSigner,
} from '@starknetfoundation/kamui-sdk';

// A device that already signs for `account` registers a passkey and prepares the call that adds it.
export async function addPasskeyOwner(provider: RpcProvider, account: string) {
  const reader = new KamuiReader(provider, account);
  const passkey = await registerPasskey({ rpId: location.hostname, rpName: 'Kamui', account, label: 'Kamui' });
  const signer = passkeyOwnerSigner({
    credentialId: passkey.credentialId,
    publicKey: passkey.publicKey,
    rpId: location.hostname,
    origin: location.origin,
  });

  // The new owner accepts over the current anchor. The call is sent by the account itself, signed by
  // an existing owner (ownerOutsideExecution for a device key, ownerOutsideExecutionWith for any kind).
  const acceptance = await signNewOwnerWith(signer, account, await reader.ownersAnchor());
  const add = addOwnerOfKindCall(account, signer.kind, signer.pubkey, acceptance);
  return { signer, add };
}

// The passkey then acts as an owner: a sponsored call, or a self-paid one. One prompt each.
export async function actAsPasskey(provider: RpcProvider, chainId: string, account: string, signer: OwnerSigner, calls: Call[]) {
  const reader = new KamuiReader(provider, account);
  const slot = await reader.ownerSlot(signer.kind, signer.pubkey); // read right before signing, never cached
  if (slot === null) throw new Error('this passkey is no longer an owner');

  const executeBefore = Math.floor(Date.now() / 1000) + 600;
  const sponsored = await ownerOutsideExecutionWith({ chainId, account, calls, signer, slot, window: { executeBefore } });

  const owned = createOwnerAccount({ provider, address: account, owner: signer, slot });
  const { transaction_hash } = await owned.execute(calls);
  return { sponsored, transaction_hash };
}
