#!/bin/sh
# The tests of tests/test_upgrade_from_v1.cairo: an account of version 1 or 2 of the class, which
# are frozen, upgraded to the class this source builds. Both are built here from their commits, and
# the tests fail unless their class hashes are the frozen ones (next-account-classes.txt and
# account-classes-v2.txt). snforge only knows the contracts of this package, so a wrapper around
# scarb adds the frozen classes to the artifacts it reads, under the names KamuiAccountV1 and
# KamuiAccountFrozenV2.
#
# Usage: scripts/test-upgrade-from-v1.sh [mainnet|sepolia]. Fetches the commits if this clone is
# too shallow to have them.
set -eu
V1_COMMIT=433aad687c8095782fa6882be5050705c606d770
V2_COMMIT=ad6c08908e30d09007162dbe24068fc4a904d0fb
network=${1:-mainnet}
cd "$(dirname "$0")/.."
case $network in
  mainnet) line=1 ;;
  sepolia) line=2 ;;
  *) echo "usage: $0 [mainnet|sepolia]" >&2; exit 2 ;;
esac
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

build() {
  git cat-file -e "$2^{commit}" 2>/dev/null || git fetch --quiet --depth 1 origin "$2"
  mkdir "$work/$1"
  git -C .. archive "$2" contracts | tar -x -C "$work/$1"
  (cd "$work/$1/contracts" && scarb build --no-default-features --features "$network")
}
build v1 "$V1_COMMIT"
build v2 "$V2_COMMIT"
export KAMUI_FROZEN="$work"

SCARB_REAL=$(command -v scarb)
export SCARB_REAL
cat > "$work/scarb" <<'WRAPPER'
#!/bin/sh
set -eu
"$SCARB_REAL" "$@"
case " $* " in
  *" build "*) ;;
  *) exit 0 ;;
esac
for list in target/dev/*test.starknet_artifacts.json; do
  [ -f "$list" ] || continue
  for v in v1 v2; do
    cp "$KAMUI_FROZEN/$v/contracts/target/dev/kamui_KamuiAccount.contract_class.json" "target/dev/kamui_$v.contract_class.json"
  done
  python3 - "$list" <<'PY'
import json, sys
path = sys.argv[1]
artifacts = json.load(open(path))
frozen = {"v1": "KamuiAccountV1", "v2": "KamuiAccountFrozenV2"}
artifacts["contracts"] = [c for c in artifacts["contracts"] if c["contract_name"] not in frozen.values()]
for v, name in frozen.items():
    artifacts["contracts"].append({
        "id": name.lower(), "package_name": "kamui", "contract_name": name,
        "module_path": f"kamui_{v}::account::{name}",
        "artifacts": {"sierra": f"kamui_{v}.contract_class.json", "casm": None},
    })
json.dump(artifacts, open(path, "w"))
PY
done
WRAPPER
chmod +x "$work/scarb"

echo "The tests check the frozen class hashes: version 1 $(sed -n "${line}p" next-account-classes.txt), version 2 $(sed -n "${line}p" account-classes-v2.txt)."
SCARB="$work/scarb" PATH="$work:$PATH" snforge test --no-default-features --features "$network" \
  --ignored test_upgrade_from_v1
rm -f target/dev/kamui_v1.contract_class.json target/dev/kamui_v2.contract_class.json
