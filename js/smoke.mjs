// Real Node Wasm smoke test for the blood-effect cdylib ABI and JS wrapper.
// Zero dependencies; run with: node js/smoke.mjs

import { readFileSync } from "node:fs";
import { compileBloodEffect, loadBloodEffect } from "./blood-effect.ts";

const wasmBytes = readFileSync(new URL("../target/blood_effect.wasm", import.meta.url));
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

let assertions = 0;

function assert(condition, message) {
  if (!condition) {
    throw new Error(`assertion failed: ${message}`);
  }
  assertions += 1;
}

function assertEqual(actual, expected, message) {
  if (!Object.is(actual, expected)) {
    throw new Error(
      `assertion failed: ${message}: expected ${String(expected)}, got ${String(actual)}`,
    );
  }
  assertions += 1;
}

function assertDeepEqual(actual, expected, message) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) {
    throw new Error(`assertion failed: ${message}: expected ${b}, got ${a}`);
  }
  assertions += 1;
}

// ---------------------------------------------------------------------------
// Raw ABI: abi_version and small response_copy buffer semantics.
// ---------------------------------------------------------------------------
const { instance } = await WebAssembly.instantiate(wasmBytes, {});
const raw = instance.exports;
if (typeof raw.__wasm_call_ctors === "function") {
  raw.__wasm_call_ctors();
}
assertEqual(raw.blood_effect_abi_version() >>> 0, 1, "raw ABI version is 1");

const rawRequest = encoder.encode(
  JSON.stringify({ v: 1, op: "drop", handle: 1 }),
);
const rawRequestPtr = raw.blood_alloc(rawRequest.length, 16) >>> 0;
assert(rawRequestPtr !== 0, "raw blood_alloc for request");
new Uint8Array(raw.memory.buffer, rawRequestPtr, rawRequest.length).set(rawRequest);
const rawResponseHandle = raw.blood_effect_dispatch(rawRequestPtr, rawRequest.length);
raw.blood_free(rawRequestPtr, rawRequest.length);
assert(typeof rawResponseHandle === "bigint", "dispatch returns a u64 handle as BigInt");
assert(rawResponseHandle !== 0n, "dispatch returns nonzero response handle");

const requiredLength = raw.blood_effect_response_len(rawResponseHandle) >>> 0;
assert(requiredLength > 0, "response_len reports staged bytes");
const smallSize = 8;
assert(requiredLength > smallSize, "response is larger than the tiny buffer");
const smallPtr = raw.blood_alloc(smallSize, 16) >>> 0;
assert(smallPtr !== 0, "raw blood_alloc for small buffer");
const smallCopied = raw.blood_effect_response_copy(rawResponseHandle, smallPtr, smallSize) >>> 0;
assertEqual(smallCopied, requiredLength, "small response_copy returns required length");
// Response must not be consumed by the too-small copy: a full-sized copy works.
const fullPtr = raw.blood_alloc(requiredLength, 16) >>> 0;
assert(fullPtr !== 0, "raw blood_alloc for full buffer");
const fullCopied = raw.blood_effect_response_copy(rawResponseHandle, fullPtr, requiredLength) >>> 0;
assertEqual(fullCopied, requiredLength, "full response_copy succeeds after small buffer");
const rawResponseText = decoder.decode(
  new Uint8Array(raw.memory.buffer, fullPtr, fullCopied).slice(),
);
const rawResponse = JSON.parse(rawResponseText);
assertEqual(rawResponse.status, "rejected", "drop unknown handle is rejected");
assertEqual(rawResponse.error.code, "E_BAD_HANDLE", "unknown handle reports E_BAD_HANDLE");
assertEqual(
  raw.blood_effect_response_copy(rawResponseHandle, fullPtr, requiredLength) >>> 0,
  0,
  "response_copy after consumption returns 0",
);
raw.blood_free(smallPtr, smallSize);
raw.blood_free(fullPtr, requiredLength);
raw.blood_effect_response_free(rawResponseHandle);
assertEqual(
  raw.blood_effect_response_len(rawResponseHandle) >>> 0,
  0,
  "response_len after free is 0",
);

// ---------------------------------------------------------------------------
// JS wrapper client.
// ---------------------------------------------------------------------------
const client = await loadBloodEffect(wasmBytes);
assertEqual(client.abiVersion(), 1, "client ABI version is 1");

// ---------------------------------------------------------------------------
// Compiled module reuse: one WebAssembly.Module, isolated instances.
// ---------------------------------------------------------------------------
const cached = await compileBloodEffect(wasmBytes);
assert(cached.module instanceof WebAssembly.Module, "compileBloodEffect yields a WebAssembly.Module");
assertEqual(WebAssembly.Module.imports(cached.module).length, 0, "compiled module has zero imports");
const cachedFromResponse = await compileBloodEffect(Promise.resolve(new Response(wasmBytes)));
assert(
  cachedFromResponse.module instanceof WebAssembly.Module,
  "compileBloodEffect accepts a promised Response",
);

// Response HTTP failures, WebAssembly.compileStreaming, and MIME fallback.
let notFoundError;
try {
  await compileBloodEffect(new Response("missing", { status: 404, statusText: "Not Found" }));
} catch (error) {
  notFoundError = error;
}
assert(notFoundError instanceof Error, "non-OK Response rejects with Error");
assert(
  notFoundError.message.includes("404 Not Found"),
  "non-OK Response error includes HTTP status",
);
let serverError;
try {
  await compileBloodEffect(Promise.resolve(new Response(wasmBytes, { status: 500 })));
} catch (error) {
  serverError = error;
}
assert(serverError instanceof Error, "500 Response rejects with Error");
assert(serverError.message.includes("(500)"), "500 Response error formats status without trailing space");

const originalCompileStreaming = WebAssembly.compileStreaming;
let compileStreamingCalls = 0;
WebAssembly.compileStreaming = (response) => {
  compileStreamingCalls += 1;
  return originalCompileStreaming.call(WebAssembly, response);
};
try {
  const streamedResponse = new Response(wasmBytes, {
    headers: { "content-type": "application/wasm" },
  });
  let streamedArrayBufferCalls = 0;
  const rawStreamedArrayBuffer = streamedResponse.arrayBuffer.bind(streamedResponse);
  streamedResponse.arrayBuffer = () => {
    streamedArrayBufferCalls += 1;
    return rawStreamedArrayBuffer();
  };
  const streamedCompiled = await compileBloodEffect(streamedResponse);
  assertEqual(compileStreamingCalls, 1, "application/wasm Response uses compileStreaming");
  assertEqual(streamedArrayBufferCalls, 0, "streamed Response does not call arrayBuffer");
  assertEqual(streamedResponse.bodyUsed, true, "streamed Response body is consumed");
  assert(
    streamedCompiled.module instanceof WebAssembly.Module,
    "compileStreaming Response yields a WebAssembly.Module",
  );

  const textFallbackResponse = new Response(wasmBytes, {
    headers: { "content-type": "text/plain" },
  });
  let textArrayBufferCalls = 0;
  const rawTextArrayBuffer = textFallbackResponse.arrayBuffer.bind(textFallbackResponse);
  textFallbackResponse.arrayBuffer = () => {
    textArrayBufferCalls += 1;
    return rawTextArrayBuffer();
  };
  const mimeFallbackCompiled = await compileBloodEffect(textFallbackResponse);
  assertEqual(compileStreamingCalls, 1, "text/plain Response skips compileStreaming");
  assertEqual(textArrayBufferCalls, 1, "text/plain Response falls back to arrayBuffer");
  assert(
    mimeFallbackCompiled.module instanceof WebAssembly.Module,
    "text/plain MIME fallback compiles via arrayBuffer",
  );

  const missingHeaderResponse = new Response(wasmBytes);
  const missingHeaderCompiled = await compileBloodEffect(missingHeaderResponse);
  assertEqual(compileStreamingCalls, 1, "missing Content-Type Response skips compileStreaming");
  assert(
    missingHeaderCompiled.module instanceof WebAssembly.Module,
    "missing Content-Type fallback compiles via arrayBuffer",
  );
} finally {
  WebAssembly.compileStreaming = originalCompileStreaming;
}

const corruptBytes = new Uint8Array(wasmBytes);
corruptBytes[4] = 0xff;
const corruptResponse = new Response(corruptBytes, {
  headers: { "content-type": "application/wasm" },
});
let corruptArrayBufferCalls = 0;
const rawCorruptArrayBuffer = corruptResponse.arrayBuffer.bind(corruptResponse);
corruptResponse.arrayBuffer = () => {
  corruptArrayBufferCalls += 1;
  return rawCorruptArrayBuffer();
};
let corruptError;
try {
  await compileBloodEffect(corruptResponse);
} catch (error) {
  corruptError = error;
}
assertEqual(corruptArrayBufferCalls, 0, "corrupt application/wasm Response does not call arrayBuffer");
assertEqual(corruptResponse.bodyUsed, true, "corrupt streamed Response body is consumed");
assert(
  corruptError instanceof WebAssembly.CompileError,
  "corrupt application/wasm Response rejects with CompileError",
);

let usedResponseError;
const usedResponse = new Response(wasmBytes, {
  headers: { "content-type": "application/wasm" },
});
await usedResponse.arrayBuffer();
try {
  await compileBloodEffect(usedResponse);
} catch (error) {
  usedResponseError = error;
}
assert(usedResponseError instanceof Error, "already-used Response rejects");

const lockedResponse = new Response(wasmBytes, {
  headers: { "content-type": "application/wasm" },
});
const lockedReader = lockedResponse.body.getReader();
let lockedResponseError;
try {
  await compileBloodEffect(lockedResponse);
} catch (error) {
  lockedResponseError = error;
} finally {
  lockedReader.releaseLock();
}
assert(lockedResponseError instanceof Error, "locked Response rejects");

// Reusing one Module must give each raw instance its own linear memory.
const rawA = await WebAssembly.instantiate(cached.module, {});
const rawB = await WebAssembly.instantiate(cached.module, {});
assert(
  rawA.exports.memory !== rawB.exports.memory,
  "reused module yields distinct WebAssembly.Memory objects",
);
assert(
  rawA.exports.memory.buffer !== rawB.exports.memory.buffer,
  "reused module yields distinct linear memory buffers",
);

const cachedClientA = await cached.instantiate();
const cachedClientB = await cached.instantiate();
assert(cachedClientA !== cachedClientB, "cached instantiate returns a fresh client");
assertEqual(cachedClientA.abiVersion(), 1, "cached client A ABI version is 1");
assertEqual(cachedClientB.abiVersion(), 1, "cached client B ABI version is 1");

const cachedSimpleSource = `import { Effect } from "effect"
Effect.succeed(1)`;
const stateSource = `import { Effect, Ref } from "effect"
Effect.gen(function* () {
    const r = yield* Ref.make(0)
    yield* Ref.update(r, (x) => x + 1)
    return yield* Ref.get(r)
})`;
const stateA = cachedClientA.compile(stateSource);
const stateB = cachedClientB.compile(stateSource);
assertEqual(stateA.ok, true, "cached client A state compile succeeds");
assertEqual(stateB.ok, true, "cached client B state compile succeeds");
const stateStepA = cachedClientA.step(stateA.handle);
const stateStepB = cachedClientB.step(stateB.handle);
assertEqual(stateStepA.status, "done", "cached client A state program completes");
assertEqual(stateStepA.value, 1, "cached client A state value");
assertEqual(stateStepB.status, "done", "cached client B state program completes");
assertEqual(stateStepB.value, 1, "cached client B state value");
assertEqual(cachedClientA.drop(stateA.handle).ok, true, "cached client A drop succeeds");

