// Backend v2.0.0 (SHARP 8.0.2 RC1) transaction-service profile. Keep pins.json in sync.
// SEQUENCER_REVISION is the executor source; the prover comes from PROVING_REVISION.
export const BACKEND_RELEASE = "v2.0.0";
export const SEQUENCER_REVISION = "148de44521b49e32c5a675e287572768932cc99e";
export const PROVING_REVISION = "9ec459a77b4f10589b636a54d8e0ac50c63c05c6";
export const PROGRAM =
  "0x1c7be3225dfb33359b3ba9ffbe1542b7da27879b6d89f47b967e512463fd324";
export const PROOF_VERSION = "0x50524f4f4632"; // PROOF2
// Upstream privacy_common 2.4.0: version bytes followed by the circuit root.
export const PROOF_HEADER = Object.freeze(
  "0204006052890aece04a870f0e959ad885e4bbe66150fc6fbd45393f37aee6a77caf82"
    .match(/../g).map((byte) => Number.parseInt(byte, 16)),
);

export function assertProofProfile(bytes) {
  if (!bytes || bytes.length <= PROOF_HEADER.length ||
      !PROOF_HEADER.every((byte, i) => bytes[i] === byte))
    throw Error("Proof does not use the pinned V2 circuit");
}

export function supportsProverProfile(config) {
  return config?.proof_version === PROOF_VERSION && config?.program_hash === PROGRAM;
}
