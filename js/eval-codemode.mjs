#!/usr/bin/env node
// Zero-dependency evaluator for the agent codemode corpus in evals/codemode/.
//
// Default mode is deterministic and offline: it compiles every task against the
// local Wasm artifact, executes accepted tasks against deterministic mock tool
// handlers, validates compile diagnostics, and verifies paired reference
// repairs. An optional LLM-repair hook can be enabled with --repair-cmd; it is
// opt-in, never used in offline mode, and receives one JSON object on stdin:
//   {"task","category","source","diagnostic"}
// The executable is spawned directly (no shell) with any --repair-arg values
// and must print repaired source on stdout.
//
// Usage:
//   node js/eval-codemode.mjs --offline [--json] [--category <name>]
//   node js/eval-codemode.mjs --repair-cmd <executable> [--repair-arg <arg>]... [--json]
//
// BLOOD_EFFECT_WASM overrides the Wasm path (default target/blood_effect.wasm).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { loadBloodEffect } from "./blood-effect.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const manifestPath = path.join(repoRoot, "evals", "codemode", "manifest.json");
const wasmPath = process.env.BLOOD_EFFECT_WASM ?? path.join(repoRoot, "target", "blood_effect.wasm");

const HELP = `Usage: node js/eval-codemode.mjs [options]

Options:
  --offline              Deterministic offline mode (default). Skips any
                         --repair-cmd hook and uses paired reference repairs.
  --json                 Print the full report as JSON on stdout.
  --category <name>      Evaluate only tasks in one category.
  --repair-cmd <exe>     Opt-in LLM repair hook executable, spawned directly
                         without a shell. It receives JSON on stdin:
                         {task, category, source, diagnostic} where diagnostic
                         is the compile Diagnostic JSON, and must print repaired
                         source on stdout. Implies online mode unless --offline
                         is also given.
  --repair-arg <arg>     Repeatable argument passed to --repair-cmd.
  --repair-timeout-ms <n> Timeout for each --repair-cmd invocation (default 120000).
  -h, --help             Show this help.

Environment:
  BLOOD_EFFECT_WASM      Path to blood_effect.wasm (default target/blood_effect.wasm).`;

function failUsage(message) {
  console.error(`eval-codemode: ${message}`);
  console.error("Run with --help for usage.");
  process.exit(2);
}

function parseArgs(argv) {
  let json = false;
  let offlineExplicit = false;
  let category = null;
  let repairCmd = null;
  let repairArgs = [];
  let repairTimeoutMs = 120000;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--offline") {
      offlineExplicit = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--category") {
      i += 1;
      if (i >= argv.length || argv[i].startsWith("--")) {
        failUsage("--category requires a category name");
      }
      category = argv[i];
    } else if (arg.startsWith("--category=")) {
      category = arg.slice("--category=".length);
      if (category.length === 0) failUsage("--category requires a category name");
    } else if (arg === "--repair-cmd") {
      i += 1;
      if (i >= argv.length) failUsage("--repair-cmd requires a command");
      repairCmd = argv[i];
      if (repairCmd.trim().length === 0) failUsage("--repair-cmd requires a command");
    } else if (arg.startsWith("--repair-cmd=")) {
      repairCmd = arg.slice("--repair-cmd=".length);
      if (repairCmd.trim().length === 0) failUsage("--repair-cmd requires a command");
    } else if (arg === "--repair-arg") {
      i += 1;
      if (i >= argv.length) failUsage("--repair-arg requires an argument");
      repairArgs.push(argv[i]);
    } else if (arg.startsWith("--repair-arg=")) {
      repairArgs.push(arg.slice("--repair-arg=".length));
    } else if (arg === "--repair-timeout-ms") {
      i += 1;
      const parsed = Number(argv[i]);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        failUsage("--repair-timeout-ms requires a positive integer");
      }
      repairTimeoutMs = parsed;
    } else if (arg.startsWith("--repair-timeout-ms=")) {
      const parsed = Number(arg.slice("--repair-timeout-ms=".length));
      if (!Number.isInteger(parsed) || parsed <= 0) {
        failUsage("--repair-timeout-ms requires a positive integer");
      }
      repairTimeoutMs = parsed;
    } else {
      failUsage(`unknown option: ${arg}`);
    }
  }

  // Offline is the default. A repair command opts into online mode unless
  // --offline was explicitly supplied, in which case the hook is skipped.
  const offline = offlineExplicit || repairCmd === null;
  return { json, offline, offlineExplicit, category, repairCmd, repairArgs, repairTimeoutMs, help };
}