// A heavy run on A must not affect B or a newly instantiated client.
const heavySource = `import { Effect } from "effect"
Effect.succeed("${"x".repeat(4096)}".split("").map((x) => x + x))`;
const heavyRun = await cachedClientA.run(heavySource);
assertEqual(heavyRun.status, "done", "cached client A heavy run completes");
assertEqual(heavyRun.value.length, 4096, "cached client A heavy run result length");
const afterDropB = cachedClientB.compile(cachedSimpleSource);
assertEqual(afterDropB.ok, true, "cached client B compiles after A drops its handle");
const afterDropBStep = cachedClientB.step(afterDropB.handle);
assertEqual(afterDropBStep.status, "done", "cached client B runs after A drops its handle");
assertEqual(afterDropBStep.value, 1, "cached client B state is unaffected by A");
assertEqual(cachedClientB.drop(afterDropB.handle).ok, true, "cached client B drop succeeds");
const freshCachedClient = await cached.instantiate();
const freshCachedRun = await freshCachedClient.run(cachedSimpleSource);
assertEqual(freshCachedRun.status, "done", "fresh cached instance runs after A heavy allocation");
assertEqual(freshCachedRun.value, 1, "fresh cached instance starts clean");

const mainSource = `import { Effect, Console, Clock } from "effect"
import { search } from "tools"
Effect.gen(function* () {
    yield* Console.log("before")
    yield* Clock.now
    yield* search("alpha")
    yield* Console.log("after")
    return 7
})`;

// compile -> need_tools -> async JS tool execution -> resume -> done + logs delta
const compiled = client.compile(mainSource, {
  services: ["Console.log", "Clock.now"],
  tools: [{ name: "search", description: "lookup" }],
});
assertEqual(compiled.ok, true, "compile succeeds");
assert(typeof compiled.handle === "bigint", "compile handle is BigInt");
const handle = compiled.handle;
const stepStatus = client.step(handle);
assertEqual(stepStatus.status, "need_tools", "step suspends with need_tools");
assertEqual(stepStatus.batch.length, 1, "one pending tool call");
assertEqual(stepStatus.batch[0].tool, "search", "tool name");
assertEqual(stepStatus.batch[0].args, "alpha", "tool args");
assertDeepEqual(stepStatus.logs, ["before"], "step logs delta");

const toolResults = await Promise.all(
  stepStatus.batch.map(async (request) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { call_id: request.call_id, ok: true, value: `async-${request.args}` };
  }),
);
const resumeStatus = client.resume(handle, toolResults);
assertEqual(resumeStatus.status, "done", "resume completes the program");
assertEqual(resumeStatus.value, 7, "done value");
assertDeepEqual(resumeStatus.logs, ["after"], "resume logs delta excludes earlier logs");
const dropStatus = client.drop(handle);
assertEqual(dropStatus.ok, true, "drop succeeds");

// High-level run with async handlers and drop in finally
const runStatus = await client.run(mainSource, {
  services: ["Console.log", "Clock.now"],
  tools: ["search"],
  handlers: {
    search: async (args) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return `ran-${args}`;
    },
  },
});
assertEqual(runStatus.status, "done", "run completes");
assertEqual(runStatus.value, 7, "run value");
assertDeepEqual(runStatus.logs, ["before", "after"], "run preserves logs across need_tools");

// ---------------------------------------------------------------------------
// Tool failure (ok: false) -> failed with error payload.
// ---------------------------------------------------------------------------
const toolSource = `import { Effect } from "effect"
import { search } from "tools"
Effect.gen(function* () {
    yield* search("x")
    return 1
})`;
const toolCompiled = client.compile(toolSource, { tools: ["search"] });
assertEqual(toolCompiled.ok, true, "tool compile succeeds");
const toolStep = client.step(toolCompiled.handle);
assertEqual(toolStep.status, "need_tools", "tool program suspends");
const failedStatus = client.resume(toolCompiled.handle, [
  { call_id: toolStep.batch[0].call_id, ok: false, error: "tool unavailable" },
]);
assertEqual(failedStatus.status, "failed", "tool failure fails the fiber");
assertEqual(failedStatus.error, "tool unavailable", "failed error payload");
assertEqual(client.drop(toolCompiled.handle).ok, true, "drop failed handle");

const thrownRun = await client.run(toolSource, {
  tools: ["search"],
  handlers: {
    search: async () => {
      throw new Error("handler boom");
    },
  },
});
assertEqual(thrownRun.status, "failed", "throwing handler fails the run");
assertEqual(thrownRun.error, "handler boom", "thrown handler error payload");

// ---------------------------------------------------------------------------
// AbortSignal: pre-aborted, stalled handler abort, late handler rejection,
// default reason fallback, and listener cleanup on a normal run.
// ---------------------------------------------------------------------------
const abortSucceedSource = `import { Effect } from "effect"
Effect.succeed(1)`;
const unhandledRejections = [];
const onUnhandledRejection = (reason) => {
  unhandledRejections.push(reason);
};
process.on("unhandledRejection", onUnhandledRejection);
try {
  const preAbortedController = new AbortController();
  preAbortedController.abort("pre-aborted-reason");
  let preAbortedCalls = 0;
  let preAbortedReason;
  try {
    await client.run(mainSource, {
      services: ["Console.log", "Clock.now"],
      tools: ["search"],
      handlers: {
        search: () => {
          preAbortedCalls += 1;
          return "should-not-run";
        },
      },
      signal: preAbortedController.signal,
    });
  } catch (error) {
    preAbortedReason = error;
  }
  assertEqual(preAbortedReason, "pre-aborted-reason", "pre-aborted run rejects with signal.reason");
  assertEqual(preAbortedCalls, 0, "pre-aborted run does not invoke tool handlers");
  const afterPreAbort = await client.run(abortSucceedSource);
  assertEqual(afterPreAbort.status, "done", "client remains usable after pre-aborted run");
  assertEqual(afterPreAbort.value, 1, "post-pre-abort run value");

  const stalledController = new AbortController();
  let stalledCalls = 0;
  const stalledStart = Date.now();
  const stalledRun = client.run(mainSource, {
    services: ["Console.log", "Clock.now"],
    tools: ["search"],
    handlers: {
      search: () => {
        stalledCalls += 1;
        return new Promise(() => {});
      },
    },
    signal: stalledController.signal,
  });
  setTimeout(() => stalledController.abort("stalled-tool"), 5);
  let stalledReason;
  try {
    await stalledRun;
  } catch (error) {
    stalledReason = error;
  }
  assertEqual(stalledReason, "stalled-tool", "stalled handler run rejects with abort reason");
  assertEqual(stalledCalls, 1, "stalled handler was invoked once before abort");
  assert(Date.now() - stalledStart < 1000, "stalled handler abort returns promptly");
  const afterStalled = await client.run(abortSucceedSource);
  assertEqual(afterStalled.status, "done", "client remains usable after aborted tool batch");
  assertEqual(afterStalled.value, 1, "post-stalled-abort run value");

  const lateRejectController = new AbortController();
  const lateRejectRun = client.run(mainSource, {
    services: ["Console.log", "Clock.now"],
    tools: ["search"],
    handlers: {
      search: () =>
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("late handler failure")), 20),
        ),
    },
    signal: lateRejectController.signal,
  });
  setTimeout(() => lateRejectController.abort("late-reject-abort"), 2);
  let lateRejectReason;
  try {
    await lateRejectRun;
  } catch (error) {
    lateRejectReason = error;
  }
  assertEqual(lateRejectReason, "late-reject-abort", "late-reject handler aborts promptly");
  await new Promise((resolve) => setTimeout(resolve, 40));
  assertEqual(
    unhandledRejections.length,
    0,
    "aborted tool batch produced no unhandled rejections",
  );

  const defaultAbortController = new AbortController();
  defaultAbortController.abort();
  let defaultAbortReason;
  try {
    await client.run(abortSucceedSource, { signal: defaultAbortController.signal });
  } catch (error) {
    defaultAbortReason = error;
  }
  assert(
    typeof defaultAbortReason === "object" && defaultAbortReason !== null,
    "default abort rejects with an error object",
  );
  assertEqual(defaultAbortReason.name, "AbortError", "default abort reason name is AbortError");

  const reasonlessSignal = {
    aborted: true,
    reason: undefined,
    addEventListener() {},
    removeEventListener() {},
  };
  let reasonlessError;
  try {
    await client.run(abortSucceedSource, { signal: reasonlessSignal });
  } catch (error) {
    reasonlessError = error;
  }
  assert(reasonlessError instanceof Error, "undefined abort reason falls back to Error");
  assertEqual(reasonlessError.name, "AbortError", "undefined abort reason fallback name is AbortError");

  const cleanController = new AbortController();
  let addedListeners = 0;
  let removedListeners = 0;
  const rawAdd = cleanController.signal.addEventListener.bind(cleanController.signal);
  const rawRemove = cleanController.signal.removeEventListener.bind(cleanController.signal);
  cleanController.signal.addEventListener = (type, listener, options) => {
    if (type === "abort") addedListeners += 1;
    return rawAdd(type, listener, options);
  };
  cleanController.signal.removeEventListener = (type, listener, options) => {
    if (type === "abort") removedListeners += 1;
    return rawRemove(type, listener, options);
  };
  const cleanRun = await client.run(mainSource, {
    services: ["Console.log", "Clock.now"],
    tools: ["search"],
    handlers: { search: () => "ok" },
    signal: cleanController.signal,
  });
  assertEqual(cleanRun.status, "done", "non-aborted signal run completes");
  assertEqual(cleanRun.value, 7, "non-aborted signal run value");
  assertEqual(addedListeners, 1, "non-aborted signal attaches one abort listener");
  assertEqual(removedListeners, 1, "non-aborted signal removes abort listener");

  // Handlers observe the run's AbortSignal on ToolRequest when one is provided.
  const forwardController = new AbortController();
  let forwardedSignal;
  const forwardRun = await client.run(mainSource, {
    services: ["Console.log", "Clock.now"],
    tools: ["search"],
    handlers: {
      search: (args, request) => {
        forwardedSignal = request.signal;
        return `ok-${args}`;
      },
    },
    signal: forwardController.signal,
  });
  assertEqual(forwardRun.status, "done", "signal-forwarding run completes");
  assertEqual(forwardRun.value, 7, "signal-forwarding run value");
  assertEqual(forwardedSignal, forwardController.signal, "handler request.signal is the run signal");
  let omittedSignal = "unset";
  const omittedRun = await client.run(mainSource, {
    services: ["Console.log", "Clock.now"],
    tools: ["search"],
    handlers: {
      search: (args, request) => {
        omittedSignal = request.signal;
        return `ok-${args}`;
      },
    },
  });
  assertEqual(omittedRun.status, "done", "signal-omitted run completes");
  assertEqual(omittedRun.value, 7, "signal-omitted run value");
  assertEqual(omittedSignal, undefined, "handler request.signal is undefined without a run signal");

  // Abort synchronously from the first handler in a multi-tool batch; the
  // remaining handlers in the batch must not run.
  const syncBatchSource = `import { Effect } from "effect"
import { fetchItem } from "tools"
Effect.all([
    fetchItem({ key: "a" }),
    fetchItem({ key: "b" }),
    fetchItem({ key: "c" })
])`;
  const syncBatchController = new AbortController();
  const syncBatchCalls = [];
  let syncBatchReason;
  try {
    await client.run(syncBatchSource, {
      tools: ["fetchItem"],
      handlers: {
        fetchItem: (args) => {
          syncBatchCalls.push(args.key);
          if (args.key === "a") {
            syncBatchController.abort("sync-batch-abort");
          }
          return `ok-${args.key}`;
        },
      },
      signal: syncBatchController.signal,
    });
  } catch (error) {
    syncBatchReason = error;
  }
  assertEqual(syncBatchReason, "sync-batch-abort", "sync handler abort rejects with abort reason");
  assertDeepEqual(
    syncBatchCalls,
    ["a"],
    "subsequent handlers in the batch do not run after synchronous abort",
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  assertEqual(
    unhandledRejections.length,
    0,
    "sync abort in multi-tool batch produced no unhandled rejections",
  );

  // Multi-batch need_tools loop keeps listener add/remove counts balanced.
  const multiBatchSource = `import { Effect } from "effect"
import { fetchItem } from "tools"
Effect.gen(function* () {
    const results = yield* Effect.forEach(["a", "b", "c", "d"], (k) => fetchItem({ key: k }), { concurrency: 2 })
    return results.length
})`;
  addedListeners = 0;
  removedListeners = 0;
  const multiBatchRun = await client.run(multiBatchSource, {
    tools: ["fetchItem"],
    handlers: {
      fetchItem: (args) => ({ key: args.key, n: 1 }),
    },
    signal: cleanController.signal,
  });
  assertEqual(multiBatchRun.status, "done", "multi-batch signal run completes");
  assertEqual(multiBatchRun.value, 4, "multi-batch signal run value");
  assertEqual(addedListeners, 2, "multi-batch run attaches one listener per batch");
  assertEqual(removedListeners, 2, "multi-batch run removes each batch listener");
} finally {
  process.off("unhandledRejection", onUnhandledRejection);
}

