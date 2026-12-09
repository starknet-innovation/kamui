// The `scarb build` flags for the KamuiAccount variant of a chain. The account class pins the
// JwkRegistry per network (contracts/Scarb.toml features, src/social/component.cairo): the
// default build is the mainnet class, Sepolia needs its own feature.
export function accountBuildFeatures(chain: string): string[] {
  if (chain === 'SN_MAIN') return [];
  if (chain === 'SN_SEPOLIA') return ['--no-default-features', '--features', 'sepolia'];
  throw new Error(`no KamuiAccount build for chain ${chain}: only SN_MAIN and SN_SEPOLIA have a pinned JwkRegistry`);
}