function taskFilePath(relativePath) {
  return path.join(repoRoot, relativePath);
}

function readSource(relativePath) {
  return readFileSync(taskFilePath(relativePath), "utf8");
}

function registryOf(task) {
  return {
    services: task.registry?.services ?? [],
    tools: task.registry?.tools ?? [],
  };
}

function argKey(args, spec) {
  if (spec.keyField && args !== null && typeof args === "object" && !Array.isArray(args)) {
    const value = args[spec.keyField];
    if (value !== undefined) return String(value);
  }
  if (args !== null && typeof args === "object" && !Array.isArray(args)) {
    if (Object.prototype.hasOwnProperty.call(args, "key")) return String(args.key);
    if (Object.prototype.hasOwnProperty.call(args, "q")) return String(args.q);
  }
  return JSON.stringify(args);
}

function pickEntry(name, spec, args) {
  const kind = spec.kind ?? "map";
  if (kind === "const") return { ok: true, value: spec.value };
  if (kind === "echo") return { ok: true, value: args };
  if (kind === "map") {
    const key = argKey(args, spec);
    if (spec.cases !== undefined && Object.prototype.hasOwnProperty.call(spec.cases, key)) {
      return spec.cases[key];
    }
    if (Object.prototype.hasOwnProperty.call(spec, "default") && spec.default !== undefined) {
      return spec.default;
    }
    throw new Error(`mock ${name}: no case for ${key}`);
  }
  throw new Error(`mock ${name}: unsupported handler kind ${kind}`);
}

function buildHandlers(handlersSpec) {
  const handlers = {};
  for (const [name, spec] of Object.entries(handlersSpec ?? {})) {
    if (spec.kind === "pending") {
      handlers[name] = () => {
        throw new Error("pending tool should not execute");
      };
      continue;
    }
    if (spec.kind === "sequence") {
      const steps = spec.steps ?? [];
      let index = 0;
      handlers[name] = () => {
        const step = steps[Math.min(index, steps.length - 1)] ?? { ok: true, value: null };
        index += 1;
        if (step.ok === false) throw new Error(String(step.error));
        return step.value;
      };
      continue;
    }
    handlers[name] = (args) => {
      const entry = pickEntry(name, spec, args);
      if (entry.ok === false) throw new Error(String(entry.error));
      return entry.value;
    };
  }
  return handlers;
}

