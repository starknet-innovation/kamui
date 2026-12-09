// Prints the class hash of each compiled contract class in ../target/dev, so that
// src/signer/classes.cairo can pin the verifier classes the account ships with.
import { readdirSync, readFileSync } from "node:fs";
import { hash, json } from "starknet";

const dir = new URL("../target/dev/", import.meta.url);
const only = process.argv.slice(2);
for (const file of readdirSync(dir).sort()) {
  if (!file.endsWith(".contract_class.json")) continue;
  const name = file.replace(/^kamui_/, "").replace(".contract_class.json", "");
  if (only.length && !only.includes(name)) continue;
  const sierra = json.parse(readFileSync(new URL(file, dir), "utf8"));
  console.log(`${name} ${hash.computeSierraContractClassHash(sierra)}`);
}
