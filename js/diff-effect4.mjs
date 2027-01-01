// Differential Effect 4 fixture runner for blood-effect.
//
// --blood-only: runs every positive and reject fixture against target/blood_effect.wasm
//               with zero external dependencies.
// full mode:    also runs the positive fixtures against a locally installed real
//               `effect` v4 (EFFECT_NODE_MODULES or /tmp/blood-effect-m4/node_modules)
//               through a small compatibility shim and compares observable outcomes.
//
// Run: node js/diff-effect4.mjs --blood-only
//      EFFECT_NODE_MODULES=/tmp/blood-effect-m4/node_modules node js/diff-effect4.mjs

import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { registerHooks } from "node:module";
import { isDeepStrictEqual } from "node:util";
import { loadBloodEffect } from "./blood-effect.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const wasmPath = process.env.BLOOD_EFFECT_WASM ?? path.join(repoRoot, "target", "blood_effect.wasm");
const manifestPath = path.join(repoRoot, "fixtures", "manifest.json");
const args = new Set(process.argv.slice(2));
const bloodOnly = args.has("--blood-only");
const requireReal = args.has("--require-real");

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const wasmBytes = readFileSync(wasmPath);
const blood = await loadBloodEffect(wasmBytes);

function fixturePath(relativePath) {
  return path.join(repoRoot, relativePath);
}

function fixtureSource(relativePath) {
  return readFileSync(fixturePath(relativePath), "utf8");
}

function argKey(argsValue) {
  if (argsValue !== null && typeof argsValue === "object") {
    if (Object.prototype.hasOwnProperty.call(argsValue, "key")) {
      return String(argsValue.key);
    }
    if (Object.prototype.hasOwnProperty.call(argsValue, "q")) {
      return String(argsValue.q);
    }
    return JSON.stringify(argsValue);
  }
  return String(argsValue);
}

function pickEntry(spec, argsValue) {
  if (spec.kind === "echo") {
    return { ok: true, value: argsValue };
  }
  if (spec.kind === "const") {
    return { ok: true, value: spec.value };
  }
  if (spec.kind === "map") {
    const key = argKey(argsValue);
    if (spec.cases !== undefined && Object.prototype.hasOwnProperty.call(spec.cases, key)) {
      return spec.cases[key];
    }
    if (spec.default !== undefined) {
      return spec.default;
    }
    return { ok: true, value: argsValue };
  }
  return { ok: true, value: argsValue };
}

function buildBloodHandlers(handlersSpec) {
  const counters = new Map();
  const handlers = {};
  for (const [name, spec] of Object.entries(handlersSpec ?? {})) {
    if (spec.kind === "pending") {
      handlers[name] = () => {
        throw new Error("pending tool should have been discarded before host execution");
      };
      continue;
    }
    if (spec.kind === "sequence") {
      handlers[name] = (argsValue) => {
        const index = counters.get(name) ?? 0;
        counters.set(name, index + 1);
        const step = spec.steps[Math.min(index, spec.steps.length - 1)];
        if (step.ok === false) {
          throw new Error(String(step.error));
        }
        return step.value;
      };
      continue;
    }
    handlers[name] = (argsValue) => {
      const entry = pickEntry(spec, argsValue);
      if (entry.ok === false) {
        throw new Error(String(entry.error));
      }
      return entry.value;
    };
  }
  return handlers;
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function normalizeOutcome(status) {
  if (status.status === "done") {
    return {
      status: "done",
      value: status.value,
      logs: Array.isArray(status.logs) ? status.logs : [],
    };
  }
  if (status.status === "failed") {
    return {
      status: "failed",
      error: status.error,
      logs: Array.isArray(status.logs) ? status.logs : [],
    };
  }
  if (status.status === "rejected") {
    return { status: "rejected", error: status.error };
  }
  if (status.status === "limit_exceeded") {
    return { status: "limit_exceeded", limit: status.limit };
  }
  return { status: status.status };
}

async function runBloodFixture(fixture) {
  const registry = fixture.registry ?? { services: [], tools: [] };
  const status = await blood.run(fixtureSource(fixture.path), {
    services: registry.services ?? [],
    tools: registry.tools ?? [],
    handlers: buildBloodHandlers(fixture.handlers ?? {}),
  });
  if (status.ok === false) {
    return { status: "rejected", error: status.error };
  }
  return normalizeOutcome(status);
}

function checkBloodPositive(fixture) {
  const expected = fixture.expect;
  return runBloodFixture(fixture).then((actual) => {
    const ok = actual.status === expected.status
      && isDeepStrictEqual(actual.value, expected.value)
      && isDeepStrictEqual(actual.logs, expected.logs ?? []);
    return { ok, actual };
  });
}

function checkBloodReject(rejection) {
  const registry = rejection.registry ?? { services: [], tools: [] };
  const compiled = blood.compile(fixtureSource(rejection.path), {
    services: registry.services ?? [],
    tools: registry.tools ?? [],
  });
  const expected = rejection.expect;
  if (compiled.ok !== false) {
    return { ok: false, actual: { status: "compiled_ok" } };
  }
  const error = compiled.error;
  const ok = error.code === expected.code
    && error.message === expected.message
    && error.span !== undefined
    && error.span.start_line >= 1
    && error.span.start_col >= 1;
  return { ok, actual: { status: "rejected", code: error.code, message: error.message, hint: error.hint, span: error.span } };
}

function findNodeModules() {
  const candidates = [];
  if (process.env.EFFECT_NODE_MODULES) {
    candidates.push(process.env.EFFECT_NODE_MODULES);
    candidates.push(path.join(process.env.EFFECT_NODE_MODULES, "node_modules"));
  } else {
    candidates.push("/tmp/blood-effect-m4/node_modules");
    candidates.push("/tmp/blood-effect-m4");
  }
  for (const candidate of candidates) {
    const effectPkg = path.join(candidate, "effect", "package.json");
    if (existsSync(effectPkg)) {
      return candidate;
    }
  }
  return null;
}

function normalizeRealValue(value) {
  if (value === undefined) {
    return null;
  }
  if (typeof value === "bigint") {
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber) ? asNumber : String(value);
  }
  if (Array.isArray(value)) {
    return value.map(normalizeRealValue);
  }
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = normalizeRealValue(entry);
    }
    return out;
  }
  return value;
}