function normalizeOutcome(status) {
  if (!status || typeof status !== "object") {
    return { status: "missing" };
  }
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

function matchesExecution(status, expected) {
  if (!expected || expected.status !== "done") return false;
  const actual = normalizeOutcome(status);
  return actual.status === "done"
    && isDeepStrictEqual(actual.value, expected.value)
    && isDeepStrictEqual(actual.logs, expected.logs ?? []);
}

function offsetToLineCol(source, byteOffset) {
  let bytes = 0;
  let line = 1;
  let col = 1;
  for (const ch of source) {
    if (bytes === byteOffset) return { line, col };
    if (bytes > byteOffset) return null;
    const width = Buffer.byteLength(ch, "utf8");
    if (bytes + width > byteOffset) return null;
    bytes += width;
    if (ch === "\n") {
      line += 1;
      col = 1;
    } else {
      col += 1;
    }
  }
  return bytes === byteOffset ? { line, col } : null;
}

function validateDiagnostic(diagnostic, source) {
  const issues = [];
  if (diagnostic === null || typeof diagnostic !== "object" || Array.isArray(diagnostic)) {
    return ["diagnostic is not an object"];
  }
  for (const field of ["code", "message", "hint"]) {
    if (typeof diagnostic[field] !== "string" || diagnostic[field].trim().length === 0) {
      issues.push(`${field} must be a non-empty string`);
    }
  }
  const span = diagnostic.span;
  if (span === null || typeof span !== "object" || Array.isArray(span)) {
    issues.push("span must be an object");
    return issues;
  }
  const spanFields = ["start_line", "start_col", "end_line", "end_col", "byte_start", "byte_end"];
  let numericFieldsOk = true;
  for (const field of spanFields) {
    if (!Number.isInteger(span[field])) {
      issues.push(`span.${field} must be an integer`);
      numericFieldsOk = false;
    }
  }
  if (!numericFieldsOk) return issues;

  if (span.start_line < 1) issues.push("span.start_line must be >= 1");
  if (span.start_col < 1) issues.push("span.start_col must be >= 1");
  if (span.end_line < span.start_line) issues.push("span.end_line must be >= span.start_line");
  if (span.end_col < 1) issues.push("span.end_col must be >= 1");
  if (span.end_line === span.start_line && span.end_col < span.start_col) {
    issues.push("same-line span.end_col must be >= span.start_col");
  }
  const sourceBytes = Buffer.byteLength(source, "utf8");
  if (span.byte_start < 0) issues.push("span.byte_start must be >= 0");
  if (span.byte_end < span.byte_start) issues.push("span.byte_end must be >= span.byte_start");
  if (span.byte_end > sourceBytes) {
    issues.push(`span.byte_end must be <= source byte length (${sourceBytes})`);
  }
  const lineCount = source.split("\n").length;
  if (span.start_line > lineCount) issues.push("span.start_line exceeds source line count");
  if (span.end_line > lineCount) issues.push("span.end_line exceeds source line count");

  const startPos = offsetToLineCol(source, span.byte_start);
  if (startPos === null) {
    issues.push("span.byte_start is not on a UTF-8 scalar boundary");
  } else if (startPos.line !== span.start_line || startPos.col !== span.start_col) {
    issues.push(`span.start line/col mismatch (byte offset maps to ${startPos.line}:${startPos.col})`);
  }
  const endPos = offsetToLineCol(source, span.byte_end);
  if (endPos === null) {
    issues.push("span.byte_end is not on a UTF-8 scalar boundary");
  } else if (endPos.line !== span.end_line || endPos.col !== span.end_col) {
    issues.push(`span.end line/col mismatch (byte offset maps to ${endPos.line}:${endPos.col})`);
  }
  return issues;
}

function normalizeMessagePrefix(message) {
  const normalized = String(message).trim().replace(/\s+/g, " ").replace(/-?\d+/g, "N");
  const limit = 64;
  if (normalized.length <= limit) return normalized;
  const cut = normalized.slice(0, limit);
  const lastSpace = cut.lastIndexOf(" ");
  return `${lastSpace > 16 ? cut.slice(0, lastSpace) : cut}…`;
}

function rate(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : null;
}

function formatRate(numerator, denominator) {
  if (denominator === 0) return "0/0 (n/a)";
  const pct = (numerator / denominator) * 100;
  return `${numerator}/${denominator} (${pct.toFixed(1)}%)`;
}

function runRepairCommand(command, args, payload, timeoutMs) {
  const result = spawnSync(command, args, {
    shell: false,
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
  });
  if (result.error) {
    return { ok: false, error: String(result.error.message ?? result.error) };
  }
  if (result.status === null) {
    return { ok: false, error: `terminated by signal ${result.signal ?? "unknown"}` };
  }
  if (result.status !== 0) {
    const stderr = String(result.stderr ?? "").trim().slice(0, 200);
    return { ok: false, error: `exit ${result.status}${stderr ? `: ${stderr}` : ""}` };
  }
  if (String(result.stdout ?? "").trim().length === 0) {
    return { ok: false, error: "repair command produced empty stdout" };
  }
  return { ok: true, source: result.stdout };
}

function compileAndDrop(blood, source, registry) {
  let compiled = null;
  try {
    compiled = blood.compile(source, registry);
    return compiled;
  } finally {
    if (compiled !== null && compiled.ok === true) {
      blood.drop(compiled.handle);
    }
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(HELP);
    return 0;
  }

  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const categoryNames = (manifest.categories ?? []).map((entry) => entry.name);
  const taskNames = manifest.tasks.map((task) => task.name);
  if (new Set(taskNames).size !== taskNames.length) {
    throw new Error("manifest contains duplicate task names");
  }

  let tasks = manifest.tasks;
  if (options.category !== null) {
    const known = new Set([...categoryNames, ...tasks.map((task) => task.category)]);
    if (!known.has(options.category)) {
      failUsage(`unknown category: ${options.category} (known: ${[...known].join(", ")})`);
    }
    tasks = tasks.filter((task) => task.category === options.category);
  }

  const wasmBytes = readFileSync(wasmPath);
  const blood = await loadBloodEffect(wasmBytes);

  const results = [];
  const failures = [];
  const diagnosticChecks = [];
  const frictionMap = new Map();

  function recordDiagnostic(scope, taskName, diagnostic, source, includeInFriction = false) {
    const issues = validateDiagnostic(diagnostic, source);
    const check = {
      scope,
      task: taskName,
      code: diagnostic?.code ?? null,
      message: diagnostic?.message ?? null,
      ok: issues.length === 0,
      issues,
    };
    diagnosticChecks.push(check);
    if (issues.length > 0) {
      failures.push(`${scope} ${taskName}: diagnostic quality issues: ${issues.join("; ")}`);
    }
    if (includeInFriction && diagnostic !== null && typeof diagnostic === "object") {
      const messagePrefix = normalizeMessagePrefix(diagnostic.message ?? "");
      const key = `${diagnostic.code ?? "UNKNOWN"} :: ${messagePrefix}`;
      let entry = frictionMap.get(key);
      if (!entry) {
        entry = {
          code: diagnostic.code ?? "UNKNOWN",
          messagePrefix,
          count: 0,
          tasks: [],
        };
        frictionMap.set(key, entry);
      }
      entry.count += 1;
      if (!entry.tasks.includes(taskName)) entry.tasks.push(taskName);
    }
    return check;
  }

  async function execute(source, task, expected) {
    const registry = registryOf(task);
    const status = await blood.run(source, {
      services: registry.services,
      tools: registry.tools,
      handlers: buildHandlers(task.handlers ?? {}),
    });
    const ok = matchesExecution(status, expected);
    return {
      checked: true,
      ok,
      expected,
      actual: normalizeOutcome(status),
    };
  }

  for (const task of tasks) {
    const registry = registryOf(task);
    const source = readSource(task.path);
    const compiled = compileAndDrop(blood, source, registry);
    const expectedCompile = task.expect?.compile === "reject" ? "reject" : "accept";
    const taskFailures = [];
    const taskResult = {
      name: task.name,
      category: task.category,
      description: task.description,
      path: task.path,
      expectedCompile,
      compiled: compiled.ok ? "accept" : "reject",
      firstShotAccepted: compiled.ok,
      diagnostic: compiled.ok ? null : compiled.error,
      diagnosticQuality: null,
      expectedCompileMatch: true,
      expectedDiagnosticMatch: null,
      execution: null,
      referenceRepair: null,
      llmRepair: null,
      failures: taskFailures,
    };

    if (compiled.ok) {
      if (expectedCompile === "reject") {
        taskResult.expectedCompileMatch = false;
        taskFailures.push("expected compile rejection but script compiled");
      } else {
        taskResult.execution = await execute(source, task, task.expect);
        if (!taskResult.execution.ok) {
          taskFailures.push("execution outcome did not match expected value/logs");
        }
      }
    } else if (expectedCompile === "accept") {
      taskResult.expectedCompileMatch = false;
      taskFailures.push(
        `unexpected compile rejection: ${compiled.error.code} ${compiled.error.message}`,
      );
    }

    if (!compiled.ok) {
      taskResult.diagnosticQuality = recordDiagnostic("task", task.name, compiled.error, source, true);
      if (expectedCompile === "reject") {
        const expectedDiagnostic = task.expect?.diagnostic ?? {};
        const codeOk = expectedDiagnostic.code === undefined
          || compiled.error.code === expectedDiagnostic.code;
        const messageOk = expectedDiagnostic.message === undefined
          || compiled.error.message === expectedDiagnostic.message;
        taskResult.expectedDiagnosticMatch = codeOk && messageOk;
        if (!taskResult.expectedDiagnosticMatch) {
          taskFailures.push(
            `expected diagnostic ${expectedDiagnostic.code}: ${expectedDiagnostic.message}, got ${compiled.error.code}: ${compiled.error.message}`,
          );
        }
      }
    }

    if (task.repair) {
      const repairSource = readSource(task.repair.path);
      const repairCompiled = compileAndDrop(blood, repairSource, registry);
      const repairResult = {
        path: task.repair.path,
        compiled: repairCompiled.ok ? "accept" : "reject",
        diagnostic: repairCompiled.ok ? null : repairCompiled.error,
        diagnosticQuality: null,
        execution: null,
        expected: task.repair.expect,
        ok: false,
      };
      if (!repairCompiled.ok) {
        repairResult.diagnosticQuality = recordDiagnostic(
          "reference-repair",
          task.name,
          repairCompiled.error,
          repairSource,
          false,
        );
        taskFailures.push(
          `reference repair failed to compile: ${repairCompiled.error.code} ${repairCompiled.error.message}`,
        );
      } else {
        repairResult.execution = await execute(repairSource, task, task.repair.expect);
        repairResult.ok = repairResult.execution.ok;
        if (!repairResult.ok) {
          taskFailures.push("reference repair execution did not match expected value/logs");
        }
      }
      taskResult.referenceRepair = repairResult;
    }

    if (taskFailures.length > 0) {
      for (const failure of taskFailures) {
        failures.push(`${task.name}: ${failure}`);
      }
    }
    results.push(taskResult);
  }

  const repairMode = !options.offline && options.repairCmd !== null;
  const llmRepair = {
    mode: repairMode ? "command" : "skipped",
    skipped: !repairMode,
    reason: repairMode
      ? null
      : options.repairCmd !== null
        ? "skipped in --offline mode"
        : "offline default; pass --repair-cmd to enable",
    attempted: 0,
    compiled: 0,
    executionCorrect: 0,
    repairRate: null,
    results: [],
  };

  if (repairMode) {
    for (const task of tasks) {
      const taskResult = results.find((entry) => entry.name === task.name);
      if (!taskResult || taskResult.compiled !== "reject") continue;
      const source = readSource(task.path);
      const diagnostic = taskResult.diagnostic;
      const payload = {
        task: task.name,
        category: task.category,
        source,
        diagnostic,
      };
      const commandResult = runRepairCommand(
        options.repairCmd,
        options.repairArgs,
        payload,
        options.repairTimeoutMs,
      );
      const attempt = {
        task: task.name,
        commandOk: commandResult.ok,
        compiled: false,
        executionCorrect: false,
        error: commandResult.error ?? null,
        diagnostic: null,
        diagnosticQuality: null,
      };
      if (commandResult.ok) {
        const repairedSource = commandResult.source;
        const repairedCompiled = compileAndDrop(blood, repairedSource, registryOf(task));
        if (!repairedCompiled.ok) {
          attempt.error = `repaired source rejected: ${repairedCompiled.error.code} ${repairedCompiled.error.message}`;
          attempt.diagnostic = repairedCompiled.error;
          const issues = validateDiagnostic(repairedCompiled.error, repairedSource);
          attempt.diagnosticQuality = {
            scope: "llm-repair",
            task: task.name,
            code: repairedCompiled.error?.code ?? null,
            message: repairedCompiled.error?.message ?? null,
            ok: issues.length === 0,
            issues,
          };
        } else {
          attempt.compiled = true;
          const expected = task.repair?.expect
            ?? (task.expect?.compile === "accept" ? task.expect : null);
          if (expected) {
            const execution = await execute(repairedSource, task, expected);
            attempt.executionCorrect = execution.ok;
            if (!execution.ok) attempt.error = "repaired source execution mismatch";
          }
        }
      }
      llmRepair.attempted += 1;
      if (attempt.compiled) llmRepair.compiled += 1;
      if (attempt.executionCorrect) llmRepair.executionCorrect += 1;
      llmRepair.results.push(attempt);
      taskResult.llmRepair = attempt;
    }
    llmRepair.repairRate = rate(llmRepair.executionCorrect, llmRepair.attempted);
  }

  const friction = [...frictionMap.values()]
    .sort((a, b) => b.count - a.count
      || a.code.localeCompare(b.code)
      || a.messagePrefix.localeCompare(b.messagePrefix))
    .map((entry, index) => ({
      rank: index + 1,
      code: entry.code,
      messagePrefix: entry.messagePrefix,
      count: entry.count,
      tasks: entry.tasks,
    }));

  const acceptedResults = results.filter((entry) => entry.firstShotAccepted);
  const expectedAccepted = results.filter((entry) => entry.expectedCompile === "accept");
  const expectedRejected = results.filter((entry) => entry.expectedCompile === "reject");
  const executionCorrect = expectedAccepted.filter((entry) => entry.execution?.ok === true).length;
  const diagnosticPassed = diagnosticChecks.filter((entry) => entry.ok).length;
  const repairsChecked = results.filter((entry) => entry.referenceRepair !== null).length;
  const repairsPassed = results.filter((entry) => entry.referenceRepair?.ok === true).length;

  const summary = {
    tasks: results.length,
    firstShotAccepted: acceptedResults.length,
    firstShotCompileAcceptanceRate: rate(acceptedResults.length, results.length),
    expectedAccepted: {
      tasks: expectedAccepted.length,
      accepted: expectedAccepted.filter((entry) => entry.firstShotAccepted).length,
    },
    expectedRejected: {
      tasks: expectedRejected.length,
      rejected: expectedRejected.filter((entry) => entry.compiled === "reject").length,
    },
    expectedCompileMatches: results.filter((entry) => entry.expectedCompileMatch).length,
    executionChecked: expectedAccepted.length,
    executionCorrect,
    executionCorrectRate: rate(executionCorrect, expectedAccepted.length),
    rejectedScriptsChecked: diagnosticChecks.length,
    diagnosticQualityPassed: diagnosticPassed,
    diagnosticQualityRate: rate(diagnosticPassed, diagnosticChecks.length),
    referenceRepairsChecked: repairsChecked,
    referenceRepairsPassed: repairsPassed,
    referenceRepairRate: rate(repairsPassed, repairsChecked),
    llmRepair,
  };

  const categoryOrder = [...new Set(results.map((entry) => entry.category))];
  categoryOrder.sort((a, b) => {
    const ai = categoryNames.indexOf(a);
    const bi = categoryNames.indexOf(b);
    if (ai !== -1 && bi !== -1) return ai - bi;
    if (ai !== -1) return -1;
    if (bi !== -1) return 1;
    return a.localeCompare(b);
  });
  const categories = {};
  for (const category of categoryOrder) {
    const entries = results.filter((entry) => entry.category === category);
    const accepted = entries.filter((entry) => entry.firstShotAccepted).length;
    const checked = entries.filter((entry) => entry.expectedCompile === "accept");
    const correct = checked.filter((entry) => entry.execution?.ok === true).length;
    const repairs = entries.filter((entry) => entry.referenceRepair !== null);
    const repairOk = repairs.filter((entry) => entry.referenceRepair?.ok === true).length;
    const taskDiagnostics = diagnosticChecks.filter((entry) => entry.scope === "task"
      && entries.some((taskResult) => taskResult.name === entry.task));
    const diagnosticsOk = taskDiagnostics.filter((entry) => entry.ok).length;
    categories[category] = {
      tasks: entries.length,
      firstShotAccepted: accepted,
      firstShotCompileAcceptanceRate: rate(accepted, entries.length),
      executionChecked: checked.length,
      executionCorrect: correct,
      executionCorrectRate: rate(correct, checked.length),
      rejectedScriptsChecked: taskDiagnostics.length,
      diagnosticQualityPassed: diagnosticsOk,
      diagnosticQualityRate: rate(diagnosticsOk, taskDiagnostics.length),
      referenceRepairsChecked: repairs.length,
      referenceRepairsPassed: repairOk,
      referenceRepairRate: rate(repairOk, repairs.length),
    };
  }

  const report = {
    version: 1,
    mode: repairMode ? "online-repair-command" : "offline",
    offline: !repairMode,
    corpus: {
      manifest: path.relative(repoRoot, manifestPath),
      wasm: path.relative(repoRoot, wasmPath),
      wasmBytes: wasmBytes.length,
      tasks: results.length,
      totalTasks: manifest.tasks.length,
      categoryFilter: options.category,
    },
    summary,
    categories,
    friction,
    tasks: results,
    failures,
    ok: failures.length === 0,
  };

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log("blood-effect codemode eval");
    console.log(
      `corpus: ${report.corpus.manifest} (${results.length}/${manifest.tasks.length} tasks${options.category ? `, category=${options.category}` : ""})`,
    );
    console.log(
      `mode: ${report.mode}${!repairMode && options.repairCmd ? ` (--repair-cmd skipped: ${llmRepair.reason})` : ""}`,
    );
    console.log(`wasm: ${report.corpus.wasm} (${wasmBytes.length} bytes)`);
    console.log("");
    console.log("First-shot compile acceptance:");
    console.log(`  overall: ${formatRate(acceptedResults.length, results.length)}`);
    console.log(
      `  expected in-subset: ${formatRate(summary.expectedAccepted.accepted, summary.expectedAccepted.tasks)}`,
    );
    for (const category of categoryOrder) {
      const stats = categories[category];
      console.log(
        `  ${category}: ${formatRate(stats.firstShotAccepted, stats.tasks)} compile, ${formatRate(stats.executionCorrect, stats.executionChecked)} execution`,
      );
    }
    console.log("");
    console.log(`Execution correctness (accepted tasks): ${formatRate(executionCorrect, expectedAccepted.length)}`);
    console.log(
      `Diagnostic quality (rejected scripts): ${formatRate(diagnosticPassed, diagnosticChecks.length)}`,
    );
    console.log(`Reference repairs (paired offline scripts): ${formatRate(repairsPassed, repairsChecked)}`);
    if (repairMode) {
      console.log(
        `LLM repair (--repair-cmd): ${formatRate(llmRepair.executionCorrect, llmRepair.attempted)} compiled+correct (${formatRate(llmRepair.compiled, llmRepair.attempted)} compiled)`,
      );
    } else {
      console.log(`LLM repair: skipped (${llmRepair.reason})`);
    }
    console.log("");
    console.log("Top allow-list/API friction points:");
    if (friction.length === 0) {
      console.log("  (none)");
    } else {
      for (const entry of friction) {
        console.log(
          `  ${entry.rank}. ${entry.code}: ${entry.messagePrefix} — ${entry.count} task(s) [${entry.tasks.join(", ")}]`,
        );
      }
    }
    if (failures.length > 0) {
      console.log("");
      console.log("Failures:");
      for (const failure of failures) {
        console.log(`  - ${failure}`);
      }
    }
    console.log("");
    console.log(failures.length === 0 ? "OK" : "FAILED");
  }

  return failures.length === 0 ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`eval-codemode: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    process.exitCode = 1;
  });
