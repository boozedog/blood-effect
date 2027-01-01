// Apples-to-apples WebAssembly benchmark: blood-effect vs quickjs-emscripten.
//
// Dependencies are isolated outside the repo:
//   mkdir -p /tmp/blood-effect-m4 && cd /tmp/blood-effect-m4
//   npm init -y && npm pkg set type=module
//   npm install effect@4.2.2 quickjs-emscripten@0.32.0 esbuild
//   npx esbuild effect-entry.mjs --bundle --format=iife --target=es2020 --minify --outfile=effect-bundle.js
//   (effect-entry.mjs sets globalThis.EffectLib = { Effect, Fiber, Ref, Schedule, Schema, Clock, Console, Duration })
//   BLOOD_EFFECT_OPT3_WASM=/tmp/blood-effect-m4/blood_effect_opt3.wasm \
//   EFFECT_NODE_MODULES=/tmp/blood-effect-m4/node_modules \
//   node js/bench.mjs
//
// Usage:
//   node js/bench.mjs [--runs <n>]
//
// Every timed run is interleaved and warmup is discarded. Report median + p95.

import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import zlib from "node:zlib";
import { performance } from "node:perf_hooks";
import { spawnSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { loadBloodEffect } from "./blood-effect.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const wasmPath = process.env.BLOOD_EFFECT_WASM ?? path.join(repoRoot, "target", "blood_effect.wasm");
const opt3WasmPath = process.env.BLOOD_EFFECT_OPT3_WASM ?? "/tmp/blood-effect-m4/blood_effect_opt3.wasm";
const effectBundlePath = process.env.EFFECT_BUNDLE ?? "/tmp/blood-effect-m4/effect-bundle.js";

function fail(message) {
  console.error(`bench: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = { runsOverride: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      console.log("Usage: node js/bench.mjs [--runs <n>]");
      process.exit(0);
    }
    let name = arg;
    let inlineValue = null;
    const eq = arg.indexOf("=");
    if (arg.startsWith("--") && eq !== -1) {
      name = arg.slice(0, eq);
      inlineValue = arg.slice(eq + 1);
    }
    if (name === "--runs") {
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

const { runsOverride } = parseArgs(process.argv.slice(2));

function measureOptions(defaultRuns, defaultWarmup) {
  if (runsOverride !== null) {
    return { runs: runsOverride, warmup: runsOverride <= 3 ? 1 : Math.min(defaultWarmup, 2) };
  }
  return { runs: defaultRuns, warmup: defaultWarmup };
}

function resolveNodeModules() {
  const candidates = [];
  if (process.env.EFFECT_NODE_MODULES) {
    candidates.push(process.env.EFFECT_NODE_MODULES);
    candidates.push(path.join(process.env.EFFECT_NODE_MODULES, "node_modules"));
  }
  candidates.push("/tmp/blood-effect-m4/node_modules");
  candidates.push("/tmp/blood-effect-m4");
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, "quickjs-emscripten", "package.json"))) {
      return candidate;
    }
  }
  return null;
}

const nodeModules = resolveNodeModules();
if (nodeModules === null) {
  console.error("quickjs-emscripten not found. Install into /tmp/blood-effect-m4 (outside the repo) and set EFFECT_NODE_MODULES.");
  process.exit(1);
}

const bloodBytes = readFileSync(wasmPath);
const opt3Bytes = existsSync(opt3WasmPath) ? readFileSync(opt3WasmPath) : null;
const quickjsPkg = JSON.parse(readFileSync(path.join(nodeModules, "quickjs-emscripten", "package.json"), "utf8"));
const quickjsEntry = pathToFileURL(path.join(nodeModules, "quickjs-emscripten", "dist", "index.mjs")).href;
const { getQuickJS, newQuickJSWASMModule } = await import(quickjsEntry);
const quickjsModule = await getQuickJS();
const effectBundleSource = existsSync(effectBundlePath) ? readFileSync(effectBundlePath, "utf8") : null;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatMs(ms) {
  return ms >= 10 ? ms.toFixed(2) : ms >= 1 ? ms.toFixed(3) : ms.toFixed(4);
}

function gzipSize(bytes) {
  return zlib.gzipSync(bytes, { level: 9 }).length;
}

function readSizeReport() {
  const files = [
    { label: "blood-effect (blood_effect.wasm, --opt z)", bytes: bloodBytes },
  ];
  if (opt3Bytes !== null) {
    files.push({ label: "blood-effect (--opt 3)", bytes: opt3Bytes });
  }
  const quickjsWasmPath = path.join(nodeModules, "@jitl", "quickjs-wasmfile-release-sync", "dist", "emscripten-module.wasm");
  if (existsSync(quickjsWasmPath)) {
    files.push({ label: "quickjs-emscripten release-sync wasm", bytes: readFileSync(quickjsWasmPath) });
  }
  if (effectBundleSource !== null) {
    files.push({ label: "real Effect 4 JS bundle (esbuild minified IIFE)", bytes: Buffer.from(effectBundleSource) });
  }
  return files;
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

async function compare(label, impls, options = {}) {
  const warmup = options.warmup ?? 2;
  const runs = options.runs ?? 15;
  console.log(`\n${label}`);
  for (const impl of impls) {
    for (let w = 0; w < warmup; w++) {
      const value = await impl.fn();
      if (impl.expect !== undefined && !isDeepStrictEqual(value, impl.expect)) {
        throw new Error(`${label} / ${impl.name} warmup result mismatch: ${JSON.stringify(value)}`);
      }
    }
  }
  const samples = new Map(impls.map((impl) => [impl.name, []]));
  for (let round = 0; round < runs; round++) {
    const order = impls.map((_, i) => impls[(i + round) % impls.length]);
    for (const impl of order) {
      const start = performance.now();
      const value = await impl.fn();
      const elapsed = performance.now() - start;
      if (impl.expect !== undefined && !isDeepStrictEqual(value, impl.expect)) {
        throw new Error(`${label} / ${impl.name} result mismatch: ${JSON.stringify(value)}`);
      }
      samples.get(impl.name).push(elapsed);
    }
  }
  const width = Math.max(...impls.map((impl) => impl.name.length));
  console.log(`  ${"implementation".padEnd(width)}  median ms   p95 ms`);
  for (const impl of impls) {
    const stats = summarize(samples.get(impl.name));
    console.log(`  ${impl.name.padEnd(width)}  ${formatMs(stats.median).padStart(9)}  ${formatMs(stats.p95).padStart(9)}`);
  }
}

async function bloodColdRun(bytes, source) {
  const client = await loadBloodEffect(bytes);
  return bloodWarmClientRun(client, source);
}

async function bloodWarmClientRun(client, source, options = {}) {
  const status = await client.run(source, options);
  if (status.ok === false) {
    throw new Error(`blood compile failed: ${JSON.stringify(status.error)}`);
  }
  if (status.status !== "done") {
    throw new Error(`blood run failed: ${JSON.stringify(status)}`);
  }
  return status.value;
}

// ---------------------------------------------------------------------------
// QuickJS helpers (release-sync wasm, no asyncify)
// ---------------------------------------------------------------------------

const qjsPolyfill = `
globalThis.console = { log() {}, warn() {}, error() {} };
globalThis.performance = { now() { return Date.now(); } };
class TextEncoder {
  encode(s) {
    const out = [];
    for (let i = 0; i < s.length; i++) {
      let c = s.charCodeAt(i);
      if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length) {
        const d = s.charCodeAt(i + 1);
        if (d >= 0xDC00 && d <= 0xDFFF) {
          c = 0x10000 + ((c - 0xD800) << 10) + (d - 0xDC00);
          i++;
        }
      }
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
      else if (c < 0x10000) out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
      else out.push(0xF0 | (c >> 18), 0x80 | ((c >> 12) & 0x3F), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
    }
    return new Uint8Array(out);
  }
}
class TextDecoder {
  decode(bytes) {
    let s = "";
    for (let i = 0; i < bytes.length;) {
      const c = bytes[i++];
      if (c < 0x80) s += String.fromCharCode(c);
      else if (c < 0xE0) s += String.fromCharCode(((c & 0x1F) << 6) | (bytes[i++] & 0x3F));
      else if (c < 0xF0) s += String.fromCharCode(((c & 0x0F) << 12) | ((bytes[i++] & 0x3F) << 6) | (bytes[i++] & 0x3F));
      else {
        let cp = ((c & 0x07) << 18) | ((bytes[i++] & 0x3F) << 12) | ((bytes[i++] & 0x3F) << 6) | (bytes[i++] & 0x3F);
        cp -= 0x10000;
        s += String.fromCharCode(0xD800 + (cp >> 10), 0xDC00 + (cp & 0x3FF));
      }
    }
    return s;
  }
}
globalThis.TextEncoder = TextEncoder;
globalThis.TextDecoder = TextDecoder;
`;

function drainJobs(runtime) {
  for (let i = 0; i < 1000; i++) {
    const result = runtime.executePendingJobs();
    const count = result.value;
    result.dispose();
    if (count === 0) break;
  }
}

function evalHandle(ctx, code, filename) {
  const result = ctx.evalCode(code, filename);
  if (result.error) {
    const dumped = ctx.dump(result.error);
    result.error.dispose();
    throw new Error(`QuickJS error: ${JSON.stringify(dumped)}`);
  }
  return result.value;
}

function evalDump(ctx, code, filename) {
  const handle = evalHandle(ctx, code, filename);
  try {
    return ctx.dump(handle);
  } finally {
    handle.dispose();
  }
}

function evalDiscard(ctx, code, filename) {
  const handle = evalHandle(ctx, code, filename);
  handle.dispose();
}

async function settlePromise(ctx, handle) {
  let state = ctx.getPromiseState(handle);
  let spins = 0;
  while (state.type === "pending" && spins++ < 2000) {
    drainJobs(ctx.runtime);
    state = ctx.getPromiseState(handle);
    if (state.type === "pending") {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  if (state.type === "pending") {
    handle.dispose();
    throw new Error("QuickJS promise did not settle");
  }
  if (state.type === "rejected") {
    const dumped = ctx.dump(state.error);
    state.error.dispose();
    handle.dispose();
    throw new Error(`QuickJS promise rejected: ${JSON.stringify(dumped)}`);
  }
  let value;
  if (state.notAPromise) {
    value = ctx.dump(state.value);
    handle.dispose();
  } else {
    value = ctx.dump(state.value);
    state.value.dispose();
    handle.dispose();
  }
  return value;
}

function quickjsFreshEval(code) {
  return newQuickJSWASMModule().then((module) => {
    const ctx = module.newContext();
    try {
      return evalDump(ctx, code, "cold.js");
    } finally {
      ctx.dispose();
    }
  });
}

function quickjsFreshEffect(code) {
  if (effectBundleSource === null) {
    throw new Error("effect bundle missing");
  }
  return newQuickJSWASMModule().then(async (module) => {
    const ctx = module.newContext();
    try {
      evalDiscard(ctx, qjsPolyfill, "polyfill.js");
      evalDiscard(ctx, effectBundleSource, "effect-bundle.js");
      const handle = evalHandle(ctx, code, "effect-cold.js");
      return await settlePromise(ctx, handle);
    } finally {
      ctx.dispose();
    }
  });
}

function createPlainContext() {
  return quickjsModule.newContext();
}

function createEffectContext() {
  const ctx = quickjsModule.newContext();
  evalDiscard(ctx, qjsPolyfill, "polyfill.js");
  evalDiscard(ctx, effectBundleSource, "effect-bundle.js");
  return ctx;
}

// ---------------------------------------------------------------------------
// Environment + sizes
// ---------------------------------------------------------------------------

function bloodVersion() {
  const result = spawnSync("blood", ["--version"], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim().split("\n")[0] : "unknown";
}

function effectVersion() {
  const pkgPath = path.join(nodeModules, "effect", "package.json");
  if (!existsSync(pkgPath)) return "not installed";
  return JSON.parse(readFileSync(pkgPath, "utf8")).version;
}

console.log("Environment:");
console.log(`  os: ${os.type()} ${os.release()} (${os.arch()})`);
console.log(`  node: ${process.version}`);
console.log(`  blood: ${bloodVersion()}`);
console.log(`  quickjs-emscripten: ${quickjsPkg.version}`);
console.log(`  effect: ${effectVersion()}`);
console.log(`  blood wasm: ${path.relative(repoRoot, wasmPath)} (${bloodBytes.length} bytes)`);
console.log(`  opt 3 wasm: ${opt3Bytes === null ? "not present" : `${path.relative(repoRoot, opt3WasmPath)} (${opt3Bytes.length} bytes)`}`);
console.log(`  effect bundle: ${effectBundleSource === null ? "not present" : effectBundlePath}`);

console.log("\nWasm / bundle sizes:");
const sizeFiles = readSizeReport();
const labelWidth = Math.max(...sizeFiles.map((entry) => entry.label.length));
for (const entry of sizeFiles) {
  console.log(`  ${entry.label.padEnd(labelWidth)}  raw ${String(entry.bytes.length).padStart(9)}  gzip ${String(gzipSize(entry.bytes)).padStart(9)}`);
}

const bloodWarm = await loadBloodEffect(bloodBytes);
const opt3Warm = opt3Bytes === null ? null : await loadBloodEffect(opt3Bytes);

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
const snippetJs = `(() => {
    const xs = ${snippetArray};
    const ys = xs.filter((x) => x % 3 === 0).map((x) => x * 2 + 1).slice(0, 16);
    let sum = 0;
    for (const y of ys) sum += y;
    return { count: ys.length, sum, first: ys[0], last: ys[ys.length - 1] };
})()`;
const snippetEffectJs = `EffectLib.Effect.runPromise(EffectLib.Effect.gen(function* () {
    const xs = ${snippetArray};
    const ys = xs.filter((x) => x % 3 === 0).map((x) => x * 2 + 1).slice(0, 16);
    let sum = 0;
    for (const y of ys) sum += y;
    return { count: ys.length, sum, first: ys[0], last: ys[ys.length - 1] };
}))`;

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
const fanoutJs = `(() => {
    const items = ${fanoutItems};
    const out = new Array(items.length);
    let next = 0;
    let active = 0;
    let done = 0;
    return new Promise((resolve) => {
        const launch = () => {
            while (active < 4 && next < items.length) {
                const i = next++;
                active++;
                work(i).then((v) => {
                    out[i] = v;
                    active--;
                    done++;
                    if (done === items.length) {
                        let sum = 0;
                        for (const x of out) sum += x;
                        resolve(sum);
                    } else {
                        launch();
                    }
                });
            }
        };
        launch();
    });
})()`;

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
function fibersJs(n) {
  return `(async () => {
    let count = 0;
    const fs = [];
    for (let i = 0; i < ${n}; i++) {
        fs.push(Promise.resolve().then(() => { count += 1; }));
    }
    await Promise.all(fs);
    return count;
})()`;
}
function fibersEffectJs(n) {
  const forks = Array.from({ length: n }, (_, i) => `    const f${i} = yield* EffectLib.Effect.forkChild(EffectLib.Ref.update(r, (x) => x + 1));`).join("\n");
  const joins = Array.from({ length: n }, (_, i) => `    yield* EffectLib.Fiber.join(f${i});`).join("\n");
  return `EffectLib.Effect.runPromise(EffectLib.Effect.gen(function* () {
    const r = yield* EffectLib.Ref.make(0);
${forks}
${joins}
    return yield* EffectLib.Ref.get(r);
}))`;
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
const retryJs = `(() => {
    let n = 0;
    for (let attempt = 0; attempt <= 3; attempt++) {
        n++;
        if (n >= 4) return [n, n];
    }
    return [n, n];
})()`;
const retryEffectJs = `EffectLib.Effect.runPromise(EffectLib.Effect.gen(function* () {
    const r = yield* EffectLib.Ref.make(0);
    const v = yield* EffectLib.Effect.retry(EffectLib.Effect.gen(function* () {
        yield* EffectLib.Ref.update(r, (x) => x + 1);
        const n = yield* EffectLib.Ref.get(r);
        if (n < 4) return yield* EffectLib.Effect.fail("e" + n);
        return n;
    }), EffectLib.Schedule.recurs(3));
    const count = yield* EffectLib.Ref.get(r);
    return [v, count];
}))`;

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
const schemaJs = `(() => {
    const o = JSON.parse(${JSON.stringify(schemaRaw)});
    if (typeof o.name !== "string") throw new Error("name");
    if (!Number.isInteger(o.age)) throw new Error("age");
    if (typeof o.score !== "number") throw new Error("score");
    if (typeof o.active !== "boolean") throw new Error("active");
    if (o.tag !== undefined && typeof o.tag !== "string") throw new Error("tag");
    const out = { name: o.name, age: o.age, score: o.score, active: o.active };
    if (o.tag !== undefined) out.tag = o.tag;
    return out;
})()`;
const schemaEffectJs = `(() => {
    const S = EffectLib.Schema.Struct({
        name: EffectLib.Schema.String,
        age: EffectLib.Schema.Int,
        score: EffectLib.Schema.Number,
        active: EffectLib.Schema.Boolean,
        tag: EffectLib.Schema.optional(EffectLib.Schema.String),
    });
    return EffectLib.Schema.decodeUnknownSync(S)(JSON.parse(${JSON.stringify(schemaRaw)}));
})()`;

// ---------------------------------------------------------------------------
// 1. Cold-start instantiate + compile + run Effect.succeed(42)
// ---------------------------------------------------------------------------

const succeed42Source = `import { Effect } from "effect"
Effect.succeed(42)`;

const coldImpls = [
  {
    name: "blood-effect (opt z, cold wasm)",
    fn: () => bloodColdRun(bloodBytes, succeed42Source),
    expect: 42,
  },
];
if (opt3Bytes !== null) {
  coldImpls.push({
    name: "blood-effect (opt 3, cold wasm)",
    fn: () => bloodColdRun(opt3Bytes, succeed42Source),
    expect: 42,
  });
}
coldImpls.push({
  name: "quickjs-emscripten (plain JS 42, cold wasm)",
  fn: () => quickjsFreshEval("42"),
  expect: 42,
});
if (effectBundleSource !== null) {
  coldImpls.push({
    name: "quickjs-emscripten + Effect 4 (cold wasm)",
    fn: () => quickjsFreshEffect("EffectLib.Effect.runPromise(EffectLib.Effect.succeed(42))"),
    expect: 42,
  });
}
await compare("Cold-start compile + run Effect.succeed(42)", coldImpls, measureOptions(7, 1));

// ---------------------------------------------------------------------------
// 2. Pure codemode snippet: gen + arithmetic + filter/map/slice over 200 items
// ---------------------------------------------------------------------------

const snippetPlainCtx = createPlainContext();
const snippetEffectCtx = effectBundleSource !== null ? createEffectContext() : null;
try {
  const snippetImpls = [
    {
      name: "blood-effect (opt z)",
      fn: () => bloodWarmClientRun(bloodWarm, snippetBloodSource),
      expect: snippetExpect,
    },
  ];
  if (opt3Warm !== null) {
    snippetImpls.push({
      name: "blood-effect (opt 3)",
      fn: () => bloodWarmClientRun(opt3Warm, snippetBloodSource),
      expect: snippetExpect,
    });
  }
  snippetImpls.push({
    name: "quickjs-emscripten (plain JS)",
    fn: async () => evalDump(snippetPlainCtx, snippetJs, "snippet.js"),
    expect: snippetExpect,
  });
  if (snippetEffectCtx !== null) {
    snippetImpls.push({
      name: "quickjs-emscripten + Effect 4",
      fn: async () => {
        const handle = evalHandle(snippetEffectCtx, snippetEffectJs, "snippet-effect.js");
        return await settlePromise(snippetEffectCtx, handle);
      },
      expect: snippetExpect,
    });
  }
  await compare("Pure codemode snippet (200 items, filter/map/slice)", snippetImpls, measureOptions(21, 3));
} finally {
  snippetPlainCtx.dispose();
  snippetEffectCtx?.dispose();
}

// ---------------------------------------------------------------------------
// 3. Concurrent host tool fanout: 16 items, concurrency 4, 1ms async mock
// ---------------------------------------------------------------------------

const fanoutHandlerOptions = {
  tools: ["work"],
  handlers: {
    work: async (value) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return value + 1;
    },
  },
};
const fanoutPlainCtx = createPlainContext();
const fanoutDeferreds = { current: [] };
const fanoutWorkHandle = fanoutPlainCtx.newFunction("work", (argHandle) => {
  const value = fanoutPlainCtx.getNumber(argHandle);
  const deferred = fanoutPlainCtx.newPromise();
  fanoutDeferreds.current.push(deferred);
  setTimeout(() => {
    try {
      deferred.resolve(fanoutPlainCtx.newNumber(value + 1));
    } catch {
      // context disposed
    }
    try {
      fanoutPlainCtx.runtime.executePendingJobs();
    } catch {
      // context disposed
    }
  }, 1);
  deferred.settled.then(() => {
    try {
      fanoutPlainCtx.runtime.executePendingJobs();
    } catch {
      // context disposed
    }
  });
  return deferred.handle;
});
fanoutPlainCtx.setProp(fanoutPlainCtx.global, "work", fanoutWorkHandle);
fanoutWorkHandle.dispose();
try {
  const fanoutImpls = [
    {
      name: "blood-effect (opt z)",
      fn: () => bloodWarmClientRun(bloodWarm, fanoutBloodSource, fanoutHandlerOptions),
      expect: 136,
    },
  ];
  if (opt3Warm !== null) {
    fanoutImpls.push({
      name: "blood-effect (opt 3)",
      fn: () => bloodWarmClientRun(opt3Warm, fanoutBloodSource, fanoutHandlerOptions),
      expect: 136,
    });
  }
  fanoutImpls.push({
    name: "quickjs-emscripten (plain JS)",
    fn: async () => {
      fanoutDeferreds.current = [];
      const handle = evalHandle(fanoutPlainCtx, fanoutJs, "fanout.js");
      const value = await settlePromise(fanoutPlainCtx, handle);
      for (const deferred of fanoutDeferreds.current) {
        deferred.dispose();
      }
      fanoutDeferreds.current = [];
      return value;
    },
    expect: 136,
  });
  await compare("Concurrent host tool fanout (16 items, concurrency 4, 1ms async mock)", fanoutImpls, measureOptions(15, 2));
} finally {
  fanoutPlainCtx.dispose();
}

// ---------------------------------------------------------------------------
// 4. Fiber spawn/join + Ref.update (20 and 50 fibers)
// ---------------------------------------------------------------------------

for (const n of [20, 50]) {
  const fiberPlainCtx = createPlainContext();
  const fiberEffectCtx = effectBundleSource !== null ? createEffectContext() : null;
  try {
    const fiberImpls = [
      {
        name: "blood-effect (opt z)",
        fn: () => bloodWarmClientRun(bloodWarm, fibersBloodSource(n)),
        expect: n,
      },
    ];
    if (opt3Warm !== null) {
      fiberImpls.push({
        name: "blood-effect (opt 3)",
        fn: () => bloodWarmClientRun(opt3Warm, fibersBloodSource(n)),
        expect: n,
      });
    }
    fiberImpls.push({
      name: "quickjs-emscripten (plain JS promises)",
      fn: async () => {
        const handle = evalHandle(fiberPlainCtx, fibersJs(n), "fibers.js");
        return await settlePromise(fiberPlainCtx, handle);
      },
      expect: n,
    });
    if (fiberEffectCtx !== null) {
      fiberImpls.push({
        name: "quickjs-emscripten + Effect 4",
        fn: async () => {
          const handle = evalHandle(fiberEffectCtx, fibersEffectJs(n), "fibers-effect.js");
          return await settlePromise(fiberEffectCtx, handle);
        },
        expect: n,
      });
    }
    await compare(`Fiber spawn/join + Ref.update (${n} fibers)`, fiberImpls, measureOptions(n === 20 ? 15 : 11, 2));
  } finally {
    fiberPlainCtx.dispose();
    fiberEffectCtx?.dispose();
  }
}

async function bloodMemoryGrowth(source) {
  const { instance } = await WebAssembly.instantiate(bloodBytes, {});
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

console.log("\nblood-effect Wasm linear memory growth (fresh instance, before drop):");
for (const n of [20, 50]) {
  const memory = await bloodMemoryGrowth(fibersBloodSource(n));
  console.log(`  ${String(n).padStart(3)} fibers: baseline ${memory.baseline} B, after compile ${memory.afterCompile} B, after step ${memory.afterStep} B, growth ${memory.growth} B (after drop buffer ${memory.afterDrop} B)`);
}

// ---------------------------------------------------------------------------
// 5. Schedule.recurs(3) + Effect.retry
// ---------------------------------------------------------------------------

const retryPlainCtx = createPlainContext();
const retryEffectCtx = effectBundleSource !== null ? createEffectContext() : null;
try {
  const retryImpls = [
    {
      name: "blood-effect (opt z)",
      fn: () => bloodWarmClientRun(bloodWarm, retryBloodSource),
      expect: [4, 4],
    },
  ];
  if (opt3Warm !== null) {
    retryImpls.push({
      name: "blood-effect (opt 3)",
      fn: () => bloodWarmClientRun(opt3Warm, retryBloodSource),
      expect: [4, 4],
    });
  }
  retryImpls.push({
    name: "quickjs-emscripten (plain JS loop)",
    fn: async () => evalDump(retryPlainCtx, retryJs, "retry.js"),
    expect: [4, 4],
  });
  if (retryEffectCtx !== null) {
    retryImpls.push({
      name: "quickjs-emscripten + Effect 4",
      fn: async () => {
        const handle = evalHandle(retryEffectCtx, retryEffectJs, "retry-effect.js");
        return await settlePromise(retryEffectCtx, handle);
      },
      expect: [4, 4],
    });
  }
  await compare("Schedule.recurs(3) + Effect.retry", retryImpls, measureOptions(21, 3));
} finally {
  retryPlainCtx.dispose();
  retryEffectCtx?.dispose();
}

// ---------------------------------------------------------------------------
// 6. Schema.Struct JSON decode
// ---------------------------------------------------------------------------

const schemaPlainCtx = createPlainContext();
const schemaEffectCtx = effectBundleSource !== null ? createEffectContext() : null;
try {
  const schemaImpls = [
    {
      name: "blood-effect (opt z)",
      fn: () => bloodWarmClientRun(bloodWarm, schemaBloodSource),
      expect: schemaExpect,
    },
  ];
  if (opt3Warm !== null) {
    schemaImpls.push({
      name: "blood-effect (opt 3)",
      fn: () => bloodWarmClientRun(opt3Warm, schemaBloodSource),
      expect: schemaExpect,
    });
  }
  schemaImpls.push({
    name: "quickjs-emscripten (JSON.parse + manual checks)",
    fn: async () => evalDump(schemaPlainCtx, schemaJs, "schema.js"),
    expect: schemaExpect,
  });
  if (schemaEffectCtx !== null) {
    schemaImpls.push({
      name: "quickjs-emscripten + Effect 4 Schema",
      fn: async () => evalDump(schemaEffectCtx, schemaEffectJs, "schema-effect.js"),
      expect: schemaExpect,
    });
  }
  await compare("Schema.Struct JSON decode", schemaImpls, measureOptions(21, 3));
} finally {
  schemaPlainCtx.dispose();
  schemaEffectCtx?.dispose();
}

if (effectBundleSource === null) {
  console.log("\nNote: real Effect 4 bundle not found; QuickJS + Effect 4 rows were skipped.");
}
