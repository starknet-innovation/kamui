// Declares the KamuiAccount class
// Stores <CHAIN>_KAMUI_ACCOUNT_CLASS_HASH in backend/deployments.env. The class it replaces, if
// any, moves to <CHAIN>_KAMUI_LEGACY_ACCOUNT_CLASS_HASHES, so accounts deployed with it are
// still served (packages/shared/src/account-classes.ts, docs/guide/account-classes.md).

import { Account, config, json } from 'starknet';
import { formatClassList, isKnownClass, parseClassList, sameClass } from '@kamui/shared/account-classes';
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
const text = await Bun.file(ENV_FILE).text().catch(() => '');
const setting = (name: string) => new RegExp(`^${name}=(.*)$`, 'm').exec(text)?.[1]?.trim();
const legacyName = `${chain}_KAMUI_LEGACY_ACCOUNT_CLASS_HASHES`;
// The class declared before this one keeps being served: it joins the legacy list, once. A class
// hash equal to the new one (a second run) is neither current and legacy nor listed twice.
const previous = setting(`${chain}_KAMUI_ACCOUNT_CLASS_HASH`);
const legacy = parseClassList(setting(legacyName), legacyName).filter((candidate) => !sameClass(candidate, class_hash));
if (previous && !sameClass(previous, class_hash) && !isKnownClass(previous, legacy)) legacy.push(previous);
const vars = { [`${chain}_KAMUI_ACCOUNT_CLASS_HASH`]: class_hash, ...(legacy.length ? { [legacyName]: formatClassList(legacy) } : {}) };
if (legacy.length) console.log(`legacy classes still served on ${chain}: ${formatClassList(legacy)}`);
await Bun.write(ENV_FILE, upsertEnv(text, vars));
