// Real Node Wasm smoke test for the blood-effect cdylib ABI and JS wrapper.
// Zero dependencies; run with: node js/smoke.mjs

import { readFileSync } from "node:fs";
import { loadBloodEffect } from "./blood-effect.ts";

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

console.log(`ok: ${assertions} assertions passed`);
