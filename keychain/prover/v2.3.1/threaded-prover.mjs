// Host of the threaded 32-bit prover. The page must be cross-origin isolated.
// Every thread, the leading one included, runs in a child Worker of the caller. The
// caller never blocks, so a failure in any thread reaches it and rejects the call.
// Terminating the caller ends the children.
export const MAX_THREADS = 16;
// At least the module minimum. Nothing uses pages between that and the initial size.
const INITIAL_PAGES = 192, MAX_PAGES = 65535, STACK_GUARD_BYTES = 64 << 10;
const BINDGEN = new Set(["__wbindgen_placeholder__", "__wbindgen_externref_xform__"]);

export function proverThreads(requested, cores = globalThis.navigator?.hardwareConcurrency) {
  if (requested === undefined) return Math.min(4, Math.max(2, cores || 2));
  if (!Number.isInteger(requested) || requested < 1 || requested > MAX_THREADS)
    throw Error("Invalid prover thread count");
  return requested;
}

// Exports return pointers as signed 32-bit numbers.
export function checkedRange32(ptr, len, memoryBytes) {
  if (!Number.isInteger(ptr) || !Number.isInteger(len) || ptr !== (ptr | 0) && ptr !== ptr >>> 0 ||
      len !== (len | 0) && len !== len >>> 0 || (ptr >>> 0) + (len >>> 0) > memoryBytes)
    throw Error("Invalid memory32 pointer/length");
  return [ptr >>> 0, len >>> 0];
}

export function errorCode(error) {
  return error?.code === "out_of_memory" ||
    /memory allocation of \d+ bytes failed|out of memory|could not allocate memory|allocation failed/i.test(String(error?.message ?? error))
    ? "out_of_memory" : undefined;
}
export function proverError(message, code = errorCode(message)) {
  return Object.assign(Error(message), code && { code });
}

export function sharedMemory(pages = INITIAL_PAGES) {
  try {
    return new WebAssembly.Memory({ initial: pages, maximum: MAX_PAGES, shared: true });
  } catch (error) {
    // The descriptor is valid, so a RangeError means that the memory cannot be reserved.
    throw proverError(String(error), error instanceof RangeError ? "out_of_memory" : undefined);
  }
}

// Views of the current memory. Another thread can grow it at any time.
export function memoryViews(memory) {
  const view = (ptr, len) => {
    let range;
    try {
      range = checkedRange32(ptr, len, memory.buffer.byteLength);
    } catch {
      memory.grow(0); // Refreshes the buffer when another thread grew the memory.
      range = checkedRange32(ptr, len, memory.buffer.byteLength);
    }
    return new Uint8Array(memory.buffer, ...range);
  };
  // Decoders and Web Crypto refuse shared views, so results are copied out first.
  const copy = (ptr, len) => view(ptr, len).slice();
  return { view, copy, text: (ptr, len) => new TextDecoder().decode(copy(ptr, len)) };
}

// `random` counts Web Crypto calls and bytes over all threads.
export function threadImports(module, memory, random, { onPanic, onStage }) {
  const { view, text } = memoryViews(memory);
  const imports = {
    env: { memory },
    browser: {
      random_fill(ptr, len) {
        try {
          const target = view(ptr, len);
          Atomics.add(random, 0, 1);
          Atomics.add(random, 1, target.length);
          for (let offset = 0; offset < target.length; offset += 65536) {
            const bytes = new Uint8Array(Math.min(65536, target.length - offset));
            target.set(crypto.getRandomValues(bytes), offset);
          }
          return 0;
        } catch {
          return 1;
        }
      },
      report_panic: (ptr, len) => onPanic(text(ptr, len)),
      report_progress: (ptr, len) => onStage({
        ...JSON.parse(text(ptr, len)),
        wasm_linear_memory_bytes: memory.buffer.byteLength,
      }),
    },
  };
  // Transitive crates retain wasm-bindgen imports that this raw ABI never calls.
  // They fail closed. Any other import is refused before instantiation.
  for (const { module: from, name, kind } of WebAssembly.Module.imports(module)) {
    if (BINDGEN.has(from) && kind === "function")
      (imports[from] ??= {})[name] = () => {
        throw Error("Unexpected wasm-bindgen call in raw memory32 ABI");
      };
    else if (!Object.hasOwn(imports, from) || !Object.hasOwn(imports[from], name) ||
             (kind === "memory") !== (from === "env"))
      throw Error(`Unexpected prover import: ${from}.${name}`);
  }
  return imports;
}

