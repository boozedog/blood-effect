#!/usr/bin/env node
// Zero-dependency Wasm size regression check.
//
// Reads BLOOD_EFFECT_WASM (or ../target/blood_effect.wasm), computes raw and
// gzip (level 9) sizes, and compares against docs/bench-baseline.json for the
// current `${os.platform()}-${os.arch()}` platform.
//
// Usage:
//   node js/check-size.mjs [--platform <key>] [--warn-pct <n>] [--fail-pct <n>]
//                          [--strict-platform]
//
// Exit codes:
//   0  within thresholds (warnings allowed), or missing platform without
//      --strict-platform
//   1  size exceeds fail threshold, or missing platform with --strict-platform
//   2  invalid arguments or unreadable baseline/wasm

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const baselinePath = path.join(repoRoot, "docs", "bench-baseline.json");

function fail(message, code = 2) {
  console.error(message);
  process.exit(code);
}

function parseArgs(argv) {
  const options = {
    platform: `${os.platform()}-${os.arch()}`,
    warnPct: null,
    failPct: null,
    strictPlatform: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      console.log("Usage: node js/check-size.mjs [--platform <key>] [--warn-pct <n>] [--fail-pct <n>] [--strict-platform]");
      process.exit(0);
    }
    let name = arg;
    let inlineValue = null;
    const eq = arg.indexOf("=");
    if (arg.startsWith("--") && eq !== -1) {
      name = arg.slice(0, eq);
      inlineValue = arg.slice(eq + 1);
    }
    const takeValue = () => {
      if (inlineValue !== null) return inlineValue;
      if (i + 1 >= argv.length) fail(`missing value for ${name}`);
      return argv[++i];
    };
    if (name === "--platform") {
      options.platform = takeValue();
    } else if (name === "--warn-pct") {
      options.warnPct = parsePct(takeValue(), name);
    } else if (name === "--fail-pct") {
      options.failPct = parsePct(takeValue(), name);
    } else if (name === "--strict-platform") {
      options.strictPlatform = true;
    } else {
      fail(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function parsePct(raw, flag) {
  if (raw.trim() === "") {
    fail(`invalid ${flag} value: ${JSON.stringify(raw)} (expected a non-negative number)`);
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    fail(`invalid ${flag} value: ${JSON.stringify(raw)} (expected a non-negative number)`);
  }
  return value;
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

function appendSummary(markdown) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  mkdirSync(path.dirname(summaryPath), { recursive: true });
  const body = markdown.endsWith("\n") ? markdown : `${markdown}\n`;
  appendFileSync(summaryPath, `${body}\n`);
}

function evaluateMetric({ label, current, baseline, baselineNote, warnPct, failPct, platformKey }) {
  if (baseline === null || baseline === undefined) {
    return {
      label,
      current,
      baseline: null,
      deltaPct: null,
      status: "n/a",
      note: baselineNote ?? "baseline not recorded",
    };
  }
  if (typeof baseline !== "number" || !Number.isFinite(baseline) || baseline <= 0) {
    const shown = typeof baseline === "number" ? String(baseline) : JSON.stringify(baseline);
    fail(
      `invalid baseline for ${label.toLowerCase()} size on platform ${platformKey} in docs/bench-baseline.json: ${shown} (expected a positive finite number)`,
    );
  }
  const deltaPct = ((current - baseline) / baseline) * 100;
  let status = "ok";
  if (deltaPct > failPct) status = "fail";
  else if (deltaPct > warnPct) status = "warn";
  return { label, current, baseline, deltaPct, status, note: null };
}

function annotationData(message) {
  // GitHub workflow command data must escape %, CR, and LF.
  return message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

const options = parseArgs(process.argv.slice(2));

let baseline;
try {
  baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
} catch (error) {
  fail(`failed to read baseline ${baselinePath}: ${error instanceof Error ? error.message : String(error)}`);
}

const warnPct = options.warnPct ?? baseline.size_warn_pct;
const failPct = options.failPct ?? baseline.size_fail_pct;
if (typeof warnPct !== "number" || !Number.isFinite(warnPct) || warnPct < 0) {
  fail("invalid warn threshold: pass --warn-pct or set size_warn_pct in docs/bench-baseline.json");
}
if (typeof failPct !== "number" || !Number.isFinite(failPct) || failPct < 0) {
  fail("invalid fail threshold: pass --fail-pct or set size_fail_pct in docs/bench-baseline.json");
}

const wasmSource = process.env.BLOOD_EFFECT_WASM || new URL("../target/blood_effect.wasm", import.meta.url);
const wasmPath = wasmSource instanceof URL ? fileURLToPath(wasmSource) : path.resolve(String(wasmSource));
let bytes;
try {
  bytes = readFileSync(wasmSource);
} catch (error) {
  fail(`failed to read wasm artifact ${wasmPath}: ${error instanceof Error ? error.message : String(error)}`);
}

const rawBytes = bytes.length;
const gzipBytes = zlib.gzipSync(bytes, { level: 9 }).length;

const platformKey = options.platform;
const platform = baseline.platforms?.[platformKey] ?? null;
const wasmLabel = displayPath(wasmPath);
const lines = [];

if (platform === null) {
  const message = `No wasm size baseline for platform ${platformKey} in docs/bench-baseline.json; skipping size check for ${wasmLabel} (raw ${formatInt(rawBytes)} bytes, gzip ${formatInt(gzipBytes)} bytes).`;
  lines.push(`### Wasm size check (\`${platformKey}\`)`, "", message, "");
  lines.push(`Thresholds: warn above +${warnPct}%, fail above +${failPct}% versus baseline.`);
  lines.push(options.strictPlatform ? "Result: FAIL (missing platform baseline; --strict-platform)" : "Result: SKIPPED (missing platform baseline)");
  const markdown = `${lines.join("\n")}\n`;
  console.log(markdown);
  const level = options.strictPlatform ? "error" : "warning";
  console.log(`::${level}::${annotationData(message)}`);
  appendSummary(markdown);
  process.exit(options.strictPlatform ? 1 : 0);
}

const metrics = [
  evaluateMetric({
    label: "Raw",
    current: rawBytes,
    baseline: platform.raw_bytes,
    baselineNote: platform.raw_note,
    warnPct,
    failPct,
    platformKey,
  }),
  evaluateMetric({
    label: "Gzip (level 9)",
    current: gzipBytes,
    baseline: platform.gzip_bytes,
    baselineNote: platform.gzip_note,
    warnPct,
    failPct,
    platformKey,
  }),
];

let hasFail = false;
let hasWarn = false;
for (const metric of metrics) {
  if (metric.status === "fail") hasFail = true;
  if (metric.status === "warn") hasWarn = true;
}

lines.push(`### Wasm size check (\`${platformKey}\`)`, "");
lines.push(`Wasm: \`${wasmLabel}\``);
if (typeof platform.note === "string" && platform.note.length > 0) {
  lines.push("", `Baseline note: ${platform.note}`);
}
lines.push("", "| Metric | Current bytes | Baseline bytes | Delta | Status |");
lines.push("|---|---:|---:|---:|---|");
for (const metric of metrics) {
  const baselineCell =
    metric.baseline === null ? "—" : formatInt(metric.baseline);
  const deltaCell = metric.deltaPct === null ? "—" : formatPct(metric.deltaPct);
  let statusCell = metric.status;
  if (metric.status === "warn") statusCell = `warn (above +${warnPct}%)`;
  else if (metric.status === "fail") statusCell = `fail (above +${failPct}%)`;
  else if (metric.status === "n/a") statusCell = `n/a (${metric.note})`;
  lines.push(
    `| ${metric.label} | ${formatInt(metric.current)} | ${baselineCell} | ${deltaCell} | ${statusCell} |`,
  );
}
lines.push("");
lines.push(`Thresholds: warn above +${warnPct}%, fail above +${failPct}% versus baseline.`);
if (hasFail) lines.push("Result: FAIL");
else if (hasWarn) lines.push("Result: WARN (exit 0)");
else lines.push("Result: PASS");

const markdown = `${lines.join("\n")}\n`;
console.log(markdown);

for (const metric of metrics) {
  const metricName = metric.label === "Raw" ? "raw" : "gzip";
  if (metric.status === "warn" || metric.status === "fail") {
    const level = metric.status === "warn" ? "warning" : "error";
    const message = `Wasm ${metricName} size ${formatInt(metric.current)} bytes is ${metric.deltaPct.toFixed(2)} percent above ${platformKey} baseline ${formatInt(metric.baseline)} bytes (warn above ${warnPct} percent, fail above ${failPct} percent)`;
    console.log(`::${level}::${annotationData(message)}`);
  }
}

appendSummary(markdown);
process.exit(hasFail ? 1 : 0);
