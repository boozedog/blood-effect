#!/usr/bin/env node
// Zero-dependency Blood-only benchmark smoke for CI.
//
// Mirrors the blood-effect workloads in js/bench.mjs without quickjs-emscripten:
//   1. Cold-start compile + run Effect.succeed(42)
//   2. Cold-instance startup from a cached WebAssembly.Module + compile + run
//   3. Pure codemode snippet (200 items, filter/map/slice)
//   4. Concurrent host tool fanout (16 items, concurrency 4, 1ms async mock)
//   5. Fiber spawn/join + Ref.update (20 and 50 fibers) + Wasm memory growth
//   6. Schedule.recurs(3) + Effect.retry
//   7. Schema.Struct JSON decode
//
// Timings are compared informally against docs/bench-baseline.json (report-only;
// shared CI runners are noisy). Exits non-zero only when a workload fails to
// compile/run or returns an unexpected value.
//
// Usage:
//   node js/bench-ci.mjs [--runs <n>] [--quick] [--json]

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { compileBloodEffect, loadBloodEffect } from "./blood-effect.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const wasmPath = process.env.BLOOD_EFFECT_WASM
  ? path.resolve(process.env.BLOOD_EFFECT_WASM)
  : fileURLToPath(new URL("../target/blood_effect.wasm", import.meta.url));
const baselinePath = path.join(repoRoot, "docs", "bench-baseline.json");

function fail(message, code = 2) {
  console.error(message);
  process.exit(code);
}