function makeToolsModuleSource(fixture, realEffectUrl) {
  const specs = fixture.handlers ?? {};
  const lines = [];
  lines.push(`import * as __REAL from ${JSON.stringify(realEffectUrl)};`);
  lines.push(`const __specs = ${JSON.stringify(specs)};`);
  lines.push(`const __counters = new Map();`);
  lines.push(`
function __key(argsValue) {
  if (argsValue !== null && typeof argsValue === "object") {
    if (Object.prototype.hasOwnProperty.call(argsValue, "key")) return String(argsValue.key);
    if (Object.prototype.hasOwnProperty.call(argsValue, "q")) return String(argsValue.q);
    return JSON.stringify(argsValue);
  }
  return String(argsValue);
}
function __entry(name, argsValue) {
  const spec = __specs[name] || { kind: "echo" };
  if (spec.kind === "echo") return { ok: true, value: argsValue };
  if (spec.kind === "const") return { ok: true, value: spec.value };
  if (spec.kind === "sequence") {
    const index = __counters.get(name) || 0;
    __counters.set(name, index + 1);
    const steps = spec.steps || [];
    return steps[Math.min(index, steps.length - 1)] || { ok: true, value: undefined };
  }
  if (spec.kind === "map") {
    const key = __key(argsValue);
    if (spec.cases && Object.prototype.hasOwnProperty.call(spec.cases, key)) return spec.cases[key];
    if (spec.default !== undefined) return spec.default;
    return { ok: true, value: argsValue };
  }
  return { ok: true, value: argsValue };
}
`);
  for (const name of fixture.registry?.tools ?? []) {
    const spec = specs[name];
    if (spec && spec.kind === "pending") {
      lines.push(`export const ${name} = () => __REAL.Effect.never;`);
    } else {
      lines.push(`export const ${name} = (argsValue) => __REAL.Effect.suspend(() => {
  const entry = __entry(${JSON.stringify(name)}, argsValue);
  return entry.ok === false ? __REAL.Effect.fail(entry.error) : __REAL.Effect.succeed(entry.value);
});`);
    }
  }
  return lines.join("\n");
}