// ---------------------------------------------------------------------------
// Unsupported syntax -> compile rejection with exact span.
// ---------------------------------------------------------------------------
const unsupportedSource = `import { Effect } from "effect"
Effect.gen(function* () {
    const v = "é"; while (true) {}
})`;
const rejected = client.compile(unsupportedSource);
assertEqual(rejected.ok, false, "unsupported syntax is rejected");
assertEqual(rejected.error.code, "E_UNSUPPORTED_SYNTAX", "diagnostic code");
assertEqual(rejected.error.message, "unsupported: while", "diagnostic message");
assertEqual(rejected.error.hint, "use for..of or Effect.forEach", "diagnostic hint");
assertDeepEqual(
  rejected.error.span,
  {
    start_line: 3,
    start_col: 20,
    end_line: 3,
    end_col: 25,
    byte_start: 78,
    byte_end: 83,
  },
  "diagnostic span is exact",
);

// ---------------------------------------------------------------------------
// Fuel limit -> limit_exceeded without poisoning the instance.
// ---------------------------------------------------------------------------
const succeedSource = `import { Effect } from "effect"
Effect.succeed(1)`;
const fuelCompiled = client.compile(succeedSource);
assertEqual(fuelCompiled.ok, true, "fuel compile succeeds");
const limited = client.step(fuelCompiled.handle, { fuel: 0 });
assertEqual(limited.status, "limit_exceeded", "fuel exhaustion status");
assertEqual(limited.limit, "fuel", "limit kind is fuel");
assertEqual(client.drop(fuelCompiled.handle).ok, true, "drop limited handle");
const afterLimit = await client.run(succeedSource);
assertEqual(afterLimit.status, "done", "instance still works after limit_exceeded");
assertEqual(afterLimit.value, 1, "post-limit run value");

// ---------------------------------------------------------------------------
// drop and double-drop -> E_BAD_HANDLE.
// ---------------------------------------------------------------------------
const dropCompiled = client.compile(succeedSource);
assertEqual(dropCompiled.ok, true, "drop compile succeeds");
assertEqual(client.drop(dropCompiled.handle).ok, true, "first drop succeeds");
const doubleDrop = client.drop(dropCompiled.handle);
assertEqual(doubleDrop.status, "rejected", "double drop is rejected");
assertEqual(doubleDrop.error.code, "E_BAD_HANDLE", "double drop code");

// ---------------------------------------------------------------------------
// UTF-8 multi-byte string round-trip.
// ---------------------------------------------------------------------------
const utf8Source = `import { Effect } from "effect"
Effect.succeed("café 🚀")`;
const utf8Status = await client.run(utf8Source);
assertEqual(utf8Status.status, "done", "utf8 program completes");
assertEqual(utf8Status.value, "café 🚀", "utf8 string round-trips");

// ---------------------------------------------------------------------------
// yield* value bindings round-trip a tool result through the Wasm wire.
// ---------------------------------------------------------------------------
const yieldReturnSource = `import { Effect } from "effect"
import { search } from "tools"
Effect.gen(function* () {
    const r = yield* search("alpha")
    return r
})`;
const yieldReturnRun = await client.run(yieldReturnSource, {
  tools: ["search"],
  handlers: {
    search: async (args) => `returned-${args}`,
  },
});
assertEqual(yieldReturnRun.status, "done", "yield* tool binding completes");
assertEqual(yieldReturnRun.value, "returned-alpha", "yield* tool value survives wire decode");

// ---------------------------------------------------------------------------
// catchAll recovers from an async JS tool failure inside real Wasm.
// ---------------------------------------------------------------------------
const catchAllSource = `import { Effect } from "effect"
import { search } from "tools"
Effect.catchAll(search("boom"), (err) => Effect.succeed("recovered:" + err))`;
const catchAllRun = await client.run(catchAllSource, {
  tools: ["search"],
  handlers: {
    search: async () => {
      throw new Error("boom");
    },
  },
});
assertEqual(catchAllRun.status, "done", "catchAll recovers tool failure");
assertEqual(catchAllRun.value, "recovered:boom", "catchAll receives tool error payload");

// ---------------------------------------------------------------------------
// Nested map + flatMap + andThen combinators as an entry program.
// ---------------------------------------------------------------------------
const combinatorsSource = `import { Effect } from "effect"
Effect.andThen(
    Effect.map(
        Effect.flatMap(Effect.succeed(2), (x) => Effect.succeed(x + 1)),
        (y) => y * 3
    ),
    (z) => Effect.succeed(z + 4)
)`;
const combinatorsRun = await client.run(combinatorsSource);
assertEqual(combinatorsRun.status, "done", "nested combinators complete");
assertEqual(combinatorsRun.value, 13, "nested combinator result");

// ---------------------------------------------------------------------------
// Value semantics, truthiness, callback branches, and extreme call depth.
// ---------------------------------------------------------------------------
const aliasSource = `import { Effect } from "effect"
Effect.gen(function* () {
    const a = 1
    let b = a
    b = 2
    return a
})`;
const aliasRun = await client.run(aliasSource);
assertEqual(aliasRun.status, "done", "const alias program completes");
assertEqual(aliasRun.value, 1, "const value is not aliased to let mutation");

const notEmptySource = `import { Effect } from "effect"
Effect.succeed(!"")`;
const notEmptyRun = await client.run(notEmptySource);
assertEqual(notEmptyRun.status, "done", "unary not program completes");
assertEqual(notEmptyRun.value, true, "unary ! on empty string is true");

const branchCatchSource = `import { Effect } from "effect"
Effect.catchAll(Effect.fail("x"), (e) => {
    if (e === "x") {
        return Effect.succeed("yes")
    } else {
        return Effect.succeed("no")
    }
})`;
const branchCatchRun = await client.run(branchCatchSource);
assertEqual(branchCatchRun.status, "done", "catchAll if/else callback completes");
assertEqual(branchCatchRun.value, "yes", "catchAll if/else returns taken branch");

const zeroDepth = await client.run(succeedSource, { limits: { max_call_depth: 0 } });
assertEqual(zeroDepth.status, "limit_exceeded", "zero call depth is limited");
assertEqual(zeroDepth.limit, "call_depth", "zero call depth reports call_depth");

const hugeDepthRun = await client.run(catchAllSource, {
  tools: ["search"],
  limits: { max_call_depth: 4294967295 },
  handlers: {
    search: async () => {
      throw new Error("boom");
    },
  },
});
assertEqual(hugeDepthRun.status, "done", "u32 max call depth does not trap Wasm");
assertEqual(hugeDepthRun.value, "recovered:boom", "u32 max call depth program completes");

// ---------------------------------------------------------------------------
// M2 data helpers: async tool array-of-objects, filter/map/slice, for..of, and
// $obj single-key object round-trips across the real Wasm binary.
// ---------------------------------------------------------------------------
const dataSource = `import { Effect } from "effect"
import { query } from "tools"
Effect.gen(function* () {
    const result = yield* query({ q: "alpha", limit: 3 })
    const names = result.filter((item) => { return item.score >= 10 }).map((item) => item.name)
    let total = 0
    for (const item of result) {
        if (item.score < 0) {
            continue
        }
        total = total + item.score
    }
    const selected = result.slice(0, 2)
    return { count: names.length, items: names, total: total, selected: selected, custom: { $custom: 1 } }
})`;
const dataRun = await client.run(dataSource, {
  tools: ["query"],
  handlers: {
    query: async (args) => {
      assertDeepEqual(args, { q: "alpha", limit: 3 }, "tool args object round-trip");
      await new Promise((resolve) => setTimeout(resolve, 1));
      return [
        { name: "alpha-one", score: 5 },
        { name: "alpha-two", score: 12 },
        { name: "alpha-three", score: 20 },
      ];
    },
  },
});
assertEqual(dataRun.status, "done", "M2 data codemode completes");
assertDeepEqual(
  dataRun.value,
  {
    count: 2,
    items: ["alpha-two", "alpha-three"],
    total: 37,
    selected: [
      { name: "alpha-one", score: 5 },
      { name: "alpha-two", score: 12 },
    ],
    custom: { $custom: 1 },
  },
  "M2 data result round-trips nested objects arrays and $obj wrapper",
);

const dollarSource = `import { Effect } from "effect"
import { echo } from "tools"
Effect.gen(function* () {
    const r = yield* echo({ $custom: 1 })
    return r
})`;
const dollarRun = await client.run(dollarSource, {
  tools: ["echo"],
  handlers: {
    echo: async (args) => {
      assertDeepEqual(args, { $custom: 1 }, "host receives unwrapped $obj tool args");
      return { $custom: 1 };
    },
  },
});
assertEqual(dollarRun.status, "done", "$obj single-key round-trip completes");
assertDeepEqual(dollarRun.value, { $custom: 1 }, "$obj single-key round-trips host/guest");

