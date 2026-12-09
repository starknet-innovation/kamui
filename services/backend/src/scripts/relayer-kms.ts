// Operator tool for the Cloud KMS relayer account (RELAYER_SIGNER=gcp-kms). See README, "Relayer signer".
//
//   bun run relayer:kms describe [--key-version <full version>] [--class-hash 0x..] [--salt 0x..]
//   bun run relayer:kms deploy   [--key-version <full version>] [--class-hash 0x..] [--salt 0x..] [--yes] [--allow-mainnet]
//
// describe: reads the KMS public key (algorithm/HSM/enabled/CRC32C checked) and prints the OZ
//   EthAccountUpgradeable constructor calldata and the counterfactual account address. No RPC.
// deploy: on RPC_URL's chain (Sepolia only unless --allow-mainnet), estimates the DEPLOY_ACCOUNT
//   fee with the signature validated by the account class, prints the maximum fee and the account's
//   STRK balance, and sends only with --yes. The address must be funded first (by the operator).
//
// The key version comes from --key-version or RELAYER_KMS_KEY_VERSION. Credentials: --token-source
// gcloud (default; your `gcloud auth` login), adc (application default credentials) or metadata
// (on a Google Cloud host). Tokens and signatures are never printed.
import { Account, constants, hash, uint256, type RpcProvider } from 'starknet';
import { shortStringFelt, shortStringText } from '../short-string';
import { makeProvider } from '../env';
import { gcloudTokenSource, gcpSecp256k1Kms, metadataTokenSource, type Secp256k1Kms, type TokenSource } from '../kms/gcp-kms';
import { GcpKmsEthSigner, ozEthPublicKeyCalldata } from '../kms/gcp-kms-signer';
import { parseRelayerKeyVersion } from '../kms/relayer-signer';

/**
 * OpenZeppelin Contracts for Cairo v3.0.0 EthAccountUpgradeable (cairo 2.13.1), from OZ's
 * docs/modules/ROOT/pages/utils/_class_hashes.adoc at v3.0.0. Checked with `starknet_getClass`
 * on public Sepolia and mainnet RPC nodes (declared on both; ABI has get_public_key and a
 * Secp256k1Point constructor). The v4.0.x hash (0x0216f677...a878) was not declared on either.
 */
export const OZ_ETH_ACCOUNT_CLASS_HASH = '0x0b5bcc16b8b0d86c24996e22206f6071bb8d7307837a02720f0ce2fa1b3d7c';
/** Default address salt: the short string "kamui-relayer". */
export const DEFAULT_RELAYER_SALT = shortStringFelt('kamui-relayer');
/** STRK, the V3 fee token (same address on Sepolia and mainnet). */
const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const FIELD = (1n << 251n) + 17n * (1n << 192n) + 1n;

function felt(value: string, nonzero: boolean): string {
  if (!/^(?:0x[0-9a-fA-F]{1,64}|0|[1-9][0-9]{0,77})$/.test(value)) throw new Error('OPERATOR_USAGE');
  const n = BigInt(value);
  if (n >= FIELD || (nonzero && n === 0n)) throw new Error('OPERATOR_USAGE');
  return `0x${n.toString(16)}`;
}

export interface RelayerDescription {
  publicKey: string; constructorCalldata: string[]; classHash: string; salt: string; address: string;
}

export async function describeRelayer(kms: Pick<Secp256k1Kms, 'describe'>, classHash = OZ_ETH_ACCOUNT_CLASS_HASH, salt = DEFAULT_RELAYER_SALT): Promise<RelayerDescription> {
  const { publicKey } = await kms.describe();
  const constructorCalldata = ozEthPublicKeyCalldata(publicKey);
  const klass = felt(classHash, true), addressSalt = felt(salt, false);
  const address = hash.calculateContractAddressFromHash(addressSalt, klass, constructorCalldata, 0);
  return { publicKey, constructorCalldata, classHash: klass, salt: addressSalt, address };
}

type Args = { command: 'describe' | 'deploy'; keyVersion: string; classHash: string; salt: string; yes: boolean; allowMainnet: boolean; tokenSource: 'gcloud' | 'adc' | 'metadata' };

