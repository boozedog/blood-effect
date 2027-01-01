// Permanent adversarial and red-team regression suite for the blood-effect Wasm ABI.
// Zero dependencies; run with:
//   node js/adversarial.mjs
//   BLOOD_EFFECT_WASM=target/blood_effect.wasm node js/adversarial.mjs

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { loadBloodEffect } from "./blood-effect.ts";

const wasmPath =
  process.env.BLOOD_EFFECT_WASM ??
  fileURLToPath(new URL("../target/blood_effect.wasm", import.meta.url));
const wasmModule = await WebAssembly.compile(readFileSync(wasmPath));

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let assertions = 0;
let probes = 0;
let currentSection = "(ungrouped)";
const sectionStats = new Map();
const failures = [];

function section(name) {
  currentSection = name;
  if (!sectionStats.has(name)) {
    sectionStats.set(name, { passed: 0, failed: 0 });
  }
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
  assertions += 1;
}

function formatValue(value) {
  if (typeof value === "bigint") {
    return `${value}n`;
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  try {
    const text = JSON.stringify(value);
    if (text !== undefined) {
      return text;
    }
  } catch {
    // fall through
  }
  return String(value);
}

function assertEqual(actual, expected, message) {
  if (!Object.is(actual, expected)) {
    throw new Error(
      `assertion failed: ${message}: expected ${formatValue(expected)}, got ${formatValue(actual)}`,
    );
  }
  assertions += 1;
}

function assertDeepEqual(actual, expected, message) {
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(
      `assertion failed: ${message}: expected ${formatValue(expected)}, got ${formatValue(actual)}`,
    );
  }
  assertions += 1;
}

function assertIncludes(actual, needle, message) {
  if (typeof actual !== "string" || !actual.includes(needle)) {
    throw new Error(
      `assertion failed: ${message}: expected text containing ${formatValue(needle)}, got ${formatValue(actual)}`,
    );
  }
  assertions += 1;
}

function assertThrowsTypeError(fn, message, includes) {
  let thrown = null;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  if (!(thrown instanceof TypeError)) {
    throw new Error(
      `assertion failed: ${message}: expected TypeError, got ${thrown ? formatValue(String(thrown)) : "no throw"}`,
    );
  }
  if (includes !== undefined) {
    assertIncludes(thrown.message, includes, `${message}: message`);
  } else {
    assertions += 1;
  }
}