// ---------------------------------------------------------------------------
// M2 concurrency: Effect.forEach with a bounded parallel batch and Effect.all
// fail-fast recovery across the real Wasm binary.
// ---------------------------------------------------------------------------
const parallelSource = `import { Effect } from "effect"
import { fetchItem } from "tools"
Effect.gen(function* () {
    const results = yield* Effect.forEach(["a", "b", "c", "d"], (k) => fetchItem({ key: k }), { concurrency: 2 })
    const items = results.filter((r) => r.n > 0).map((r) => r.key + ":" + r.n)
    return { count: items.length, items }
})`;
const parallelCompiled = client.compile(parallelSource, { tools: ["fetchItem"] });
assertEqual(parallelCompiled.ok, true, "parallel forEach compile succeeds");
const parallelHandle = parallelCompiled.handle;
const batchSizes = [];
let maxConcurrent = 0;
let activeTools = 0;
let parallelStatus = client.step(parallelHandle);
while (parallelStatus.status === "need_tools") {
  batchSizes.push(parallelStatus.batch.length);
  const completed = [];
  await Promise.all(
    parallelStatus.batch.map(async (request) => {
      activeTools += 1;
      if (activeTools > maxConcurrent) {
        maxConcurrent = activeTools;
      }
      const key = request.args.key;
      await new Promise((resolve) => setTimeout(resolve, key === "a" ? 20 : 4));
      activeTools -= 1;
      completed.push({
        call_id: request.call_id,
        ok: true,
        value: { key, n: key.charCodeAt(0) },
      });
    }),
  );
  parallelStatus = client.resume(parallelHandle, completed);
}
assertDeepEqual(batchSizes, [2, 2], "parallel forEach emits bounded batches [2, 2]");
assertEqual(maxConcurrent, 2, "host executes each need_tools batch via Promise.all");
assertEqual(parallelStatus.status, "done", "parallel forEach completes");
if (parallelStatus.status === "done") {
  assertDeepEqual(
    parallelStatus.value,
    { count: 4, items: ["a:97", "b:98", "c:99", "d:100"] },
    "parallel forEach preserves input order through filter/map",
  );
}
assertEqual(client.drop(parallelHandle).ok, true, "drop parallel forEach handle");

const failFastSource = `import { Effect } from "effect"
import { fetchItem } from "tools"
Effect.catchAll(
    Effect.all([
        fetchItem({ key: "a" }),
        fetchItem({ key: "b" }),
        fetchItem({ key: "c" })
    ]),
    (e) => Effect.succeed("caught:" + e)
)`;
const failFastRun = await client.run(failFastSource, {
  tools: ["fetchItem"],
  handlers: {
    fetchItem: async (args) => {
      if (args.key === "a" || args.key === "c") {
        throw new Error(`fail-${args.key}`);
      }
      return `ok-${args.key}`;
    },
  },
});
assertEqual(failFastRun.status, "done", "Effect.all fail-fast is caught by catchAll");
assertEqual(failFastRun.value, "caught:fail-a", "Effect.all propagates the lowest-index failure");

// ---------------------------------------------------------------------------
// Long postfix/binary chains are rejected cleanly by the parser (no Wasm trap).
// ---------------------------------------------------------------------------
function chainSource(prefix, suffix, count) {
  const body = `${prefix}${suffix.repeat(count)}`;
  return `import { Effect } from "effect"
Effect.gen(function* () {
    ${body}
})`;
}
const chainCases = [
  [`const o = { a: 1 }; return o`, ".a", 250, "postfix field chain"],
  [`const o = { a: 1 }; return o`, ".a", 165, "postfix field chain 165"],
  [`const o = [1]; return o`, "[0]", 200, "index chain"],
  [`return 0`, " + 1", 200, "binary add chain"],
  [`const o = \"x\"; return o`, ".trim()", 200, "trim chain"],
  [`const o = [1]; return o`, ".slice(0)", 200, "slice chain"],
];
for (const [prefix, suffix, count, label] of chainCases) {
  const res = client.compile(chainSource(prefix, suffix, count));
  assertEqual(res.ok, false, `long ${label} compiles to diagnostic`);
  if (res.ok === false) {
    assertEqual(res.error.code, "E_SYNTAX", `long ${label} diagnostic code`);
    assert(
      res.error.message.includes("nesting depth exceeds limit"),
      `long ${label} reports nesting depth`,
    );
  }
}
const nearLimitBin = client.compile(chainSource("return 0", " + 1", 50));
assertEqual(nearLimitBin.ok, true, "50-step binary chain compiles under limit");
if (nearLimitBin.ok) {
  const nearBinStatus = client.step(nearLimitBin.handle);
  assertEqual(nearBinStatus.status, "done", "50-step binary chain executes");
  if (nearBinStatus.status === "done") {
    assertEqual(nearBinStatus.value, 50, "50-step binary chain result");
  }
  assertEqual(client.drop(nearLimitBin.handle).ok, true, "drop near-limit binary handle");
}
const nearLimitTrim = client.compile(chainSource('const o = "x"; return o', ".trim()", 40));
assertEqual(nearLimitTrim.ok, true, "40-step trim chain compiles under limit");
if (nearLimitTrim.ok) {
  const nearTrimStatus = client.step(nearLimitTrim.handle);
  assertEqual(nearTrimStatus.status, "done", "40-step trim chain executes");
  if (nearTrimStatus.status === "done") {
    assertEqual(nearTrimStatus.value, "x", "40-step trim chain result");
  }
  assertEqual(client.drop(nearLimitTrim.handle).ok, true, "drop near-limit trim handle");
}

// ---------------------------------------------------------------------------
// Large non-contiguous arr.map(x => [x]) fits tight memory without blowup.
// ---------------------------------------------------------------------------
const csv = Array(2500).fill("1").join(",");
const mapSource = `import { Effect } from "effect"
Effect.succeed(${JSON.stringify(csv)}.split(",").map(x => [x]))`;
const mapRun = await client.run(mapSource, { limits: { max_memory_bytes: 512 * 1024 } });
assertEqual(mapRun.status, "done", "2500-item map completes under 512KB memory");
if (mapRun.status === "done") {
  assert(Array.isArray(mapRun.value), "2500-item map returns an array");
  assertEqual(mapRun.value.length, 2500, "2500-item map preserves length");
  assertDeepEqual(mapRun.value[0], ["1"], "2500-item map callback result");
  assertDeepEqual(mapRun.value[2499], ["1"], "2500-item map tail callback result");
}

// ---------------------------------------------------------------------------
// Depth-20 shared DAG serialization and string conversion fail cleanly.
// ---------------------------------------------------------------------------
const dagPrefix = `import { Effect } from "effect"
Effect.gen(function* () {
    let a = 1
    for (const x of [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20]) {
        a = [a, a]
    }
    return `;
const dagReturnRun = await client.run(`${dagPrefix}a\n})`, {
  limits: { max_memory_bytes: 512 * 1024 },
});
assertEqual(dagReturnRun.status, "limit_exceeded", "depth-20 DAG return is limited");
if (dagReturnRun.status === "limit_exceeded") {
  assertEqual(dagReturnRun.limit, "memory", "depth-20 DAG return reports memory limit");
}
const dagConcatRun = await client.run(`${dagPrefix}"" + a\n})`, {
  limits: { max_memory_bytes: 512 * 1024 },
});
assertEqual(dagConcatRun.status, "limit_exceeded", "depth-20 DAG string concat is limited");
if (dagConcatRun.status === "limit_exceeded") {
  assertEqual(dagConcatRun.limit, "memory", "depth-20 DAG concat reports memory limit");
}

// ---------------------------------------------------------------------------
// Depth-66 nested return is rejected, never silently truncated to null.
// ---------------------------------------------------------------------------
const deep66Source = `import { Effect } from "effect"
Effect.gen(function* () {
    let a = 1
    const chars = "${"a".repeat(66)}".split("")
    for (const ch of chars) {
        a = [a]
    }
    return a
})`;
const deep66Run = await client.run(deep66Source);
assertEqual(deep66Run.status, "rejected", "depth-66 nested return is rejected");
if (deep66Run.status === "rejected") {
  assertEqual(deep66Run.error.code, "E_PROTOCOL", "depth-66 nested return reports E_PROTOCOL");
}

// ---------------------------------------------------------------------------
// Circular and non-plain values fail cleanly in dispatch() and resume().
// ---------------------------------------------------------------------------
function assertThrowsTypeError(fn, message) {
  let threw = false;
  try {
    fn();
  } catch (error) {
    threw = true;
    assert(error instanceof TypeError, `${message}: throws TypeError`);
  }
  assert(threw, `${message}: throws`);
}
const circularRequest = {};
circularRequest.self = circularRequest;
assertThrowsTypeError(
  () => client.dispatch({ v: 1, op: "drop", handle: 1, extra: circularRequest }),
  "circular dispatch request",
);
const wireSource = `import { Effect } from "effect"
import { echo } from "tools"
Effect.gen(function* () {
    const r = yield* echo("x")
    return r
})`;
const wireCompiled = client.compile(wireSource, { tools: ["echo"] });
assertEqual(wireCompiled.ok, true, "wire test compile succeeds");
const wireHandle = wireCompiled.handle;
const wireStep = client.step(wireHandle);
assertEqual(wireStep.status, "need_tools", "wire test suspends");
if (wireStep.status === "need_tools") {
  const callId = wireStep.batch[0].call_id;
  const circularValue = {};
  circularValue.self = circularValue;
  assertThrowsTypeError(
    () => client.resume(wireHandle, [{ call_id: callId, ok: true, value: circularValue }]),
    "circular resume value",
  );
  for (const [label, bad] of [
    ["Date", new Date()],
    ["Map", new Map()],
    ["Set", new Set()],
  ]) {
    assertThrowsTypeError(
      () => client.resume(wireHandle, [{ call_id: callId, ok: true, value: bad }]),
      `non-plain ${label} resume value`,
    );
  }
  const wireDone = client.resume(wireHandle, [{ call_id: callId, ok: true, value: 1 }]);
  assertEqual(wireDone.status, "done", "wire handle still usable after rejected resume values");
}
assertEqual(client.drop(wireHandle).ok, true, "drop wire handle");

// ---------------------------------------------------------------------------
// Wire escape round-trips and __proto__ safety.
// ---------------------------------------------------------------------------
const escapeSource = `import { Effect } from "effect"
import { echo } from "tools"
Effect.gen(function* () {
    const r = yield* echo(1)
    return r
})`;
for (const [label, value] of [
  ["$obj wrapper", { $obj: { a: 1 } }],
  ["$int-looking key", { $int: "123" }],
  ["$float-looking key", { $float: "NaN" }],
  ["nested $obj/$int-looking", { $obj: { $int: "456" } }],
]) {
  const escapeRun = await client.run(escapeSource, {
    tools: ["echo"],
    handlers: { echo: () => value },
  });
  assertEqual(escapeRun.status, "done", `${label} round-trip completes`);
  if (escapeRun.status === "done") {
    assertDeepEqual(escapeRun.value, value, `${label} round-trips exactly`);
  }
}
const protoValue = JSON.parse('{"__proto__":{"polluted":true},"a":1}');
const protoRun = await client.run(escapeSource, {
  tools: ["echo"],
  handlers: { echo: () => protoValue },
});
assertEqual(protoRun.status, "done", "__proto__ key round-trip completes");
assert(Object.prototype.polluted === undefined, "__proto__ did not pollute Object.prototype");
if (protoRun.status === "done") {
  const out = protoRun.value;
  assert(Object.getPrototypeOf(out) === Object.prototype, "__proto__ result keeps plain prototype");
  assert(Object.prototype.hasOwnProperty.call(out, "__proto__"), "__proto__ stays an own property");
  assertDeepEqual(out.a, 1, "__proto__ sibling field preserved");
}

