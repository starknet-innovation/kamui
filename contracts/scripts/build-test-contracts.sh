#!/bin/sh
# Builds the test contracts of tests/mocks.cairo for the devnet scripts and the SDK's devnet tests.
# `scarb build` leaves them out on purpose. This puts DevAccount and Target next to its output in
# target/dev, under the names those scripts read. universal-sierra-compiler comes with Starknet
# Foundry and turns the Sierra class into the compiled one.
set -eu
cd "$(dirname "$0")/.."
scarb build --test
for name in DevAccount Target; do
  sierra="target/dev/kamui_tests_$name.test.contract_class.json"
  cp "$sierra" "target/dev/kamui_$name.contract_class.json"
  universal-sierra-compiler compile-contract --sierra-path "$sierra" \
    --output-path "target/dev/kamui_$name.compiled_contract_class.json"
done
