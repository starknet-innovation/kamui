import {
  addOwnerOfKindCall,
  bytesToHex,
  fromBase64Url,
  ownerKey,
  passkeyOwnerSigner,
  registerPasskey,
  removeOwnerCall,
  signNewOwnerWith,
  toBase64Url,
  type OwnerRecord,
} from '../../sdk/src';
import { sameFelt } from '../../sdk/src/utils';
import { isSameOwner, rpId, type Signing } from './owner';
import { loadKnownPasskeys, saveKnownPasskeys, saveLogin, type AccountRecord, type KnownPasskey } from './vault';
import { short } from './explain';
import type { HomeAccount } from './home-controller';

/**
 * Adds a passkey as an owner. With `retire`, the device key given (this device's own) leaves the
 * account in the same transaction, and this device signs as the passkey from then on: an account
 * created with a Google or Apple sign-in ends up owned by the passkey alone, with no private key
 * in browser storage. The transaction is one outside execution, so the account is never left
 * without an owner, and nothing is written to the vault until the account shows the change.
 */
export async function addPasskey(page: HomeAccount, status: (text: string) => void, retire?: string): Promise<void> {
  const { signing, record, reader, owners, anchor, actions } = page;
  const known = await loadKnownPasskeys();
  // The authenticator first, straight from the click: some browsers want the gesture.
  const passkey = await registerPasskey({
    rpId: rpId(),
    rpName: 'Kamui',
    account: record.account,
    label: `Kamui ${short(record.account)}`,
    excludeCredentialIds: passkeysToExclude(signing, record, owners, known).map(fromBase64Url),
  });
  const signer = passkeyOwnerSigner({
    credentialId: passkey.credentialId,
    publicKey: passkey.publicKey,
    rpId: rpId(),
    origin: location.origin,
  });
  const key = ownerKey(signer.kind, signer.pubkey);
  if (owners.some((owner) => sameFelt(ownerKey(owner.kind, owner.pubkey), key)))
    throw new Error('This passkey is already an owner of your account.');
  if (passkey.discoverable === false) {
    status('');
    throw new Error(
      'Your authenticator made a passkey that cannot sign you in on another device. Nothing was added. Try another authenticator, or a password manager that syncs passkeys.',
    );
  }
  status('The passkey accepts ownership…');
  const acceptance = await signNewOwnerWith(signer, record.account, anchor);
  status(retire ? 'Adding the passkey and retiring this device key…' : 'Adding the passkey to your account…');
  const calls = [addOwnerOfKindCall(record.account, signer.kind, signer.pubkey, acceptance)];
  if (retire) calls.push(removeOwnerCall(record.account, retire));
  await actions.send(
    calls,
    retire
      ? 'Done: this device now signs with the passkey, and its old key was removed from your account.'
      : 'Passkey added to your account.',
    async () => {
      if ((await reader.ownerSlot(signer.kind, signer.pubkey)) === null)
        throw new Error(
          'The passkey was sent but the account does not show it. If another device changed your account meanwhile, try again.',
        );
    },
  );
  const publicKey = { x: bytesToHex(passkey.publicKey.x), y: bytesToHex(passkey.publicKey.y) };
  if (retire) {
    // The two calls were one transaction, so the device key is gone if the passkey is there. Keep
    // the account and its recovery file; only who signs changes.
    await saveLogin(
      { kind: 'WEBAUTHN_P256', credentialId: toBase64Url(passkey.credentialId), publicKey, signCount: 0 },
      record,
    );
  }
  const credentialId = toBase64Url(passkey.credentialId);
  await saveKnownPasskeys([
    ...known.filter((entry) => entry.credentialId !== credentialId),
    { account: record.account, credentialId, publicKey },
  ]).catch(() => {});
}

/**
 * The credentials a new registration for `record.account` must not create over: an authenticator
 * that keeps one passkey per site and user would replace them. Always the passkey this device
 * signs as (a device that signed in with a synced passkey has no record of it), and the passkeys
 * this device added to this account. Passkeys it added to other accounts are left out: they have
 * another user handle, and excluding them would refuse the registration. A record from before the
 * account was kept counts if the account lists its key as an owner.
 */
function passkeysToExclude(
  signing: Signing,
  record: AccountRecord,
  owners: OwnerRecord[],
  known: KnownPasskey[],
): string[] {
  const listed = (entry: KnownPasskey) => {
    try {
      return owners.some((owner) =>
        isSameOwner(
          { kind: 'WEBAUTHN_P256', credentialId: entry.credentialId, publicKey: entry.publicKey, signCount: 0 },
          owner.kind,
          owner.pubkey,
        ),
      );
    } catch {
      return false;
    }
  };
  const ids = known
    .filter((entry) => (entry.account === undefined ? listed(entry) : sameFelt(entry.account, record.account)))
    .map((entry) => entry.credentialId);
  if (signing.owner.kind === 'WEBAUTHN_P256') ids.push(signing.owner.credentialId);
  return [...new Set(ids)];
}