// ---------------------------------------------------------------------------
// Missing handlers use own-property lookup (tool named "toString").
// ---------------------------------------------------------------------------
const toStringSource = `import { Effect } from "effect"
import { toString } from "tools"
Effect.gen(function* () {
    const r = yield* toString()
    return r
})`;
const toStringRun = await client.run(toStringSource, {
  tools: ["toString"],
  handlers: {},
});
assertEqual(toStringRun.status, "failed", "missing toString handler fails");
if (toStringRun.status === "failed") {
  assertEqual(
    toStringRun.error,
    "no handler for tool: toString",
    "prototype properties are not treated as tool handlers",
  );
}

// ---------------------------------------------------------------------------
// 20-fiber need_tools batch shares the 100k wire node budget across entries.
// ---------------------------------------------------------------------------
const wireDagSource = `import { Effect, Console } from "effect"
import { take } from "tools"
Effect.gen(function* () {
    yield* Console.log("pre")
    let a = 1
    for (const x of [1,2,3,4,5,6,7,8,9,10,11,12,13]) {
        a = [a, a]
    }
    return yield* Effect.all([
${"        take(a),".repeat(20)}
    ])
})`;
const wireDagCompiled = client.compile(wireDagSource, {
  services: ["Console.log"],
  tools: ["take"],
});
assertEqual(wireDagCompiled.ok, true, "20-fiber DAG batch source compiles");
if (wireDagCompiled.ok) {
  const wireDagHandle = wireDagCompiled.handle;
  const wireDagStep = client.step(wireDagHandle);
  assertEqual(wireDagStep.status, "limit_exceeded", "20-fiber DAG batch hits wire memory limit");
  if (wireDagStep.status === "limit_exceeded") {
    assertEqual(wireDagStep.limit, "memory", "20-fiber DAG batch reports memory limit");
    assertDeepEqual(wireDagStep.logs, ["pre"], "pre-error logs survive memory fallback");
  }
  const wireDagRetry = client.resume(wireDagHandle, [{ call_id: 1, ok: true, value: 1 }]);
  assertEqual(wireDagRetry.status, "rejected", "resume after wire memory limit is rejected");
  if (wireDagRetry.status === "rejected") {
    assertEqual(wireDagRetry.error.code, "E_HANDLE_STATE", "wire memory limit is terminal");
  }
  assertEqual(client.drop(wireDagHandle).ok, true, "drop wire DAG handle");
}

// ---------------------------------------------------------------------------
// 2,000-item Effect.forEach completes with linear memory under 2 MiB.
// ---------------------------------------------------------------------------
const largeForEachSource = `import { Effect } from "effect"
Effect.forEach("${"a".repeat(2000)}".split(""), (x) => Effect.succeed(1), { concurrency: 2 })`;
const largeForEachRun = await client.run(largeForEachSource, {
  limits: { max_memory_bytes: 2 * 1024 * 1024 },
});
assertEqual(largeForEachRun.status, "done", "2000-item forEach completes under 2 MiB");
if (largeForEachRun.status === "done") {
  assert(Array.isArray(largeForEachRun.value), "2000-item forEach returns an array");
  assertEqual(largeForEachRun.value.length, 2000, "2000-item forEach preserves length");
  assertEqual(largeForEachRun.value[0], 1, "2000-item forEach first value");
  assertEqual(largeForEachRun.value[1999], 1, "2000-item forEach last value");
}

// ---------------------------------------------------------------------------
// Effect.all rejects outer let reassignment at compile time.
// ---------------------------------------------------------------------------
const allReassignSource = `import { Effect } from "effect"
Effect.gen(function* () {
    let total = 0
    const rs = yield* Effect.all([
        Effect.gen(function* () {
            total = total + 1
            return total
        })
    ])
    return rs
})`;
const allReassign = client.compile(allReassignSource);
assertEqual(allReassign.ok, false, "Effect.all outer capture reassignment is rejected");
if (!allReassign.ok) {
  assertEqual(allReassign.error.code, "E_UNSUPPORTED_SYNTAX", "Effect.all reassign diagnostic code");
  assertEqual(
    allReassign.error.message,
    "cannot reassign outer variable inside Effect.all",
    "Effect.all reassign diagnostic message",
  );
  assertEqual(
    allReassign.error.hint,
    "return values from Effect.all and combine them after",
    "Effect.all reassign diagnostic hint",
  );
}

// ---------------------------------------------------------------------------
// M3: shared Ref across concurrent fibers and tool calls.
// ---------------------------------------------------------------------------
const refSource = `import { Effect, Ref } from "effect"
import { bump } from "tools"
Effect.gen(function* () {
    const r = yield* Ref.make(0)
    yield* Effect.all([
        Effect.gen(function* () {
            const v = yield* bump("a")
            yield* Ref.update(r, (old) => old + v)
        }),
        Effect.gen(function* () {
            const v = yield* bump("b")
            yield* Ref.update(r, (old) => old + v)
        })
    ])
    return yield* Ref.get(r)
})`;
const refRun = await client.run(refSource, {
  tools: ["bump"],
  handlers: {
    bump: async (key) => {
      await new Promise((resolve) => setTimeout(resolve, key === "a" ? 8 : 2));
      return key === "a" ? 1 : 2;
    },
  },
});
assertEqual(refRun.status, "done", "M3 shared Ref program completes");
assertEqual(refRun.value, 3, "M3 shared Ref accumulates concurrent updates");

// ---------------------------------------------------------------------------
// M3: Effect.race picks the faster sleep branch.
// ---------------------------------------------------------------------------
const raceRun = await client.run(`import { Effect } from "effect"
Effect.race(Effect.sleep(100), Effect.succeed("fast"))`);
assertEqual(raceRun.status, "done", "M3 Effect.race completes");
assertEqual(raceRun.value, "fast", "M3 Effect.race returns the first success");

// ---------------------------------------------------------------------------
// M3: Effect.timeout fails with catchable TimeoutError.
// ---------------------------------------------------------------------------
const timeoutRun = await client.run(`import { Effect } from "effect"
Effect.catchAll(
    Effect.timeout(Effect.sleep(50), 10),
    (e) => Effect.succeed("caught:" + e)
)`);
assertEqual(timeoutRun.status, "done", "M3 Effect.timeout failure is caught");
if (timeoutRun.status === "done") {
  assert(
    typeof timeoutRun.value === "string" &&
      timeoutRun.value.includes("TimeoutError"),
    "M3 Effect.timeout reports TimeoutError",
  );
}

// ---------------------------------------------------------------------------
// M3: Fiber.interrupt discards a pending tool call cleanly.
// ---------------------------------------------------------------------------
const interruptSource = `import { Effect, Fiber } from "effect"
import { slow } from "tools"
Effect.gen(function* () {
    const a = yield* Fiber.fork(slow("x"))
    const b = yield* Fiber.fork(Effect.succeed(1))
    yield* Fiber.join(b)
    yield* Fiber.interrupt(a)
    return "cancelled"
})`;
let slowCalls = 0;
const interruptRun = await client.run(interruptSource, {
  tools: ["slow"],
  handlers: {
    slow: async () => {
      slowCalls += 1;
      return "unexpected";
    },
  },
});
assertEqual(interruptRun.status, "done", "M3 Fiber.interrupt completes");
assertEqual(interruptRun.value, "cancelled", "M3 Fiber.interrupt result");
assertEqual(slowCalls, 0, "M3 Fiber.interrupt discards pending tool call");

// ---------------------------------------------------------------------------
// M3: returning a Ref fails cleanly at the wire boundary.
// ---------------------------------------------------------------------------
const refReturnRun = await client.run(`import { Effect, Ref } from "effect"
Effect.gen(function* () {
    return yield* Ref.make(1)
})`);
assertEqual(refReturnRun.status, "failed", "M3 returning a Ref fails cleanly");
if (refReturnRun.status === "failed") {
  assert(
    typeof refReturnRun.error === "string" &&
      refReturnRun.error.includes("TypeError") &&
      refReturnRun.error.includes("host boundary"),
    "M3 Ref boundary failure reports TypeError",
  );
}

// ---------------------------------------------------------------------------
// M3: background Fiber.fork children are isolated from Effect.all groups.
// ---------------------------------------------------------------------------
const forkIsolationRun = await client.run(`import { Effect, Fiber } from "effect"
Effect.gen(function* () {
    const bgOk = yield* Fiber.fork(Effect.succeed(99))
    const bgFail = yield* Fiber.fork(Effect.fail("bg"))
    const bgSleep = yield* Fiber.fork(Effect.gen(function* () {
        yield* Effect.sleep(20)
        return "survived"
    }))
    const results = yield* Effect.all([
        Effect.gen(function* () { yield* Effect.sleep(5); return 1 }),
        Effect.gen(function* () { yield* Effect.sleep(10); return 2 })
    ])
    const caughtAll = yield* Effect.catchAll(
        Effect.all([
            Effect.gen(function* () { yield* Effect.sleep(1); return yield* Effect.fail("boom") }),
            Effect.sleep(50)
        ]),
        (e) => Effect.succeed("caught:" + e)
    )
    const ok = yield* Fiber.join(bgOk)
    const fg = yield* Effect.catchAll(
        Fiber.join(bgFail),
        (e) => Effect.succeed("caught:" + e)
    )
    const sl = yield* Fiber.join(bgSleep)
    return [results[0], results[1], caughtAll, ok, fg, sl]
})`);
assertEqual(forkIsolationRun.status, "done", "M3 fork isolation completes");
if (forkIsolationRun.status === "done") {
  assertDeepEqual(
    forkIsolationRun.value,
    [1, 2, "caught:boom", 99, "caught:bg", "survived"],
    "M3 fork children do not corrupt or abort Effect.all",
  );
}

// ---------------------------------------------------------------------------
// M3: invalid Effect.timeout duration interrupts before running timed effects.
// ---------------------------------------------------------------------------
let invalidTimeoutCalls = 0;
const invalidTimeoutRun = await client.run(
  `import { Effect, Console } from "effect"
import { touch } from "tools"
Effect.catchAll(
    Effect.timeout(Effect.gen(function* () {
        yield* Console.log("ran")
        yield* touch("x")
        return "executed"
    }), "not-a-number"),
    (e) => Effect.succeed("caught:" + e)
)`,
  {
    services: ["Console.log"],
    tools: ["touch"],
    handlers: {
      touch: async () => {
        invalidTimeoutCalls += 1;
        return "ok";
      },
    },
  },
);
assertEqual(invalidTimeoutRun.status, "done", "M3 invalid timeout duration is caught");
if (invalidTimeoutRun.status === "done") {
  assert(
    typeof invalidTimeoutRun.value === "string" &&
      invalidTimeoutRun.value.includes("caught:") &&
      invalidTimeoutRun.value.includes("TypeError"),
    "M3 invalid timeout duration reports TypeError",
  );
  assert(
    !(Array.isArray(invalidTimeoutRun.logs) && invalidTimeoutRun.logs.includes("ran")),
    "M3 invalid timeout duration suppresses timed logs",
  );
}
assertEqual(invalidTimeoutCalls, 0, "M3 invalid timeout duration suppresses timed tools");

