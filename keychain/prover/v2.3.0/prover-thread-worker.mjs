// One thread of the threaded prover. The leading thread answers calls. The others
// enter the pool and stay blocked in it until they are terminated.
import { errorCode, memoryViews, stackUsed, threadImports } from "./threaded-prover.mjs";
const STACK_BYTES = 8 << 20;
let calls, panic;

function lead(wasm, memory, threads) {
  const { view, copy, text } = memoryViews(memory);
  const check = (code) => {
    if (code !== 0) throw Error(text(wasm.spike_error_ptr(), wasm.spike_error_len()));
  };
  const block = (len, align) => {
    const ptr = wasm.spike_block(len, align) >>> 0;
    if (!ptr) throw Object.assign(Error("No memory for a prover thread"), { code: "out_of_memory" });
    return ptr;
  };
  // Memory of the other threads, whose instances cannot allocate before they have it.
  const blocks = Array.from({ length: threads - 1 }, () => ({
    stack: block(STACK_BYTES, 16) + STACK_BYTES,
    tls: block(wasm.__tls_size.value, wasm.__tls_align.value),
  }));
  const poolStackUsed = () => Math.max(0, ...blocks.map(({ stack }) => stackUsed(view(stack - STACK_BYTES, STACK_BYTES))));
  calls = {
    init() {
      if (wasm.spike_threads(threads) !== 0) throw Error("Prover thread pool failed to start");
      check(wasm.spike_init());
    },
    prove({ pie }) {
      const ptr = wasm.spike_alloc(pie.length);
      view(ptr, pie.length).set(pie);
      // A trap leaves the module unusable, so nothing is freed on that path.
      const status = wasm.spike_prove(ptr, pie.length);
      wasm.spike_dealloc(ptr, pie.length);
      check(status);
      poolStackUsed();
      return {
        proof: copy(wasm.spike_proof_ptr(), wasm.spike_proof_len()),
        output_preimage: JSON.parse(text(wasm.spike_output_ptr(), wasm.spike_output_len())),
      };
    },
    memory() {
      wasm.spike_measure();
      return {
        wasm_linear_memory_bytes: memory.buffer.byteLength,
        pool_stack_used_bytes: poolStackUsed(),
        ...JSON.parse(text(wasm.spike_metrics_ptr(), wasm.spike_metrics_len())),
      };
    },
  };
  return blocks;
}

self.onmessage = async (event) => {
  // The same checks as in the other Workers: only the owner's own messages.
  if (event.origin !== "" || event.source !== null || !event.isTrusted) return;
  if (!event.data || typeof event.data !== "object") return;
  const { id, role, module, memory, random, threads, block, method } = event.data;
  try {
    if (method) {
      if (!calls || !Object.hasOwn(calls, method)) throw Error("Unknown prover call");
      const value = calls[method](event.data);
      self.postMessage({ kind: "result", value }, value?.proof ? [value.proof.buffer] : []);
      return;
    }
    if (!(module instanceof WebAssembly.Module) || !["lead", "pool"].includes(role))
      throw Error("Prover thread module and role are required");
    const { exports: wasm } = await WebAssembly.instantiate(module, threadImports(module, memory, random, {
      onPanic: (message) => { panic ??= message; self.postMessage({ kind: "panic", message }); },
      onStage: (stage) => self.postMessage({ kind: "stage", stage }),
    }));
    if (role === "lead") {
      self.postMessage({ kind: "started", blocks: lead(wasm, memory, threads) });
      return;
    }
    wasm.__stack_pointer.value = block.stack;
    wasm.__wasm_init_tls(block.tls);
    self.postMessage({ kind: "started" });
    wasm.spike_worker();
    throw Error("Prover thread left the pool");
  } catch (error) {
    self.postMessage({ id, kind: "error", code: errorCode(panic) ?? errorCode(error),
      error: panic ?? (error.name === "Error" ? error.message : String(error)) });
  }
};
