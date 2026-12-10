// "Sign in with a Starknet wallet": where browser proving is off (Starknet mainnet), a Starknet
// wallet that already owns the account (STARK_SNIP12) gives this browser a key of its own.
//
// 1. The user picks a wallet and types the account address. Everything is read and checked
//    (wallet-owner.ts) before the wallet is asked to sign anything.
// 2. The page says what will happen: the account, the key being added, every session ending.
// 3. The new device key signs its acceptance; the wallet signs one outside execution calling
//    `add_owner_of_kind` on the account; the keychain hands it to /wallet/sponsor.
// 4. Once the device key is an owner on chain, it is saved and the user is signed in.
import { KamuiReader, OWNER_KINDS, addOwnerOfKindCall, newKeyPair, ownerOutsideExecutionWith, signNewOwner, sponsor, walletOwnerSigner } from '../../sdk/src';
import type { TypedData } from 'starknet';
import { config, provider } from './context';
import { storedStarkOwner } from './owner';
import { button, el, sameFelt, short, show, status } from './ui';
import { saveLogin } from './vault';
import { checkWalletOwnership } from './wallet-owner';
import { starknetWallets, type InjectedStarknetWallet } from './wallets';

type Resume = () => Promise<void>;

/** The outside execution's window: as the account page's own changes (home.ts). */
const WINDOW_SECONDS = 600;

export async function showWalletSignIn(resume: Resume, back: () => void) {
  const wallets = await starknetWallets();
  const input = el('input');
  input.id = 'wallet-account';
  input.placeholder = '0x…';
  input.autocomplete = 'off';
  input.spellcheck = false;
  const label = el('label', 'Your Kamui account address');
  label.htmlFor = input.id;
  const nodes: Node[] = [
    el('h2', 'Sign in with a Starknet wallet'),
    el('p', 'A Starknet wallet (Ready, Braavos) that is already an owner of your Kamui account can add a key for this browser. Enter the address of your Kamui account, not the wallet\'s own address.', 'note'),
    label,
    input,
  ];
  if (wallets.length === 0) nodes.push(el('p', 'No Starknet wallet was found in this browser. Install or unlock one, then reload this page.', 'error'));
  for (const wallet of wallets) nodes.push(button(`Continue with ${wallet.name}`, () => prepare(wallet, input.value, resume, back), true));
  nodes.push(button('Back', () => back()));
  show(...nodes);
}

async function prepare(wallet: InjectedStarknetWallet, accountText: string, resume: Resume, back: () => void) {
  status(`Asking ${wallet.name} for its account…`);
  const accounts = (await wallet.request({ type: 'wallet_requestAccounts' })) as string[];
  const walletAddress = accounts?.[0];
  if (!walletAddress) throw new Error(`${wallet.name} gave no account.`);
  const chainId = await provider.getChainId();
  const walletChain = (await wallet.request({ type: 'wallet_requestChainId' })) as string;
  if (!sameFelt(walletChain, chainId)) throw new Error(`${wallet.name} is on another network. Switch it to Starknet ${config.chain === 'SN_MAIN' ? 'mainnet' : 'Sepolia'} and try again.`);
  status('Checking that the wallet owns this account…');
  const owned = await checkWalletOwnership({ provider, account: accountText, walletAddress, walletName: wallet.name, classHash: config.classHash });
  status('');
  const device = newKeyPair();
  show(
    el('h2', 'Add a key for this browser?'),
    el('p', `Account: ${owned.account}`),
    el('p', `Signed by: ${wallet.name} (${walletAddress}), owner in slot ${owned.slot}`),
    el('p', `Key to add: ${device.publicKey}, kept in this browser only`),
    el('p', 'Adding an owner ends every session your apps have, on all your devices. Apps will ask you to approve them again.', 'warn'),
    el('p', `${wallet.name} will ask you to sign one Kamui approval. Kamui pays the network fee.`, 'note'),
    button(`Sign with ${wallet.name}`, () => submit(wallet, walletAddress, chainId, owned.account, owned.starkPublicKey, device, resume), true),
    button('Cancel', () => back()),
  );
}

async function submit(wallet: InjectedStarknetWallet, walletAddress: string, chainId: string, account: string, starkPublicKey: string, device: ReturnType<typeof newKeyPair>, resume: Resume) {
  const reader = new KamuiReader(provider, account);
  const signer = walletOwnerSigner({
    account,
    chainId,
    starkPublicKey,
    walletAddress,
    signTypedData: (data: TypedData) => wallet.request({ type: 'wallet_signTypedData', params: data }) as Promise<string[]>,
    selectedAddress: async () => ((await wallet.request({ type: 'wallet_requestAccounts' })) as string[])[0]!,
  });
  // Read fresh right before signing: the owner set may have moved since the check.
  const [slot, anchor] = await Promise.all([reader.ownerSlot(signer.kind, signer.pubkey), reader.ownersAnchor()]);
  if (slot === null) throw new Error(`${wallet.name} is no longer an owner of this account.`);
  const acceptance = signNewOwner(account, anchor, device.privateKey);
  const add = addOwnerOfKindCall(account, OWNER_KINDS.STARK, [device.publicKey], acceptance);
  status(`Waiting for ${wallet.name}'s signature…`);
  let call;
  try {
    call = await ownerOutsideExecutionWith({ chainId, account, calls: [add], signer, slot, window: { executeBefore: Math.floor(Date.now() / 1000) + WINDOW_SECONDS } });
  } catch (error) {
    status('');
    const message = (error as Error).message;
    if (/signers:/.test(message)) throw new Error(`${wallet.name}'s signature could not be used: ${message.replace(/^signers: /, '')}.`);
    throw new Error(`${wallet.name} did not sign. Nothing was changed.`);
  }
  status('Sending…');
  let tx: string;
  try {
    tx = await sponsor(`${config.apiUrl}/wallet/sponsor`, call);
  } catch (error) {
    status('');
    throw new Error(`Kamui did not send the change (${(error as Error).message.replace(/^sponsor: /, '')}). Nothing was changed; try again later.`);
  }
  status('Waiting for the network…');
  await provider.waitForTransaction(tx);
  if ((await reader.ownerSlot(OWNER_KINDS.STARK, [device.publicKey])) === null) throw new Error(`The change was sent (${short(tx)}) but this browser's key is not an owner. Nothing was saved; try again.`);
  await saveLogin(storedStarkOwner(device), { account, chainId, classHash: config.classHash });
  status('');
  await resume();
}