// ---------------------------------------------------------------------------
// M3: non-finite sleep durations fail cleanly with TypeError.
// ---------------------------------------------------------------------------
const infiniteSleepRun = await client.run(`import { Effect } from "effect"
Effect.catchAll(Effect.sleep(1 / 0), (e) => Effect.succeed("caught:" + e))`);
assertEqual(infiniteSleepRun.status, "done", "M3 infinite sleep is caught");
if (infiniteSleepRun.status === "done") {
  assert(
    typeof infiniteSleepRun.value === "string" &&
      infiniteSleepRun.value.includes("caught:") &&
      infiniteSleepRun.value.includes("TypeError"),
    "M3 infinite sleep reports TypeError",
  );
}

// ---------------------------------------------------------------------------
// M3: virtual clock saturates non-negatively instead of wrapping.
// ---------------------------------------------------------------------------
const saturationRun = await client.run(
  `import { Effect, Clock } from "effect"
Effect.gen(function* () {
    yield* Effect.sleep(9223372036854775807)
    yield* Effect.sleep(1)
    return yield* Clock.now
})`,
  { services: ["Clock.now"] },
);
assertEqual(saturationRun.status, "done", "M3 clock saturation completes");
if (saturationRun.status === "done") {
  assert(
    String(saturationRun.value) === "9223372036854775807" ||
      (typeof saturationRun.value === "number" && saturationRun.value >= 0),
    "M3 saturated Clock.now stays non-negative",
  );
  assert(
    typeof saturationRun.value === "bigint"
      ? saturationRun.value >= 0n
      : saturationRun.value >= 0,
    "M3 saturated Clock.now is non-negative",
  );
}

// ---------------------------------------------------------------------------
// M3: real Wasm Schedule retry/repeat with async tools and virtual clock.
// ---------------------------------------------------------------------------
let flakyCalls = 0;
const flakyRetryRun = await client.run(
  `import { Effect, Schedule } from "effect"
import { flaky } from "tools"
Effect.retry(flaky(1), Schedule.recurs(3))`,
  {
    tools: ["flaky"],
    handlers: {
      flaky: async (args) => {
        flakyCalls += 1;
        if (flakyCalls <= 2) {
          throw new Error(`flaky-${flakyCalls}-${args}`);
        }
        return `done-${flakyCalls}`;
      },
    },
  },
);
assertEqual(flakyRetryRun.status, "done", "M3 Schedule.recurs retries async tool failures");
assertEqual(flakyRetryRun.value, "done-3", "M3 retried async tool succeeds on third call");
assertEqual(flakyCalls, 3, "M3 async tool retried exactly twice");

const expRetryRun = await client.run(
  `import { Effect, Ref, Clock, Schedule } from "effect"
Effect.gen(function* () {
    const r = yield* Ref.make(0)
    const v = yield* Effect.retry(Effect.gen(function* () {
        const n = yield* Ref.update(r, (x) => x + 1)
        if (n <= 3) {
            return yield* Effect.fail("e" + n)
        }
        return n
    }), Schedule.exponential(10, 25))
    const now = yield* Clock.now
    return [v, now]
})`,
  { services: ["Clock.now"] },
);
assertEqual(expRetryRun.status, "done", "M3 Schedule.exponential retry completes");
if (expRetryRun.status === "done") {
  assertDeepEqual(expRetryRun.value, [4, 55], "M3 exponential(10, 25) delays 10+20+25=55");
}

const repeatRun = await client.run(`import { Effect, Ref, Schedule } from "effect"
Effect.gen(function* () {
    const r = yield* Ref.make(0)
    const v = yield* Effect.repeat(Effect.gen(function* () {
        const n = yield* Ref.update(r, (x) => x + 1)
        return n
    }), Schedule.recurs(2))
    const c = yield* Ref.get(r)
    return [v, c]
})`);
assertEqual(repeatRun.status, "done", "M3 Effect.repeat completes");
if (repeatRun.status === "done") {
  assertDeepEqual(repeatRun.value, [3, 3], "M3 repeat with recurs(2) returns third value");
}

const retryTimeoutRun = await client.run(`import { Effect, Schedule } from "effect"
Effect.catchAll(
    Effect.timeout(Effect.retry(Effect.fail("x"), Schedule.spaced(10)), 25),
    (e) => Effect.succeed("caught:" + e)
)`);
assertEqual(retryTimeoutRun.status, "done", "M3 retry under timeout is caught");
if (retryTimeoutRun.status === "done") {
  assert(
    typeof retryTimeoutRun.value === "string" &&
      retryTimeoutRun.value.startsWith("caught:") &&
      retryTimeoutRun.value.includes("TimeoutError"),
    "M3 retry under timeout reports TimeoutError",
  );
}

const badScheduleRun = await client.run(`import { Effect, Schedule } from "effect"
Effect.catchAll(Effect.gen(function* () {
    const s = Schedule.recurs(-1)
    return yield* Effect.retry(Effect.fail("x"), s)
}), (e) => Effect.succeed("caught:" + e))`);
assertEqual(badScheduleRun.status, "done", "M3 invalid Schedule.recurs is catchable");
if (badScheduleRun.status === "done") {
  assert(
    typeof badScheduleRun.value === "string" &&
      badScheduleRun.value.startsWith("caught:") &&
      badScheduleRun.value.includes("TypeError"),
    "M3 Schedule.recurs(-1) reports TypeError",
  );
}

const eagerBadScheduleRun = await client.run(`import { Effect } from "effect"
Effect.retry(Effect.succeed(1), 42)`);
assertEqual(eagerBadScheduleRun.status, "failed", "M3 invalid retry schedule fails eagerly");
if (eagerBadScheduleRun.status === "failed") {
  assert(
    typeof eagerBadScheduleRun.error === "string" &&
      eagerBadScheduleRun.error.includes("TypeError"),
    "M3 invalid retry schedule reports TypeError",
  );
}

// ---------------------------------------------------------------------------
// M3 Schema.decode over std.json.Cursor.
// ---------------------------------------------------------------------------
const schemaToolOutput = JSON.stringify({
  name: "Ada",
  age: 37,
  score: 9.5,
  active: true,
  tag: "beta",
});
const schemaToolRun = await client.run(
  `import { Effect, Schema } from "effect"
import { search } from "tools"
Effect.gen(function* () {
    const User = Schema.Struct({
        name: Schema.String,
        age: Schema.Int,
        score: Schema.Number,
        active: Schema.Boolean,
        tag: Schema.optional(Schema.String),
    })
    const raw = yield* search("user")
    return Schema.decode(User, raw)
})`,
  {
    tools: ["search"],
    handlers: { search: async () => schemaToolOutput },
  },
);
assertEqual(schemaToolRun.status, "done", "M3 Schema.decode on tool output completes");
if (schemaToolRun.status === "done") {
  assertDeepEqual(
    schemaToolRun.value,
    { name: "Ada", age: 37, score: 9.5, active: true, tag: "beta" },
    "M3 Schema.decode returns decoded object with optional field",
  );
}

const schemaFailRaw = JSON.stringify('{"age":1.5}');
const schemaFailRun = await client.run(`import { Effect, Schema } from "effect"
Effect.catchAll(Effect.gen(function* () {
    const S = Schema.Struct({ age: Schema.Int })
    return Schema.decode(S, ${schemaFailRaw})
}), (e) => Effect.succeed("caught:" + e))`);
assertEqual(schemaFailRun.status, "done", "M3 Schema.decode fractional int is catchable");
if (schemaFailRun.status === "done") {
  assert(
    typeof schemaFailRun.value === "string" &&
      schemaFailRun.value.startsWith("caught:DecodeError") &&
      schemaFailRun.value.includes("age") &&
      schemaFailRun.value.includes("expected int"),
    "M3 Schema.decode failure names field and expected type",
  );
}

const schemaExtraRaw = JSON.stringify('{"name":"Ada","age":1,"extra":2}');
const schemaExtraRun = await client.run(`import { Effect, Schema } from "effect"
Effect.catchAll(Effect.gen(function* () {
    const S = Schema.Struct({ name: Schema.String, age: Schema.Int })
    return Schema.decode(S, ${schemaExtraRaw})
}), (e) => Effect.succeed("caught:" + e))`);
assertEqual(schemaExtraRun.status, "done", "M3 Schema.decode extra field is catchable");
if (schemaExtraRun.status === "done") {
  assert(
    typeof schemaExtraRun.value === "string" &&
      schemaExtraRun.value.includes("unexpected field 'extra'"),
    "M3 Schema.decode rejects unexpected field",
  );
}

const schemaDupRaw = JSON.stringify('{"name":"Ada","age":1,"age":2}');
const schemaDupRun = await client.run(`import { Effect, Schema } from "effect"
Effect.catchAll(Effect.gen(function* () {
    const S = Schema.Struct({ name: Schema.String, age: Schema.Int })
    return Schema.decode(S, ${schemaDupRaw})
}), (e) => Effect.succeed("caught:" + e))`);
assertEqual(schemaDupRun.status, "done", "M3 Schema.decode duplicate field is catchable");
if (schemaDupRun.status === "done") {
  assert(
    typeof schemaDupRun.value === "string" &&
      schemaDupRun.value.includes("duplicate field 'age'"),
    "M3 Schema.decode rejects duplicate field",
  );
}

const schemaAbsentRaw = JSON.stringify('{"name":"Ada","age":1}');
const schemaAbsentRun = await client.run(`import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const S = Schema.Struct({ name: Schema.String, age: Schema.Int, tag: Schema.optional(Schema.String) })
    return Schema.decode(S, ${schemaAbsentRaw})
})`);
assertEqual(schemaAbsentRun.status, "done", "M3 Schema.decode absent optional completes");
if (schemaAbsentRun.status === "done") {
  assertDeepEqual(
    schemaAbsentRun.value,
    { name: "Ada", age: 1 },
    "M3 Schema.decode omits absent optional field",
  );
}

const schemaRuntimeValue = client.compile(`import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const S = Schema.Struct({ a: Schema.Int })
    return S
})`);
assertEqual(schemaRuntimeValue.ok, false, "M3 Schema const cannot be used as a runtime value");
if (schemaRuntimeValue.ok === false) {
  assertEqual(
    schemaRuntimeValue.error.code,
    "E_UNSUPPORTED_API",
    "M3 Schema runtime value reports E_UNSUPPORTED_API",
  );
  assert(
    schemaRuntimeValue.error.message.includes("schema cannot be used as a runtime value"),
    "M3 Schema runtime value diagnostic message",
  );
}

const schemaNumberOverflowRaw = JSON.stringify('{"v":1e309}');
const schemaNumberOverflowRun = await client.run(`import { Effect, Schema } from "effect"
Effect.catchAll(Effect.gen(function* () {
    const S = Schema.Struct({ v: Schema.Number })
    return Schema.decode(S, ${schemaNumberOverflowRaw})
}), (e) => Effect.succeed("caught:" + e))`);
assertEqual(schemaNumberOverflowRun.status, "done", "M3 Schema.Number overflow is catchable");
if (schemaNumberOverflowRun.status === "done") {
  assert(
    typeof schemaNumberOverflowRun.value === "string" &&
      schemaNumberOverflowRun.value.includes("field 'v'") &&
      schemaNumberOverflowRun.value.includes("non-finite number"),
    "M3 Schema.Number overflow names field and non-finite number",
  );
}

