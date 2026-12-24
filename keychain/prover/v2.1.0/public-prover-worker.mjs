import { BACKEND_RELEASE, PROVING_REVISION, assertProofProfile } from "./prover-profile.mjs";
import { loadMemory64 } from "./sequencer-memory64.mjs";
import { loadThreadedProver, proverThreads } from "./threaded-prover.mjs";
import { PROVER_BUILDS, runtimeBuildIdentity } from "./prover-builds.mjs";
self.onmessage = async (event) => {
  // Dedicated Worker messages have an empty origin and no Window source.
  // Reject window-style and synthetic events before reading their payload.
  if (event.origin !== "" || event.source !== null || !event.isTrusted) return;
  if (!event.data || typeof event.data !== "object") return;
  const { id, pie, expectedWasm, build = "standard", threads } = event.data;
  const start = performance.now(),
    send = (data) => self.postMessage({ id, ...data });
  try {
    if (!(pie instanceof ArrayBuffer) || !pie.byteLength)
      throw Error("Missing browser-generated PIE");
    if (!Object.hasOwn(PROVER_BUILDS, build) || !PROVER_BUILDS[build].available)
      throw Error("Prover build unavailable for the V2 circuit");
    const threaded = build === "threads", threadCount = threaded ? proverThreads(threads) : 1;
    const loadStarted = performance.now();
    const api = await (threaded ? loadThreadedProver : loadMemory64)(
      PROVER_BUILDS[build].url,
      (message) => send({ kind: "panic", message }),
      (stage) => send({ kind: "stage", ...stage }),
      // Always hash the module so every receipt records which bytes proved it.
      expectedWasm ?? await runtimeBuildIdentity(build),
      ...(threaded ? [{ threads: threadCount }] : []),
    );
    const load_ms = performance.now() - loadStarted;
    let t = performance.now();
    await api.init();
    const init_ms = performance.now() - t;
    send({ kind: "phase", phase: "recursive proving" });
    t = performance.now();
    const result = await api.prove(new Uint8Array(pie)),
      prove_ms = performance.now() - t;
    const memory = await api.memory();
    api.close?.();
    assertProofProfile(result.proof);
    const sha = async (b) =>
      Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", b)),
        (x) => x.toString(16).padStart(2, "0"),
      ).join("");
    send({
      kind: "proof",
      ok: true,
      proof: Array.from(result.proof),
      output_preimage: result.output_preimage,
      report: {
        runtime: threaded ? "browser Workers memory32 threads" : "browser Worker memory64",
        prover_build: build,
        ...api.identity,
        userAgent: navigator.userAgent,
        pie_sha256: await sha(pie),
        proof_sha256: await sha(result.proof),
        proof_bytes: result.proof.length,
        load_ms,
        init_ms,
        prove_ms,
        total_ms: performance.now() - start,
        ...memory,
        backend_release: BACKEND_RELEASE,
        proving_revision: PROVING_REVISION,
        scope: "V2 recursive proving in browser; native verification separate",
      },
    });
  } catch (error) {
    send({
      kind: "error",
      ok: false,
      error: String(error),
      ...(error?.code && { code: error.code }),
      stack: error?.stack,
    });
  }
};
