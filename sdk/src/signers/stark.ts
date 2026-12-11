import { ec, typedData as snip12, type TypedData } from 'starknet';
import { sameFelt, shortStringText, signHash, toHex } from '../utils.js';
import { OWNER_KINDS, type OwnerSigner } from './envelope.js';

export const STARK_ORDER = 0x800000000000010ffffffffffffffffb781126dcae7b2321e66a241adc64d2fn;

/** A device key: the Stark curve, payload `[r, s]`. The same signature the account accepts untagged. */
export function starkOwnerSigner(privateKey: string): OwnerSigner {
  const publicKey = ec.starkCurve.getStarkKey(privateKey);
  return {
    kind: OWNER_KINDS.STARK,
    pubkey: [publicKey],
    async sign(messageHash) {
      return signHash(messageHash, privateKey);
    },
  };
}

/** The chain id as the short string SNIP-12 wants (`SN_MAIN`), from either form. */
export function chainIdName(chainId: string): string {
  return chainId.startsWith('0x') ? shortStringText(chainId) : chainId;
}

/**
 * What a Starknet wallet signs to act for the Kamui `account`: `Approval { Wallet, Hash }` under
 * the domain `{ Kamui, 1, chainId, 1 }`. The wallet hashes it for its own address; the verifier
 * recomputes it with the pubkey's `signer_account`. See contracts/src/signer/snip12.cairo.
 */
export function approvalTypedData(chainId: string, account: string, messageHash: string): TypedData {
  return {
    types: {
      StarknetDomain: [
        { name: 'name', type: 'shortstring' },
        { name: 'version', type: 'shortstring' },
        { name: 'chainId', type: 'shortstring' },
        { name: 'revision', type: 'shortstring' },
      ],
      Approval: [
        { name: 'Wallet', type: 'ContractAddress' },
        { name: 'Hash', type: 'felt' },
      ],
    },
    primaryType: 'Approval',
    domain: { name: 'Kamui', version: '1', chainId: chainIdName(chainId), revision: '1' },
    message: { Wallet: toHex(account), Hash: toHex(messageHash) },
  };
}

/** Whether `[r, s]` is `publicKey`'s Stark signature of `messageHash`. `publicKey` is the x coordinate the account stores. */
export function verifyStarkSignature(messageHash: string, r: string, s: string, publicKey: string): boolean {
  const signature = new ec.starkCurve.Signature(BigInt(r), BigInt(s));
  const x = BigInt(publicKey).toString(16).padStart(64, '0');
  for (const prefix of ['02', '03']) {
    try {
      if (ec.starkCurve.verify(signature, messageHash, prefix + x)) return true;
    } catch {
      // not a point with this parity
    }
  }
  return false;
}

/**
 * `[r, s]` out of what a wallet's `wallet_signTypedData` returns, verified against `publicKey`:
 * a bare `[r, s]`, or the `[1, 0, pubkey, r, s]` a single-signer Argent or Ready account returns.
 * Anything else (a guardian's second signature, a hardware signer) is refused: the verifier needs
 * exactly one Stark signature from the registered key.
 */
export function normalizeWalletSignature(signature: readonly string[], messageHash: string, publicKey: string): [string, string] {
  let pair: [string, string] | null = null;
  if (signature.length === 2) pair = [toHex(signature[0]!), toHex(signature[1]!)];
  else if (signature.length === 5 && sameFelt(signature[0]!, 1) && sameFelt(signature[1]!, 0) && sameFelt(signature[2]!, publicKey)) {
    pair = [toHex(signature[3]!), toHex(signature[4]!)];
  }
  if (!pair) throw new Error(`signers: a wallet signature of ${signature.length} felts is not supported; one Stark signer is needed`);
  for (const felt of pair) if (BigInt(felt) <= 0n || BigInt(felt) >= STARK_ORDER) throw new Error('signers: wallet signature out of range');
  if (!verifyStarkSignature(messageHash, pair[0], pair[1], publicKey)) throw new Error('signers: the wallet signature does not verify under the registered key');
  return pair;
}

/**
 * A Starknet wallet (Ready, Braavos) as an owner: pubkey `[stark_pubkey, wallet_address]`, payload
 * `[r, s]` over the Approval typed data. `signTypedData` is the app's `wallet_signTypedData`;
 * `selectedAddress`, when given, is checked against `walletAddress` before and after signing.
 */
export function walletOwnerSigner(args: {
  account: string;
  chainId: string;
  starkPublicKey: string;
  walletAddress: string;
  signTypedData: (data: TypedData) => Promise<string[]>;
  selectedAddress?: () => Promise<string>;
}): OwnerSigner {
  const assertSelected = async () => {
    if (!args.selectedAddress) return;
    const selected = await args.selectedAddress();
    if (!sameFelt(selected, args.walletAddress)) throw new Error('signers: the wallet has another account selected');
  };
  return {
    kind: OWNER_KINDS.STARK_SNIP12,
    pubkey: [toHex(args.starkPublicKey), toHex(args.walletAddress)],
    async sign(messageHash) {
      await assertSelected();
      const data = approvalTypedData(args.chainId, args.account, messageHash);
      const signature = await args.signTypedData(data);
      await assertSelected();
      const approvalHash = snip12.getMessageHash(data, args.walletAddress);
      return normalizeWalletSignature(signature, approvalHash, args.starkPublicKey);
    },
  };
}

/**
 * The Stark public key a Starknet wallet account signs with, read from the wallet contract:
 * `get_owner` (Argent and Ready), then `get_public_key` (Braavos, OpenZeppelin), then the older
 * `getPublicKey`. Null when none answers with one non-zero felt, which is the case for a wallet
 * with several signers; such a wallet cannot be an owner (see `normalizeWalletSignature`).
 */
export async function readStarkPublicKey(provider: { callContract(call: { contractAddress: string; entrypoint: string; calldata?: string[] }): Promise<string[]> }, walletAddress: string): Promise<string | null> {
  for (const entrypoint of ['get_owner', 'get_public_key', 'getPublicKey']) {
    try {
      const answer = await provider.callContract({ contractAddress: walletAddress, entrypoint, calldata: [] });
      if (answer.length === 1 && BigInt(answer[0]!) !== 0n) return toHex(answer[0]!);
    } catch {
      // not this interface
    }
  }
  return null;
}