const schemaIntRangeRaw = JSON.stringify('{"v":-9223372036854775809}');
const schemaIntRangeRun = await client.run(`import { Effect, Schema } from "effect"
Effect.catchAll(Effect.gen(function* () {
    const S = Schema.Struct({ v: Schema.Int })
    return Schema.decode(S, ${schemaIntRangeRaw})
}), (e) => Effect.succeed("caught:" + e))`);
assertEqual(schemaIntRangeRun.status, "done", "M3 Schema.Int range overflow is catchable");
if (schemaIntRangeRun.status === "done") {
  assert(
    typeof schemaIntRangeRun.value === "string" &&
      schemaIntRangeRun.value.includes("field 'v'") &&
      schemaIntRangeRun.value.includes("out-of-range number"),
    "M3 Schema.Int range overflow names field and out-of-range number",
  );
}

const schemaRoundTripRaw = JSON.stringify(
  '{"__proto__":"proto","content-type":"json","café 🚀":"rocket","max":9223372036854775807,"min":-9223372036854775808}',
);
const schemaRoundTripRun = await client.run(`import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const S = Schema.Struct({
        "__proto__": Schema.String,
        "content-type": Schema.String,
        "café 🚀": Schema.String,
        "max": Schema.Int,
        "min": Schema.Int,
    })
    return Schema.decode(S, ${schemaRoundTripRaw})
})`);
assertEqual(schemaRoundTripRun.status, "done", "M3 Schema.decode round-trip completes");
if (schemaRoundTripRun.status === "done") {
  const value = schemaRoundTripRun.value;
  assert(
    value !== null && typeof value === "object",
    "M3 Schema.decode round-trip returns an object",
  );
  assert(
    Object.prototype.hasOwnProperty.call(value, "__proto__") &&
      value["__proto__"] === "proto",
    "M3 Schema.decode round-trips __proto__ as an own field",
  );
  assert(
    value["content-type"] === "json",
    "M3 Schema.decode round-trips hyphenated keys",
  );
  assert(
    value["café 🚀"] === "rocket",
    "M3 Schema.decode round-trips unicode keys and values",
  );
  assert(value.max === 9223372036854775807n, "M3 Schema.decode round-trips i64 max");
  assert(value.min === -9223372036854775808n, "M3 Schema.decode round-trips i64 min");
}

const schemaDollarIntRaw = JSON.stringify('{"$int":42}');
const schemaDollarIntRun = await client.run(`import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const S = Schema.Struct({ "$int": Schema.Int })
    return Schema.decode(S, ${schemaDollarIntRaw})
})`);
assertEqual(schemaDollarIntRun.status, "done", "M3 Schema.decode single $int key completes");
if (schemaDollarIntRun.status === "done") {
  assertDeepEqual(
    schemaDollarIntRun.value,
    { $int: 42 },
    "M3 Schema.decode preserves single-key $int object",
  );
}

// ---------------------------------------------------------------------------
// Signed i64 bigint range check at the JS wire boundary.
// ---------------------------------------------------------------------------
const bigintSource = `import { Effect } from "effect"
import { echo } from "tools"
Effect.gen(function* () {
    const r = yield* echo("v")
    return r
})`;
async function runBigint(value) {
  return client.run(bigintSource, {
    tools: ["echo"],
    handlers: { echo: () => value },
  });
}
for (const [label, value] of [
  ["i64 max + 1", 2n ** 63n],
  ["i64 min - 1", -(2n ** 63n) - 1n],
]) {
  let rangeError;
  try {
    await runBigint(value);
  } catch (error) {
    rangeError = error;
  }
  assert(rangeError instanceof RangeError, `out-of-range bigint ${label} throws RangeError`);
}
for (const [label, value] of [
  ["i64 max", 2n ** 63n - 1n],
  ["i64 min", -(2n ** 63n)],
]) {
  const run = await runBigint(value);
  assertEqual(run.status, "done", `bigint ${label} run completes`);
  assertEqual(run.value, value, `bigint ${label} round-trips through Wasm`);
}

// ---------------------------------------------------------------------------
// Issue #119: single-shot protocol op "run".
// ---------------------------------------------------------------------------
const runPureSource = `import { Effect, Console } from "effect"
Effect.gen(function* () {
    yield* Console.log("hi")
    return 41 + 1
})`;
const runDoneResponse = client.dispatch({
  v: 1,
  op: "run",
  source: runPureSource,
  registry: { services: ["Console.log"], tools: [] },
});
assertEqual(runDoneResponse.v, 1, "op run done response version");
assertEqual(runDoneResponse.status, "done", "op run pure program completes in one request");
assertEqual(runDoneResponse.value, 42, "op run pure value");
assertDeepEqual(runDoneResponse.logs, ["hi"], "op run pure logs");
assert(!("handle" in runDoneResponse), "op run pure done omits handle");
assert(!("ok" in runDoneResponse), "op run pure done uses status discriminator");

const runFailedResponse = client.dispatch({
  v: 1,
  op: "run",
  source: `import { Effect } from "effect"
Effect.fail("boom")`,
  registry: { services: [], tools: [] },
});
assertEqual(runFailedResponse.status, "failed", "op run failed terminal status");
assertEqual(runFailedResponse.error, "boom", "op run failed payload");
assert(!("handle" in runFailedResponse), "op run failed omits handle");

const runLimitedResponse = client.dispatch({
  v: 1,
  op: "run",
  source: `import { Effect } from "effect"
Effect.succeed(1)`,
  registry: { services: [], tools: [] },
  limits: { fuel: 0 },
});
assertEqual(runLimitedResponse.status, "limit_exceeded", "op run limit status");
assertEqual(runLimitedResponse.limit, "fuel", "op run limit kind");
assert(!("handle" in runLimitedResponse), "op run limit_exceeded omits handle");

const runCompileErrorResponse = client.dispatch({
  v: 1,
  op: "run",
  source: `import { Effect } from "effect"
Effect.gen(function* () {
    while (true) {}
})`,
  registry: { services: [], tools: [] },
});
assertEqual(runCompileErrorResponse.ok, false, "op run compile error uses ok:false");
assertEqual(
  runCompileErrorResponse.error.code,
  "E_UNSUPPORTED_SYNTAX",
  "op run compile error code",
);
assert(!("handle" in runCompileErrorResponse), "op run compile error omits handle");

const runInvalidLimitsResponse = client.dispatch({
  v: 1,
  op: "run",
  source: `import { Effect } from "effect"
import { search } from "tools"
Effect.gen(function* () {
    return yield* search("x")
})`,
  registry: { services: [], tools: [{ name: "search" }] },
  limits: { fuel: -1 },
});
assertEqual(runInvalidLimitsResponse.status, "rejected", "op run invalid limits rejected");
assertEqual(
  runInvalidLimitsResponse.error.code,
  "E_PROTOCOL",
  "op run invalid limits diagnostic code",
);
assert(!("handle" in runInvalidLimitsResponse), "op run invalid limits omits handle");

const runToolSource = `import { Effect, Console } from "effect"
import { search } from "tools"
Effect.gen(function* () {
    yield* Console.log("before")
    const r = yield* search("alpha")
    yield* Console.log("after")
    return r
})`;
const runToolResponse = client.dispatch({
  v: 1,
  op: "run",
  source: runToolSource,
  registry: {
    services: ["Console.log"],
    tools: [{ name: "search", description: "lookup" }],
  },
});
assertEqual(runToolResponse.status, "need_tools", "op run suspends on tools");
assertEqual(typeof runToolResponse.handle, "bigint", "op run need_tools includes bigint handle");
assert(runToolResponse.handle !== 0n, "op run need_tools handle is nonzero");
assertDeepEqual(runToolResponse.logs, ["before"], "op run need_tools log delta");
assertEqual(runToolResponse.batch.length, 1, "op run need_tools batch length");
assertEqual(runToolResponse.batch[0].tool, "search", "op run need_tools batch tool");
assertDeepEqual(runToolResponse.batch[0].args, "alpha", "op run need_tools batch args");
const runResumed = client.resume(runToolResponse.handle, [
  { call_id: runToolResponse.batch[0].call_id, ok: true, value: "beta" },
]);
assertEqual(runResumed.status, "done", "op run need_tools handle resumes to done");
assertEqual(runResumed.value, "beta", "op run need_tools resume value");
assertDeepEqual(runResumed.logs, ["after"], "op run need_tools resume log delta");
assertEqual(client.drop(runToolResponse.handle).ok, true, "op run need_tools handle drops");
assertEqual(
  client.drop(runToolResponse.handle).status,
  "rejected",
  "op run need_tools double drop rejected",
);

const leakCompiled = await WebAssembly.compile(wasmBytes);
const leakInstance = await WebAssembly.instantiate(leakCompiled, {});
const leakMemory = leakInstance.exports.memory;
const leakClient = await loadBloodEffect(leakInstance);
const leakSource = `import { Effect } from "effect"
Effect.succeed(1)`;
for (let i = 0; i < 5; i += 1) {
  const pure = leakClient.dispatch({
    v: 1,
    op: "run",
    source: leakSource,
    registry: { services: [], tools: [] },
  });
  assertEqual(pure.status, "done", `op run warmup iteration ${i}`);
}
const leakBaselineBytes = leakMemory.buffer.byteLength;
for (let i = 5; i < 1050; i += 1) {
  const pure = leakClient.dispatch({
    v: 1,
    op: "run",
    source: leakSource,
    registry: { services: [], tools: [] },
  });
  assertEqual(pure.status, "done", `op run pure iteration ${i}`);
}
assertEqual(
  leakMemory.buffer.byteLength,
  leakBaselineBytes,
  "1050 pure op run calls do not grow Wasm linear memory",
);
const leakAfter = leakClient.compile(leakSource);
assertEqual(leakAfter.ok, true, "leak post-compile succeeds");
assertEqual(leakClient.drop(leakAfter.handle).ok, true, "leak post-compile drop succeeds");

const runSignalController = new AbortController();
const signalledPureRun = await client.run(leakSource, {
  signal: runSignalController.signal,
});
assertEqual(signalledPureRun.status, "done", "client.run with active signal completes");
assertEqual(signalledPureRun.value, 1, "client.run with active signal value");

const runPreAbortController = new AbortController();
runPreAbortController.abort("run-pre-abort");
let runPreAbortError;
try {
  await client.run(leakSource, { signal: runPreAbortController.signal });
} catch (error) {
  runPreAbortError = error;
}
assertEqual(runPreAbortError, "run-pre-abort", "client.run pre-abort rejects with reason");

