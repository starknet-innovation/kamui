// Kamui: which signer the API's relayer account uses.
//
//   RELAYER_SIGNER unset or `key`  -> today's behaviour: RELAYER_PRIVATE_KEY from the secret source.
//   RELAYER_SIGNER=gcp-kms         -> GcpKmsEthSigner over RELAYER_KMS_KEY_VERSION; no private key
//                                     is read, and RELAYER_ADDRESS must be an OZ Eth-signer account.
//   anything else                  -> startup is refused.
//
// With gcp-kms, startup checks (all fail closed):
//   1. the key version is a full version name, EC_SIGN_SECP256K1_SHA256, HSM, ENABLED, generated in
//      KMS, and its public key PEM matches its CRC32C;
//   2. RELAYER_ADDRESS is deployed (an undeployed address cannot pay for anything; a counterfactual
//      address match would also miss a key rotated on chain with `set_public_key`);
//   3. the account's on-chain `get_public_key` is the KMS key.
import { RpcError, type RpcProvider } from 'starknet';
import { GCP_KEY_VERSION, gcpSecp256k1Kms, type Secp256k1Kms } from './gcp-kms';
import { GcpKmsEthSigner, sec1FromOzEthPublicKey } from './gcp-kms-signer';

export type RelayerSignerMode = 'key' | 'gcp-kms';

export function parseRelayerSigner(value: string | undefined): RelayerSignerMode {
  if (value === undefined || value === '' || value === 'key') return 'key';
  if (value === 'gcp-kms') return 'gcp-kms';
  throw new Error('RELAYER_SIGNER_INVALID');
}

export function parseRelayerKeyVersion(value: string | undefined): string {
  if (!value || !GCP_KEY_VERSION.test(value)) throw new Error('RELAYER_KMS_KEY_VERSION_INVALID');
  return value;
}

type AccountReader = Pick<RpcProvider, 'getClassHashAt' | 'callContract'>;

function contractNotFound(error: unknown): boolean {
  if (error instanceof RpcError) return error.code === 20;
  return error instanceof Error && /contract not found/i.test(error.message);
}

/** The relayer account's on-chain key must be the KMS key. Never signs or mutates. */
export async function assertRelayerAccountKey(provider: AccountReader, address: string, publicKey: string, attempts = 3, retryMs = 2_000): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      try { await provider.getClassHashAt(address, 'latest'); }
      catch (error) {
        if (contractNotFound(error)) throw new Error('RELAYER_ACCOUNT_NOT_DEPLOYED');
        throw new Error('RELAYER_ACCOUNT_UNAVAILABLE');
      }
      let result: string[];
      try { result = await provider.callContract({ contractAddress: address, entrypoint: 'get_public_key', calldata: [] }, 'latest'); }
      catch (error) {
        if (contractNotFound(error)) throw new Error('RELAYER_ACCOUNT_NOT_DEPLOYED');
        // A deployed contract without an Eth-signer `get_public_key` (e.g. a Stark-key account).
        if (error instanceof RpcError) throw new Error('RELAYER_ACCOUNT_KEY_MALFORMED');
        throw new Error('RELAYER_ACCOUNT_UNAVAILABLE');
      }
      if (sec1FromOzEthPublicKey(result) !== publicKey.toLowerCase()) throw new Error('RELAYER_PUBLIC_KEY_MISMATCH');
      return;
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'RELAYER_ACCOUNT_UNAVAILABLE' || attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
}

export interface GcpKmsRelayerDeps {
  env: Record<string, string | undefined>;
  provider: AccountReader;
  chainId: string;
  /** Tests inject a fake KMS; production builds the REST client with the metadata-server token. */
  kms?: (keyVersion: string) => Secp256k1Kms;
  retryMs?: number;
}

/** RELAYER_SIGNER=gcp-kms: the checked KMS signer for `new Account(...)`. Reads no private key. */
export async function gcpKmsRelayerSigner(deps: GcpKmsRelayerDeps): Promise<GcpKmsEthSigner> {
  const keyVersion = parseRelayerKeyVersion(deps.env.RELAYER_KMS_KEY_VERSION);
  const address = deps.env.RELAYER_ADDRESS;
  if (!address || !/^0x[0-9a-fA-F]{1,64}$/.test(address) || BigInt(address) === 0n || BigInt(address) >= 1n << 251n)
    throw new Error('RELAYER_ADDRESS_INVALID');
  const kms = (deps.kms ?? ((name: string) => gcpSecp256k1Kms(name)))(keyVersion);
  const { publicKey } = await kms.describe();
  // Validates the point before it is compared with the chain.
  const signer = new GcpKmsEthSigner(kms, { publicKey, accountAddress: address, chainId: deps.chainId });
  await assertRelayerAccountKey(deps.provider, address, publicKey, 3, deps.retryMs ?? 2_000);
  return signer;
}

/** Startup log event for a refused relayer signer; codes only, never key names or values. */
export function relayerStartupEvent(error: unknown): string {
  const code = error instanceof Error ? error.message : '';
  switch (code) {
    case 'RELAYER_SIGNER_INVALID': case 'RELAYER_KMS_KEY_VERSION_INVALID': case 'RELAYER_ADDRESS_INVALID': case 'KMS_CONFIG_INVALID':
      return 'relayer_signer_config_invalid';
    case 'KMS_TOKEN_UNAVAILABLE': case 'KMS_PUBLIC_KEY_UNAVAILABLE':
      return 'relayer_kms_unavailable';
    case 'KMS_KEY_ALGORITHM_INVALID': case 'KMS_KEY_PROTECTION_INVALID': case 'KMS_KEY_NOT_ENABLED': case 'KMS_KEY_IMPORTED':
    case 'KMS_PUBLIC_KEY_INVALID': case 'KMS_INTEGRITY_INVALID':
      return 'relayer_kms_key_invalid';
    case 'RELAYER_ACCOUNT_NOT_DEPLOYED': return 'relayer_kms_account_not_deployed';
    case 'RELAYER_ACCOUNT_UNAVAILABLE': return 'relayer_kms_account_unavailable';
    case 'RELAYER_ACCOUNT_KEY_MALFORMED': return 'relayer_kms_account_not_eth_signer';
    case 'RELAYER_PUBLIC_KEY_MISMATCH': return 'relayer_kms_public_key_mismatch';
    default: return 'relayer_signer_unavailable';
  }
}