function parseArgs(argv) {
  const options = { quick: false, runsOverride: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      console.log("Usage: node js/bench-ci.mjs [--runs <n>] [--quick] [--json]");
      process.exit(0);
    }
    let name = arg;
    let inlineValue = null;
    const eq = arg.indexOf("=");
    if (arg.startsWith("--") && eq !== -1) {
      name = arg.slice(0, eq);
      inlineValue = arg.slice(eq + 1);
    }
    if (name === "--quick") {
      options.quick = true;
    } else if (name === "--json") {
      options.json = true;
    } else if (name === "--runs") {
      const raw = inlineValue !== null ? inlineValue : argv[++i];
      if (raw === undefined) fail("missing value for --runs");
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 1) {
        fail(`invalid --runs value: ${JSON.stringify(raw)} (expected a positive integer)`);
      }
      options.runsOverride = value;
    } else {
      fail(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function buildPlan(options) {
  const scenario = (defaultRuns, defaultWarmup) => {
    if (options.runsOverride !== null) {
      return {
        runs: options.runsOverride,
        warmup: options.runsOverride <= 3 ? 1 : Math.min(defaultWarmup, 2),
      };
    }
    if (options.quick) {
      return { runs: Math.min(3, defaultRuns), warmup: Math.min(1, defaultWarmup) };
    }
    return { runs: defaultRuns, warmup: defaultWarmup };
  };
  return {
    cold: scenario(7, 1),
    coldInstance: scenario(7, 1),
    codemode: scenario(21, 3),
    fanout: scenario(15, 2),
    fibers20: scenario(15, 2),
    fibers50: scenario(11, 2),
    retry: scenario(21, 3),
    schema: scenario(21, 3),
  };
}

function formatMs(ms) {
  return ms >= 10 ? ms.toFixed(2) : ms >= 1 ? ms.toFixed(3) : ms.toFixed(4);
}

function formatInt(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatPct(deltaPct) {
  return `${deltaPct >= 0 ? "+" : ""}${deltaPct.toFixed(2)}%`;
}

function displayPath(target) {
  const rel = path.relative(repoRoot, target);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : target;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const median = sorted.length % 2 === 1
    ? sorted[(sorted.length - 1) / 2]
    : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  return { median, p95: percentile(sorted, 95), min: sorted[0], max: sorted[sorted.length - 1] };
}

function assertResult(label, actual, expect) {
  if (!isDeepStrictEqual(actual, expect)) {
    throw new Error(
      `${label}: unexpected result ${JSON.stringify(actual)} (expected ${JSON.stringify(expect)})`,
    );
  }
}

async function measureTiming(label, plan, fn, expect) {
  for (let i = 0; i < plan.warmup; i++) {
    assertResult(label, await fn(), expect);
  }
  const samples = [];
  for (let i = 0; i < plan.runs; i++) {
    const start = performance.now();
    const value = await fn();
    const elapsed = performance.now() - start;
    assertResult(label, value, expect);
    samples.push(elapsed);
  }
  return { ...summarize(samples), samples, runs: plan.runs, warmup: plan.warmup };
}

// ---------------------------------------------------------------------------
// Blood runtime helpers
// ---------------------------------------------------------------------------

async function bloodRunClient(client, source) {
  const compiled = client.compile(source, {});
  if (compiled.ok === false) {
    throw new Error(`blood compile failed: ${JSON.stringify(compiled.error)}`);
  }
  try {
    const status = client.step(compiled.handle);
    if (status.status !== "done") {
      throw new Error(`blood run failed: ${JSON.stringify(status)}`);
    }
    return status.value;
  } finally {
    client.drop(compiled.handle);
  }
}

async function bloodColdRun(bytes, source) {
  const client = await loadBloodEffect(bytes);
  return bloodRunClient(client, source);
}

async function bloodColdInstanceRun(compiled, source) {
  const client = await compiled.instantiate();
  return bloodRunClient(client, source);
}

async function bloodWarmRun(client, source, options = {}) {
  const status = await client.run(source, options);
  if (status.ok === false) {
    throw new Error(`blood compile failed: ${JSON.stringify(status.error)}`);
  }
  if (status.status !== "done") {
    throw new Error(`blood run failed: ${JSON.stringify(status)}`);
  }
  return status.value;
}

async function bloodMemoryGrowth(bytes, source) {
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const client = await loadBloodEffect(instance);
  const memory = instance.exports.memory;
  const baseline = memory.buffer.byteLength;
  const compiled = client.compile(source, {});
  if (compiled.ok === false) throw new Error("compile failed in memory probe");
  const afterCompile = memory.buffer.byteLength;
  const status = client.step(compiled.handle);
  if (status.status !== "done") throw new Error("step failed in memory probe");
  const afterStep = memory.buffer.byteLength;
  client.drop(compiled.handle);
  const afterDrop = memory.buffer.byteLength;
  return { baseline, afterCompile, afterStep, afterDrop, growth: afterStep - baseline };
}

// ---------------------------------------------------------------------------
// Workloads (sources match js/bench.mjs blood-effect fixtures)
// ---------------------------------------------------------------------------

const succeed42Source = `import { Effect } from "effect"
Effect.succeed(42)`;

const snippetArray = JSON.stringify(Array.from({ length: 200 }, (_, i) => i));
const snippetBloodSource = `import { Effect } from "effect"
Effect.gen(function* () {
    const xs = ${snippetArray}
    const ys = xs.filter((x) => x % 3 === 0).map((x) => x * 2 + 1).slice(0, 16)
    let sum = 0
    for (const y of ys) {
        sum = sum + y
    }
    return { count: ys.length, sum, first: ys[0], last: ys[ys.length - 1] }
})`;
const snippetExpect = { count: 16, sum: 736, first: 1, last: 91 };

const fanoutItems = JSON.stringify(Array.from({ length: 16 }, (_, i) => i));
const fanoutBloodSource = `import { Effect } from "effect"
import { work } from "tools"
Effect.gen(function* () {
    const results = yield* Effect.forEach(${fanoutItems}, (i) => work(i), { concurrency: 4 })
    let sum = 0
    for (const v of results) {
        sum = sum + v
    }
    return sum
})`;
const fanoutHandlerOptions = {
  tools: ["work"],
  handlers: {
    work: async (value) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return value + 1;
    },
  },
};

function fibersBloodSource(n) {
  const forks = Array.from({ length: n }, (_, i) => `    const f${i} = yield* Fiber.fork(Ref.update(r, (x) => x + 1))`).join("\n");
  const joins = Array.from({ length: n }, (_, i) => `    yield* Fiber.join(f${i})`).join("\n");
  return `import { Effect, Fiber, Ref } from "effect"
Effect.gen(function* () {
    const r = yield* Ref.make(0)
${forks}
${joins}
    return yield* Ref.get(r)
})`;
}

const retryBloodSource = `import { Effect, Ref, Schedule } from "effect"
Effect.gen(function* () {
    const r = yield* Ref.make(0)
    const v = yield* Effect.retry(Effect.gen(function* () {
        yield* Ref.update(r, (x) => x + 1)
        const n = yield* Ref.get(r)
        if (n < 4) {
            return yield* Effect.fail("e" + n)
        }
        return n
    }), Schedule.recurs(3))
    const count = yield* Ref.get(r)
    return [v, count]
})`;

const schemaRaw = "{\"name\":\"Ada\",\"age\":37,\"score\":9.5,\"active\":true,\"tag\":\"beta\"}";
const schemaBloodSource = `import { Effect, Schema } from "effect"
Effect.gen(function* () {
    const User = Schema.Struct({
        name: Schema.String,
        age: Schema.Int,
        score: Schema.Number,
        active: Schema.Boolean,
        tag: Schema.optional(Schema.String),
    })
    return Schema.decode(User, ${JSON.stringify(schemaRaw)})
})`;
const schemaExpect = { name: "Ada", age: 37, score: 9.5, active: true, tag: "beta" };

// ---------------------------------------------------------------------------
// Baseline comparison (report-only)
// ---------------------------------------------------------------------------

function loadBaseline() {
  try {
    return JSON.parse(readFileSync(baselinePath, "utf8"));
  } catch (error) {
    console.warn(
      `baseline metrics unavailable (${displayPath(baselinePath)}): ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

function timingResult(key, label, measured, baselineMetrics, timingComparable) {
  const base = baselineMetrics?.[key];
  const hasBase =
    base !== null && typeof base === "object" &&
    typeof base.median === "number" && Number.isFinite(base.median);
  const baselineMedian = hasBase ? base.median : null;
  const baselineP95 =
    hasBase && typeof base.p95 === "number" && Number.isFinite(base.p95) ? base.p95 : null;
  const deltaPct =
    timingComparable && hasBase && baselineMedian > 0
      ? ((measured.median - baselineMedian) / baselineMedian) * 100
      : null;
  return { kind: "timing", key, label, ...measured, baselineMedian, baselineP95, deltaPct };
}

function memoryResult(fibers, probe, baselineMetrics) {
  const key = `fibers_${fibers}_growth_bytes`;
  const base = baselineMetrics?.[key];
  const hasBase = typeof base === "number" && Number.isFinite(base);
  const baselineGrowth = hasBase ? base : null;
  const deltaPct =
    hasBase && base > 0 ? ((probe.growth - base) / base) * 100 : null;
  return { kind: "memory", key, fibers, ...probe, baselineGrowth, deltaPct };
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

function buildMarkdown(context) {
  const {
    platformKey,
    quick,
    wasmLabel,
    wasmBytes,
    plan,
    results,
    memoryResults,
    baselineDoc,
    referencePlatform,
    timingComparable,
  } = context;
  const lines = [];
  lines.push(`### Blood-only Wasm benchmarks (\`${platformKey}\`${quick ? ", quick" : ""})`);
  lines.push("");
  lines.push(`- Wasm: \`${wasmLabel}\` (${formatInt(wasmBytes)} bytes)`);
  lines.push(`- Node: \`${process.version}\``);
  lines.push(
    `- Runs: cold ${plan.cold.runs}, cold-instance ${plan.coldInstance.runs}, codemode ${plan.codemode.runs}, fanout ${plan.fanout.runs}, fibers-20 ${plan.fibers20.runs}, fibers-50 ${plan.fibers50.runs}, retry ${plan.retry.runs}, schema ${plan.schema.runs}`,
  );
  lines.push("");
  lines.push("| Benchmark | Median ms | P95 ms | Baseline median ms | Delta |");
  lines.push("|---|---:|---:|---:|---:|");
  for (const result of results) {
    const baseCell = result.baselineMedian === null ? "—" : formatMs(result.baselineMedian);
    const deltaCell = !timingComparable
      ? "n/a"
      : result.deltaPct === null
        ? "—"
        : formatPct(result.deltaPct);
    lines.push(
      `| ${result.label} | ${formatMs(result.median)} | ${formatMs(result.p95)} | ${baseCell} | ${deltaCell} |`,
    );
  }
  lines.push("");
  lines.push("| Fibers | Baseline bytes | After compile | After step | Growth | Baseline growth | Delta |");
  lines.push("|---:|---:|---:|---:|---:|---:|---:|");
  for (const result of memoryResults) {
    const baseGrowthCell = result.baselineGrowth === null ? "—" : formatInt(result.baselineGrowth);
    const deltaCell = result.deltaPct === null ? "—" : formatPct(result.deltaPct);
    lines.push(
      `| ${result.fibers} | ${formatInt(result.baseline)} | ${formatInt(result.afterCompile)} | ${formatInt(result.afterStep)} | ${formatInt(result.growth)} | ${baseGrowthCell} | ${deltaCell} |`,
    );
  }
  lines.push("");
  if (baselineDoc === null) {
    lines.push("Baseline metrics unavailable (docs/bench-baseline.json missing or unreadable); measurements shown only.");
  } else if (referencePlatform && !timingComparable) {
    lines.push(
      `Timing deltas are omitted (n/a): this platform (${platformKey}) differs from the baseline reference platform (${referencePlatform}); cross-platform timing comparisons are misleading. Memory-growth deltas remain platform-independent.`,
    );
  } else if (referencePlatform) {
    const build = baselineDoc.benchmarks?.reference_build ?? "reference build";
    lines.push(
      `Baseline timings are reference values from docs/bench-baseline.json (${referencePlatform}, ${build}). Comparisons are report-only and non-fatal; shared CI runners are noisy.`,
    );
  } else {
    lines.push("Comparisons are report-only and non-fatal; shared CI runners are noisy.");
  }
  return `${lines.join("\n")}\n`;
}

function buildJsonReport(context) {
  const {
    platformKey,
    quick,
    wasmLabel,
    wasmBytes,
    plan,
    results,
    memoryResults,
    referencePlatform,
    timingComparable,
  } = context;
  return {
    platform: platformKey,
    node: process.version,
    wasm: wasmLabel,
    wasm_bytes: wasmBytes,
    quick,
    plan,
    baseline_reference_platform: referencePlatform,
    timing_deltas_comparable: timingComparable,
    timing_note: timingComparable
      ? null
      : `timing deltas omitted: platform ${platformKey} differs from baseline reference platform ${referencePlatform ?? "unknown"}`,
    results: results.map((result) => ({
      key: result.key,
      label: result.label,
      median_ms: result.median,
      p95_ms: result.p95,
      min_ms: result.min,
      max_ms: result.max,
      runs: result.runs,
      baseline_median_ms: result.baselineMedian,
      baseline_p95_ms: result.baselineP95,
      delta_pct: result.deltaPct,
    })),
    memory: memoryResults.map((result) => ({
      fibers: result.fibers,
      baseline_bytes: result.baseline,
      after_compile_bytes: result.afterCompile,
      after_step_bytes: result.afterStep,
      growth_bytes: result.growth,
      baseline_growth_bytes: result.baselineGrowth,
      delta_pct: result.deltaPct,
    })),
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const plan = buildPlan(options);
  const baselineDoc = loadBaseline();
  const baselineMetrics = baselineDoc?.benchmarks?.metrics ?? {};

  let bloodBytes;
  try {
    bloodBytes = readFileSync(wasmPath);
  } catch (error) {
    throw new Error(
      `failed to read wasm artifact ${wasmPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const platformKey = `${os.platform()}-${os.arch()}`;
  const referencePlatform = baselineDoc?.benchmarks?.reference_platform ?? null;
  const timingComparable = referencePlatform !== null && platformKey === referencePlatform;
  const wasmLabel = displayPath(wasmPath);
  const compiledEffect = await compileBloodEffect(bloodBytes);
  const warm = await compiledEffect.instantiate();
  const results = [];

  const coldLabel = "Cold-start compile + run Effect.succeed(42)";
  const cold = await measureTiming(
    coldLabel,
    plan.cold,
    () => bloodColdRun(bloodBytes, succeed42Source),
    42,
  );
  results.push(timingResult("cold_start_ms", coldLabel, cold, baselineMetrics, timingComparable));

  const coldInstanceLabel = "Cold-instance startup + compile + run Effect.succeed(42) (cached Module)";
  const coldInstance = await measureTiming(
    coldInstanceLabel,
    plan.coldInstance,
    () => bloodColdInstanceRun(compiledEffect, succeed42Source),
    42,
  );
  results.push(timingResult("cold_instance_ms", coldInstanceLabel, coldInstance, baselineMetrics, timingComparable));

  const codemodeLabel = "Pure codemode snippet (200 items, filter/map/slice)";
  const codemode = await measureTiming(
    codemodeLabel,
    plan.codemode,
    () => bloodWarmRun(warm, snippetBloodSource),
    snippetExpect,
  );
  results.push(timingResult("codemode_snippet_ms", codemodeLabel, codemode, baselineMetrics, timingComparable));

  const fanoutLabel = "Concurrent host tool fanout (16 items, concurrency 4, 1ms async mock)";
  const fanout = await measureTiming(
    fanoutLabel,
    plan.fanout,
    () => bloodWarmRun(warm, fanoutBloodSource, fanoutHandlerOptions),
    136,
  );
  results.push(timingResult("host_tool_fanout_ms", fanoutLabel, fanout, baselineMetrics, timingComparable));

  for (const n of [20, 50]) {
    const label = `Fiber spawn/join + Ref.update (${n} fibers)`;
    const scenario = n === 20 ? plan.fibers20 : plan.fibers50;
    const measured = await measureTiming(
      label,
      scenario,
      () => bloodWarmRun(warm, fibersBloodSource(n)),
      n,
    );
    results.push(timingResult(`fibers_${n}_ms`, label, measured, baselineMetrics, timingComparable));
  }

  const retryLabel = "Schedule.recurs(3) + Effect.retry";
  const retry = await measureTiming(
    retryLabel,
    plan.retry,
    () => bloodWarmRun(warm, retryBloodSource),
    [4, 4],
  );
  results.push(timingResult("schedule_retry_ms", retryLabel, retry, baselineMetrics, timingComparable));

  const schemaLabel = "Schema.Struct JSON decode";
  const schema = await measureTiming(
    schemaLabel,
    plan.schema,
    () => bloodWarmRun(warm, schemaBloodSource),
    schemaExpect,
  );
  results.push(timingResult("schema_decode_ms", schemaLabel, schema, baselineMetrics, timingComparable));

  const memoryResults = [];
  for (const n of [20, 50]) {
    const probe = await bloodMemoryGrowth(bloodBytes, fibersBloodSource(n));
    memoryResults.push(memoryResult(n, probe, baselineMetrics));
  }

  const context = {
    platformKey,
    quick: options.quick,
    wasmLabel,
    wasmBytes: bloodBytes.length,
    plan,
    results,
    memoryResults,
    baselineDoc,
    referencePlatform,
    timingComparable,
  };
  if (options.json) {
    console.log(JSON.stringify(buildJsonReport(context), null, 2));
  } else {
    console.log(buildMarkdown(context));
  }
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    mkdirSync(path.dirname(summaryPath), { recursive: true });
    const summary = buildMarkdown(context);
    const body = summary.endsWith("\n") ? summary : `${summary}\n`;
    appendFileSync(summaryPath, `${body}\n`);
  }
}

try {
  await main();
} catch (error) {
  console.error(
    `bench-ci failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
