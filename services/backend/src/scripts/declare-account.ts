// Declares the KamuiAccount class
// Stores <CHAIN>_KAMUI_ACCOUNT_CLASS_HASH in backend/deployments.env.

import { Account, config, json } from 'starknet';
import { chainName, env, makeProvider, upsertEnv } from '../env';
import { accountBuildFeatures } from './account-build';

const CONTRACT_DIR = `${import.meta.dir}/../../../../contracts`;
const ARTIFACT = `${CONTRACT_DIR}/target/dev/kamui_KamuiAccount`;
const ENV_FILE = `${import.meta.dir}/../../deployments.env`;

// The class is large (garaga RSA), so declaring it costs tens of STRK. starknet.js caps the fee at
// 1.5x the estimated amount times 1.5x the price, 2.25x in total, and the sender must hold that
// cap. A 10% margin keeps the cap close to the real cost of a one-off declaration.
const margin = { max_amount: 10, max_price_per_unit: 10 };
config.set('resourceBoundsOverhead', { l1_gas: margin, l2_gas: margin, l1_data_gas: margin });

const provider = makeProvider();
const chain = await chainName(provider);

// The account class pins the JwkRegistry per network (contracts/Scarb.toml, social/component.cairo),
// so build the variant for the chain the RPC is on, before anything is declared.
const features = accountBuildFeatures(chain);
const build = Bun.spawnSync(['scarb', 'build', ...features], { cwd: CONTRACT_DIR, stdout: 'inherit', stderr: 'inherit' });
if (build.exitCode !== 0) process.exit(build.exitCode);

const owner = new Account({ provider, address: env('OWNER_ADDRESS'), signer: env('OWNER_PRIVATE_KEY') });
const contract = json.parse(await Bun.file(`${ARTIFACT}.contract_class.json`).text());
const casm = json.parse(await Bun.file(`${ARTIFACT}.compiled_contract_class.json`).text());

console.log(`declaring KamuiAccount on ${chain} from ${owner.address}`);
const { class_hash, transaction_hash } = await owner.declareIfNot({ contract, casm });
if (transaction_hash) {
  console.log(`tx ${transaction_hash}`);
  console.log(`class hash ${class_hash}`);
  await provider.waitForTransaction(transaction_hash);
} else {
  console.log('already declared class hash: ' + class_hash);
}

// The class hash differs per network: each variant pins that network's JwkRegistry.
// Keyed by chain, so declaring on one network never overwrites another's.
const vars = { [`${chain}_KAMUI_ACCOUNT_CLASS_HASH`]: class_hash };
await Bun.write(ENV_FILE, upsertEnv(await Bun.file(ENV_FILE).text().catch(() => ''), vars));