async function probe(name, fn) {
  probes += 1;
  const stats = sectionStats.get(currentSection);
  try {
    await fn();
    stats.passed += 1;
  } catch (error) {
    stats.failed += 1;
    failures.push({
      section: currentSection,
      name,
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
  }
}

async function freshClient() {
  const instance = await WebAssembly.instantiate(wasmModule, {});
  const client = await loadBloodEffect(instance);
  const memory = instance.exports.memory;
  const start = memory.buffer.byteLength;
  return {
    client,
    memoryStart: start,
    memoryBytes: () => memory.buffer.byteLength,
    memoryDelta: () => memory.buffer.byteLength - start,
  };
}

function assertMemoryBounded(fresh, ceiling, message) {
  const delta = fresh.memoryDelta();
  assert(delta >= 0, `${message}: linear memory delta must be non-negative`);
  assert(
    delta <= ceiling,
    `${message}: linear memory delta ${delta} exceeds explicit ceiling ${ceiling} (start ${fresh.memoryStart}, now ${fresh.memoryBytes()})`,
  );
}

function assertStatus(result, expected, message) {
  if (result && result.ok === false) {
    throw new Error(
      `assertion failed: ${message}: expected status ${expected}, got compile error ${formatValue(result.error)}`,
    );
  }
  assert(result !== null && typeof result === "object", `${message}: expected response object`);
  assertEqual(result.v, 1, `${message}: protocol version`);
  assertEqual(result.status, expected, `${message}: status`);
}

function assertDone(result, message) {
  assertStatus(result, "done", message);
}

function assertFailed(result, message) {
  assertStatus(result, "failed", message);
}

function assertRejected(result, code, message, messageIncludes) {
  assertStatus(result, "rejected", message);
  assert(result.error !== null && typeof result.error === "object", `${message}: diagnostic`);
  assertEqual(result.error.code, code, `${message}: diagnostic code`);
  if (messageIncludes !== undefined) {
    assertIncludes(result.error.message, messageIncludes, `${message}: diagnostic message`);
  }
}

function assertLimitExceeded(result, limit, message) {
  assertStatus(result, "limit_exceeded", message);
  assertEqual(result.limit, limit, `${message}: limit kind`);
}

function assertCompileRejected(result, code, message, messageIncludes) {
  assert(result && result.ok === false, `${message}: expected compile rejection`);
  assert(result.error !== null && typeof result.error === "object", `${message}: diagnostic`);
  assertEqual(result.error.code, code, `${message}: diagnostic code`);
  if (messageIncludes !== undefined) {
    assertIncludes(result.error.message, messageIncludes, `${message}: diagnostic message`);
  }
}

function handleText(handle) {
  return typeof handle === "bigint" ? handle.toString() : String(handle);
}

function nestedObject(levels, width = 0, leaf = "leaf") {
  let value = leaf;
  for (let level = 0; level < levels; level += 1) {
    const node = {};
    for (let key = 0; key < width; key += 1) {
      node[`k${key}`] = key;
    }
    node.next = value;
    value = node;
  }
  return value;
}

function chainObject(levels, leaf = "leaf") {
  let value = leaf;
  for (let level = 0; level < levels; level += 1) {
    value = { k: value };
  }
  return value;
}

function nestedArray(levels, leaf = "leaf") {
  let value = leaf;
  for (let level = 0; level < levels; level += 1) {
    value = [value];
  }
  return value;
}

function dagSource(sink) {
  return `import { Effect } from "effect"
Effect.gen(function* () {
    let a = 1
    for (const x of [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20]) {
        a = [a, a]
    }
    return ${sink}
})`;
}

// ---------------------------------------------------------------------------
// 1. Memory & arena accounting
// ---------------------------------------------------------------------------

section("memory & arena accounting");

await probe("non-contiguous filter stays bounded at default limit (500 items)", async () => {
  const fresh = await freshClient();
  const csv = Array(500).fill("1").join(",");
  const result = await fresh.client.run(
    `import { Effect } from "effect"
Effect.succeed(${JSON.stringify(csv)}.split(",").filter(x => [x]))`,
  );
  assertDone(result, "filter 500");
  assertEqual(result.value.length, 500, "filter 500 length");
  assertEqual(result.value[0], "1", "filter 500 first value");
  assertEqual(result.value[499], "1", "filter 500 last value");
  assertMemoryBounded(fresh, 4 * 1024 * 1024, "filter 500");
});

await probe("non-contiguous filter quadratic growth is stopped by the default memory limit (2500 items)", async () => {
  const fresh = await freshClient();
  const csv = Array(2500).fill("1").join(",");
  const result = await fresh.client.run(
    `import { Effect } from "effect"
Effect.succeed(${JSON.stringify(csv)}.split(",").filter(x => [x]))`,
  );
  assertLimitExceeded(result, "memory", "filter 2500 default");
  assertMemoryBounded(fresh, 20 * 1024 * 1024, "filter 2500 default");
});

await probe("non-contiguous filter obeys a tight memory budget (2500 items, 512 KiB)", async () => {
  const fresh = await freshClient();
  const csv = Array(2500).fill("1").join(",");
  const result = await fresh.client.run(
    `import { Effect } from "effect"
Effect.succeed(${JSON.stringify(csv)}.split(",").filter(x => [x]))`,
    { limits: { max_memory_bytes: 512 * 1024 } },
  );
  assertLimitExceeded(result, "memory", "filter 2500 tight");
  assertMemoryBounded(fresh, 2 * 1024 * 1024, "filter 2500 tight");
});

await probe("nested object decode in resume succeeds within budget", async () => {
  const fresh = await freshClient();
  const compiled = fresh.client.compile(
    `import { Effect } from "effect"
import { echo } from "tools"
Effect.gen(function* () {
    const r = yield* echo("x")
    return r
})`,
    { tools: ["echo"] },
  );
  assert(compiled.ok === true, "nested resume compile");
  const handle = compiled.handle;
  const step = fresh.client.step(handle, { max_memory_bytes: 2 * 1024 * 1024 });
  assertStatus(step, "need_tools", "nested resume step");
  const payload = nestedObject(50, 20);
  const resumed = fresh.client.resume(handle, [
    { call_id: step.batch[0].call_id, ok: true, value: payload },
  ]);
  assertDone(resumed, "nested resume done");
  let cursor = resumed.value;
  for (let level = 0; level < 50; level += 1) {
    assert(cursor !== null && typeof cursor === "object", `nested resume level ${level}`);
    assertEqual(cursor.k0, 0, `nested resume level ${level} k0`);
    cursor = cursor.next;
  }
  assertEqual(cursor, "leaf", "nested resume leaf");
  assertMemoryBounded(fresh, 2 * 1024 * 1024, "nested resume success");
  assertEqual(fresh.client.drop(handle).ok, true, "nested resume drop");
});

await probe("nested object decode in resume fails cleanly under a tight memory budget", async () => {
  const fresh = await freshClient();
  const compiled = fresh.client.compile(
    `import { Effect } from "effect"
import { echo } from "tools"
Effect.gen(function* () {
    const r = yield* echo("x")
    return r
})`,
    { tools: ["echo"] },
  );
  assert(compiled.ok === true, "tight nested resume compile");
  const handle = compiled.handle;
  const step = fresh.client.step(handle, { max_memory_bytes: 8 * 1024 });
  assertStatus(step, "need_tools", "tight nested resume step");
  const resumed = fresh.client.resume(handle, [
    { call_id: step.batch[0].call_id, ok: true, value: nestedObject(50, 20) },
  ]);
  assertLimitExceeded(resumed, "memory", "tight nested resume");
  assertMemoryBounded(fresh, 2 * 1024 * 1024, "tight nested resume");
  assertRejected(
    fresh.client.step(handle),
    "E_HANDLE_STATE",
    "tight nested resume terminal step",
  );
  assertEqual(fresh.client.drop(handle).ok, true, "tight nested resume drop");
});

await probe("streaming String.split fails cleanly under a tiny memory budget", async () => {
  const fresh = await freshClient();
  const input = Array(5000).fill("a").join(",");
  const result = await fresh.client.run(
    `import { Effect } from "effect"
Effect.succeed(${JSON.stringify(input)}.split(","))`,
    { limits: { max_memory_bytes: 2048 } },
  );
  assertLimitExceeded(result, "memory", "split 5000 tiny");
  assertMemoryBounded(fresh, 2 * 1024 * 1024, "split 5000 tiny");
});

await probe("streaming String.split streams a large result linearly (5000 items)", async () => {
  const fresh = await freshClient();
  const input = Array(5000).fill("a").join(",");
  const result = await fresh.client.run(
    `import { Effect } from "effect"
Effect.succeed(${JSON.stringify(input)}.split(","))`,
    { limits: { max_memory_bytes: 256 * 1024 } },
  );
  assertDone(result, "split 5000 success");
  assertEqual(result.value.length, 5000, "split 5000 length");
  assertEqual(result.value[0], "a", "split 5000 first value");
  assertEqual(result.value[4999], "a", "split 5000 last value");
  assertMemoryBounded(fresh, 3 * 1024 * 1024, "split 5000 success");
});

await probe("streaming String.split stops linearly at the memory limit (20000 items)", async () => {
  const fresh = await freshClient();
  const input = Array(20000).fill("a").join(",");
  const result = await fresh.client.run(
    `import { Effect } from "effect"
Effect.succeed(${JSON.stringify(input)}.split(","))`,
    { limits: { max_memory_bytes: 256 * 1024 } },
  );
  assertLimitExceeded(result, "memory", "split 20000 tight");
  assertMemoryBounded(fresh, 2 * 1024 * 1024, "split 20000 tight");
});

await probe("DAG blowup across return is bounded", async () => {
  const fresh = await freshClient();
  const result = await fresh.client.run(dagSource("a"));
  assertLimitExceeded(result, "memory", "DAG return");
  assertMemoryBounded(fresh, 2 * 1024 * 1024, "DAG return");
});

await probe("DAG blowup across string + is bounded", async () => {
  const fresh = await freshClient();
  const result = await fresh.client.run(dagSource(`"" + a`));
  assertLimitExceeded(result, "memory", "DAG concat");
  assertMemoryBounded(fresh, 2 * 1024 * 1024, "DAG concat");
});

await probe("DAG blowup across template literal is bounded", async () => {
  const fresh = await freshClient();
  const result = await fresh.client.run(dagSource("`v=${a}`"));
  assertLimitExceeded(result, "memory", "DAG template");
  assertMemoryBounded(fresh, 2 * 1024 * 1024, "DAG template");
});

await probe("DAG blowup across Console.log preserves pre-error logs", async () => {
  const fresh = await freshClient();
  const source = `import { Effect, Console } from "effect"
Effect.gen(function* () {
    yield* Console.log("pre")
    let a = 1
    for (const x of [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20]) {
        a = [a, a]
    }
    yield* Console.log(a)
    return 1
})`;
  const result = await fresh.client.run(source, { services: ["Console.log"] });
  assertLimitExceeded(result, "output_bytes", "DAG Console.log");
  assertDeepEqual(result.logs, ["pre"], "DAG Console.log pre-error logs");
  assertMemoryBounded(fresh, 2 * 1024 * 1024, "DAG Console.log");
});

await probe("Console.log DAG honors tight output caps without transient allocation", async () => {
  const source = `import { Effect, Console } from "effect"
Effect.gen(function* () {
    let a = 1
    for (const x of [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15]) {
        a = [a, a]
    }
    yield* Console.log(a)
    return 1
})`;
  for (const cap of [0, 1024]) {
    const fresh = await freshClient();
    const result = await fresh.client.run(source, {
      services: ["Console.log"],
      limits: { max_output_bytes: cap },
    });
    assertLimitExceeded(result, "output_bytes", `Console.log DAG cap ${cap}`);
    assertEqual((result.logs ?? []).length, 0, `Console.log DAG cap ${cap} logs`);
    assertMemoryBounded(fresh, 2 * 1024 * 1024, `Console.log DAG cap ${cap}`);
  }
});

await probe("string concat shared budget refuses lhs+rhs overshoot with bounded memory", async () => {
  const payloadA = "a".repeat(40 * 1024);
  const payloadB = "b".repeat(40 * 1024);
  const source = `import { Effect } from "effect"
Effect.gen(function* () {
    const a = "${payloadA}"
    const b = "${payloadB}"
    return a + b
})`;
  const controlFresh = await freshClient();
  const control = await controlFresh.client.run(source);
  assertDone(control, "concat control done");
  assertEqual(control.value.length, payloadA.length + payloadB.length, "concat control length");
  assertEqual(control.value.slice(0, 1), "a", "concat control prefix");
  assertEqual(control.value.slice(-1), "b", "concat control suffix");

  const tightFresh = await freshClient();
  const tight = await tightFresh.client.run(source, {
    limits: { max_memory_bytes: 128 * 1024 },
  });
  assertLimitExceeded(tight, "memory", "concat tight memory");
  assertMemoryBounded(tightFresh, 2 * 1024 * 1024, "concat tight memory");

  const dagHead = `import { Effect } from "effect"
Effect.gen(function* () {
    let a = 1
    for (const x of [1,2,3,4,5,6,7,8,9,10,11,12,13,14]) {
        a = [a, a]
    }
    return `;
  const dagSingleSource = `${dagHead}\`\${a}\`
})`;
  const dagPairSource = `${dagHead}\`\${a}\${a}\`
})`;
  const dagOperandLength = 2 ** 14 + (2 ** 14 - 1);
  const dagSingleFresh = await freshClient();
  const dagSingle = await dagSingleFresh.client.run(dagSingleSource, {
    limits: { max_memory_bytes: 96 * 1024 },
  });
  assertDone(dagSingle, "concat DAG single operand fits tight memory");
  assertEqual(dagSingle.value.length, dagOperandLength, "concat DAG single operand length");
  assertMemoryBounded(dagSingleFresh, 2 * 1024 * 1024, "concat DAG single operand");

  const dagPairFresh = await freshClient();
  const dagPair = await dagPairFresh.client.run(dagPairSource, {
    limits: { max_memory_bytes: 96 * 1024 },
  });
  assertLimitExceeded(dagPair, "memory", "concat DAG pair tight memory");
  assertMemoryBounded(dagPairFresh, 2 * 1024 * 1024, "concat DAG pair tight memory");
});

await probe("repeat Console.log empty string hits output budget without Wasm overflow", async () => {
  const fresh = await freshClient();
  const source = `import { Effect, Console, Schedule } from "effect"
export default Effect.repeat(Console.log(""), Schedule.recurs(999999))`;
  const started = Date.now();
  const result = await fresh.client.run(source, { services: ["Console.log"] });
  const elapsed = Date.now() - started;
  assertLimitExceeded(result, "output_bytes", "repeat empty Console.log");
  assertEqual(result.logs.length, 4096, "repeat empty Console.log entry count");
  assert(elapsed < 5000, `repeat empty Console.log elapsed ${elapsed}ms exceeds 5000ms`);
  assertMemoryBounded(fresh, 4 * 1024 * 1024, "repeat empty Console.log");
});

await probe("DAG blowup across tool arguments never reaches the host handler", async () => {
  const fresh = await freshClient();
  let handlerCalls = 0;
  const source = `import { Effect } from "effect"
import { echo } from "tools"
Effect.gen(function* () {
    let a = 1
    for (const x of [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20]) {
        a = [a, a]
    }
    return yield* echo(a)
})`;
  const result = await fresh.client.run(source, {
    tools: ["echo"],
    handlers: {
      echo: () => {
        handlerCalls += 1;
        return 1;
      },
    },
  });
  assertLimitExceeded(result, "memory", "DAG tool args");
  assertEqual(handlerCalls, 0, "DAG tool args handler calls");
  assertMemoryBounded(fresh, 2 * 1024 * 1024, "DAG tool args");
});

await probe("large ArrAlloc preallocation fails cleanly under budget (map over 5000 items)", async () => {
  const input = Array(5000).fill("a").join(",");
  const splitSource = `import { Effect } from "effect"
Effect.succeed(${JSON.stringify(input)}.split(","))`;
  const mapSource = `import { Effect } from "effect"
Effect.succeed(${JSON.stringify(input)}.split(",").map(x => x))`;

  const splitFresh = await freshClient();
  const splitResult = await splitFresh.client.run(splitSource, {
    limits: { max_memory_bytes: 256 * 1024 },
  });
  assertDone(splitResult, "ArrAlloc control split");
  assertEqual(splitResult.value.length, 5000, "ArrAlloc control split length");
  assertMemoryBounded(splitFresh, 3 * 1024 * 1024, "ArrAlloc control split");

  const mapFresh = await freshClient();
  const mapResult = await mapFresh.client.run(mapSource, {
    limits: { max_memory_bytes: 256 * 1024 },
  });
  assertLimitExceeded(mapResult, "memory", "ArrAlloc map preallocation");
  assertMemoryBounded(mapFresh, 3 * 1024 * 1024, "ArrAlloc map preallocation");
});

await probe("Effect.forEach job-array ArrAlloc fails cleanly under budget (5000 items)", async () => {
  const fresh = await freshClient();
  const input = Array(5000).fill("a").join(",");
  const result = await fresh.client.run(
    `import { Effect } from "effect"
Effect.forEach(${JSON.stringify(input)}.split(","), (x) => Effect.succeed(1), { concurrency: 2 })`,
    { limits: { max_memory_bytes: 512 * 1024 } },
  );
  assertLimitExceeded(result, "memory", "forEach job ArrAlloc");
  assertMemoryBounded(fresh, 2 * 1024 * 1024, "forEach job ArrAlloc");
});

await probe("oversized array literal is rejected at compile time", async () => {
  const fresh = await freshClient();
  const compiled = fresh.client.compile(
    `import { Effect } from "effect"
Effect.succeed([${Array(65536).fill("1").join(",")}])`,
  );
  assertCompileRejected(
    compiled,
    "E_SYNTAX",
    "oversized array literal",
    "token count exceeds limit",
  );
});

await probe("#53 capturing-callback repeat reuses capture env and stays flat", async () => {
  const flatSource = `import { Effect, Ref, Schedule } from "effect"
export default Effect.gen(function* () {
    const r = yield* Ref.make(0)
    const a = 1
    const b = 2
    const c = 3
    const d = 4
    yield* Effect.repeat(Effect.gen(function* () {
        return yield* Ref.update(r, (x) => x + a + b + c + d)
    }), Schedule.recurs(5000))
    return yield* Ref.get(r)
})`;
  const flatFresh = await freshClient();
  const flatResult = await flatFresh.client.run(flatSource);
  assertDone(flatResult, "#53 capturing repeat flat");
  assertEqual(flatResult.value, 50_010, "#53 capturing repeat flat value");
  assertMemoryBounded(flatFresh, 256 * 1024, "#53 capturing repeat flat memory");

  const source = `import { Effect, Ref, Schedule } from "effect"
export default Effect.gen(function* () {
    const r = yield* Ref.make(0)
    const a = 1
    const b = 2
    const c = 3
    const d = 4
    return yield* Effect.repeat(Effect.gen(function* () {
        return yield* Ref.update(r, (x) => x + a + b + c + d)
    }), Schedule.recurs(999999999999999999999999999999999))
})`;
  const defaultFresh = await freshClient();
  const defaultResult = await defaultFresh.client.run(source, {
    limits: {
      fuel: 9007199254740992n,
      max_memory_bytes: 9007199254740992n,
      max_fibers: 4294967295,
      max_call_depth: 262144,
    },
  });
  assertLimitExceeded(defaultResult, "fuel", "#53 capturing repeat default clamp");
  assertMemoryBounded(
    defaultFresh,
    256 * 1024,
    "#53 capturing repeat default clamp",
  );

  const tightMax = 2 * 1024 * 1024;
  const tightFresh = await freshClient();
  const tightResult = await tightFresh.client.run(source, {
    limits: { max_memory_bytes: tightMax },
  });
  assertLimitExceeded(tightResult, "fuel", "#53 capturing repeat tight budget");
  assertMemoryBounded(
    tightFresh,
    256 * 1024,
    "#53 capturing repeat tight budget",
  );

  const escapingSource = `import { Effect, Ref, Schedule } from "effect"
export default Effect.gen(function* () {
    const r = yield* Ref.make(0)
    const a = 1
    const b = 2
    return yield* Effect.repeat(Effect.gen(function* () {
        return yield* Ref.update(r, (x) => [x, a, b])
    }), Schedule.recurs(999999999999999999999999999999999))
})`;
  const escapingFresh = await freshClient();
  const escapingResult = await escapingFresh.client.run(escapingSource, {
    limits: { max_memory_bytes: tightMax },
  });
  assertLimitExceeded(
    escapingResult,
    "memory",
    "#53 escaping user allocations still hit memory",
  );
  assertMemoryBounded(
    escapingFresh,
    tightMax + 256 * 1024,
    "#53 escaping user allocations still hit memory",
  );
});

await probe("#50 array/object/string repeat growth loops stay tightly bounded", async () => {
  const cases = [
    [
      "array",
      `import { Effect, Schedule } from "effect"
export default Effect.repeat(Effect.gen(function* () {
    const a = [1, 2, 3]
    return a
}), Schedule.recurs(999999999999999999999999999999999))`,
    ],
    [
      "object",
      `import { Effect, Schedule } from "effect"
export default Effect.repeat(Effect.gen(function* () {
    const a = { x: 1, y: 2, z: 3 }
    return a
}), Schedule.recurs(999999999999999999999999999999999))`,
    ],
    [
      "string",
      `import { Effect, Schedule } from "effect"
export default Effect.repeat(Effect.gen(function* () {
    let s = "abcdefgh"
    s = s + s + "abcdefgh"
    return s
}), Schedule.recurs(999999999999999999999999999999999))`,
    ],
  ];
  const budget = 2 * 1024 * 1024;
  for (const [label, source] of cases) {
    const fresh = await freshClient();
    const result = await fresh.client.run(source, {
      limits: { max_memory_bytes: budget },
    });
    assertLimitExceeded(result, "memory", `#50 ${label} repeat growth`);
    assertMemoryBounded(
      fresh,
      budget + 256 * 1024,
      `#50 ${label} repeat growth`,
    );
  }
});

// ---------------------------------------------------------------------------
// 2. Stack & nesting limits
// ---------------------------------------------------------------------------

section("stack & nesting limits");

await probe("nested parentheses boundary (30 accepted, 31 rejected)", async () => {
  const okFresh = await freshClient();
  const okSource = `import { Effect } from "effect"
Effect.succeed(${"(".repeat(30)}1${")".repeat(30)})`;
  const okRun = await okFresh.client.run(okSource);
  assertDone(okRun, "parens 30");
  assertEqual(okRun.value, 1, "parens 30 value");

  const badFresh = await freshClient();
  const badSource = `import { Effect } from "effect"
Effect.succeed(${"(".repeat(31)}1${")".repeat(31)})`;
  assertCompileRejected(
    badFresh.client.compile(badSource),
    "E_SYNTAX",
    "parens 31",
    "nesting depth exceeds limit",
  );
});

await probe("long binary add chain boundary (61 accepted, 62 rejected)", async () => {
  const okFresh = await freshClient();
  const okRun = await okFresh.client.run(
    `import { Effect } from "effect"
Effect.succeed(1${" + 1".repeat(61)})`,
  );
  assertDone(okRun, "binary 61");
  assertEqual(okRun.value, 62, "binary 61 value");

  const badFresh = await freshClient();
  assertCompileRejected(
    badFresh.client.compile(`import { Effect } from "effect"
Effect.succeed(1${" + 1".repeat(62)})`),
    "E_SYNTAX",
    "binary 62",
    "nesting depth exceeds limit",
  );
});

await probe("long postfix field chain boundary (60 accepted, 61 rejected)", async () => {
  const okFresh = await freshClient();
  const okRun = await okFresh.client.run(
    `import { Effect } from "effect"
import { deep } from "tools"
Effect.gen(function* () {
    const r = yield* deep()
    return r${".k".repeat(60)}
})`,
    { tools: ["deep"], handlers: { deep: () => chainObject(60) } },
  );
  assertDone(okRun, "postfix field 60");
  assertEqual(okRun.value, "leaf", "postfix field 60 value");

  const badFresh = await freshClient();
  assertCompileRejected(
    badFresh.client.compile(
      `import { Effect } from "effect"
import { deep } from "tools"
Effect.gen(function* () {
    const r = yield* deep()
    return r${".k".repeat(61)}
})`,
      { tools: ["deep"] },
    ),
    "E_SYNTAX",
    "postfix field 61",
    "nesting depth exceeds limit",
  );
});

await probe("long postfix trim chain boundary (60 accepted, 61 rejected)", async () => {
  const okFresh = await freshClient();
  const okRun = await okFresh.client.run(
    `import { Effect } from "effect"
Effect.gen(function* () {
    const o = "x"
    return o${".trim()".repeat(60)}
})`,
  );
  assertDone(okRun, "trim 60");
  assertEqual(okRun.value, "x", "trim 60 value");

  const badFresh = await freshClient();
  assertCompileRejected(
    badFresh.client.compile(
      `import { Effect } from "effect"
Effect.gen(function* () {
    const o = "x"
    return o${".trim()".repeat(61)}
})`,
    ),
    "E_SYNTAX",
    "trim 61",
    "nesting depth exceeds limit",
  );
});

await probe("long postfix index chain boundary (58 accepted, 59 rejected)", async () => {
  const okFresh = await freshClient();
  const okRun = await okFresh.client.run(
    `import { Effect } from "effect"
import { deep } from "tools"
Effect.gen(function* () {
    const r = yield* deep()
    return r${"[0]".repeat(58)}
})`,
    { tools: ["deep"], handlers: { deep: () => nestedArray(58) } },
  );
  assertDone(okRun, "index 58");
  assertEqual(okRun.value, "leaf", "index 58 value");

  const badFresh = await freshClient();
  assertCompileRejected(
    badFresh.client.compile(
      `import { Effect } from "effect"
import { deep } from "tools"
Effect.gen(function* () {
    const r = yield* deep()
    return r${"[0]".repeat(59)}
})`,
      { tools: ["deep"] },
    ),
    "E_SYNTAX",
    "index 59",
    "nesting depth exceeds limit",
  );
});

await probe("deeply nested Effect.gen boundary (30 accepted, 31 rejected)", async () => {
  const okFresh = await freshClient();
  const okSource = `import { Effect } from "effect"
Effect.gen(function* () {
    return ${"yield* Effect.gen(function* () { return ".repeat(30)}1${" })".repeat(30)}
})`;
  const okRun = await okFresh.client.run(okSource);
  assertDone(okRun, "Effect.gen 30");
  assertEqual(okRun.value, 1, "Effect.gen 30 value");

  const badFresh = await freshClient();
  const badSource = `import { Effect } from "effect"
Effect.gen(function* () {
    return ${"yield* Effect.gen(function* () { return ".repeat(31)}1${" })".repeat(31)}
})`;
  assertCompileRejected(
    badFresh.client.compile(badSource),
    "E_SYNTAX",
    "Effect.gen 31",
    "nesting depth exceeds limit",
  );
});

await probe("deeply nested if blocks boundary (30 accepted, 31 rejected)", async () => {
  const okFresh = await freshClient();
  const okSource = `import { Effect } from "effect"
Effect.gen(function* () {
${"    if (true) {\n".repeat(30)}    return 1
${"}".repeat(30)}
})`;
  const okRun = await okFresh.client.run(okSource);
  assertDone(okRun, "if 30");
  assertEqual(okRun.value, 1, "if 30 value");

  const badFresh = await freshClient();
  const badSource = `import { Effect } from "effect"
Effect.gen(function* () {
${"    if (true) {\n".repeat(31)}    return 1
${"}".repeat(31)}
})`;
  assertCompileRejected(
    badFresh.client.compile(badSource),
    "E_SYNTAX",
    "if 31",
    "nesting depth exceeds limit",
  );
});

await probe("deeply nested Schema.optional boundary (63 semantic error, 64 depth limit)", async () => {
  const schemaSource = (levels) => `import { Effect, Schema } from "effect"
Effect.succeed(Schema.decode(${"Schema.optional(".repeat(levels)}Schema.String${")".repeat(levels)}, "x"))`;

  const fresh = await freshClient();
  assertCompileRejected(
    fresh.client.compile(schemaSource(63)),
    "E_UNSUPPORTED_API",
    "Schema.optional depth 63",
    "Schema.optional cannot wrap Schema.optional",
  );
  assertCompileRejected(
    fresh.client.compile(schemaSource(64)),
    "E_SYNTAX",
    "Schema.optional depth 64",
    "schema nesting depth exceeds limit",
  );
  assertCompileRejected(
    fresh.client.compile(schemaSource(65)),
    "E_SYNTAX",
    "Schema.optional depth 65",
    "schema nesting depth exceeds limit",
  );
});

// ---------------------------------------------------------------------------
// 3. Concurrency & timer isolation
// ---------------------------------------------------------------------------

section("concurrency & timer isolation");

await probe("background Fiber.fork completing during Effect.all is isolated", async () => {
  const fresh = await freshClient();
  const result = await fresh.client.run(`import { Effect, Fiber } from "effect"
Effect.gen(function* () {
    const bg = yield* Fiber.fork(Effect.gen(function* () {
        yield* Effect.sleep(5)
        return "bg"
    }))
    const rs = yield* Effect.all([
        Effect.gen(function* () { yield* Effect.sleep(10); return 1 }),
        Effect.gen(function* () { yield* Effect.sleep(15); return 2 })
    ])
    const v = yield* Fiber.join(bg)
    return [rs[0], rs[1], v]
})`);
  assertDone(result, "bg complete during all");
  assertDeepEqual(result.value, [1, 2, "bg"], "bg complete during all value");
});

await probe("background Fiber.fork failing during Effect.all is isolated", async () => {
  const fresh = await freshClient();
  const result = await fresh.client.run(`import { Effect, Fiber } from "effect"
Effect.gen(function* () {
    const bg = yield* Fiber.fork(Effect.gen(function* () {
        yield* Effect.sleep(1)
        return yield* Effect.fail("bg-boom")
    }))
    const rs = yield* Effect.all([
        Effect.gen(function* () { yield* Effect.sleep(3); return 10 }),
        Effect.gen(function* () { yield* Effect.sleep(5); return 20 })
    ])
    const caught = yield* Effect.catchAll(Fiber.join(bg), (e) => Effect.succeed("caught:" + e))
    return [rs[0], rs[1], caught]
})`);
  assertDone(result, "bg fail during all");
  assertDeepEqual(result.value, [10, 20, "caught:bg-boom"], "bg fail during all value");
});

await probe("background tool fiber completing during Effect.all is isolated", async () => {
  const fresh = await freshClient();
  const calls = [];
  const result = await fresh.client.run(
    `import { Effect, Fiber } from "effect"
import { fetchItem } from "tools"
Effect.gen(function* () {
    const bg = yield* Fiber.fork(fetchItem({ key: "bg" }))
    const rs = yield* Effect.all([fetchItem({ key: "fg1" }), fetchItem({ key: "fg2" })])
    const v = yield* Fiber.join(bg)
    return [rs[0], rs[1], v]
})`,
    {
      tools: ["fetchItem"],
      handlers: {
        fetchItem: async (args) => {
          calls.push(args.key);
          await new Promise((resolve) => setTimeout(resolve, args.key === "bg" ? 5 : 1));
          return args.key;
        },
      },
    },
  );
  assertDone(result, "bg tool during all");
  assertDeepEqual(result.value, ["fg1", "fg2", "bg"], "bg tool during all value");
  assertEqual(calls.length, 3, "bg tool during all handler calls");
  assertDeepEqual([...calls].sort(), ["bg", "fg1", "fg2"], "bg tool during all tool keys");
});

await probe("background Fiber.fork completing/failing during Effect.forEach is isolated", async () => {
  const fresh = await freshClient();
  const result = await fresh.client.run(`import { Effect, Fiber } from "effect"
Effect.gen(function* () {
    const bg = yield* Fiber.fork(Effect.gen(function* () {
        yield* Effect.sleep(5)
        return "bg"
    }))
    const bgFail = yield* Fiber.fork(Effect.gen(function* () {
        yield* Effect.sleep(1)
        return yield* Effect.fail("bg-fail")
    }))
    const items = yield* Effect.forEach([1, 2, 3], (x) => Effect.gen(function* () {
        yield* Effect.sleep(2)
        return x * 2
    }))
    const ok = yield* Fiber.join(bg)
    const caught = yield* Effect.catchAll(Fiber.join(bgFail), (e) => Effect.succeed("caught:" + e))
    return [items[0], items[1], items[2], ok, caught]
})`);
  assertDone(result, "bg during forEach");
  assertDeepEqual(result.value, [2, 4, 6, "bg", "caught:bg-fail"], "bg during forEach value");
});

await probe("fail-fast sibling interruption discards pending sibling work and preserves later calls", async () => {
  const fresh = await freshClient();
  const compiled = fresh.client.compile(
    `import { Effect } from "effect"
import { search } from "tools"
Effect.gen(function* () {
    const r = yield* Effect.catchAll(
        Effect.all([search("a"), search("b")]),
        (e) => Effect.succeed("caught:" + e)
    )
    const after = yield* search("after")
    return [r, after]
})`,
    { tools: ["search"] },
  );
  assert(compiled.ok === true, "fail-fast compile");
  const handle = compiled.handle;
  const step = fresh.client.step(handle);
  assertStatus(step, "need_tools", "fail-fast initial step");
  assertEqual(step.batch.length, 2, "fail-fast initial batch size");
  const a = step.batch.find((entry) => entry.args === "a");
  const b = step.batch.find((entry) => entry.args === "b");
  assert(a !== undefined && b !== undefined, "fail-fast batch contains both calls");
  const next = fresh.client.resume(handle, [
    { call_id: a.call_id, ok: true, value: 1 },
    { call_id: b.call_id, ok: false, error: "bad" },
  ]);
  assertStatus(next, "need_tools", "fail-fast after sibling failure");
  assertEqual(next.batch.length, 1, "fail-fast sibling interrupted batch size");
  assertEqual(next.batch[0].args, "after", "fail-fast next call");
  const done = fresh.client.resume(handle, [
    { call_id: next.batch[0].call_id, ok: true, value: 9 },
  ]);
  assertDone(done, "fail-fast final");
  assertDeepEqual(done.value, ["caught:bad", 9], "fail-fast final value");
  assertEqual(fresh.client.drop(handle).ok, true, "fail-fast drop");
});

await probe("fail-fast sibling interruption suppresses sleeping sibling side effects", async () => {
  const fresh = await freshClient();
  let touchCalls = 0;
  const result = await fresh.client.run(
    `import { Effect } from "effect"
import { touch } from "tools"
Effect.catchAll(Effect.all([
    Effect.gen(function* () { yield* Effect.sleep(1); return yield* Effect.fail("boom") }),
    Effect.gen(function* () { yield* Effect.sleep(10); yield* touch("late"); return "late" })
], { concurrency: 2 }), (e) => Effect.succeed("caught:" + e))`,
    {
      tools: ["touch"],
      handlers: {
        touch: async () => {
          touchCalls += 1;
          return "ok";
        },
      },
    },
  );
  assertDone(result, "fail-fast side effect");
  assertEqual(result.value, "caught:boom", "fail-fast side effect value");
  assertEqual(touchCalls, 0, "fail-fast side effect sibling tool calls");
});

await probe("fiber slots are reused across sequential Effect.all groups at max_fibers", async () => {
  const fresh = await freshClient();
  const result = await fresh.client.run(
    `import { Effect } from "effect"
Effect.gen(function* () {
    let total = 0
    for (const round of [1, 2, 3, 4, 5, 6]) {
        const v = yield* Effect.catchAll(
            Effect.all([Effect.fail("a"), Effect.fail("b")]),
            (e) => Effect.succeed(1)
        )
        total = total + v
    }
    return total
})`,
    { limits: { max_fibers: 3 } },
  );
  assertDone(result, "slot reuse all groups");
  assertEqual(result.value, 6, "slot reuse all groups value");
});

await probe("fiber slots are reused across sequential fork/join rounds at max_fibers 2", async () => {
  const fresh = await freshClient();
  const result = await fresh.client.run(
    `import { Effect, Fiber } from "effect"
Effect.gen(function* () {
    let total = 0
    for (const round of [1, 2, 3, 4, 5, 6]) {
        const f = yield* Fiber.fork(Effect.gen(function* () {
            yield* Effect.sleep(1)
            return round
        }))
        const v = yield* Fiber.join(f)
        total = total + v
    }
    return total
})`,
    { limits: { max_fibers: 2 } },
  );
  assertDone(result, "slot reuse fork loop");
  assertEqual(result.value, 21, "slot reuse fork loop value");
});

await probe("fiber/tool slots are reused across repeated concurrent tool rounds", async () => {
  const fresh = await freshClient();
  const calls = [];
  const result = await fresh.client.run(
    `import { Effect } from "effect"
import { bump } from "tools"
Effect.gen(function* () {
    let total = 0
    for (const round of [1, 2, 3]) {
        const rs = yield* Effect.all([bump("a" + round), bump("b" + round)])
        total = total + rs[0] + rs[1]
    }
    return total
})`,
    {
      tools: ["bump"],
      limits: { max_fibers: 3 },
      handlers: {
        bump: async (key) => {
          calls.push(key);
          return 1;
        },
      },
    },
  );
  assertDone(result, "slot reuse tools");
  assertEqual(result.value, 6, "slot reuse tools value");
  assertEqual(calls.length, 6, "slot reuse tools calls");
  assertDeepEqual(
    [...calls].sort(),
    ["a1", "a2", "a3", "b1", "b2", "b3"],
    "slot reuse tool call keys",
  );
});

await probe("invalid Effect.timeout durations suppress timed effects and tool calls", async () => {
  for (const duration of ['"not-a-number"', "0 / 0", "1 / 0", "-1 / 0"]) {
    const fresh = await freshClient();
    let touchCalls = 0;
    const result = await fresh.client.run(
      `import { Effect, Console } from "effect"
import { touch } from "tools"
Effect.catchAll(Effect.timeout(Effect.gen(function* () {
    yield* Console.log("ran")
    yield* touch("x")
    return "executed"
}), ${duration}), (e) => Effect.succeed("caught:" + e))`,
      {
        services: ["Console.log"],
        tools: ["touch"],
        handlers: {
          touch: async () => {
            touchCalls += 1;
            return "ok";
          },
        },
      },
    );
    assertDone(result, `invalid timeout ${duration}`);
    assertIncludes(result.value, "caught:", `invalid timeout ${duration} value prefix`);
    assertIncludes(result.value, "TypeError", `invalid timeout ${duration} TypeError`);
    assert(
      !(Array.isArray(result.logs) && result.logs.includes("ran")),
      `invalid timeout ${duration} suppressed logs`,
    );
    assertEqual(touchCalls, 0, `invalid timeout ${duration} suppressed tool`);
  }
});

await probe("non-finite and non-numeric sleep durations suppress later effects", async () => {
  for (const duration of ["1 / 0", "-1 / 0", "0 / 0", '"not-a-number"']) {
    const fresh = await freshClient();
    let touchCalls = 0;
    const result = await fresh.client.run(
      `import { Effect, Console } from "effect"
import { touch } from "tools"
Effect.catchAll(Effect.gen(function* () {
    const v = yield* Effect.sleep(${duration})
    yield* Console.log("after")
    yield* touch("x")
    return v
}), (e) => Effect.succeed("caught:" + e))`,
      {
        services: ["Console.log"],
        tools: ["touch"],
        handlers: {
          touch: async () => {
            touchCalls += 1;
            return "ok";
          },
        },
      },
    );
    assertDone(result, `invalid sleep ${duration}`);
    assertIncludes(result.value, "caught:", `invalid sleep ${duration} value prefix`);
    assertIncludes(result.value, "TypeError", `invalid sleep ${duration} TypeError`);
    assert(
      !(Array.isArray(result.logs) && result.logs.includes("after")),
      `invalid sleep ${duration} suppressed logs`,
    );
    assertEqual(touchCalls, 0, `invalid sleep ${duration} suppressed tool`);
  }
});

await probe("invalid Schedule construction suppresses retried effect side effects", async () => {
  const cases = [
    ["Schedule.recurs(-1)", "non-negative integer"],
    ["Schedule.recurs(1.5)", "non-negative integer"],
    ["Schedule.recurs(1 / 0)", "finite integer"],
    ["Schedule.spaced(1 / 0)", "finite number"],
    ["Schedule.spaced(0 / 0)", "finite number"],
    ["Schedule.exponential(1 / 0, 10)", "finite number"],
    ["Schedule.exponential(10, 1 / 0)", "finite number"],
    ['Schedule.exponential("x", 10)', "duration must be a number"],
  ];
  for (const [scheduleExpr, expectedFragment] of cases) {
    const fresh = await freshClient();
    let touchCalls = 0;
    const result = await fresh.client.run(
      `import { Effect, Schedule } from "effect"
import { touch } from "tools"
Effect.catchAll(Effect.gen(function* () {
    const s = ${scheduleExpr}
    return yield* Effect.retry(Effect.gen(function* () {
        yield* touch("x")
        return yield* Effect.fail("boom")
    }), s)
}), (e) => Effect.succeed("caught:" + e))`,
      {
        tools: ["touch"],
        handlers: {
          touch: async () => {
            touchCalls += 1;
            return 1;
          },
        },
      },
    );
    assertDone(result, `invalid schedule ${scheduleExpr}`);
    assertIncludes(result.value, "caught:", `invalid schedule ${scheduleExpr} value prefix`);
    assertIncludes(result.value, "TypeError", `invalid schedule ${scheduleExpr} TypeError`);
    assertIncludes(result.value, expectedFragment, `invalid schedule ${scheduleExpr} fragment`);
    assertEqual(touchCalls, 0, `invalid schedule ${scheduleExpr} suppressed tool`);
  }
});

await probe("eager invalid retry schedule fails before effect side effects", async () => {
  const fresh = await freshClient();
  let touchCalls = 0;
  const result = await fresh.client.run(
    `import { Effect } from "effect"
import { touch } from "tools"
Effect.retry(Effect.gen(function* () {
    yield* touch("x")
    return 1
}), 42)`,
    {
      tools: ["touch"],
      handlers: {
        touch: async () => {
          touchCalls += 1;
          return 1;
        },
      },
    },
  );
  assertFailed(result, "eager invalid schedule");
  assertIncludes(result.error, "TypeError", "eager invalid schedule TypeError");
  assertIncludes(result.error, "Schedule descriptor", "eager invalid schedule message");
  assertEqual(touchCalls, 0, "eager invalid schedule suppressed tool");
});

await probe("large finite sleep caps at 2^53 and i64::MAX clock saturation stays non-negative", async () => {
  const fresh = await freshClient();
  const large = await fresh.client.run(
    `import { Effect, Clock } from "effect"
Effect.gen(function* () {
    yield* Effect.sleep(1e308)
    yield* Effect.sleep(1)
    return yield* Clock.now
})`,
    { services: ["Clock.now"] },
  );
  assertDone(large, "huge float sleep");
  assertEqual(large.value, 9007199254740992n, "huge float sleep clock value");

  const saturated = await fresh.client.run(
    `import { Effect, Clock } from "effect"
Effect.gen(function* () {
    yield* Effect.sleep(9223372036854775807)
    yield* Effect.sleep(1)
    return yield* Clock.now
})`,
    { services: ["Clock.now"] },
  );
  assertDone(saturated, "i64 max sleep");
  assertEqual(saturated.value, 9223372036854775807n, "i64 max sleep clock value");
});

await probe("cyclic Fiber.join reports DeadlockError and preserves logs", async () => {
  const fresh = await freshClient();
  const result = await fresh.client.run(
    `import { Effect, Console, Fiber, Ref } from "effect"
Effect.gen(function* () {
    yield* Console.log("pre")
    const r1 = yield* Ref.make(0)
    const r2 = yield* Ref.make(0)
    const f1 = yield* Fiber.fork(Effect.gen(function* () {
        yield* Effect.sleep(10)
        const t = yield* Ref.get(r1)
        return yield* Fiber.join(t)
    }))
    const f2 = yield* Fiber.fork(Effect.gen(function* () {
        yield* Effect.sleep(10)
        const t = yield* Ref.get(r2)
        return yield* Fiber.join(t)
    }))
    yield* Ref.set(r1, f2)
    yield* Ref.set(r2, f1)
    yield* Fiber.join(f1)
    return "no-deadlock"
})`,
    { services: ["Console.log"] },
  );
  assertFailed(result, "cyclic join");
  assertIncludes(result.error, "DeadlockError", "cyclic join error kind");
  assertDeepEqual(result.logs, ["pre"], "cyclic join pre-error logs");
});

// ---------------------------------------------------------------------------
// 4. Compile-time & value isolation
// ---------------------------------------------------------------------------

section("compile-time & value isolation");

const schemaRuntimeCases = [
  [
    "return schema local",
    `import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const S = Schema.Struct({ a: Schema.Int })
    return S
})`,
    {},
  ],
  [
    "Effect.succeed schema local",
    `import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const S = Schema.Struct({ a: Schema.Int })
    return yield* Effect.succeed(S)
})`,
    {},
  ],
  [
    "schema direct value",
    `import { Effect, Schema } from "effect"
Effect.succeed(Schema.String)`,
    {},
  ],
  [
    "schema struct direct value",
    `import { Effect, Schema } from "effect"
Effect.succeed(Schema.Struct({ a: Schema.Int }))`,
    {},
  ],
  [
    "schema binary operand",
    `import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const S = Schema.Struct({ a: Schema.Int })
    return S + "!"
})`,
    {},
  ],
  [
    "schema property read",
    `import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const S = Schema.Struct({ a: Schema.Int })
    return S.length
})`,
    {},
  ],
  [
    "schema direct property read",
    `import { Effect, Schema } from "effect"
Effect.succeed(Schema.Struct({}).foo)`,
    {},
  ],
  [
    "schema assignment",
    `import { Effect, Schema } from "effect"
Effect.gen(function* () {
    let x = 1
    x = Schema.Struct({ a: Schema.Int })
    return x
})`,
    {},
  ],
  [
    "schema const alias",
    `import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const S = Schema.Struct({ a: Schema.Int })
    const T = S
    return 1
})`,
    {},
  ],
  [
    "schema array element",
    `import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const S = Schema.Struct({ a: Schema.Int })
    return [S]
})`,
    {},
  ],
  [
    "schema tool argument",
    `import { Effect, Schema } from "effect"
import { echo } from "tools"
Effect.gen(function* () {
    const S = Schema.Struct({ a: Schema.Int })
    yield* echo(S)
    return 1
})`,
    { tools: ["echo"] },
  ],
  [
    "schema Console.log argument",
    `import { Effect, Console, Schema } from "effect"
Effect.gen(function* () {
    const S = Schema.Struct({ a: Schema.Int })
    yield* Console.log(S)
    return 1
})`,
    { services: ["Console.log"] },
  ],
];

await probe("Schema values cannot leak through expressions or call arguments", async () => {
  const fresh = await freshClient();
  for (const [label, source, registry] of schemaRuntimeCases) {
    const compiled = fresh.client.compile(source, registry);
    assertCompileRejected(
      compiled,
      "E_UNSUPPORTED_API",
      `Schema expression leak: ${label}`,
      "schema cannot be used as a runtime value",
    );
  }
});

await probe("Schema values cannot leak through object shorthand", async () => {
  const fresh = await freshClient();
  const cases = [
    `Effect.gen(function* () {
    const S = Schema.Struct({ a: Schema.Int })
    return { S }
})`,
    `Effect.gen(function* () {
    const S = Schema.Struct({ a: Schema.Int })
    return { nested: { S } }
})`,
  ];
  for (const [index, body] of cases.entries()) {
    const source = `import { Effect, Schema } from "effect"\n${body}`;
    assertCompileRejected(
      fresh.client.compile(source),
      "E_UNSUPPORTED_API",
      `Schema shorthand leak ${index}`,
      "schema cannot be used as a runtime value",
    );
  }
});

await probe("Schema values cannot leak through callback and effect captures", async () => {
  const fresh = await freshClient();
  const cases = [
    [
      "array map capture",
      `import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const S = Schema.Struct({ a: Schema.Int })
    return [1].map(x => S)
})`,
    ],
    [
      "array map nested capture",
      `import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const S = Schema.Struct({ a: Schema.Int })
    return [1].map(x => [S])
})`,
    ],
    [
      "Effect.all capture",
      `import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const S = Schema.Struct({ a: Schema.Int })
    return yield* Effect.all([Effect.succeed(S)])
})`,
    ],
    [
      "Effect.forEach capture",
      `import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const S = Schema.Struct({ a: Schema.Int })
    return yield* Effect.forEach([1], (x) => Effect.succeed(S))
})`,
    ],
    [
      "Effect.map callback capture",
      `import { Effect, Schema } from "effect"
Effect.map(Effect.succeed(1), (x) => {
    const S = Schema.Struct({ a: Schema.Int })
    return S
})`,
    ],
  ];
  for (const [label, source] of cases) {
    assertCompileRejected(
      fresh.client.compile(source),
      "E_UNSUPPORTED_API",
      `Schema capture leak: ${label}`,
      "schema cannot be used as a runtime value",
    );
  }
});

await probe("Schema shadowing respects reserved names and block scopes", async () => {
  const fresh = await freshClient();
  assertCompileRejected(
    fresh.client.compile(`import { Effect, Schema } from "effect"
Effect.gen(function* () {
    return [1].map(Schema => Schema)
})`),
    "E_UNSUPPORTED_API",
    "Schema shadow callback parameter",
    "cannot declare reserved name: Schema",
  );
  assertCompileRejected(
    fresh.client.compile(`import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const Schema = 1
    return Schema
})`),
    "E_UNSUPPORTED_API",
    "Schema shadow const",
    "cannot declare reserved name: Schema",
  );

  const blockShadow = await fresh.client.run(`import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const S = Schema.Struct({ a: Schema.Int })
    if (true) {
        const S = 1
        return S
    }
    return 0
})`);
  assertDone(blockShadow, "Schema block shadow");
  assertEqual(blockShadow.value, 1, "Schema block shadow value");

  const innerSchema = await fresh.client.run(`import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const S = 1
    if (true) {
        const T = Schema.Struct({ a: Schema.Int })
        return Schema.decode(T, ${JSON.stringify('{"a":2}')})
    }
    return 0
})`);
  assertDone(innerSchema, "Schema inner binding");
  assertDeepEqual(innerSchema.value, { a: 2 }, "Schema inner binding value");
});

await probe("Schema binding and decode misuse diagnostics stay exact", async () => {
  const fresh = await freshClient();
  const cases = [
    [
      "let schema binding",
      `import { Effect, Schema } from "effect"
Effect.gen(function* () {
    let S = Schema.Struct({ a: Schema.Int })
    return 1
})`,
      "E_UNSUPPORTED_API",
      "schema bindings must be const",
    ],
    [
      "primitive schema binding",
      `import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const S = Schema.String
    return 1
})`,
      "E_UNSUPPORTED_API",
      "schema bindings must use Schema.Struct",
    ],
    [
      "decode non-schema local",
      `import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const x = "{}"
    return Schema.decode(x, "{}")
})`,
      "E_UNSUPPORTED_API",
      "Schema.decode first argument must be a schema",
    ],
    [
      "yield Schema.decode",
      `import { Effect, Schema } from "effect"
Effect.gen(function* () {
    return yield* Schema.decode(Schema.Struct({ a: Schema.Int }), "{}")
})`,
      "E_UNSUPPORTED_API",
      "unsupported: yield* Schema.decode",
    ],
    [
      "optional struct",
      `import { Effect, Schema } from "effect"
Effect.succeed(Schema.decode(Schema.Struct({ a: Schema.optional(Schema.Struct({})) }), "{}"))`,
      "E_UNSUPPORTED_API",
      "Schema.optional requires a primitive schema",
    ],
    [
      "nested optional",
      `import { Effect, Schema } from "effect"
Effect.succeed(Schema.decode(Schema.Struct({ a: Schema.optional(Schema.optional(Schema.String)) }), "{}"))`,
      "E_UNSUPPORTED_API",
      "Schema.optional cannot wrap Schema.optional",
    ],
    [
      "unlisted Schema API",
      `import { Effect, Schema } from "effect"
Effect.succeed(Schema.decode(Schema.Struct({ a: Schema.Array(Schema.String) }), "{}"))`,
      "E_UNSUPPORTED_API",
      "unsupported Schema API: Schema.Array",
    ],
    [
      "duplicate schema field",
      `import { Effect, Schema } from "effect"
Effect.succeed(Schema.decode(Schema.Struct({ a: Schema.String, a: Schema.Int }), "{}"))`,
      "E_SYNTAX",
      "duplicate schema field: a",
    ],
    [
      "computed schema field",
      `import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const k = "a"
    return Schema.decode(Schema.Struct({ [k]: Schema.String }), "{}")
})`,
      "E_UNSUPPORTED_API",
      "unsupported: computed key in Schema.Struct",
    ],
  ];
  for (const [label, source, code, message] of cases) {
    assertCompileRejected(fresh.client.compile(source), code, `Schema misuse: ${label}`, message);
  }

  const decodeOk = await fresh.client.run(`import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const S = Schema.Struct({ a: Schema.Int })
    const v = Schema.decode(S, ${JSON.stringify('{"a":2}')})
    return v.a
})`);
  assertDone(decodeOk, "valid Schema.decode control");
  assertEqual(decodeOk.value, 2, "valid Schema.decode control value");
});

await probe("Ref and Fiber values are rejected at the wire boundary", async () => {
  const fresh = await freshClient();
  const refReturn = await fresh.client.run(`import { Effect, Ref } from "effect"
Effect.gen(function* () {
    return yield* Ref.make(1)
})`);
  assertFailed(refReturn, "Ref top-level return");
  assertIncludes(refReturn.error, "TypeError", "Ref top-level return TypeError");
  assertIncludes(refReturn.error, "host boundary", "Ref top-level return boundary");

  const fiberReturn = await fresh.client.run(`import { Effect, Fiber } from "effect"
Effect.gen(function* () {
    const f = yield* Fiber.fork(Effect.succeed(1))
    return { a: [1, f] }
})`);
  assertFailed(fiberReturn, "Fiber nested return");
  assertIncludes(fiberReturn.error, "TypeError", "Fiber nested return TypeError");
  assertIncludes(fiberReturn.error, "host boundary", "Fiber nested return boundary");

  const refToolCaught = await fresh.client.run(
    `import { Effect, Ref } from "effect"
import { echo } from "tools"
Effect.gen(function* () {
    const r = yield* Ref.make(1)
    return yield* Effect.catchAll(echo(r), (e) => Effect.succeed("caught:" + e))
})`,
    { tools: ["echo"] },
  );
  assertDone(refToolCaught, "Ref tool arg caught");
  assertIncludes(refToolCaught.value, "caught:TypeError", "Ref tool arg caught TypeError");
  assertIncludes(refToolCaught.value, "host boundary", "Ref tool arg caught boundary");

  const refToolTop = await fresh.client.run(
    `import { Effect, Ref } from "effect"
import { echo } from "tools"
Effect.gen(function* () {
    const r = yield* Ref.make(1)
    return yield* echo(r)
})`,
    { tools: ["echo"] },
  );
  assertFailed(refToolTop, "Ref tool arg top-level");
  assertIncludes(refToolTop.error, "host boundary", "Ref tool arg top-level boundary");

  const fiberToolTop = await fresh.client.run(
    `import { Effect, Fiber } from "effect"
import { echo } from "tools"
Effect.gen(function* () {
    const f = yield* Fiber.fork(Effect.succeed(1))
    return yield* echo(f)
})`,
    { tools: ["echo"] },
  );
  assertFailed(fiberToolTop, "Fiber tool arg top-level");
  assertIncludes(fiberToolTop.error, "host boundary", "Fiber tool arg top-level boundary");

  const stringified = await fresh.client.run(`import { Effect, Ref, Fiber } from "effect"
Effect.gen(function* () {
    const r = yield* Ref.make(1)
    const f = yield* Fiber.fork(Effect.succeed(2))
    yield* Fiber.join(f)
    return "" + r + "|" + f
})`);
  assertDone(stringified, "Ref/Fiber guest string conversion");
  assertEqual(stringified.value, "[object Ref]|[object Fiber]", "Ref/Fiber guest string value");
});

// ---------------------------------------------------------------------------
// 5. Protocol & wrapper safety
// ---------------------------------------------------------------------------

section("protocol & wrapper safety");

function batchDagSource(depth) {
  const rounds = Array.from({ length: depth }, (_, i) => i + 1).join(",");
  return `import { Effect, Console } from "effect"
import { take } from "tools"
Effect.gen(function* () {
    yield* Console.log("pre")
    let a = 1
    for (const x of [${rounds}]) {
        a = [a, a]
    }
    return yield* Effect.all([
${"        take(a),\n".repeat(20)}    ])
})`;
}

await probe("push_batch shares the 100k wire-node budget and accepts 20 depth-11 DAG args", async () => {
  const fresh = await freshClient();
  const compiled = fresh.client.compile(batchDagSource(11), {
    services: ["Console.log"],
    tools: ["take"],
  });
  assert(compiled.ok === true, "batch DAG success compile");
  const handle = compiled.handle;
  const step = fresh.client.step(handle);
  assertStatus(step, "need_tools", "batch DAG success step");
  assertDeepEqual(step.logs, ["pre"], "batch DAG success logs");
  assertEqual(step.batch.length, 20, "batch DAG success batch length");
  assertEqual(step.batch[0].tool, "take", "batch DAG success tool name");
  assertEqual(fresh.client.drop(handle).ok, true, "batch DAG success drop");
});

await probe("push_batch shared budget overrun is terminal and preserves pre-error logs", async () => {
  const fresh = await freshClient();
  const compiled = fresh.client.compile(batchDagSource(12), {
    services: ["Console.log"],
    tools: ["take"],
  });
  assert(compiled.ok === true, "batch DAG failure compile");
  const handle = compiled.handle;
  const step = fresh.client.step(handle);
  assertLimitExceeded(step, "memory", "batch DAG failure step");
  assertDeepEqual(step.logs, ["pre"], "batch DAG failure pre-error logs");
  assertRejected(
    fresh.client.resume(handle, [{ call_id: 1, ok: true, value: 1 }]),
    "E_HANDLE_STATE",
    "batch DAG failure terminal resume",
  );
  assertRejected(fresh.client.step(handle), "E_HANDLE_STATE", "batch DAG failure terminal step");
  assertEqual(fresh.client.drop(handle).ok, true, "batch DAG failure drop");
});

await probe("return value nesting depth 64 succeeds and depth 65 terminalizes the VM", async () => {
  const deepSource = (levels) => `import { Effect, Console } from "effect"
Effect.gen(function* () {
    yield* Console.log("pre")
    let a = 1
    const chars = "${"a".repeat(levels)}".split("")
    for (const ch of chars) {
        a = [a]
    }
    return a
})`;

  const okFresh = await freshClient();
  const okCompiled = okFresh.client.compile(deepSource(64), { services: ["Console.log"] });
  assert(okCompiled.ok === true, "depth 64 compile");
  const okStep = okFresh.client.step(okCompiled.handle);
  assertDone(okStep, "depth 64 step");
  assertDeepEqual(okStep.logs, ["pre"], "depth 64 logs");
  assertRejected(okFresh.client.step(okCompiled.handle), "E_HANDLE_STATE", "depth 64 terminal");
  assertEqual(okFresh.client.drop(okCompiled.handle).ok, true, "depth 64 drop");

  const badFresh = await freshClient();
  const badCompiled = badFresh.client.compile(deepSource(65), { services: ["Console.log"] });
  assert(badCompiled.ok === true, "depth 65 compile");
  const badHandle = badCompiled.handle;
  const badStep = badFresh.client.step(badHandle);
  assertRejected(badStep, "E_PROTOCOL", "depth 65 step", "value nesting depth exceeds limit");
  assertDeepEqual(badStep.logs, ["pre"], "depth 65 pre-error logs");
  assertRejected(badFresh.client.step(badHandle), "E_HANDLE_STATE", "depth 65 terminal step");
  assertRejected(
    badFresh.client.resume(badHandle, [{ call_id: 1, ok: true, value: 1 }]),
    "E_HANDLE_STATE",
    "depth 65 terminal resume",
  );
  assertEqual(badFresh.client.drop(badHandle).ok, true, "depth 65 drop");
});

await probe("raw resume wire value depth boundary is 64 accepted / 65 rejected without consuming calls", async () => {
  const deepJson = (levels) => {
    let text = "1";
    for (let i = 0; i < levels; i += 1) {
      text = `{"k":${text}}`;
    }
    return text;
  };

  const okFresh = await freshClient();
  const okCompiled = okFresh.client.compile(
    `import { Effect } from "effect"
import { echo } from "tools"
Effect.gen(function* () {
    const r = yield* echo("x")
    return r
})`,
    { tools: ["echo"] },
  );
  assert(okCompiled.ok === true, "raw resume depth 64 compile");
  const okStep = okFresh.client.step(okCompiled.handle);
  assertStatus(okStep, "need_tools", "raw resume depth 64 step");
  const okResp = okFresh.client.dispatch(
    `{"v":1,"op":"resume","handle":${handleText(okCompiled.handle)},"results":[{"call_id":${handleText(okStep.batch[0].call_id)},"ok":true,"value":${deepJson(64)}}]}`,
  );
  assertStatus(okResp, "done", "raw resume depth 64");
  assertEqual(okFresh.client.drop(okCompiled.handle).ok, true, "raw resume depth 64 drop");

  const badFresh = await freshClient();
  const badCompiled = badFresh.client.compile(
    `import { Effect } from "effect"
import { echo } from "tools"
Effect.gen(function* () {
    const r = yield* echo("x")
    return r
})`,
    { tools: ["echo"] },
  );
  assert(badCompiled.ok === true, "raw resume depth 65 compile");
  const badStep = badFresh.client.step(badCompiled.handle);
  assertStatus(badStep, "need_tools", "raw resume depth 65 step");
  const badResp = badFresh.client.dispatch(
    `{"v":1,"op":"resume","handle":${handleText(badCompiled.handle)},"results":[{"call_id":${handleText(badStep.batch[0].call_id)},"ok":true,"value":${deepJson(65)}}]}`,
  );
  assertRejected(
    badResp,
    "E_PROTOCOL",
    "raw resume depth 65",
    "wire value nesting exceeds depth limit for value",
  );
  const recovered = badFresh.client.resume(badCompiled.handle, [
    { call_id: badStep.batch[0].call_id, ok: true, value: "ok" },
  ]);
  assertDone(recovered, "raw resume depth 65 recovery");
  assertEqual(recovered.value, "ok", "raw resume depth 65 recovery value");
  assertEqual(badFresh.client.drop(badCompiled.handle).ok, true, "raw resume depth 65 drop");
});

await probe("wrapper rejects over-deep resume values before dispatch and remains usable", async () => {
  const fresh = await freshClient();
  const compiled = fresh.client.compile(
    `import { Effect } from "effect"
import { echo } from "tools"
Effect.gen(function* () {
    const r = yield* echo("x")
    return r
})`,
    { tools: ["echo"] },
  );
  assert(compiled.ok === true, "wrapper deep resume compile");
  const handle = compiled.handle;
  const step = fresh.client.step(handle);
  assertStatus(step, "need_tools", "wrapper deep resume step");
  const deep = chainObject(65);
  assertThrowsTypeError(
    () =>
      fresh.client.resume(handle, [
        { call_id: step.batch[0].call_id, ok: true, value: deep },
      ]),
    "wrapper deep resume",
    "wire value nesting is too deep",
  );
  const recovered = fresh.client.resume(handle, [
    { call_id: step.batch[0].call_id, ok: true, value: "ok" },
  ]);
  assertDone(recovered, "wrapper deep resume recovery");
  assertEqual(recovered.value, "ok", "wrapper deep resume recovery value");
  assertEqual(fresh.client.drop(handle).ok, true, "wrapper deep resume drop");
});

await probe("options.handlers uses own-property lookup for toString, constructor, and __proto__", async () => {
  for (const tool of ["toString", "constructor", "__proto__"]) {
    const fresh = await freshClient();
    const source = `import { Effect } from "effect"
import { ${tool} } from "tools"
Effect.gen(function* () {
    const r = yield* ${tool}()
    return r
})`;

    const missing = await fresh.client.run(source, { tools: [tool], handlers: {} });
    assertFailed(missing, `missing handler ${tool}`);
    assertEqual(missing.error, `no handler for tool: ${tool}`, `missing handler ${tool} error`);

    const prototype = {};
    Object.defineProperty(prototype, tool, {
      value: async () => "prototype",
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const inherited = Object.create(prototype);
    const inheritedResult = await fresh.client.run(source, {
      tools: [tool],
      handlers: inherited,
    });
    assertFailed(inheritedResult, `inherited handler ${tool}`);
    assertEqual(
      inheritedResult.error,
      `no handler for tool: ${tool}`,
      `inherited handler ${tool} error`,
    );

    const own = {};
    Object.defineProperty(own, tool, {
      value: async () => "own",
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const ownResult = await fresh.client.run(source, { tools: [tool], handlers: own });
    assertDone(ownResult, `own handler ${tool}`);
    assertEqual(ownResult.value, "own", `own handler ${tool} value`);
  }
});

await probe("options.handlers non-function own handler fails cleanly", async () => {
  const fresh = await freshClient();
  const result = await fresh.client.run(
    `import { Effect } from "effect"
import { toString } from "tools"
Effect.gen(function* () {
    const r = yield* toString()
    return r
})`,
    { tools: ["toString"], handlers: { toString: 123 } },
  );
  assertFailed(result, "non-function handler");
  assertEqual(result.error, "handler is not a function", "non-function handler error");
});

await probe("invalid UTF-8 and malformed protocol frames are rejected", async () => {
  const fresh = await freshClient();
  const utf8 = fresh.client.dispatch(new Uint8Array([0xff, 0xfe]));
  assertRejected(utf8, "E_INVALID_UTF8", "invalid UTF-8 frame", "invalid UTF-8 request");

  const malformed = fresh.client.dispatch('{"v":1');
  assertRejected(malformed, "E_PROTOCOL", "malformed JSON", "malformed JSON request");

  const trailing = fresh.client.dispatch('{"v":1,"op":"drop","handle":1} trailing');
  assertRejected(trailing, "E_PROTOCOL", "trailing JSON data", "trailing data");

  const badVersion = fresh.client.dispatch('{"v":2,"op":"drop","handle":1}');
  assertRejected(badVersion, "E_PROTOCOL", "bad protocol version");

  const unknownOp = fresh.client.dispatch('{"v":1,"op":"bogus"}');
  assertRejected(unknownOp, "E_PROTOCOL", "unknown op");

  const missingHandle = fresh.client.dispatch('{"v":1,"op":"step"}');
  assertRejected(missingHandle, "E_PROTOCOL", "missing handle");

  const stringHandle = fresh.client.dispatch('{"v":1,"op":"step","handle":"not-a-handle"}');
  assertRejected(stringHandle, "E_PROTOCOL", "string handle", "handle must be a non-negative integer");
});

await probe("bad and stale handles are rejected with exact diagnostics", async () => {
  const fresh = await freshClient();
  const client = fresh.client;

  assertRejected(client.drop(123456789), "E_BAD_HANDLE", "unknown drop handle");
  assertRejected(client.drop(0), "E_BAD_HANDLE", "zero drop handle");
  const maxHandleDrop = client.dispatch('{"v":1,"op":"drop","handle":18446744073709551615}');
  assertRejected(maxHandleDrop, "E_BAD_HANDLE", "u64 max drop handle");
  assertRejected(client.step(123456789), "E_BAD_HANDLE", "unknown step handle");
  assertRejected(client.resume(123456789, []), "E_BAD_HANDLE", "unknown resume handle");

  const compiledA = client.compile(`import { Effect } from "effect"
Effect.succeed(1)`);
  assert(compiledA.ok === true, "stale handle compile A");
  const handleA = compiledA.handle;
  assertEqual(client.drop(handleA).ok, true, "stale handle drop A");
  assertRejected(client.step(handleA), "E_BAD_HANDLE", "stale step after drop");
  assertRejected(client.drop(handleA), "E_BAD_HANDLE", "double drop");

  const compiledB = client.compile(`import { Effect } from "effect"
Effect.succeed(2)`);
  assert(compiledB.ok === true, "stale handle compile B");
  assertRejected(client.step(handleA), "E_BAD_HANDLE", "stale handle does not alias reused slot");
  assertRejected(client.drop(handleA), "E_BAD_HANDLE", "stale drop does not alias reused slot");
  const doneB = client.step(compiledB.handle);
  assertDone(doneB, "reused handle B");
  assertEqual(doneB.value, 2, "reused handle B value");
  assertEqual(client.drop(compiledB.handle).ok, true, "reused handle B drop");

  const compiledC = client.compile(`import { Effect } from "effect"
Effect.succeed(3)`);
  assert(compiledC.ok === true, "terminal handle compile C");
  const handleC = compiledC.handle;
  const doneC = client.step(handleC);
  assertDone(doneC, "terminal handle C done");
  assertRejected(client.step(handleC), "E_HANDLE_STATE", "terminal handle step");
  assertRejected(client.resume(handleC, []), "E_HANDLE_STATE", "terminal handle resume");
  assertEqual(client.drop(handleC).ok, true, "terminal handle drop");
  assertRejected(client.drop(handleC), "E_BAD_HANDLE", "terminal handle double drop");
});

await probe("wrapper handle validation rejects invalid types and negative handles cleanly", async () => {
  const fresh = await freshClient();
  const client = fresh.client;
  assertThrowsTypeError(
    () => client.step(1.5),
    "fractional handle",
    "safe integer",
  );
  assertThrowsTypeError(() => client.step("abc"), "non-numeric handle string", "invalid handle string");
  assertThrowsTypeError(() => client.step({}), "object handle", "invalid handle");

  const negativeNumber = client.step(-1);
  assertRejected(negativeNumber, "E_PROTOCOL", "negative number handle", "non-negative integer");
  const negativeBigInt = client.step(-1n);
  assertRejected(negativeBigInt, "E_PROTOCOL", "negative bigint handle", "non-negative integer");
});

await probe("resume validation rejects mismatched call ids without consuming pending calls", async () => {
  const fresh = await freshClient();
  const compiled = fresh.client.compile(
    `import { Effect } from "effect"
import { echo } from "tools"
Effect.gen(function* () {
    const r = yield* echo("x")
    return r
})`,
    { tools: ["echo"] },
  );
  assert(compiled.ok === true, "resume validation compile");
  const handle = compiled.handle;
  const step = fresh.client.step(handle);
  assertStatus(step, "need_tools", "resume validation step");
  const callId = step.batch[0].call_id;
  const duplicate = fresh.client.resume(handle, [
    { call_id: callId, ok: true, value: 1 },
    { call_id: callId, ok: true, value: 2 },
  ]);
  assertRejected(duplicate, "E_PROTOCOL", "duplicate resume call ids");
  const unknown = fresh.client.resume(handle, [
    { call_id: typeof callId === "bigint" ? callId + 1n : callId + 1, ok: true, value: 1 },
  ]);
  assertRejected(unknown, "E_PROTOCOL", "unknown resume call id");
  const done = fresh.client.resume(handle, [{ call_id: callId, ok: true, value: "fine" }]);
  assertDone(done, "resume validation recovery");
  assertEqual(done.value, "fine", "resume validation recovery value");
  assertEqual(fresh.client.drop(handle).ok, true, "resume validation drop");
});

await probe("extreme Limits boundaries fail or succeed without trapping", async () => {
  const fresh = await freshClient();
  const client = fresh.client;
  const succeedSource = `import { Effect } from "effect"
Effect.succeed(1)`;

  const depthZero = await client.run(succeedSource, { limits: { max_call_depth: 0 } });
  assertLimitExceeded(depthZero, "call_depth", "max_call_depth 0");

  const depthMax = await client.run(succeedSource, { limits: { max_call_depth: 4294967295 } });
  assertDone(depthMax, "max_call_depth u32 max");
  assertEqual(depthMax.value, 1, "max_call_depth u32 max value");

  const fibersZero = await client.run(succeedSource, { limits: { max_fibers: 0 } });
  assertLimitExceeded(fibersZero, "fibers", "max_fibers 0");

  const fibersMax = await client.run(
    `import { Effect } from "effect"
Effect.all([Effect.succeed(1), Effect.succeed(2)])`,
    { limits: { max_fibers: 4294967295 } },
  );
  assertDone(fibersMax, "max_fibers u32 max");
  assertDeepEqual(fibersMax.value, [1, 2], "max_fibers u32 max value");

  const fuelZero = await client.run(succeedSource, { limits: { fuel: 0 } });
  assertLimitExceeded(fuelZero, "fuel", "fuel 0");

  const memoryZero = await client.run(succeedSource, { limits: { max_memory_bytes: 0 } });
  assertLimitExceeded(memoryZero, "memory", "max_memory_bytes 0");

  const memoryMax = await client.run(succeedSource, {
    limits: { max_memory_bytes: 18446744073709551615n },
  });
  assertDone(memoryMax, "max_memory_bytes u64 max");
  assertEqual(memoryMax.value, 1, "max_memory_bytes u64 max value");

  const toolZero = await client.run(
    `import { Effect } from "effect"
import { search } from "tools"
Effect.gen(function* () {
    yield* search("x")
    return 1
})`,
    { tools: ["search"], limits: { max_tool_calls: 0 } },
  );
  assertLimitExceeded(toolZero, "tool_calls", "max_tool_calls 0");

  const outputZero = await client.run(
    `import { Effect, Console } from "effect"
Effect.gen(function* () {
    yield* Console.log("abcd")
    return 1
})`,
    { services: ["Console.log"], limits: { max_output_bytes: 0 } },
  );
  assertLimitExceeded(outputZero, "output_bytes", "max_output_bytes 0");
});

await probe("#40 repeat with extreme Limits returns limit_exceeded without trapping", async () => {
  const fresh = await freshClient();
  const repeatExtreme = `import { Effect, Ref, Schedule } from "effect"

export default Effect.gen(function* () {
    const r = yield* Ref.make(0)
    const v = yield* Effect.repeat(Effect.gen(function* () {
        const n = yield* Ref.update(r, (x) => x + 1)
        return n
    }), Schedule.recurs(999999999999999999999999999999999))
    const count = yield* Ref.get(r)
    return [v, count]
})`;
  const extremeLimits = {
    fuel: 9007199254740992n,
    max_memory_bytes: 9007199254740992n,
    max_fibers: 4294967295,
    max_tool_calls: 500,
    max_call_depth: 262144,
  };
  const started = Date.now();
  const result = await fresh.client.run(repeatExtreme, { limits: extremeLimits });
  const elapsed = Date.now() - started;
  assertLimitExceeded(result, "fuel", "#40 repeat extreme limits");
  assert(elapsed < 5000, `#40 repeat extreme limits elapsed ${elapsed}ms exceeds 5000ms`);
  assertMemoryBounded(fresh, 4 * 1024 * 1024, "#40 repeat extreme limits");

  const allocFresh = await freshClient();
  const repeatAlloc = `import { Effect, Schedule } from "effect"
export default Effect.repeat(Effect.gen(function* () {
    const a = [1, 2, 3]
    return a
}), Schedule.recurs(999999999999999999999999999999999))`;
  const allocResult = await allocFresh.client.run(repeatAlloc, { limits: extremeLimits });
  assertLimitExceeded(allocResult, "memory", "#40 repeat allocations extreme limits");
  assertMemoryBounded(allocFresh, 32 * 1024 * 1024, "#40 repeat allocations extreme limits");

  const captureFresh = await freshClient();
  const repeatCapture = `import { Effect, Ref, Schedule } from "effect"
export default Effect.gen(function* () {
    const r = yield* Ref.make(0)
    const a = 1
    const b = 2
    const c = 3
    const d = 4
    return yield* Effect.repeat(Effect.gen(function* () {
        return yield* Ref.update(r, (x) => x + a + b + c + d)
    }), Schedule.recurs(999999999999999999999999999999999))
})`;
  const captureResult = await captureFresh.client.run(repeatCapture, {
    limits: {
      ...extremeLimits,
      max_memory_bytes: 18446744073709551615n,
    },
  });
  assertLimitExceeded(captureResult, "fuel", "#40 repeat capturing callback extreme limits");
  assertMemoryBounded(captureFresh, 256 * 1024, "#40 repeat capturing callback extreme limits");

  const outputFresh = await freshClient();
  const repeatOutput = `import { Effect, Console, Schedule } from "effect"
export default Effect.repeat(Console.log("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), Schedule.recurs(999999999999999999999999999999999))`;
  const outputResult = await outputFresh.client.run(repeatOutput, {
    services: ["Console.log"],
    limits: {
      ...extremeLimits,
      max_output_bytes: 18446744073709551615n,
    },
  });
  assertLimitExceeded(outputResult, "output_bytes", "#40 repeat Console.log extreme limits");
  assertMemoryBounded(outputFresh, 4 * 1024 * 1024, "#40 repeat Console.log extreme limits");

  const fibersFresh = await freshClient();
  const repeatFibers = `import { Effect, Fiber, Schedule } from "effect"
export default Effect.repeat(Fiber.fork(Effect.sleep(1000000)), Schedule.recurs(999999999999999999999999999999999))`;
  const fibersResult = await fibersFresh.client.run(repeatFibers, { limits: extremeLimits });
  assertLimitExceeded(fibersResult, "fibers", "#40 repeat Fiber.fork extreme limits");
  assertMemoryBounded(fibersFresh, 4 * 1024 * 1024, "#40 repeat Fiber.fork extreme limits");
});

await probe("invalid or overflowing Limits are rejected by the protocol", async () => {
  const fresh = await freshClient();
  const client = fresh.client;

  const negativeFuel = client.dispatch(
    `{"v":1,"op":"step","handle":1,"limits":{"fuel":-1}}`,
  );
  assertRejected(negativeFuel, "E_PROTOCOL", "negative fuel limit", "non-negative integer");

  const overflowDepth = client.dispatch(
    `{"v":1,"op":"step","handle":1,"limits":{"max_call_depth":4294967296}}`,
  );
  assertRejected(overflowDepth, "E_PROTOCOL", "overflowing max_call_depth", "overflows u32");

  const overflowFibers = client.dispatch(
    `{"v":1,"op":"step","handle":1,"limits":{"max_fibers":4294967296}}`,
  );
  assertRejected(overflowFibers, "E_PROTOCOL", "overflowing max_fibers", "overflows u32");
});

await probe("#60 serialized response byte cap fails cleanly without traps", async () => {
  const nearCapFresh = await freshClient();
  const nearCapSource = `import { Effect } from "effect"
Effect.gen(function* () {
    const big = "${"a".repeat(524100)}"
    return [big, big, big, big, big, big, big, big]
})`;
  const nearCapResult = await nearCapFresh.client.run(nearCapSource);
  assertDone(nearCapResult, "#60 near-cap response succeeds");
  assert(
    Array.isArray(nearCapResult.value) && nearCapResult.value.length === 8,
    "#60 near-cap response keeps value intact",
  );
  // Near-cap success holds the staged response box plus the host copy.
  assertMemoryBounded(nearCapFresh, 12 * 1024 * 1024, "#60 near-cap response");

  const doneFresh = await freshClient();
  const doneSource = `import { Effect } from "effect"
Effect.gen(function* () {
    const big = "${"a".repeat(466100)}"
    return [big, big, big, big, big, big, big, big, big]
})`;
  const doneResult = await doneFresh.client.run(doneSource);
  assertLimitExceeded(doneResult, "memory", "#60 oversized done response");
  assert(!("value" in doneResult), "#60 oversized done response omits value");
  assertMemoryBounded(doneFresh, 8 * 1024 * 1024, "#60 oversized done response");

  const failedFresh = await freshClient();
  const failedSource = `import { Effect } from "effect"
Effect.gen(function* () {
    const big = "${"a".repeat(466100)}"
    return yield* Effect.fail({ items: [big, big, big, big, big, big, big, big, big] })
})`;
  const failedResult = await failedFresh.client.run(failedSource);
  assertLimitExceeded(failedResult, "memory", "#60 oversized failed response");
  assert(!("error" in failedResult), "#60 oversized failed response omits error");
  assertMemoryBounded(failedFresh, 8 * 1024 * 1024, "#60 oversized failed response");

  const batchFresh = await freshClient();
  const batchSource = `import { Effect } from "effect"
import { take } from "tools"
Effect.gen(function* () {
    const big = "${"a".repeat(300000)}"
    return yield* Effect.all([
${Array(20).fill("        take(big),").join("\n")}
    ])
})`;
  const batchResult = await batchFresh.client.run(batchSource, { tools: ["take"] });
  assertLimitExceeded(batchResult, "memory", "#60 oversized need_tools batch");
  assert(!("batch" in batchResult), "#60 oversized need_tools batch omits batch");
  assertMemoryBounded(batchFresh, 8 * 1024 * 1024, "#60 oversized need_tools batch");

  const logsFresh = await freshClient();
  const logsSource = `import { Effect, Console } from "effect"
Effect.gen(function* () {
    const big = "${"a".repeat(466020)}"
    yield* Console.log("${"c".repeat(128)}")
    return [big, big, big, big, big, big, big, big, big]
})`;
  const logsResult = await logsFresh.client.run(logsSource, { services: ["Console.log"] });
  assertLimitExceeded(logsResult, "memory", "#60 logs push response over cap");
  assert(!("value" in logsResult), "#60 logs overflow omits value");
  assert(
    logsResult.logs?.length === 1 && logsResult.logs[0].length === 128,
    "#60 bounded logs preserved in fallback",
  );
  assertMemoryBounded(logsFresh, 8 * 1024 * 1024, "#60 logs push response over cap");
});

await probe("#60 control-character escaping respects response byte cap", async () => {
  const fresh = await freshClient();
  const escaped = "\\u0001".repeat(87000);
  const source = `import { Effect } from "effect"
Effect.gen(function* () {
    const big = "${escaped}"
    return [big, big, big, big, big, big, big, big, big]
})`;
  const result = await fresh.client.run(source);
  assertLimitExceeded(result, "memory", "#60 control-character escape amplification");
  assert(!("value" in result), "#60 control-character overflow omits value");
  assertMemoryBounded(fresh, 16 * 1024 * 1024, "#60 control-character escape amplification");
});

await probe("#82 ingress source registry and nesting ceilings reject cleanly", async () => {
  const requestFresh = await freshClient();
  const huge = new Uint8Array(4 * 1024 * 1024 + 1);
  huge.fill(0xff);
  assertRejected(
    requestFresh.client.dispatch(huge),
    "E_PROTOCOL",
    "#82 oversized request",
    "request exceeds 4 MiB",
  );
  assertMemoryBounded(requestFresh, 12 * 1024 * 1024, "#82 oversized request");

  const sourceFresh = await freshClient();
  const bigSource = "a".repeat(524289);
  assertCompileRejected(
    sourceFresh.client.compile(bigSource),
    "E_PROTOCOL",
    "#82 oversized source",
    "source exceeds 512 KiB",
  );
  assertMemoryBounded(sourceFresh, 8 * 1024 * 1024, "#82 oversized source");

  const registryFresh = await freshClient();
  const okSource = `import { Effect } from "effect"
Effect.succeed(1)`;
  assertCompileRejected(
    registryFresh.client.compile(okSource, { services: Array(257).fill("Console.log") }),
    "E_PROTOCOL",
    "#82 oversized services registry",
    "registry.services exceeds 256",
  );
  assertCompileRejected(
    registryFresh.client.compile(okSource, {
      tools: Array.from({ length: 257 }, (_, i) => ({ name: `t${i}` })),
    }),
    "E_PROTOCOL",
    "#82 oversized tools registry",
    "registry.tools exceeds 256",
  );
  assertMemoryBounded(registryFresh, 8 * 1024 * 1024, "#82 oversized registries");

  const lexFresh = await freshClient();
  const nestedTemplate = `${"`${".repeat(65)}1${"}`".repeat(65)}`;
  assertCompileRejected(
    lexFresh.client.compile(`import { Effect } from "effect"\nEffect.succeed(${nestedTemplate})`),
    "E_SYNTAX",
    "#82 nested templates",
    "template nesting depth exceeds limit",
  );
  const manyTokens = `1+${"1+".repeat(50000)}1`;
  assertCompileRejected(
    lexFresh.client.compile(`import { Effect } from "effect"\nEffect.succeed(${manyTokens})`),
    "E_SYNTAX",
    "#82 token ceiling",
    "token count exceeds limit",
  );
  assertMemoryBounded(lexFresh, 24 * 1024 * 1024, "#82 lexer ceilings");

  const pipeFresh = await freshClient();
  const stages = Array(65).fill("Effect.map((v) => v + 1)").join(", ");
  assertCompileRejected(
    pipeFresh.client.compile(
      `import { Effect, pipe } from "effect"\nexport default pipe(Effect.succeed(0), ${stages})`,
    ),
    "E_SYNTAX",
    "#82 pipe stage ceiling",
    "pipe stage count exceeds limit",
  );
  assertMemoryBounded(pipeFresh, 8 * 1024 * 1024, "#82 pipe stage ceiling");

  const wireFresh = await freshClient();
  const wireRequest = `{"v":1,"op":"resume","handle":123456789,"results":[{"call_id":1,"ok":true,"value":[${Array(100000).fill(0).join(",")}]}]}`;
  assertRejected(
    wireFresh.client.dispatch(wireRequest),
    "E_PROTOCOL",
    "#82 wire node ceiling",
    "node limit",
  );
  assertMemoryBounded(wireFresh, 16 * 1024 * 1024, "#82 wire node ceiling");
});

await probe("#82 cumulative resume wire nodes and result count ceilings reject cleanly", async () => {
  const cumulativeFresh = await freshClient();
  const zeros = Array(55000).fill(0).join(",");
  const cumulativeRequest = `{"v":1,"op":"resume","handle":123456789,"results":[{"call_id":1,"ok":true,"value":[${zeros}]},{"call_id":2,"ok":true,"value":[${zeros}]}]}`;
  assertRejected(
    cumulativeFresh.client.dispatch(cumulativeRequest),
    "E_PROTOCOL",
    "#82 cumulative resume wire nodes",
    "node limit",
  );
  assertMemoryBounded(cumulativeFresh, 24 * 1024 * 1024, "#82 cumulative resume wire nodes");

  const resultsFresh = await freshClient();
  const manyResults = Array.from(
    { length: 257 },
    (_, i) => `{"call_id":${i + 1},"ok":true,"value":0}`,
  ).join(",");
  const resultsRequest = `{"v":1,"op":"resume","handle":123456789,"results":[${manyResults}]}`;
  assertRejected(
    resultsFresh.client.dispatch(resultsRequest),
    "E_PROTOCOL",
    "#82 resume result count ceiling",
    "results exceeds 256",
  );
  assertMemoryBounded(resultsFresh, 8 * 1024 * 1024, "#82 resume result count ceiling");
});

await probe("#119 run op enforces ingress caps, byte cap, and malformed limits", async () => {
  const pureSource = `import { Effect } from "effect"
Effect.succeed(1)`;

  const requestFresh = await freshClient();
  const hugeRequest = `{"v":1,"op":"run","source":${JSON.stringify(pureSource)},"registry":{"services":[],"tools":[]},"pad":"${"x".repeat(4 * 1024 * 1024)}"}`;
  assertRejected(
    requestFresh.client.dispatch(hugeRequest),
    "E_PROTOCOL",
    "#119 run oversized request",
    "request exceeds 4 MiB",
  );
  assertMemoryBounded(requestFresh, 12 * 1024 * 1024, "#119 run oversized request");

  const sourceFresh = await freshClient();
  const bigSource = "a".repeat(524289);
  assertCompileRejected(
    sourceFresh.client.dispatch({
      v: 1,
      op: "run",
      source: bigSource,
      registry: { services: [], tools: [] },
    }),
    "E_PROTOCOL",
    "#119 run oversized source",
    "source exceeds 512 KiB",
  );
  assertMemoryBounded(sourceFresh, 8 * 1024 * 1024, "#119 run oversized source");

  const registryFresh = await freshClient();
  assertCompileRejected(
    registryFresh.client.dispatch({
      v: 1,
      op: "run",
      source: pureSource,
      registry: { services: Array(257).fill("Console.log"), tools: [] },
    }),
    "E_PROTOCOL",
    "#119 run oversized services registry",
    "registry.services exceeds 256",
  );
  assertCompileRejected(
    registryFresh.client.dispatch({
      v: 1,
      op: "run",
      source: pureSource,
      registry: {
        services: [],
        tools: Array.from({ length: 257 }, (_, i) => ({ name: `t${i}` })),
      },
    }),
    "E_PROTOCOL",
    "#119 run oversized tools registry",
    "registry.tools exceeds 256",
  );
  assertMemoryBounded(registryFresh, 8 * 1024 * 1024, "#119 run oversized registries");

  const limitFresh = await freshClient();
  const toolSource = `import { Effect } from "effect"
import { take } from "tools"
Effect.gen(function* () {
    return yield* take("x")
})`;
  const malformedLimits = [
    [{ fuel: -1 }, "limits.fuel"],
    [{ max_memory_bytes: 1.5 }, "limits.max_memory_bytes"],
    [{ max_fibers: 4294967296 }, "limits.max_fibers overflows u32"],
    [{ max_call_depth: 4294967296 }, "limits.max_call_depth overflows u32"],
    ["bad", "limits must be a JSON object"],
  ];
  for (const [index, entry] of malformedLimits.entries()) {
    const response = limitFresh.client.dispatch({
      v: 1,
      op: "run",
      source: toolSource,
      registry: { services: [], tools: [{ name: "take" }] },
      limits: entry[0],
    });
    assertRejected(
      response,
      "E_PROTOCOL",
      `#119 run malformed limits ${index}`,
      entry[1],
    );
    assert(!("handle" in response), `#119 run malformed limits ${index}: no handle`);
    assert(!("batch" in response), `#119 run malformed limits ${index}: no batch`);
  }
  assertMemoryBounded(limitFresh, 8 * 1024 * 1024, "#119 run malformed limits");

  const capFresh = await freshClient();
  const big = "a".repeat(300_000);
  const calls = Array.from({ length: 20 }, () => "        take(big),\n").join("");
  const overflowSource = `import { Effect } from "effect"
import { take } from "tools"
Effect.gen(function* () {
    const big = "${big}"
    return yield* Effect.all([
${calls}    ])
})`;
  const overflowResponse = capFresh.client.dispatch({
    v: 1,
    op: "run",
    source: overflowSource,
    registry: { services: [], tools: [{ name: "take" }] },
  });
  assertStatus(overflowResponse, "limit_exceeded", "#119 run byte cap fallback");
  assertEqual(overflowResponse.limit, "memory", "#119 run byte cap limit kind");
  assert(!("handle" in overflowResponse), "#119 run byte cap fallback omits handle");
  assert(!("batch" in overflowResponse), "#119 run byte cap fallback omits batch");
  assert(
    JSON.stringify(overflowResponse).length < 1024,
    "#119 run byte cap fallback stays small",
  );
  assertMemoryBounded(capFresh, 20 * 1024 * 1024, "#119 run byte cap fallback");
});

await probe("#119 run op does not leak handles on pure, failed, limited, or rejected runs", async () => {
  const fresh = await freshClient();
  const pureSource = `import { Effect } from "effect"
Effect.succeed(1)`;
  const overflowSource = `import { Effect } from "effect"
import { take } from "tools"
Effect.gen(function* () {
    const big = "${"a".repeat(300_000)}"
    return yield* Effect.all([
${Array.from({ length: 20 }, () => "        take(big),\n").join("")}    ])
})`;
  for (let i = 0; i < 1030; i += 1) {
    const pure = fresh.client.dispatch({
      v: 1,
      op: "run",
      source: pureSource,
      registry: { services: [], tools: [] },
    });
    assertEqual(pure.status, "done", `#119 leak pure ${i}`);
  }
  for (let i = 0; i < 20; i += 1) {
    const limited = fresh.client.dispatch({
      v: 1,
      op: "run",
      source: pureSource,
      registry: { services: [], tools: [] },
      limits: { fuel: 0 },
    });
    assertEqual(limited.status, "limit_exceeded", `#119 leak limit ${i}`);

    const failed = fresh.client.dispatch({
      v: 1,
      op: "run",
      source: `import { Effect } from "effect"
Effect.fail("boom")`,
      registry: { services: [], tools: [] },
    });
    assertEqual(failed.status, "failed", `#119 leak failed ${i}`);

    const compileError = fresh.client.dispatch({
      v: 1,
      op: "run",
      source: `import { Effect } from "effect"
Effect.gen(function* () {
    while (true) {}
})`,
      registry: { services: [], tools: [] },
    });
    assertEqual(compileError.ok, false, `#119 leak compile error ${i}`);

    const rejected = fresh.client.dispatch({
      v: 1,
      op: "run",
      source: pureSource,
      registry: { services: [], tools: [] },
      limits: { fuel: -1 },
    });
    assertEqual(rejected.status, "rejected", `#119 leak rejected ${i}`);
  }
  for (let i = 0; i < 3; i += 1) {
    const overflow = fresh.client.dispatch({
      v: 1,
      op: "run",
      source: overflowSource,
      registry: { services: [], tools: [{ name: "take" }] },
    });
    assertEqual(overflow.status, "limit_exceeded", `#119 leak overflow ${i}`);
  }

  // Near-cap headroom: exhaust the Wasm std.hot table, then drop exactly 2
  // pinned handles (Vm + ResponseBox slots). Every run path must leave both
  // free or the next compile can no longer allocate its handle pair.
  const headroom = await freshClient();
  const pinned = [];
  try {
    let exhaustion = null;
    try {
      for (;;) {
        const compiled = headroom.client.compile(pureSource);
        if (compiled.ok !== true) {
          exhaustion = compiled;
          break;
        }
        pinned.push(compiled.handle);
      }
    } catch (error) {
      exhaustion = error;
    }
    assert(exhaustion !== null, "#119 headroom table reaches exhaustion");
    assert(pinned.length >= 2, "#119 headroom pinned handles recorded");
    assertEqual(headroom.client.drop(pinned.pop()).ok, true, "#119 headroom drop first pinned");
    assertEqual(headroom.client.drop(pinned.pop()).ok, true, "#119 headroom drop second pinned");

    const assertHeadroomCompile = (label) => {
      let compiled = null;
      try {
        compiled = headroom.client.compile(pureSource);
      } catch (error) {
        assert(
          false,
          `${label} left two free std.hot slots for compile: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      assert(compiled !== null && compiled.ok === true, `${label} headroom compile`);
      if (compiled !== null && compiled.ok === true) {
        assertEqual(headroom.client.drop(compiled.handle).ok, true, `${label} headroom drop`);
      }
    };
    assertHeadroomCompile("#119 headroom baseline");

    const headroomPaths = [
      {
        label: "pure",
        request: { v: 1, op: "run", source: pureSource, registry: { services: [], tools: [] } },
        check: (result) => assertEqual(result.status, "done", "#119 headroom pure status"),
      },
      {
        label: "limited",
        request: {
          v: 1,
          op: "run",
          source: pureSource,
          registry: { services: [], tools: [] },
          limits: { fuel: 0 },
        },
        check: (result) => assertEqual(result.status, "limit_exceeded", "#119 headroom limited status"),
      },
      {
        label: "failed",
        request: {
          v: 1,
          op: "run",
          source: `import { Effect } from "effect"
Effect.fail("boom")`,
          registry: { services: [], tools: [] },
        },
        check: (result) => assertEqual(result.status, "failed", "#119 headroom failed status"),
      },
      {
        label: "compileError",
        request: {
          v: 1,
          op: "run",
          source: `import { Effect } from "effect"
Effect.gen(function* () {
    while (true) {}
})`,
          registry: { services: [], tools: [] },
        },
        check: (result) => assertEqual(result.ok, false, "#119 headroom compile error"),
      },
      {
        label: "rejected",
        request: {
          v: 1,
          op: "run",
          source: pureSource,
          registry: { services: [], tools: [] },
          limits: { fuel: -1 },
        },
        check: (result) => assertEqual(result.status, "rejected", "#119 headroom rejected status"),
      },
      {
        label: "overflow",
        request: {
          v: 1,
          op: "run",
          source: overflowSource,
          registry: { services: [], tools: [{ name: "take" }] },
        },
        check: (result) => {
          assertEqual(result.status, "limit_exceeded", "#119 headroom overflow status");
          assertEqual(result.limit, "memory", "#119 headroom overflow limit");
        },
      },
    ];
    for (const path of headroomPaths) {
      path.check(headroom.client.dispatch(path.request));
      assertHeadroomCompile(`#119 headroom after ${path.label}`);
    }
  } finally {
    for (const handle of pinned) {
      headroom.client.drop(handle);
    }
  }
  assertMemoryBounded(headroom, 20 * 1024 * 1024, "#119 headroom handle cleanup");

  const after = fresh.client.compile(pureSource);
  assertEqual(after.ok, true, "#119 leak post-compile");
  assertEqual(fresh.client.drop(after.handle).ok, true, "#119 leak post-drop");
  assertMemoryBounded(fresh, 20 * 1024 * 1024, "#119 run op handle cleanup");
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

for (const [name, stats] of sectionStats) {
  console.log(`${name}: ${stats.passed}/${stats.passed + stats.failed} probes passed`);
}
if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`FAIL [${failure.section}] ${failure.name}: ${failure.message}`);
    if (failure.stack) {
      console.error(failure.stack);
    }
  }
  console.error(`${failures.length} probe(s) failed`);
  process.exitCode = 1;
} else {
  console.log(`ok: ${probes} probes, ${assertions} assertions passed`);
}