export function parseArgs(argv: string[], env: Record<string, string | undefined> = process.env): Args {
  const [command, ...rest] = argv;
  if (command !== 'describe' && command !== 'deploy') throw new Error('OPERATOR_USAGE');
  const args: Args = { command, keyVersion: env.RELAYER_KMS_KEY_VERSION ?? '', classHash: OZ_ETH_ACCOUNT_CLASS_HASH, salt: DEFAULT_RELAYER_SALT, yes: false, allowMainnet: false, tokenSource: 'gcloud' };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]!;
    const value = () => { const v = rest[++i]; if (v === undefined) throw new Error('OPERATOR_USAGE'); return v; };
    if (flag === '--key-version') args.keyVersion = value();
    else if (flag === '--class-hash') args.classHash = felt(value(), true);
    else if (flag === '--salt') args.salt = felt(value(), false);
    else if (flag === '--token-source') {
      const v = value();
      if (v !== 'gcloud' && v !== 'adc' && v !== 'metadata') throw new Error('OPERATOR_USAGE');
      args.tokenSource = v;
    } else if (flag === '--yes' && command === 'deploy') args.yes = true;
    else if (flag === '--allow-mainnet' && command === 'deploy') args.allowMainnet = true;
    else throw new Error('OPERATOR_USAGE');
  }
  args.keyVersion = parseRelayerKeyVersion(args.keyVersion);
  return args;
}

const fri = (n: bigint) => `${n} fri (${Number(n) / 1e18} STRK)`;

async function deploy(args: Args, kms: Secp256k1Kms, provider: RpcProvider): Promise<void> {
  const chainId = await provider.getChainId();
  const allowed = [constants.StarknetChainId.SN_SEPOLIA, ...(args.allowMainnet ? [constants.StarknetChainId.SN_MAIN] : [])];
  if (!allowed.some((id) => BigInt(id) === BigInt(chainId))) throw new Error(BigInt(chainId) === BigInt(constants.StarknetChainId.SN_MAIN) ? 'OPERATOR_MAINNET_REFUSED' : 'OPERATOR_CHAIN_REFUSED');
  const d = await describeRelayer(kms, args.classHash, args.salt);
  console.log(JSON.stringify({ chain: shortStringText(chainId), ...d }, null, 2));
  if (await provider.getClassHashAt(d.address).then(() => true, () => false)) { console.log('Already deployed; nothing to do.'); return; }
  await provider.getClassByHash(d.classHash).catch(() => { throw new Error('OPERATOR_CLASS_NOT_DECLARED'); });

  const signer = new GcpKmsEthSigner(kms, { publicKey: d.publicKey, accountAddress: d.address, chainId, deployAccount: { classHash: d.classHash } });
  const account = new Account({ provider, address: d.address, signer, cairoVersion: '1' });
  const payload = { classHash: d.classHash, addressSalt: d.salt, constructorCalldata: d.constructorCalldata, contractAddress: d.address };
  // skipValidate: false runs the account's __validate_deploy__ on a KMS-signed query transaction.
  const estimate = await account.estimateAccountDeployFee(payload, { skipValidate: false, tip: 0n });
  const bounds = estimate.resourceBounds;
  const maxFee = Object.values(bounds).reduce((sum, b) => sum + BigInt(b.max_amount) * BigInt(b.max_price_per_unit), 0n);
  const balanceWords = await provider.callContract({ contractAddress: STRK, entrypoint: 'balance_of', calldata: [d.address] });
  const balance = uint256.uint256ToBN({ low: balanceWords[0]!, high: balanceWords[1]! });
  console.log(`Maximum fee: ${fri(maxFee)}\nSTRK balance of ${d.address}: ${fri(balance)}`);
  if (balance < maxFee) throw new Error('OPERATOR_ACCOUNT_UNFUNDED');
  if (!args.yes) { console.log('Not sent. Re-run with --yes to sign this DEPLOY_ACCOUNT with KMS and send it.'); return; }
  const { transaction_hash } = await account.deployAccount(payload, { resourceBounds: bounds, tip: 0n });
  console.log(`DEPLOY_ACCOUNT ${transaction_hash}`);
  await provider.waitForTransaction(transaction_hash);
  console.log(`Deployed. Set RELAYER_ADDRESS=${d.address} with RELAYER_SIGNER=gcp-kms.`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const token: TokenSource = args.tokenSource === 'metadata' ? metadataTokenSource() : gcloudTokenSource(args.tokenSource);
  const kms = gcpSecp256k1Kms(args.keyVersion, { token });
  if (args.command === 'describe') console.log(JSON.stringify(await describeRelayer(kms, args.classHash, args.salt), null, 2));
  else await deploy(args, kms, makeProvider());
}

if (import.meta.main) main().catch((error) => {
  const message = error instanceof Error && /^(?:KMS|OPERATOR|RELAYER)_[A-Z_]+$/.test(error.message) ? error.message : 'OPERATOR_FAILED';
  console.error(message === 'OPERATOR_USAGE'
    ? 'usage: relayer-kms.ts describe|deploy [--key-version <projects/../cryptoKeyVersions/N>] [--class-hash 0x..] [--salt 0x..] [--token-source gcloud|adc|metadata] [--yes] [--allow-mainnet]'
    : message);
  process.exitCode = 1;
});