function makeEffectShimSource(effectEntryUrl) {
  // Native upstream aliases (Effect.catch, Effect.forkChild,
  // Clock.currentTimeMillis, pipe, Schema.decodeUnknownSync) pass through via
  // the spreads/export below; overrides map legacy blood-effect subset
  // spellings used by existing fixtures.
  return `
import * as E from ${JSON.stringify(effectEntryUrl)};
const isCatchableSchemaDefect = (defect) => E.Schema.isSchemaError(defect) || defect instanceof SyntaxError;
const catchAllImpl = (self, handler) => E.Effect.catchCause(self, (cause) => {
  const reasons = cause.reasons ?? [];
  const hasUnhandledReason = reasons.some((reason) => {
    if (reason._tag === "Fail") return false;
    if (reason._tag === "Die") return !isCatchableSchemaDefect(reason.defect);
    return true;
  });
  if (hasUnhandledReason) return E.Effect.failCause(cause);
  const failed = reasons.find((reason) => reason._tag === "Fail");
  if (failed) return handler(failed.error);
  const defect = reasons.find((reason) => reason._tag === "Die");
  if (defect) return handler(defect.defect);
  return E.Effect.failCause(cause);
});
const orElseImpl = (self, thunk) => E.Effect.catch(self, () => thunk());
export const Effect = {
  ...E.Effect,
  catchAll: function (self, handler) {
    if (arguments.length === 1) {
      const fn = self;
      return (effect) => catchAllImpl(effect, fn);
    }
    return catchAllImpl(self, handler);
  },
  orElse: function (self, thunk) {
    if (arguments.length === 1) {
      const fn = self;
      return (effect) => orElseImpl(effect, fn);
    }
    return orElseImpl(self, thunk);
  },
};
export const Fiber = {
  ...E.Fiber,
  fork: (effect) => E.Effect.forkChild(effect),
};
export const Clock = {
  ...E.Clock,
  now: E.Clock.currentTimeMillis,
};
export const Schema = {
  ...E.Schema,
  decode: (schema, raw) => E.Schema.decodeUnknownSync(schema)(JSON.parse(raw)),
};
export const Schedule = {
  ...E.Schedule,
  exponential: (base, cap) => {
    const sched = E.Schedule.exponential(base);
    if (cap === undefined) return sched;
    return E.Schedule.modifyDelay(({ duration }) => E.Effect.succeed(E.Duration.min(duration, E.Duration.millis(cap))))(sched);
  },
};
export const Console = E.Console;
export const Ref = E.Ref;
export const pipe = E.pipe;
`;
}

async function runRealEffect(fixture, context) {
  const { realEffect, realEffectUrl } = context;
  const toolsSource = makeToolsModuleSource(fixture, realEffectUrl);
  const toolsUrl = `data:text/javascript;base64,${Buffer.from(`${toolsSource}\n// ${fixture.name}`).toString("base64")}`;
  context.activeToolsUrl = toolsUrl;
  const fixtureUrl = `${pathToFileURL(fixturePath(fixture.path)).href}?case=${encodeURIComponent(fixture.name)}`;
  const module = await import(fixtureUrl);
  const program = module.default;
  if (program === undefined) {
    throw new Error(`fixture ${fixture.name} has no default export`);
  }
  const logs = [];
  const originalLog = console.log;
  console.log = (...values) => {
    logs.push(values.map((value) => String(value)).join(" "));
  };
  try {
    const value = await realEffect.Effect.runPromise(program);
    return {
      status: "done",
      value: normalizeRealValue(value),
      logs,
    };
  } catch (error) {
    return {
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
      logs,
    };
  } finally {
    console.log = originalLog;
  }
}

async function setupRealEffect() {
  const nodeModules = findNodeModules();
  if (nodeModules === null) {
    return null;
  }
  const effectEntry = path.join(nodeModules, "effect", "dist", "index.js");
  const effectPkg = JSON.parse(readFileSync(path.join(nodeModules, "effect", "package.json"), "utf8"));
  const realEffectUrl = pathToFileURL(effectEntry).href;
  const shimSource = makeEffectShimSource(realEffectUrl);
  const shimUrl = `data:text/javascript;base64,${Buffer.from(shimSource).toString("base64")}`;
  const realEffect = await import(realEffectUrl);
  const context = {
    nodeModules,
    effectVersion: effectPkg.version,
    realEffect,
    realEffectUrl,
    shimUrl,
    activeToolsUrl: null,
  };
  registerHooks({
    resolve(specifier, hookContext, nextResolve) {
      if (specifier === "effect") {
        return { url: shimUrl, shortCircuit: true };
      }
      if (specifier === "tools") {
        if (context.activeToolsUrl === null) {
          throw new Error("no tools module active for this fixture");
        }
        return { url: context.activeToolsUrl, shortCircuit: true };
      }
      return nextResolve(specifier, hookContext);
    },
  });
  return context;
}

