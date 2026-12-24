# Client-proving validation — 12 November 2026

Existing-account Google recovery now passed live on Sepolia in [run 11](https://github.com/starknet-innovation/kamui/blob/c0c664394f70989050479a94a7456f82116c6bbc/spikes/s1/results/run-11-client-proving.md). No commit, push or cloud deployment was performed. The API and Google-only keychain were restarted on ports 3000 and 5173 with the new code. The unused local Docker prover was stopped. The live test enrolled one new browser device, retained all three prior keys, and advanced the session epoch from 6 to 7.

## Checks completed

- 109 SDK tests and TypeScript pass. Coverage includes JWT-free existing-account relay, first-deployment authentication, unchanged idempotency capability after a lost response, malformed V2 output, expiring tokens, changed owners anchor and no server fallback.
- 158 backend tests and TypeScript pass. The new cases cover V2 profile/output binding, authentication/pepper confirmation/caps, journal secrecy, duplicate/conflicting submissions, lost broadcast response, accepted-receipt reconciliation after reopen, and sanitized upstream failures.
- The initial UI matrix ran 213 cases: 203 passed, three opt-in runtime cases skipped, six CSP/network expectations needed updating for Wasm/public acquisition, and one installed-Chrome context closed during the dropped-status test. The corrected security/login group passed all 24 targeted cases across Chromium/Firefox/WebKit; Chrome used the bundled Chromium for that rerun. All 21 current prover failure-path cases passed across those browsers, including cancellation/deadline during preparation and missing assets before paid work. A final 12-case rerun covered the early capability/asset guards, new-device sign-in and stale sign-in page after the final changes; all passed. Those UI tests replace the prover with a test double; they do not establish Firefox/WebKit proving support.
- Four public-origin server tests, keychain TypeScript, complete pinned-asset verification, relative documentation links and `git diff --check` pass. Terraform formatting passes. Offline Terraform validation could not complete because local module installation metadata is absent; no account APIs or plan/apply were used.

## v1.1.2 repin — 10 December 2026

The pin moved from v1.0.2 to [v1.1.2](https://github.com/starknet-innovation/snip-36-prover-wasm/releases/tag/v1.1.2) (commit `e101c56a65072d62c9f4307a1436ca0eeeaffc4b`) because v1.0.x compiles classes with Cairo 2.19.6 and cannot load Sierra 1.10.0, which scarb 2.22.0 emits. The Sepolia dress rehearsal of the mainnet registry runbook (#83) hit "Browser proving failed" on v1.0.2; the same Google recovery succeeded with the v1.1.2 executor swapped in locally.

- Every downloaded release asset matched the release's SHA256SUMS. The served JavaScript matches the v1.1.2 tag's `web/` sources byte for byte; `auth/browser_virtual_os.js` also equals the `executor-bindings.tar.gz` asset and the binding recorded in `build-provenance.json`. Its diff from v1.0.2 is reordered wasm-bindgen exports plus a `performance.now` import; the exports the Worker uses (`public_preexecute`, `run_virtual_os`, `allocation_metrics`) keep their signatures, and it adds no network or storage access.
- The profile is unchanged: `prover-profile.mjs` and the release's `pins.json` keep program `0x1c7be3225dfb33359b3ba9ffbe1542b7da27879b6d89f47b967e512463fd324`, `PROOF2` and the 35-byte header, matching `V2_PROGRAM` and `V2_HEADER` in `sdk/src/client-proving.ts`.
- The opt-in real-Worker runtime test passed in bundled Chromium 158 on upstream's public capture (sample built from the tag's `fixtures/captured-execution.json`): proof 231,440 bytes with the pinned header, output preimage carrying the program above and Sepolia config `0x57ed4d…4dc57`, recursive proving 70.7 s, execution 2.2 s, Wasm linear memory 3,203,596,288 bytes.
- Keychain browser suite: Firefox and WebKit pass. Installed Chrome has 19 failures (frame, guardians, keychain, passkey, popup, storage-loss specs) that are the same set on `main` at the same base, plus intermittent ones that pass on rerun; none is in the proving specs.
- Live Google recovery on Sepolia with this commit's bundle, unmodified (10 December 2026). A local pepper, API and keychain were pointed at the rehearsal contracts: registry `0x7652fd…e761`, KamuiAccount class `0x416c07…3c5e` (scarb 2.22.0, Sierra 1.10.0) and executor `0xd17ddd…e67`. A Google sign-in in installed Chrome with no stored device key proved in the browser (proof 230,689 bytes, 9 facts). The relayer then submitted `recover` for account `0x6c2bd403…d718`: tx `0x13d24df094f7cfb3aef2e87e6eaed3364f3c83f4cffa28d4f6e629f558d0dda`, `SUCCEEDED`, `ACCEPTED_ON_L2` in block 19446103, fee 1.548 STRK. The recovery job reported `succeeded`. An earlier sign-in from a browser that still held the rehearsal's device key skipped proving, as designed for an existing owner.

## v2.0.1, 24 December 2026

[v2.0.1](https://github.com/starknet-innovation/snip-36-prover-wasm/releases/tag/v2.0.1) (commit `90cc0db85363a9646db4b25c1d8a79d09531000f`) changes how the prover module of v2.0.0 reserves memory. The executor, Workers, transport and profile files are byte-identical to v2.0.0.

- Every downloaded release asset matched the release's SHA256SUMS, and the served JavaScript is the tag's `web/` sources.
- The keychain server served the release to bundled Chromium 159 on a 4-core Linux machine with 16 GB, and its Workers executed and proved upstream's three public captures. All three v2.0.1 proofs have the SHA-256 upstream records for the unmodified native prover (for example `96a2e7bdb96a...` for the balance capture), and v2.0.0 made the same balance proof.

| Balance capture | Wasm linear memory | Chromium, all processes (PSS, sampled every 0.5 s) | Recursive proving |
|---|---|---|---|
| v2.0.0 | 4,919,984,128 bytes | 5.85 GB | 257 s |
| v2.0.1 | 3,338,469,376 bytes | 3.74 GB | 225 s |

One run each, and other tests ran during the v2.0.0 one, so the times are not a comparison. With the browser and the keychain server limited to 5 GB together and no swap, v2.0.0 ran out of memory and the tab crashed, and v2.0.1 finished the same proof with a peak of 3.80 GB. That limit is a stand-in for a small computer, not a test on one. Not tested here: Kamui's own `prove_jwt` with this release, a real sign-in, a proof sent to a network, and a computer with 8 GB.

### Firefox 162, 24 December 2026

The keychain's own prover code made Kamui's `prove_jwt` proof with v2.0.1 in the released Firefox 162.0.2 (headless, a new profile, a Mac with 36 GB), for a deployed Sepolia test account whose tokens a throwaway issuer signs.

- Three proofs finished, in 147 to 161 s, with 3,368,288,256 bytes of Wasm linear memory. In one more run Firefox closed after 134 s of proving, with no crash report and other tests running on the same computer; the cause was not found.
- For one of them, a simulated `recover` on Sepolia was accepted with its proof facts, and reverted without them and with a changed message. A simulation does not verify the proof itself, and nothing was sent.

Not tested: a real Google sign-in in Firefox, a Firefox proof sent to a network, and a computer with less memory.

## Real Worker proof

[Recorded public runtime measurements](https://github.com/starknet-innovation/kamui/blob/c0c664394f70989050479a94a7456f82116c6bbc/spikes/s1/results/client-proving-runtime-2026-11-12.json) came from the opt-in [runtime test](tests/prover-runtime.spec.ts) against the keychain's actual pinned asset server and CSP. It executes upstream's public balance capture offline, then proves in real Workers. It does not use a JWT, device key, remote prover or paid transaction.

- Upstream v1.0.1, commit `32596db806409e8e24008cc922bc80ae164854b8`, V2 standard build; the expected Wasm hash, byte count and full 35-byte circuit header matched.
- Proof: 231,440 bytes; recursive proving: 71.01 seconds; execution: 2.26 seconds.
- Wasm linear memory: 3,203,596,288 bytes; peak requested Rust allocations: 2,347,735,761 bytes. These are different metrics; neither is a measured browser RSS or Kamui JWT requirement.
- Playwright's bundled Chromium 158.0.8127.18 completed successfully. Its Desktop Chrome preset supplies the user-agent recorded in the JSON; the user-agent is not host OS evidence.
- The installed Google Chrome process closed with a native SIGSEGV during this runtime test. Reducing Docker memory pressure and launching with a clean child environment did not resolve that installation's failure. It is not a passing installed-Chrome proof test. The initial 33-byte header assertion was also corrected to the pinned 35-byte header and the real bundled-browser run then passed.

Reproduce with a pinned upstream checkout containing the public fixture, from `keychain/` after installing/verifying assets and the Playwright Chromium build:

```sh
KAMUI_TEST_BUNDLED_CHROMIUM=1 SNIP36_SOURCE=/path/to/snip-36-prover-wasm \
  BUN=/path/to/current/bun ./node_modules/.bin/playwright test --project=chrome prover-runtime.spec.ts
```

The test writes public measurements to its ignored output directory. To use an already running local keychain for this **runtime test only**, set `KAMUI_TEST_EXTERNAL_ORIGIN=http://localhost:5173`. Other UI tests rely on their isolated fake-service origins and must use the default test server.

## Android phone, public capture (issue #44, step 1a, 2026-12-21)

The pinned prover (v1.1.2, `standard` build) ran the same public capture in Chrome on a phone, through `tests/android-prover.spec.ts` (USB, `adb reverse` to the test keychain, Chrome driven over its DevTools socket). Device: Google Pixel 7a (Tensor G2, 7.6 GB visible to Android, `navigator.deviceMemory` 8), Android 17, Chrome 158.0.8127.125. memory64 was available; the `mobile` client hint was true.

| Run | Total | Recursive proving | Execution | Largest Chrome process (RSS) | Least memory left on the phone |
|---|---|---|---|---|---|
| 1 | 192 s | 183 s | 5.9 s | 3,266 MB | 323 MB |
| 2 | 195 s | 186 s | 5.9 s | 3,301 MB | 474 MB |
| 3 | 202 s | 193 s | 5.9 s | 3,299 MB | 439 MB |

All three proofs were valid and byte-identical to the desktop proof of the same capture (231,440 bytes, SHA-256 `0dd8e1aa60af…`); Wasm linear memory 3,203,596,288 bytes, as on desktop. The same capture on this Mac's desktop Chromium: 70 s of proving, 2.2 s of execution. Not measured: battery and temperature, a phone with more memory, and Kamui's own `prove_jwt` (run 11 measured 3.57 GB of Wasm memory for it on desktop, against 3.2 GB here, so an 8 GB phone may not have room).

## Android phone, Kamui's login proof (issue #44, step 1b, 2026-12-21)

The hosted Sepolia keychain (image `69a2c6310cbe`, `KAMUI_MEASURE_PROOF=1` for this run only) made Kamui's own `prove_jwt` login proof in Chrome on the same Pixel 7a (Android 17, Chrome 159, `deviceMemory` 8), through "Measure with Google" for a Google account with an existing Sepolia account. The SDK checked the proof's facts against the account; the proof was not relayed, so the on-chain verifier did not see it. One run, measured at 13:58 UTC. Chrome's memory was sampled over USB every 3 s.

| | Pixel 7a, `prove_jwt` | Pixel 7a, public capture (1a, mean of 3) | Desktop, `prove_jwt` (run 11) |
|---|---|---|---|
| Wall time, button to result | 451 s | 196 s | |
| Recursive proving | 364 s | 187 s | 117 s |
| Execution (of which state acquisition over the network) | 83 s (80 s) | 5.9 s | |
| Prover Wasm linear memory | 3,708,354,560 bytes | 3,203,596,288 bytes | 3,574,595,584 bytes |
| Prover peak requested allocation | 3,692,519,472 bytes | 2,347,735,761 bytes | |
| Largest Chrome process (RSS) | 3,649 MB | about 3,290 MB | |
| Least memory left on the phone | 101 MB | 323 to 474 MB | |
| Proof | 234,033 bytes | 231,440 bytes | 231,792 bytes |

Reading: an 8 GB Android phone can make the login proof in the browser, with no app and no server, but with about 100 MB to spare; with another app in memory Android would likely have stopped the tab. 8 GB is not a safe minimum. A phone with more memory, heat and battery, and repeat runs are not measured. The peak allocation of 3.69 GB leaves little room under the 4 GB limit of 32-bit WebAssembly, which matters for a build without memory64 (#44 step 2).

## Still required

The open items are listed once, in [CLIENT_PROVING.md](CLIENT_PROVING.md#remaining-acceptance-gates). Two come from the runs above and are not in that list: the native browser crash seen in the installed Chrome, and the restored-tab pending-key mismatch.