const abortCompiled = await WebAssembly.compile(wasmBytes);
const abortInstance = await WebAssembly.instantiate(abortCompiled, {});
const abortRawExports = abortInstance.exports;
const abortMemory = abortRawExports.memory;
let pendingRunResponse = null;
let capturedAbortHandle = null;
const abortClientExports = Object.assign({}, abortRawExports);
abortClientExports.blood_effect_dispatch = (ptr, len) => {
  let op = null;
  if (ptr !== 0 && len > 0) {
    const requestText = decoder.decode(new Uint8Array(abortMemory.buffer, ptr, len).slice());
    try {
      op = JSON.parse(requestText).op;
    } catch {
      op = null;
    }
  }
  const responseHandle = abortRawExports.blood_effect_dispatch(ptr, len);
  if (op === "run") {
    pendingRunResponse = responseHandle;
  }
  return responseHandle;
};
abortClientExports.blood_effect_response_copy = (handle, outPtr, len) => {
  const copied = abortRawExports.blood_effect_response_copy(handle, outPtr, len);
  if (copied > 0 && handle === pendingRunResponse) {
    const responseText = decoder.decode(
      new Uint8Array(abortMemory.buffer, outPtr, copied).slice(),
    );
    if (responseText.includes("\"status\":\"need_tools\"")) {
      const match = responseText.match(/"handle":([0-9]+)/);
      if (match !== null) {
        capturedAbortHandle = BigInt(match[1]);
      }
    }
    pendingRunResponse = null;
  }
  return copied;
};
const abortClientInstance = Object.create(WebAssembly.Instance.prototype);
Object.defineProperty(abortClientInstance, "exports", {
  value: abortClientExports,
  enumerable: true,
});
const abortDropClient = await loadBloodEffect(abortClientInstance);
const abortAfterToolsController = new AbortController();
let abortAfterToolsError;
try {
  await abortDropClient.run(runToolSource, {
    services: ["Console.log"],
    tools: ["search"],
    handlers: {
      search: () => {
        abortAfterToolsController.abort("after-need-tools");
        return "beta";
      },
    },
    signal: abortAfterToolsController.signal,
  });
} catch (error) {
  abortAfterToolsError = error;
}
assertEqual(
  abortAfterToolsError,
  "after-need-tools",
  "client.run abort after need_tools rejects with reason",
);
assert(
  typeof capturedAbortHandle === "bigint" && capturedAbortHandle !== 0n,
  "abort-drop captured run need_tools handle",
);
const abortDropResult = abortDropClient.drop(capturedAbortHandle);
assertEqual(
  abortDropResult.status,
  "rejected",
  "client.run abort after need_tools drops derived handle",
);
assertEqual(
  abortDropResult.error?.code,
  "E_BAD_HANDLE",
  "dropped abort handle reports E_BAD_HANDLE",
);

// ---------------------------------------------------------------------------
// parseJsonExact fast path parity: V8 JSON.parse for safe-payload responses,
// exact BigInt fallback for 16+ digit runs and overflow-prone exponents.
// Exercises the unexported parser through loadBloodEffect with a mock
// WebAssembly.Instance whose dispatch returns raw response JSON bytes.
// ---------------------------------------------------------------------------
const emptyWasmModule = new WebAssembly.Module(
  new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
);
const emptyWasmInstance = new WebAssembly.Instance(emptyWasmModule, {});
const mockMemory = new WebAssembly.Memory({ initial: 1 });
let mockResponseBytes = encoder.encode("{}");
const mockExports = {
  memory: mockMemory,
  __wasm_call_ctors() {},
  blood_alloc() {
    return 4096;
  },
  blood_free() {},
  blood_effect_abi_version() {
    return 1;
  },
  blood_effect_dispatch() {
    return 1n;
  },
  blood_effect_response_len() {
    return mockResponseBytes.length;
  },
  blood_effect_response_copy(_handle, ptr, len) {
    const copied = Math.min(len, mockResponseBytes.length);
    new Uint8Array(mockMemory.buffer, ptr, copied).set(mockResponseBytes.subarray(0, copied));
    return mockResponseBytes.length;
  },
  blood_effect_response_free() {},
};
const mockInstance = new Proxy(emptyWasmInstance, {
  get(target, property, receiver) {
    if (property === "exports") {
      return mockExports;
    }
    return Reflect.get(target, property, receiver);
  },
});
assert(mockInstance instanceof WebAssembly.Instance, "mock wrapper is a WebAssembly.Instance");
const mockClient = await loadBloodEffect(mockInstance);
function parseJsonMock(text, forceFallback = false) {
  mockResponseBytes = encoder.encode(
    forceFallback ? `{"v":${text},"s":"1234567890123456"}` : `{"v":${text}}`,
  );
  return mockClient.dispatch("{}").v;
}
function assertThrowsSyntaxError(fn, message) {
  let error;
  try {
    fn();
  } catch (caught) {
    error = caught;
  }
  assert(error instanceof SyntaxError, message);
}

for (const json of [
  "0",
  "1",
  "-42",
  "3.5",
  "-2.5e-3",
  "1e20",
  "true",
  "false",
  "null",
  '""',
  '"hello"',
]) {
  assertEqual(parseJsonMock(json), JSON.parse(json), `parseJsonExact fast path matches JSON.parse for ${json}`);
}
for (const json of [
  "[1,2,3]",
  '{"a":1,"b":[true,false,null,"x",12.5],"c":{"d":-7}}',
]) {
  assertDeepEqual(parseJsonMock(json), JSON.parse(json), `parseJsonExact fast path matches JSON.parse for ${json}`);
}
assertEqual(parseJsonMock("-0"), -0, "parseJsonExact fast path preserves -0");
assertEqual(parseJsonMock("999999999999999"), 999999999999999, "15-digit integer stays a Number");
assertEqual(parseJsonMock("1000000000000000"), 1000000000000000, "16-digit safe integer stays a Number");
assertEqual(parseJsonMock("9007199254740991"), 9007199254740991, "MAX_SAFE_INTEGER stays a Number");
assertEqual(parseJsonMock("-9007199254740991"), -9007199254740991, "negative MAX_SAFE_INTEGER stays a Number");
assertEqual(
  parseJsonMock("9007199254740992"),
  9007199254740992n,
  "MAX_SAFE_INTEGER + 1 becomes BigInt",
);
assertEqual(
  parseJsonMock("-9007199254740992"),
  -9007199254740992n,
  "negative MAX_SAFE_INTEGER - 1 becomes BigInt",
);
assertEqual(
  parseJsonMock("9007199254740993"),
  9007199254740993n,
  "16-digit unsafe integer becomes exact BigInt",
);
assertEqual(
  parseJsonMock("-9007199254740993"),
  -9007199254740993n,
  "negative 16-digit unsafe integer becomes exact BigInt",
);
assertEqual(
  parseJsonMock("18446744073709551615"),
  18446744073709551615n,
  "u64 max integer becomes exact BigInt",
);
assertEqual(
  parseJsonMock("-9223372036854775808"),
  -9223372036854775808n,
  "i64 min integer becomes exact BigInt",
);
for (const [json, expected] of [
  ["-0.0", -0],
  ["-0e0", -0],
  ["-0e+10", -0],
  ["-1e-400", -0],
]) {
  for (const forceFallback of [false, true]) {
    assertEqual(
      parseJsonMock(json, forceFallback),
      expected,
      `non-integer -0 form ${json} preserved (${forceFallback ? "forced fallback" : "default"} path)`,
    );
  }
}
for (const json of ["1e100", "1e308", "1e-400"]) {
  assertEqual(
    parseJsonMock(json),
    JSON.parse(json),
    `3-digit finite exponent matches JSON.parse: ${json}`,
  );
}
for (const json of ["-1e309", "1.8e308", "1e0309", "1e000309", "1e+00309"]) {
  assertThrowsSyntaxError(
    () => parseJsonMock(json),
    `parseJsonExact rejects overflow exponent: ${json}`,
  );
}
const bigPayload = parseJsonMock(
  '{"handle":18446744073709551615,"nested":[1,2.5,-7,true,false,null,"ok"],"s":"1234567890123456","z":-0}',
);
assertEqual(bigPayload.z, -0, "exact fallback preserves -0");
assert(bigPayload !== null && typeof bigPayload === "object", "nested big payload parses to object");
assertEqual(bigPayload.handle, 18446744073709551615n, "nested 20-digit integer becomes exact BigInt");
assertEqual(bigPayload.s, "1234567890123456", "16+ digit string content survives fallback");
assertDeepEqual(bigPayload.nested, [1, 2.5, -7, true, false, null, "ok"], "nested array survives fallback");
assertEqual(
  parseJsonMock('{"text":"prefix-1234567890123456-suffix","n":42}').text,
  "prefix-1234567890123456-suffix",
  "16-digit run inside a JSON string preserves exact text",
);
assertEqual(
  parseJsonMock("9007199254740993e0"),
  JSON.parse("9007199254740993e0"),
  "exponent notation with 16+ mantissa digits matches JSON.parse",
);
const protoParsed = parseJsonMock('{"__proto__":{"polluted":true},"a":1}');
assert(
  Object.prototype.hasOwnProperty.call(protoParsed, "__proto__"),
  "parseJsonExact fast path defines __proto__ as an own property",
);
assertEqual(Object.getPrototypeOf(protoParsed), Object.prototype, "parseJsonExact fast path keeps plain prototype");
assertEqual(Object.prototype.polluted, undefined, "parseJsonExact fast path does not pollute Object.prototype");
assertEqual(protoParsed.a, 1, "parseJsonExact fast path preserves sibling field next to __proto__");
const protoFallback = parseJsonMock(
  '{"__proto__":{"polluted":true},"a":1,"s":"1234567890123456"}',
);
assert(
  Object.prototype.hasOwnProperty.call(protoFallback, "__proto__"),
  "parseJsonExact fallback defines __proto__ as an own property",
);
assertEqual(Object.getPrototypeOf(protoFallback), Object.prototype, "parseJsonExact fallback keeps plain prototype");
assertEqual(Object.prototype.polluted, undefined, "parseJsonExact fallback does not pollute Object.prototype");
assertEqual(protoFallback.a, 1, "parseJsonExact fallback preserves sibling field next to __proto__");
for (const forceFallback of [false, true]) {
  const duplicate = parseJsonMock('{"a":1,"a":2}', forceFallback);
  assertEqual(
    duplicate.a,
    2,
    `duplicate keys last-wins (${forceFallback ? "fallback" : "fast"} path)`,
  );
}
assertDeepEqual(
  parseJsonMock('{"$int":"18446744073709551615"}'),
  { $int: "18446744073709551615" },
  "parseJsonExact preserves $int wire objects for decodeWireValue",
);
for (const json of ["01", "-00", "0000000000000001", "-0000000000000000"]) {
  for (const forceFallback of [false, true]) {
    assertThrowsSyntaxError(
      () => parseJsonMock(json, forceFallback),
      `parseJsonExact rejects leading zero ${JSON.stringify(json)} (${forceFallback ? "fallback" : "fast"} path)`,
    );
  }
}
assertThrowsSyntaxError(
  () => parseJsonMock('[01,"1234567890123456"]'),
  "parseJsonExact rejects leading zero inside fallback array",
);
for (const malformed of [
  "",
  "{",
  "[1,]",
  '{"a":}',
  "nul",
  "1e999",
  "1e+999",
  "1234567890123456 9",
  '{"a":1234567890123456,}',
]) {
  assertThrowsSyntaxError(
    () => parseJsonMock(malformed),
    `parseJsonExact rejects malformed JSON: ${JSON.stringify(malformed)}`,
  );
}

console.log(`ok: ${assertions} assertions passed`);
