/**
 * Read-only helper: fetch a Cloud KMS k1 public key (with metadata and CRC32C checks) and derive the
 * KmsK1Admin constructor calldata and counterfactual account address. No signing, RPC or broadcast.
 */
import { hash } from 'starknet';
import { KmsK1Signer, type K1Provider } from './signer';
import { gcpKmsProvider } from './gcp-kms';

const FIELD = (1n << 251n) + 17n * (1n << 192n) + 1n;
export interface GcpAdminKey {
  publicKey: string; constructorCalldata: string[]; classHash: string; salt: string; accountAddress: string;
}
function felt(value: string, nonzero: boolean): string {
  if (!/^(?:0x[0-9a-fA-F]{1,64}|0|[1-9][0-9]{0,77})$/.test(value)) throw new Error('KMS_CONFIG_INVALID');
  const n = BigInt(value);
  if (n >= FIELD || (nonzero && n === 0n)) throw new Error('KMS_CONFIG_INVALID');
  return `0x${n.toString(16)}`;
}
export async function describeGcpAdminKey(provider: K1Provider, classHash: string, salt: string): Promise<GcpAdminKey> {
  const publicKey = await provider.publicKey();
  const klass = felt(classHash, true), addressSalt = felt(salt, false);
  // Placeholder account: only constructorCalldata() is used, which needs no account address.
  const signer = new KmsK1Signer(provider, { keyId: provider.keyId, publicKey, accountAddress: '0x1',
    classHash: klass, maxFeeFri: 1n, approve: async () => false });
  const constructorCalldata = signer.constructorCalldata();
  const accountAddress = hash.calculateContractAddressFromHash(addressSalt, klass, constructorCalldata, 0);
  return { publicKey, constructorCalldata, classHash: klass, salt: addressSalt, accountAddress };
}
async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 7 || args[0] !== 'describe' || args[1] !== '--key-version'
    || args[3] !== '--class-hash' || args[5] !== '--salt') throw new Error('OPERATOR_USAGE');
  const provider = gcpKmsProvider(args[2], { quotaProject: process.env.KAMUI_GCP_QUOTA_PROJECT || undefined });
  console.log(JSON.stringify(await describeGcpAdminKey(provider, args[4], args[6]), null, 2));
}
if (import.meta.main) main().catch(error => {
  const message = error instanceof Error && /^(?:KMS|OPERATOR)_[A-Z_]+$/.test(error.message) ? error.message : 'OPERATOR_FAILED';
  console.error(message); process.exitCode = 1;
});