// Pool stacks are heap blocks that start zeroed and grow down, so nothing traps when one
// overflows. Its lowest bytes must still be zero, or the memory below it may be damaged.
export function stackUsed(stack) {
  const free = stack.findIndex((byte) => byte !== 0);
  const used = free < 0 ? 0 : stack.length - free;
  if (used > stack.length - STACK_GUARD_BYTES) throw Error("Prover thread stack overflow");
  return used;
}

export async function loadThreadedProver(url, onPanic, onStage, expectedIdentity, {
  threads = proverThreads(),
  workerFactory = () => new Worker(new URL("./prover-thread-worker.mjs", import.meta.url), { type: "module" }),
} = {}) {
  if (!globalThis.crossOriginIsolated || typeof SharedArrayBuffer !== "function")
    throw Error("The threaded prover requires a cross-origin isolated page");
  if (!expectedIdentity) throw Error("The threaded prover requires a module identity");
  const count = proverThreads(threads);
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw Error(`Wasm HTTP ${response.status}`);
  let bytes = await response.arrayBuffer();
  const identity = {
    wasm_bytes: bytes.byteLength,
    wasm_sha256: Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      (x) => x.toString(16).padStart(2, "0")).join(""),
  };
  if (identity.wasm_sha256 !== expectedIdentity.sha256 || identity.wasm_bytes !== expectedIdentity.bytes)
    throw Error("Prover WASM identity mismatch");
  const module = await WebAssembly.compile(bytes);
  bytes = null;
  const memory = sharedMemory(), random = new Int32Array(new SharedArrayBuffer(8));

  const workers = [];
  let failure, waiting, rejectStart;
  // A thread that already started can still fail while the others start.
  const failed = new Promise((_, reject) => { rejectStart = reject; });
  failed.catch(() => {});
  const close = () => workers.forEach((worker) => worker.terminate());
  const fail = (error) => {
    if (failure) return;
    failure = error;
    close();
    rejectStart(error);
    waiting?.reject(error);
  };
  // Starts a thread and resolves with its first answer.
  const spawn = (payload) => Promise.race([failed, new Promise((resolve) => {
    if (failure) return;
    let worker;
    try {
      workers.push(worker = workerFactory());
    } catch (error) {
      return fail(proverError(String(error?.message ?? error)));
    }
    worker.onerror = (event) => fail(proverError(event.message || "Prover thread failed to start"));
    worker.onmessageerror = () => fail(Error("Prover thread message could not be read"));
    worker.onmessage = ({ data }) => {
      if (data.kind === "stage") onStage(data.stage);
      else if (data.kind === "panic") onPanic(data.message);
      else if (data.kind === "error") fail(proverError(data.error, data.code));
      else if (data.kind === "started") resolve({ worker, blocks: data.blocks });
      else if (data.kind === "result") waiting?.resolve(data.value);
    };
    try {
      worker.postMessage({ module, memory, random, ...payload });
    } catch (error) {
      fail(proverError(String(error?.message ?? error)));
    }
  })]);
  const { worker: leader, blocks } = await spawn({ role: "lead", threads: count });
  await Promise.all(blocks.map((block) => spawn({ role: "pool", block })));
  const call = (method, payload = {}, transfer = []) => new Promise((resolve, reject) => {
    if (failure) return reject(failure);
    if (waiting) return reject(Error("The threaded prover runs one call at a time"));
    const done = (settle) => (value) => { waiting = undefined; settle(value); };
    waiting = { resolve: done(resolve), reject: done(reject) };
    leader.postMessage({ method, ...payload }, transfer);
  });
  return {
    identity: { ...identity, prover_threads: count },
    init: () => call("init"),
    prove: (input) => { const pie = input.slice(); return call("prove", { pie }, [pie.buffer]); },
    memory: async () => ({
      ...(await call("memory")),
      webcrypto_random_calls: Atomics.load(random, 0),
      webcrypto_random_bytes: Atomics.load(random, 1) >>> 0,
    }),
    // Also rejects a call that is still running, and every later one.
    close: () => fail(Error("The threaded prover is closed")),
  };
}