let bloodFailures = 0;
let rejectFailures = 0;
let realMatches = 0;
let realIntentionalDiffs = 0;
let realMismatches = 0;

console.log(`blood-effect wasm: ${path.relative(repoRoot, wasmPath)} (${wasmBytes.length} bytes)`);
console.log(`mode: ${bloodOnly ? "blood-only" : "full differential"}`);
console.log("");
console.log("Positive fixtures:");

for (const fixture of manifest.fixtures) {
  const bloodResult = await checkBloodPositive(fixture);
  const detail = fixture.diff_note ? " [documented diff note]" : "";
  if (bloodResult.ok) {
    console.log(`  PASS ${fixture.name}${detail}`);
  } else {
    bloodFailures += 1;
    console.log(`  FAIL ${fixture.name}${detail}`);
    console.log(`       expected: ${safeJson(fixture.expect)}`);
    console.log(`       actual:   ${safeJson(bloodResult.actual)}`);
  }
}

console.log("");
console.log("Reject fixtures:");

for (const rejection of manifest.rejects) {
  const rejectResult = checkBloodReject(rejection);
  if (rejectResult.ok) {
    const { code, message } = rejectResult.actual;
    console.log(`  PASS ${rejection.name}: ${code} / ${message}`);
  } else {
    rejectFailures += 1;
    console.log(`  FAIL ${rejection.name}`);
    console.log(`       expected: ${safeJson(rejection.expect)}`);
    console.log(`       actual:   ${safeJson(rejectResult.actual)}`);
  }
}

if (!bloodOnly) {
  console.log("");
  console.log("Real Effect 4 differential:");
  const realContext = await setupRealEffect();
  if (realContext === null) {
    if (process.env.EFFECT_NODE_MODULES || requireReal) {
      realMismatches += 1;
      console.log("  ERROR: real `effect` package not found in EFFECT_NODE_MODULES or --require-real path");
      console.log("         install with: npm install --prefix /tmp/blood-effect-m4 effect@4.2.2");
    } else {
      console.log("  SKIP: real `effect` package not found in EFFECT_NODE_MODULES or /tmp/blood-effect-m4/node_modules");
      console.log("        install with: npm install --prefix /tmp/blood-effect-m4 effect@4.2.2");
    }
  } else {
    console.log(`  effect package: ${realContext.effectVersion} (${realContext.nodeModules})`);
    for (const fixture of manifest.fixtures) {
      let realOutcome;
      try {
        realOutcome = await runRealEffect(fixture, realContext);
      } catch (error) {
        realOutcome = {
          status: "threw",
          error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        };
      }
      const expected = {
        status: fixture.expect.status,
        value: fixture.expect.value,
        logs: fixture.expect.logs ?? [],
      };
      const matched = realOutcome.status === expected.status
        && (expected.status !== "done" || isDeepStrictEqual(realOutcome.value, expected.value))
        && isDeepStrictEqual(realOutcome.logs ?? [], expected.logs);
      if (matched) {
        realMatches += 1;
        console.log(`  MATCH ${fixture.name}`);
      } else if (fixture.diff_note && realOutcome.status === expected.status) {
        realIntentionalDiffs += 1;
        console.log(`  INTENTIONAL DIFF ${fixture.name}`);
        console.log(`    expected (blood-effect): ${safeJson(expected)}`);
        console.log(`    real Effect 4:           ${safeJson(realOutcome)}`);
        console.log(`    note: ${fixture.diff_note}`);
      } else {
        realMismatches += 1;
        console.log(`  MISMATCH ${fixture.name}`);
        console.log(`    expected (blood-effect): ${safeJson(expected)}`);
        console.log(`    real Effect 4:           ${safeJson(realOutcome)}`);
      }
    }
  }
}

console.log("");
console.log("Summary:");
console.log(`  blood positive: ${manifest.fixtures.length - bloodFailures}/${manifest.fixtures.length} passed`);
console.log(`  blood reject: ${manifest.rejects.length - rejectFailures}/${manifest.rejects.length} passed`);
if (!bloodOnly) {
  console.log(`  real Effect 4: ${realMatches} exact matches, ${realIntentionalDiffs} intentional diffs, ${realMismatches} mismatches`);
}

const failed = bloodFailures + rejectFailures + realMismatches;
if (failed > 0) {
  console.log(`FAILED: ${failed} failure(s)`);
  process.exit(1);
}
console.log("OK");
