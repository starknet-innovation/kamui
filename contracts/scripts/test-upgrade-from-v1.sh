#!/bin/sh
# The tests of tests/test_upgrade_from_v1.cairo: an account of version 1 of the class, which is
# frozen, upgraded to the class this source builds. Version 1 is built here from its commit, and
# the run stops unless its class hash is the frozen one (next-account-classes.txt). snforge only
# knows the contracts of this package, so a wrapper around scarb adds the frozen class to the
# artifacts it reads, under the name KamuiAccountV1.
#
# Usage: scripts/test-upgrade-from-v1.sh [mainnet|sepolia]. Fetches the commit if this clone is
# too shallow to have it.
set -eu
V1_COMMIT=433aad687c8095782fa6882be5050705c606d770
network=${1:-mainnet}
cd "$(dirname "$0")/.."
case $network in
  mainnet) line=1 ;;
  sepolia) line=2 ;;
  *) echo "usage: $0 [mainnet|sepolia]" >&2; exit 2 ;;
esac
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

git cat-file -e "$V1_COMMIT^{commit}" 2>/dev/null || git fetch --quiet --depth 1 origin "$V1_COMMIT"
git -C .. archive "$V1_COMMIT" contracts | tar -x -C "$work"
(cd "$work/contracts" && scarb build --no-default-features --features "$network")
export KAMUI_V1_CLASS="$work/contracts/target/dev/kamui_KamuiAccount.contract_class.json"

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
  cp "$KAMUI_V1_CLASS" target/dev/kamui_v1.contract_class.json
  python3 - "$list" <<'PY'
import json, sys
path = sys.argv[1]
artifacts = json.load(open(path))
artifacts["contracts"] = [c for c in artifacts["contracts"] if c["contract_name"] != "KamuiAccountV1"]
artifacts["contracts"].append({
    "id": "kamuiaccountv1", "package_name": "kamui", "contract_name": "KamuiAccountV1",
    "module_path": "kamui_v1::account::KamuiAccountV1",
    "artifacts": {"sierra": "kamui_v1.contract_class.json", "casm": None},
})
json.dump(artifacts, open(path, "w"))
PY
done
WRAPPER
chmod +x "$work/scarb"

echo "Version 1 must have class hash $(sed -n "${line}p" next-account-classes.txt): the tests check it."
SCARB="$work/scarb" PATH="$work:$PATH" snforge test --no-default-features --features "$network" \
  --ignored test_upgrade_from_v1
rm -f target/dev/kamui_v1.contract_class.json
