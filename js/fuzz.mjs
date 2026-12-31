#!/usr/bin/env node
// Deterministic, seedable mutating fuzzer for the blood-effect Wasm ABI and VM.
// Zero dependencies; run with: node js/fuzz.mjs --seed 1 --iters 500
//
// Targets the raw `blood_effect_dispatch` ABI (compile, step, resume, drop):
//   - grammar-mutated Effect/TS source programs from fixtures/effect4 and fixtures/reject
//   - mutated JSON envelopes (wrong types, missing/extra/duplicate keys, extreme limits,
//     malformed/truncated JSON, invalid UTF-8 byte sequences)
//   - deep/wide/escaped wire result trees for `resume`
//   - handle lifecycle and response buffer ABI probes
//
// On any invariant violation it prints the seed, iteration, failing input (raw JSON text
// or base64 for invalid UTF-8) and a ready-to-paste --replay command.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const defaultWasmPath = path.join(repoRoot, "target", "blood_effect.wasm");

const encoder = new TextEncoder();
const fatalDecoder = new TextDecoder("utf-8", { fatal: true });
const lenientDecoder = new TextDecoder("utf-8");

const TIGHT_LIMITS = {
  fuel: 500,
  max_memory_bytes: 262144,
  max_fibers: 8,
  max_tool_calls: 8,
  max_call_depth: 16,
};

const VALID_STATUSES = new Set([
  "done",
  "failed",
  "rejected",
  "limit_exceeded",
  "need_tools",
]);

const EPOCH_ITERS = 100;
// A single default-limits step can legitimately burn 10M fuel and expand the
// Wasm heap by ~8.5 MiB (e.g. an unbounded repeat that ends in limit_exceeded).
// Keep epochs well above that; the dedicated compile/drop leak probe below
// catches per-operation leaks with a much tighter bound.
const MAX_EPOCH_GROWTH = 64 * 1024 * 1024;
const LEAK_PROBE_CYCLES = 64;
const LEAK_PROBE_MAX_GROWTH = 1 * 1024 * 1024;

const SUCCEED_SOURCE = 'import { Effect } from "effect"\nEffect.succeed(1)';
const FAIL_SOURCE = 'import { Effect } from "effect"\nEffect.fail("boom")';
const TOOL_SOURCE_A =
  'import { Effect } from "effect"\nimport { search } from "tools"\nEffect.gen(function* () {\n    const r = yield* search("x")\n    return r\n})';
const TOOL_SOURCE_B =
  'import { Effect, Console } from "effect"\nimport { search } from "tools"\nEffect.gen(function* () {\n    yield* Console.log("before")\n    const a = yield* search("alpha")\n    yield* Console.log("after")\n    return a\n})';

const LIVENESS_COMPILE_TEXT = JSON.stringify({
  v: 1,
  op: "compile",
  source: SUCCEED_SOURCE,
  registry: { services: [], tools: [] },
});
const LIVENESS_COMPILE_BYTES = encoder.encode(LIVENESS_COMPILE_TEXT);

class FuzzFailure extends Error {
  constructor(invariant, detail, extra = {}) {
    super(`${invariant}: ${detail}`);
    this.name = "FuzzFailure";
    this.invariant = invariant;
    this.detail = detail;
    if (extra.request) this.request = extra.request;
    if (extra.stack) this.stack = extra.stack;
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function usage() {
  return `Usage: node js/fuzz.mjs [options]

Options:
  --seed <n>              PRNG seed (non-negative 32-bit integer, default 1)
  --iters <n>             Iterations to run (default 500)
  --max-ms <n>            Optional wall-clock budget in milliseconds
  --replay <path|json>    Replay a failing iteration or raw request(s)
  --wasm <path>           Wasm artifact (default: target/blood_effect.wasm,
                          override with BLOOD_EFFECT_WASM)
  -h, --help              Show this help
`;
}

function parseArgs(argv) {
  const out = {
    seed: 1,
    iters: 500,
    maxMs: undefined,
    replay: undefined,
    wasm: undefined,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      out.help = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      throw new Error(`unexpected argument: ${arg}`);
    }
    let key;
    let value;
    const eq = arg.indexOf("=");
    if (eq > 0) {
      key = arg.slice(2, eq);
      value = arg.slice(eq + 1);
    } else {
      key = arg.slice(2);
      if (i + 1 >= argv.length) {
        throw new Error(`missing value for --${key}`);
      }
      i += 1;
      value = argv[i];
    }
    if (key === "seed") {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) {
        throw new Error(`--seed must be an integer in [0, 4294967295], got ${value}`);
      }
      out.seed = n;
    } else if (key === "iters") {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0) {
        throw new Error(`--iters must be a non-negative integer, got ${value}`);
      }
      out.iters = n;
    } else if (key === "max-ms") {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`--max-ms must be a positive number, got ${value}`);
      }
      out.maxMs = n;
    } else if (key === "replay") {
      out.replay = value;
    } else if (key === "wasm") {
      out.wasm = value;
    } else {
      throw new Error(`unknown option: --${key}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// PRNG + deterministic helpers
// ---------------------------------------------------------------------------

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeRng(seed) {
  const next = mulberry32(seed);
  const rng = {
    next,
    int(n) {
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`rng.int requires positive integer, got ${n}`);
      }
      return Math.floor(next() * n);
    },
    chance(p) {
      return next() < p;
    },
    pick(arr) {
      return arr[Math.floor(next() * arr.length)];
    },
    shuffle(arr) {
      for (let i = arr.length - 1; i > 0; i -= 1) {
        const j = Math.floor(next() * (i + 1));
        const tmp = arr[i];
        arr[i] = arr[j];
        arr[j] = tmp;
      }
      return arr;
    },
  };
  return rng;
}

// ---------------------------------------------------------------------------
// Small byte/text helpers
// ---------------------------------------------------------------------------

const INVALID_UTF8_SEQUENCES = [
  [0xff],
  [0xfe],
  [0x80],
  [0xbf],
  [0xc0, 0xaf],
  [0xc1, 0x81],
  [0xe0, 0x80, 0xaf],
  [0xed, 0xa0, 0x80],
  [0xed, 0xbf, 0xbf],
  [0xf4, 0x90, 0x80, 0x80],
  [0xf5, 0x80, 0x80, 0x80],
  [0xc2],
  [0xe2, 0x28, 0xa1],
  [0xf0, 0x9f],
];

function injectInvalidUtf8(bytes, rng) {
  const seq = rng.pick(INVALID_UTF8_SEQUENCES);
  const pos = bytes.length === 0 ? 0 : rng.int(bytes.length + 1);
  const out = new Uint8Array(bytes.length + seq.length);
  out.set(bytes.subarray(0, pos), 0);
  out.set(seq, pos);
  out.set(bytes.subarray(pos), pos + seq.length);
  return out;
}

function insertBytesAtAnchor(bytes, anchorText, offset, seq) {
  const needle = encoder.encode(anchorText);
  let found = -1;
  outer: for (let i = 0; i + needle.length <= bytes.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (bytes[i + j] !== needle[j]) {
        continue outer;
      }
    }
    found = i;
    break;
  }
  const pos = found >= 0 ? Math.min(bytes.length, found + needle.length + offset) : Math.min(bytes.length, offset);
  const out = new Uint8Array(bytes.length + seq.length);
  out.set(bytes.subarray(0, pos), 0);
  out.set(seq, pos);
  out.set(bytes.subarray(pos), pos + seq.length);
  return out;
}

function bytesToBase64(bytes) {
  return Buffer.from(bytes).toString("base64");
}

function base64ToBytes(text) {
  return new Uint8Array(Buffer.from(text, "base64"));
}

function isValidUtf8(bytes) {
  try {
    fatalDecoder.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function truncateText(text, max = 600) {
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, max)}...(${text.length} chars)`;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function describeInput(bytes, label = "request") {
  if (isValidUtf8(bytes)) {
    const text = lenientDecoder.decode(bytes);
    return {
      label,
      encoding: "json",
      data: text,
      display: text,
      descriptor: { encoding: "json", data: text },
    };
  }
  const b64 = bytesToBase64(bytes);
  return {
    label,
    encoding: "base64",
    data: b64,
    display: b64,
    descriptor: { encoding: "base64", data: b64 },
  };
}

function decodeReplayDescriptor(value) {
  if (typeof value === "string") {
    return encoder.encode(value);
  }
  if (value && typeof value === "object") {
    if (value.encoding === "base64") {
      if (typeof value.data !== "string") {
        throw new Error("replay base64 descriptor missing data");
      }
      return base64ToBytes(value.data);
    }
    if (value.encoding === "json" || value.encoding === "utf8" || value.encoding === undefined) {
      if (typeof value.data !== "string") {
        throw new Error("replay JSON descriptor missing data");
      }
      return encoder.encode(value.data);
    }
    if (typeof value.base64 === "string") {
      return base64ToBytes(value.base64);
    }
    if (typeof value.request === "string") {
      return encoder.encode(value.request);
    }
  }
  throw new Error("unrecognized replay input descriptor");
}

// ---------------------------------------------------------------------------
// Corpus loading
// ---------------------------------------------------------------------------

function loadCorpus() {
  const manifestPath = path.join(repoRoot, "fixtures", "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const registryByPath = new Map();
  for (const entry of manifest.fixtures ?? []) {
    registryByPath.set(entry.path, entry.registry ?? { services: [], tools: [] });
  }
  for (const entry of manifest.rejects ?? []) {
    registryByPath.set(entry.path, entry.registry ?? { services: [], tools: [] });
  }
  const files = [];
  for (const dir of ["fixtures/effect4", "fixtures/reject"]) {
    const fullDir = path.join(repoRoot, dir);
    if (!existsSync(fullDir)) {
      continue;
    }
    const names = readdirSync(fullDir).filter((name) => name.endsWith(".ts")).sort();
    for (const name of names) {
      const rel = `${dir}/${name}`;
      const source = readFileSync(path.join(repoRoot, rel), "utf8");
      const registry = registryByPath.get(rel) ?? { services: [], tools: [] };
      files.push({ path: rel, source, registry, reject: dir === "fixtures/reject" });
    }
  }
  const services = [];
  const tools = [];
  const addUnique = (list, value) => {
    const name = typeof value === "string" ? value : value && typeof value === "object" ? value.name : undefined;
    if (typeof name === "string" && !list.includes(name)) {
      list.push(name);
    }
  };
  for (const entry of [...(manifest.fixtures ?? []), ...(manifest.rejects ?? [])]) {
    for (const service of entry.registry?.services ?? []) {
      addUnique(services, service);
    }
    for (const tool of entry.registry?.tools ?? []) {
      addUnique(tools, tool);
    }
  }
  for (const service of ["Console.log", "Clock.now"]) {
    addUnique(services, service);
  }
  for (const tool of ["search", "fetchItem", "slow", "probe", "echo", "take", "flaky"]) {
    addUnique(tools, tool);
  }
  const unionRegistry = {
    services,
    tools: tools.map((name) => ({ name })),
  };
  return { files, unionRegistry };
}

// ---------------------------------------------------------------------------
// Request builders
// ---------------------------------------------------------------------------

function compileRequestText(source, registry) {
  const services = (registry && registry.services) || [];
  const tools = ((registry && registry.tools) || []).map((tool) =>
    typeof tool === "string" ? { name: tool } : tool,
  );
  return JSON.stringify({
    v: 1,
    op: "compile",
    source,
    registry: { services, tools },
  });
}

function stringifyLimits(limits) {
  const parts = [];
  for (const [key, value] of Object.entries(limits)) {
    const raw = typeof value === "bigint" ? value.toString() : JSON.stringify(value);
    parts.push(`${JSON.stringify(key)}:${raw}`);
  }
  return `{${parts.join(",")}}`;
}

function stepRequestText(handleText, limits) {
  const limitsPart = limits === undefined ? "" : `,"limits":${stringifyLimits(limits)}`;
  return `{"v":1,"op":"step","handle":${handleText}${limitsPart}}`;
}

function resumeRequestText(handleText, resultsText) {
  return `{"v":1,"op":"resume","handle":${handleText},"results":${resultsText}}`;
}

function dropRequestText(handleText) {
  return `{"v":1,"op":"drop","handle":${handleText}}`;
}

// ---------------------------------------------------------------------------
// Protocol response validation and handle extraction
// ---------------------------------------------------------------------------

function validateProtocolResponse(obj) {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    return "response must be a JSON object";
  }
  if (!Object.prototype.hasOwnProperty.call(obj, "v") || obj.v !== 1) {
    return `response must include v: 1 (got ${JSON.stringify(obj.v)})`;
  }
  const hasOk = typeof obj.ok === "boolean";
  const validStatus = typeof obj.status === "string" && VALID_STATUSES.has(obj.status);
  if (!hasOk && !validStatus) {
    return `response must include an ok boolean or a valid status (got ${JSON.stringify(obj.status)})`;
  }
  if (hasOk && validStatus) {
    return "response must not include both ok and status";
  }
  if (validStatus) {
    if (obj.status === "done" && !("value" in obj)) {
      return "done response missing value";
    }
    if (obj.status === "failed" && !("error" in obj)) {
      return "failed response missing error";
    }
    if (
      obj.status === "rejected" &&
      (obj.error === null || typeof obj.error !== "object" || Array.isArray(obj.error))
    ) {
      return "rejected response missing error diagnostic object";
    }
    if (obj.status === "limit_exceeded" && typeof obj.limit !== "string") {
      return "limit_exceeded response missing limit string";
    }
    if (obj.status === "need_tools" && !Array.isArray(obj.batch)) {
      return "need_tools response missing batch array";
    }
  }
  if (obj.ok === false && !("error" in obj)) {
    return "ok:false response missing error";
  }
  if ("logs" in obj && !Array.isArray(obj.logs)) {
    return "logs must be a JSON array";
  }
  return null;
}

function extractCompileHandle(responseText, json) {
  if (json && json.ok === true) {
    const match = /"handle":([0-9]+)/.exec(responseText);
    if (!match) {
      throw new FuzzFailure(
        "compile_missing_handle",
        `compile reported ok:true without a numeric handle: ${truncateText(responseText)}`,
      );
    }
    return match[1];
  }
  return null;
}

function extractCallIds(responseText) {
  try {
    const parsed = JSON.parse(responseText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const batch = parsed.batch;
      if (!Array.isArray(batch)) {
        return [];
      }
      const ids = [];
      for (const item of batch) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          continue;
        }
        const raw = item.call_id;
        if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) {
          ids.push(String(raw));
        } else if (typeof raw === "string" && /^[0-9]+$/.test(raw)) {
          ids.push(raw);
        }
      }
      return ids;
    }
  } catch {
    // Fall back to a conservative scan only for malformed JSON responses.
  }
  const ids = [];
  const re = /(?<!\\)"call_id"\s*:\s*([0-9]+)/g;
  let match;
  while ((match = re.exec(responseText)) !== null) {
    ids.push(match[1]);
  }
  return ids;
}

// ---------------------------------------------------------------------------
// Wasm session (raw ABI driver)
// ---------------------------------------------------------------------------

function wrapWasmError(label, error) {
  if (error instanceof FuzzFailure) {
    return error;
  }
  const name = error && error.name ? error.name : "Error";
  const message = error && error.message ? error.message : String(error);
  const invariant = name === "RuntimeError" ? "wasm_trap" : "wasm_call_error";
  return new FuzzFailure(invariant, `${label}: ${name}: ${message}`, {
    stack: error && error.stack ? error.stack : undefined,
  });
}

class WasmSession {
  constructor(module, onMemory) {
    this.instance = new WebAssembly.Instance(module, {});
    this.exports = this.instance.exports;
    if (typeof this.exports.__wasm_call_ctors === "function") {
      this.exports.__wasm_call_ctors();
    }
    this.onMemory = onMemory;
    const version = this.exports.blood_effect_abi_version() >>> 0;
    if (version !== 1) {
      throw new FuzzFailure("abi_version", `blood_effect_abi_version returned ${version}, expected 1`);
    }
  }

  memoryBytes() {
    return this.exports.memory.buffer.byteLength;
  }

  call(fn, label) {
    try {
      return fn();
    } catch (error) {
      throw wrapWasmError(label, error);
    }
  }

  noteMemory() {
    if (this.onMemory) {
      this.onMemory(this.memoryBytes());
    }
  }

  dispatch(bytes, options = {}) {
    const exp = this.exports;
    const len = bytes.length;
    let requestPtr = 0;
    let dispatchError = null;
    let rawHandle;

    if (len > 0) {
      try {
        requestPtr = this.call(() => exp.blood_alloc(len, 16), "blood_alloc(request)") >>> 0;
        if (requestPtr === 0) {
          throw new FuzzFailure("blood_alloc_failed", `blood_alloc(${len}, 16) returned 0`);
        }
        new Uint8Array(exp.memory.buffer, requestPtr, len).set(bytes);
      } catch (error) {
        dispatchError = error;
      }
    }
    if (!dispatchError) {
      try {
        rawHandle = this.call(
          () => exp.blood_effect_dispatch(requestPtr, len),
          "blood_effect_dispatch",
        );
      } catch (error) {
        dispatchError = error;
      }
    }
    if (requestPtr !== 0) {
      try {
        exp.blood_free(requestPtr, len);
      } catch (error) {
        if (!dispatchError) {
          dispatchError = wrapWasmError("blood_free(request)", error);
        }
      }
    }
    if (dispatchError) {
      try {
        this.noteMemory();
      } catch {
        // Preserve the dispatch error rather than replacing it with a memory guard error.
      }
      throw dispatchError;
    }
    if (typeof rawHandle !== "bigint") {
      throw new FuzzFailure(
        "dispatch_handle_type",
        `blood_effect_dispatch returned ${typeof rawHandle} (${String(rawHandle)}), expected bigint u64`,
      );
    }
    if (rawHandle === 0n) {
      throw new FuzzFailure(
        "dispatch_zero_handle",
        "blood_effect_dispatch returned handle 0 (response staging failed)",
      );
    }

    const responseHandle = rawHandle;
    let responseLen = 0;
    let outPtr = 0;
    let result = null;
    let error = null;

    try {
      responseLen = this.call(
        () => exp.blood_effect_response_len(responseHandle),
        "blood_effect_response_len",
      ) >>> 0;
      if (responseLen === 0) {
        throw new FuzzFailure(
          "response_len_zero",
          `blood_effect_response_len(${responseHandle}) returned 0 for a fresh response handle`,
        );
      }
      if (options.smallCopyProbe && responseLen > 1) {
        const smallSize = Math.min(8, responseLen - 1);
        let smallPtr = 0;
        try {
          smallPtr = this.call(() => exp.blood_alloc(smallSize, 16), "blood_alloc(small)") >>> 0;
          if (smallPtr === 0) {
            throw new FuzzFailure("blood_alloc_failed", `blood_alloc(${smallSize}, 16) returned 0`);
          }
          const smallCopied = this.call(
            () => exp.blood_effect_response_copy(responseHandle, smallPtr, smallSize),
            "blood_effect_response_copy(small)",
          ) >>> 0;
          if (smallCopied !== responseLen) {
            throw new FuzzFailure(
              "response_copy_small_length",
              `response_copy with too-small buffer (${smallSize}) returned ${smallCopied}, expected required length ${responseLen}`,
            );
          }
        } finally {
          if (smallPtr !== 0) {
            try {
              exp.blood_free(smallPtr, smallSize);
            } catch {
              // Ignore cleanup failure; primary error or later checks surface it.
            }
          }
        }
      }

      outPtr = this.call(() => exp.blood_alloc(responseLen, 16), "blood_alloc(response)") >>> 0;
      if (outPtr === 0) {
        throw new FuzzFailure("blood_alloc_failed", `blood_alloc(${responseLen}, 16) returned 0`);
      }
      const copied = this.call(
        () => exp.blood_effect_response_copy(responseHandle, outPtr, responseLen),
        "blood_effect_response_copy",
      ) >>> 0;
      if (copied !== responseLen) {
        throw new FuzzFailure(
          "response_copy_length",
          `response_copy returned ${copied}, expected response_len ${responseLen}`,
        );
      }
      const responseBytes = new Uint8Array(exp.memory.buffer, outPtr, copied).slice();

      const secondCopy = this.call(
        () => exp.blood_effect_response_copy(responseHandle, outPtr, responseLen),
        "blood_effect_response_copy(second)",
      ) >>> 0;
      if (secondCopy !== 0) {
        throw new FuzzFailure(
          "response_copy_after_consume",
          `response_copy after consumption returned ${secondCopy}, expected 0`,
        );
      }

      let responseText;
      try {
        responseText = fatalDecoder.decode(responseBytes);
      } catch (decodeError) {
        throw new FuzzFailure(
          "response_invalid_utf8",
          `response bytes are not valid UTF-8: ${decodeError.message}; hex=${Buffer.from(responseBytes).toString("hex")}`,
        );
      }
      let json;
      try {
        json = JSON.parse(responseText);
      } catch (parseError) {
        throw new FuzzFailure(
          "response_invalid_json",
          `response is not valid JSON: ${parseError.message}; text=${truncateText(responseText)}`,
        );
      }
      const shapeError = validateProtocolResponse(json);
      if (shapeError) {
        throw new FuzzFailure(
          "response_shape",
          `${shapeError}; text=${truncateText(responseText)}`,
        );
      }
      result = { json, responseText, responseBytes, responseHandle, responseLen };
    } catch (caught) {
      error = caught;
    }

    if (outPtr !== 0) {
      try {
        exp.blood_free(outPtr, responseLen);
      } catch (cleanupError) {
        if (!error) {
          error = wrapWasmError("blood_free(response)", cleanupError);
        }
      }
    }
    try {
      exp.blood_effect_response_free(responseHandle);
    } catch (freeError) {
      if (!error) {
        error = wrapWasmError("blood_effect_response_free", freeError);
      }
    }
    if (!error) {
      try {
        const afterFree = exp.blood_effect_response_len(responseHandle) >>> 0;
        if (afterFree !== 0) {
          error = new FuzzFailure(
            "response_free_len",
            `blood_effect_response_len after response_free returned ${afterFree}, expected 0`,
          );
        }
      } catch (lenError) {
        error = wrapWasmError("blood_effect_response_len(after free)", lenError);
      }
    }
    try {
      this.noteMemory();
    } catch (memoryError) {
      if (!error) {
        error = memoryError;
      }
    }
    if (error) {
      throw error;
    }
    return result;
  }
}

// ---------------------------------------------------------------------------
// Mutation pools
// ---------------------------------------------------------------------------

const UNICODE_POOL = [
  "é",
  "世界",
  "🚀",
  "𝄞",
  "\u{10FFFF}",
  "\u200d",
  "\u200b",
  "\u202e",
  "\u0301",
  "\ud800",
  "\udfff",
  "\u0000",
  "\u007f",
  "\u0080",
  "\ufeff",
  "😀👨‍👩‍👧‍👦",
  "\u2066",
  "\uffff",
];

const TOKEN_SWAP_PAIRS = [
  ["===", "!=="],
  ["===", "=="],
  ["!==", "!="],
  ["&&", "||"],
  ["+", "-"],
  ["-", "+"],
  ["*", "/"],
  ["/", "*"],
  ["<", ">"],
  ["<=", ">="],
  [">", "<"],
  ["true", "false"],
  ["false", "true"],
  ["null", "undefined"],
  ["const", "let"],
  ["let", "const"],
  ["return", "yield*"],
  ["yield*", "return"],
  ["break", "continue"],
  ["continue", "break"],
  ["Effect.succeed", "Effect.fail"],
  ["Effect.fail", "Effect.succeed"],
  ["Effect.map", "Effect.flatMap"],
  ["Effect.flatMap", "Effect.andThen"],
  ["Effect.andThen", "Effect.map"],
  ["Ref.make", "Ref.get"],
  ["Ref.get", "Ref.set"],
  ["Ref.update", "Ref.set"],
  ["Ref.set", "Ref.update"],
  ["Fiber.fork", "Fiber.join"],
  ["Fiber.join", "Fiber.interrupt"],
  ["Fiber.interrupt", "Fiber.join"],
  ["Schedule.recurs", "Schedule.spaced"],
  ["Schedule.spaced", "Schedule.recurs"],
  ["Schedule.exponential", "Schedule.recurs"],
  ["Schema.String", "Schema.Int"],
  ["Schema.Int", "Schema.Number"],
  ["Schema.Number", "Schema.Boolean"],
  ["Schema.Boolean", "Schema.String"],
  ["Schema.Struct", "Schema.optional"],
  ["Schema.optional", "Schema.Struct"],
  ["Effect.all", "Effect.race"],
  ["Effect.race", "Effect.forEach"],
  ["Effect.forEach", "Effect.all"],
  ["Effect.timeout", "Effect.sleep"],
  ["Effect.sleep", "Effect.timeout"],
  ["Effect.gen", "Effect.suspend"],
  ["Console.log", "Clock.now"],
  ["Clock.now", "Console.log"],
  ["search", "fetchItem"],
  ["fetchItem", "search"],
  ["effect", "tools"],
  ["tools", "effect"],
  ["function*", "function"],
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
  [";", ""],
  ['"', "'"],
  ["1", "0"],
  ["0", "1"],
  ["2", "999999999999999999999999999999999"],
  ["42", "NaN"],
  ["42", "1e309"],
  ["undefined", "0 / 0"],
];

const GEN_SNIPPETS = [
  "yield* Effect.succeed(1)",
  "yield* Effect.fail(\"fuzz\")",
  "const __fuzz_f = yield* Fiber.fork(Effect.succeed(1))",
  "yield* Fiber.join(yield* Fiber.fork(Effect.succeed(2)))",
  "const __fuzz_r = yield* Ref.make(0)",
  "yield* Ref.update(__fuzz_r, (x) => x + 1)",
  "yield* Ref.set(__fuzz_r, 99)",
  "const __fuzz_x = yield* Ref.get(__fuzz_r)",
  "const __fuzz_s = Schema.Struct({ name: Schema.String, age: Schema.Int })",
  "yield* Schema.decode(__fuzz_s, \"{\\\"name\\\":\\\"a\\\",\\\"age\\\":1}\")",
  "yield* Effect.catchAll(Effect.fail(\"x\"), (e) => Effect.succeed(e))",
  "yield* Effect.orElse(Effect.fail(\"x\"), () => Effect.succeed(1))",
  "yield* Effect.retry(Effect.succeed(1), Schedule.recurs(2))",
  "yield* Effect.repeat(Effect.succeed(1), Schedule.spaced(5))",
  "yield* Effect.race(Effect.sleep(5), Effect.succeed(1))",
  "yield* Effect.timeout(Effect.succeed(1), 5)",
  "yield* Effect.all([Effect.succeed(1), Effect.succeed(2)], { concurrency: 2 })",
  "yield* Effect.forEach([1, 2], (x) => Effect.succeed(x), { concurrency: 2 })",
  "yield* search({ q: \"mutated\" })",
  "yield* fetchItem({ key: \"k\" })",
  "for (const __fuzz_i of [1, 2, 3]) { yield* Effect.succeed(__fuzz_i) }",
  "if (true) { yield* Effect.succeed(1) } else { yield* Effect.fail(\"n\") }",
  "const __fuzz_u = \"🚀𝄞世界\\u{10FFFF}\"",
  `const __fuzz_long = "${"a".repeat(64)}"`,
];

const TOP_SNIPPETS = [
  "const __fuzz_top = 1",
  `const __fuzz_ident_${"x".repeat(80)} = 2`,
  "const __fuzz_str = \"café 🚀 世界\"",
  "function __fuzz_fn() { return 1 }",
  "/* fuzz comment 🚀 */",
];

// ---------------------------------------------------------------------------
// Source mutation generators
// ---------------------------------------------------------------------------

function replaceRandomOccurrence(src, from, to, rng) {
  if (!from) {
    return src;
  }
  const positions = [];
  let idx = src.indexOf(from);
  while (idx >= 0 && positions.length < 256) {
    positions.push(idx);
    idx = src.indexOf(from, idx + from.length);
  }
  if (positions.length === 0) {
    return src;
  }
  const pos = rng.pick(positions);
  return src.slice(0, pos) + to + src.slice(pos + from.length);
}

function tokenSwapMutate(src, rng) {
  const pair = rng.pick(TOKEN_SWAP_PAIRS);
  let out = replaceRandomOccurrence(src, pair[0], pair[1], rng);
  if (out === src) {
    out = replaceRandomOccurrence(src, pair[1], pair[0], rng);
  }
  return out;
}

function spliceMutate(src, rng) {
  if (src.length < 4) {
    return src + "\n" + rng.pick(GEN_SNIPPETS);
  }
  const op = rng.int(5);
  const a = rng.int(src.length);
  const span = Math.min(src.length - a, 1 + rng.int(Math.max(1, Math.floor(src.length / 3))));
  const b = a + span;
  if (op === 0) {
    return src.slice(0, a) + src.slice(b);
  }
  if (op === 1) {
    const chunk = src.slice(a, b);
    return src.slice(0, a) + chunk + chunk + src.slice(b);
  }
  if (op === 2) {
    return src.slice(0, a) + "\n" + rng.pick(GEN_SNIPPETS) + "\n" + src.slice(a);
  }
  if (op === 3) {
    return src.slice(0, a) + src.slice(b) + src.slice(a, b);
  }
  return rng.pick(TOP_SNIPPETS) + "\n" + src;
}

function repeatNestingMutate(src, rng) {
  let out = src;
  const times = 1 + rng.int(3);
  for (let t = 0; t < times; t += 1) {
    const marker = "export default ";
    const idx = out.indexOf(marker);
    if (idx < 0) {
      out = `export default Effect.gen(function* () {\n    return yield* (${out.trim()})\n})`;
      continue;
    }
    const prefix = out.slice(0, idx + marker.length);
    const expr = out.slice(idx + marker.length).trim();
    out = `${prefix}Effect.gen(function* () {\n    return yield* (${expr})\n})`;
  }
  return out;
}

function injectSnippetMutate(src, rng) {
  const markers = ["function* () {", "function*() {"];
  const marker = rng.pick(markers);
  const idx = src.indexOf(marker);
  const snippet = rng.pick(GEN_SNIPPETS);
  if (idx >= 0) {
    const pos = idx + marker.length;
    return src.slice(0, pos) + "\n    " + snippet + "\n" + src.slice(pos);
  }
  const lines = src.split("\n");
  let insertAt = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trimStart().startsWith("import ")) {
      insertAt = i + 1;
    }
  }
  lines.splice(insertAt, 0, rng.pick(TOP_SNIPPETS));
  return lines.join("\n");
}

function unicodeMutate(src, rng) {
  const ch = rng.pick(UNICODE_POOL);
  if (rng.chance(0.5)) {
    const pos = src.length === 0 ? 0 : rng.int(src.length + 1);
    return src.slice(0, pos) + ch + src.slice(pos);
  }
  const replaceTarget = rng.pick(["a", "x", "1", "café", '"a"', "Effect"]);
  const replaced = replaceRandomOccurrence(src, replaceTarget, ch, rng);
  if (replaced !== src) {
    return replaced;
  }
  return src + ch;
}

function longIdentifierMutate(src, rng) {
  const idRe = /[A-Za-z_][A-Za-z0-9_]*/g;
  const matches = [];
  let m;
  while ((m = idRe.exec(src)) !== null) {
    matches.push({ text: m[0], index: m.index });
  }
  if (matches.length === 0) {
    return src;
  }
  const target = rng.pick(matches);
  const suffix = "_" + "x".repeat(rng.pick([8, 32, 64, 128, 256, 512]));
  return src.slice(0, target.index) + target.text + suffix + src.slice(target.index + target.text.length);
}

function corruptSourceText(src, rng) {
  const op = rng.int(7);
  if (op === 0 && src.length > 2) {
    return src.slice(0, 1 + rng.int(src.length - 1));
  }
  if (op === 1) {
    return src + "\n" + rng.pick([
      "while (true) {}",
      "try { } catch (e) { }",
      "async function f() { return await 1 }",
      "export default Effect.succeed(1 == 1)",
      "const o = { __proto__: null }",
    ]);
  }
  if (op === 2) {
    const pos = rng.int(src.length + 1);
    return src.slice(0, pos) + rng.pick(["\u0000", "{", "}", "(", ")", "[", "]", "`", "/*"]) + src.slice(pos);
  }
  if (op === 3) {
    return src + "/* unterminated";
  }
  if (op === 4) {
    return src + "\n" + rng.pick(UNICODE_POOL);
  }
  if (op === 5) {
    return src.replace(/\)/g, "(");
  }
  return src + " ".repeat(rng.pick([1, 64, 1024]));
}

function mutateSourceProgram(rng, baseSource) {
  let out = baseSource;
  const mutations = rng.pick([0, 0, 1, 1, 1, 2, 2, 3, 4]);
  for (let i = 0; i < mutations; i += 1) {
    const roll = rng.next();
    if (roll < 0.22) {
      out = tokenSwapMutate(out, rng);
    } else if (roll < 0.42) {
      out = spliceMutate(out, rng);
    } else if (roll < 0.55) {
      out = repeatNestingMutate(out, rng);
    } else if (roll < 0.75) {
      out = injectSnippetMutate(out, rng);
    } else if (roll < 0.86) {
      out = unicodeMutate(out, rng);
    } else if (roll < 0.94) {
      out = longIdentifierMutate(out, rng);
    } else {
      out = corruptSourceText(out, rng);
    }
    if (out.length > 60000) {
      out = out.slice(0, 60000);
    }
  }
  return out;
}

function genExtremeSource(rng) {
  const kind = rng.int(7);
  const n = rng.pick([0, 1, 2, 3, 8, 15, 16, 31, 32, 40, 49, 50, 51, 63, 64, 65, 100, 128, 200, 500, 1000]);
  if (kind === 0) {
    const id = "a".repeat(Math.max(1, n));
    return `import { Effect } from "effect"\nconst ${id} = ${n}\nexport default Effect.succeed(${id})`;
  }
  if (kind === 1) {
    const count = Math.min(n, 400);
    return `import { Effect } from "effect"\nexport default Effect.succeed(0${" + 1".repeat(count)})`;
  }
  if (kind === 2) {
    const count = Math.min(n, 400);
    return `import { Effect } from "effect"\nexport default Effect.succeed("x"${".trim()".repeat(count)})`;
  }
  if (kind === 3) {
    const d = Math.min(n, 160);
    return `import { Effect } from "effect"\nexport default Effect.succeed(${"[".repeat(d)}1${"]".repeat(d)})`;
  }
  if (kind === 4) {
    const count = Math.min(1 + n, 120);
    const pieces = [];
    const rawPool = ["é", "🚀", "𝄞", "世界", "\ud800", "\udfff", "\u0000", "a", "\n", "\"", "\\", "\u{10FFFF}"];
    for (let i = 0; i < count; i += 1) {
      pieces.push(rng.pick(rawPool));
    }
    const body = pieces.join("");
    return `import { Effect } from "effect"\nexport default Effect.succeed(${JSON.stringify(body)})`;
  }
  if (kind === 5) {
    const q = "q".repeat(Math.min(1 + n, 200));
    return [
      'import { Effect, Ref, Fiber, Schedule, Schema, Console, Clock } from "effect"',
      'import { search, fetchItem } from "tools"',
      "",
      "export default Effect.gen(function* () {",
      "    const r = yield* Ref.make(0)",
      `    const f = yield* Fiber.fork(Effect.sleep(${n}))`,
      `    const x = yield* search(${JSON.stringify(q)})`,
      "    yield* Fiber.interrupt(f)",
      "    yield* Ref.update(r, (v) => v + 1)",
      `    const v = yield* Effect.retry(Effect.succeed(x), Schedule.recurs(${Math.min(n, 50)}))`,
      "    const S = Schema.Struct({ name: Schema.String, age: Schema.Int, score: Schema.Number, active: Schema.Boolean, tag: Schema.optional(Schema.String) })",
      "    return { saved: S, v, now: yield* Clock.now }",
      "})",
    ].join("\n");
  }
  let inner = `Effect.succeed(${n})`;
  const wraps = 1 + (n % 8);
  for (let i = 0; i < wraps; i += 1) {
    inner = `Effect.gen(function* () {\n    const v = yield* ${inner}\n    return v\n})`;
  }
  return `import { Effect, Schema } from "effect"\nexport default ${inner}`;
}

// ---------------------------------------------------------------------------
// JSON envelope and wire tree generators
// ---------------------------------------------------------------------------

const V_INVALID_POOL = [
  "0",
  "2",
  "-1",
  "1.5",
  '"1"',
  "null",
  "true",
  "false",
  "[]",
  "{}",
  "1e0",
  "01",
  "4294967296",
  "18446744073709551616",
];

const OP_INVALID_POOL = [
  '""',
  '"COMPILE"',
  '"step "',
  '"eval"',
  '"unknown"',
  '"__proto__"',
  '"toString"',
  "1",
  "null",
  "true",
  "[]",
  "{}",
];

const HANDLE_POOL = [
  "0",
  "1",
  "2",
  "-1",
  "-0",
  "1.5",
  "1.0",
  "1e3",
  '"1"',
  '"0"',
  '"18446744073709551615"',
  '"abc"',
  "null",
  "true",
  "false",
  "[]",
  "{}",
  "9007199254740993",
  "18446744073709551615",
  "18446744073709551616",
  "18446744073709551617",
  "999999999999999999999999999999",
  '{"$int":"1"}',
  '{"$int":"18446744073709551615"}',
  '{"$int":"18446744073709551616"}',
  '{"$int":"-1"}',
  '{"$int":42}',
  '{"$int":"1","x":2}',
  '{"$int":"1","$int":"2"}',
];

const LIMIT_VALUES = [
  "0",
  "-1",
  "1",
  "8",
  "16",
  "500",
  "262144",
  "4294967295",
  "4294967296",
  "9007199254740993",
  "18446744073709551615",
  "18446744073709551616",
  "1.5",
  "1.0",
  "1e3",
  "-0",
  '"500"',
  '"18446744073709551615"',
  "null",
  "true",
  "false",
  "[]",
  "{}",
  '{"$int":"500"}',
  '{"$int":"-1"}',
  '{"$int":"18446744073709551616"}',
];

const LIMIT_KEYS = [
  "fuel",
  "max_memory_bytes",
  "max_fibers",
  "max_tool_calls",
  "max_output_bytes",
  "max_call_depth",
];

const WIRE_STRINGS = [
  "",
  "a",
  "alpha",
  "café 🚀",
  "世界",
  "𝄞",
  "a".repeat(64),
  "a".repeat(512),
  "$obj",
  "$int",
  "$float",
  "__proto__",
  "\u0000",
  "\u001f",
  "\\",
  '"',
  "line\nbreak",
  "tab\tchar",
  "\ud800",
  "🚀👨‍👩‍👧‍👦",
];

const WIRE_NUMBERS = [
  "0",
  "-0",
  "1",
  "-1",
  "42",
  "1.5",
  "-1.5",
  "1e3",
  "1e-3",
  "1e308",
  "1e309",
  "-1e309",
  "9007199254740991",
  "9007199254740992",
  "-9007199254740992",
  "9223372036854775807",
  "-9223372036854775808",
  "9223372036854775808",
  "-9223372036854775809",
  "18446744073709551615",
  "18446744073709551616",
  "0.0000001",
  "1e-400",
  "3.141592653589793",
];

const INT_STRINGS = [
  "0",
  "1",
  "-1",
  "42",
  "9007199254740991",
  "9007199254740992",
  "9223372036854775807",
  "-9223372036854775808",
  "9223372036854775808",
  "-9223372036854775809",
  "18446744073709551615",
  "18446744073709551616",
  "999999999999999999999999999999999999",
  "",
  "+1",
  "01",
  "1.0",
  "1e3",
  " 42",
  "42 ",
  "0x10",
  "abc",
  "-",
  "--1",
  "🚀",
];

const FLOAT_TAGS = [
  "NaN",
  "Infinity",
  "-Infinity",
  "-0",
  "0",
  "1",
  "nan",
  "inf",
  "-inf",
  "+Infinity",
  "  NaN",
  "1.0",
  "",
  "🚀",
];

const WIRE_KEY_POOL = [
  "a",
  "b",
  "key",
  "name",
  "age",
  "x",
  "y",
  "0",
  "k-1",
  "$custom",
  "__proto__",
  "café 🚀",
  "世界",
  "$int",
  "$float",
  "$obj",
  "a".repeat(64),
];

function genLimitsText(rng, preferTight = false) {
  if (preferTight && rng.chance(0.65)) {
    return JSON.stringify(TIGHT_LIMITS);
  }
  const roll = rng.next();
  if (roll < 0.12) {
    return rng.pick(["null", "[]", '"tight"', "1", "true", "42"]);
  }
  const entries = [];
  const count = rng.chance(0.25) ? 0 : 1 + rng.int(LIMIT_KEYS.length);
  for (let i = 0; i < count; i += 1) {
    const key = rng.pick(LIMIT_KEYS);
    const value = rng.chance(0.4)
      ? rng.pick(LIMIT_VALUES)
      : JSON.stringify(TIGHT_LIMITS[key] ?? 500);
    entries.push(`${JSON.stringify(key)}:${value}`);
  }
  if (entries.length === 0 && rng.chance(0.6)) {
    entries.push(`"fuel":${rng.pick(LIMIT_VALUES)}`);
  }
  if (rng.chance(0.12)) {
    entries.push(`"${rng.pick(["extra", "unknown", "$x"])}":${rng.pick(["0", "null", '"x"', "[]", "{}"])}`);
  }
  if (entries.length > 0 && rng.chance(0.1)) {
    entries.push(`"fuel":${rng.pick(LIMIT_VALUES)}`);
  }
  return `{${entries.join(",")}}`;
}

function randomLimitsObject(rng) {
  const obj = {};
  for (const key of LIMIT_KEYS) {
    if (rng.chance(0.7)) {
      obj[key] = rng.pick([0, 1, 8, 16, 500, 262144, 4294967295, 4294967296, 9007199254740993n]);
    }
  }
  if (Object.keys(obj).length === 0) {
    obj.fuel = 500;
  }
  return obj;
}

function genRegistryText(rng) {
  const roll = rng.next();
  if (roll < 0.12) {
    return rng.pick(["null", "[]", '"registry"', "1", "true", "{}"]);
  }
  const services = [];
  const toolEntries = [];
  const svcCount = rng.pick([0, 0, 1, 2, 5, 10]);
  for (let i = 0; i < svcCount; i += 1) {
    if (rng.chance(0.8)) {
      services.push(JSON.stringify(rng.pick(["Console.log", "Clock.now", "", "x", "🚀"])));
    } else {
      services.push(rng.pick(["1", "null", "true", "[]", "{}"]));
    }
  }
  const toolCount = rng.pick([0, 0, 1, 2, 5]);
  for (let i = 0; i < toolCount; i += 1) {
    if (rng.chance(0.8)) {
      const name = JSON.stringify(rng.pick(["search", "fetchItem", "slow", "probe", "echo", "take", "search"]));
      const desc = rng.chance(0.3) ? `,"description":${JSON.stringify(rng.pick(["lookup", "", "🚀"]))}` : "";
      toolEntries.push(`{"name":${name}${desc}}`);
    } else {
      toolEntries.push(
        rng.pick([
          '"search"',
          "null",
          "1",
          "[]",
          "{}",
          '{"name":1}',
          '{"description":"x"}',
          '{"name":"x","extra":true}',
        ]),
      );
    }
  }
  let text = `{"services":[${services.join(",")}],"tools":[${toolEntries.join(",")}]}`;
  if (rng.chance(0.15)) {
    text = `${text.slice(0, -1)},"extra":${rng.pick(["1", "null", '"x"', "[]"])}}`;
  }
  if (rng.chance(0.08)) {
    text = `${text.slice(0, -1)},"services":[]}`;
  }
  return text;
}

function genCallIdText(rng) {
  return rng.pick([
    "0",
    "1",
    "2",
    "-1",
    "-0",
    "1.5",
    "1.0",
    '"1"',
    "null",
    "true",
    "false",
    "[]",
    "{}",
    "9007199254740993",
    "18446744073709551615",
    "18446744073709551616",
    '{"$int":"1"}',
    '{"$int":"18446744073709551616"}',
    '{"$int":"-1"}',
    '{"$int":"1","x":2}',
  ]);
}

const MALFORMED_JSON_LEAVES = [
  "NaN",
  "Infinity",
  "-Infinity",
  "undefined",
  "01",
  "+1",
  ".5",
  "1.",
  "1e",
  '"\\x"',
  '"\\uZZZZ"',
  '"\\u{1F600}"',
  '"\\uD800"',
  '"a\u0001b"',
  '"unterminated',
  "{\"$int\":}",
  "{\"$int\":\"42\"",
  "{\"$int\":\"42\",}",
  "{\"$float\":}",
  "{\"$obj\":}",
];

function genPrimitiveLeaf(rng, budget) {
  if (budget.allowMalformed && rng.chance(0.07)) {
    return rng.pick(MALFORMED_JSON_LEAVES);
  }
  const roll = rng.next();
  if (roll < 0.2) {
    return rng.pick(WIRE_NUMBERS);
  }
  if (roll < 0.3) {
    return rng.pick(["null", "true", "false"]);
  }
  return JSON.stringify(rng.pick(WIRE_STRINGS));
}

function genEscapeLeaf(rng, depth, budget) {
  const kind = rng.int(14);
  if (kind === 0) {
    return `{"$int":${JSON.stringify(rng.pick(INT_STRINGS))}}`;
  }
  if (kind === 1) {
    return `{"$int":${rng.pick(["42", "-1", "null", "true", "[]", "{}", "1e3", "1.0"])}}`;
  }
  if (kind === 2) {
    return `{"$int":${JSON.stringify(rng.pick(INT_STRINGS))},"x":${rng.pick(["0", "1", "null", '"y"'])}}`;
  }
  if (kind === 3) {
    return `{"$int":${JSON.stringify(rng.pick(INT_STRINGS))},"$int":${JSON.stringify(rng.pick(INT_STRINGS))}}`;
  }
  if (kind === 4) {
    return `{"$float":${JSON.stringify(rng.pick(FLOAT_TAGS))}}`;
  }
  if (kind === 5) {
    return `{"$float":${rng.pick(["NaN", "null", "1", "true", "[]", "{}"])}}`;
  }
  if (kind === 6) {
    return `{"$float":${JSON.stringify(rng.pick(FLOAT_TAGS))},"x":0}`;
  }
  if (kind === 7) {
    if (rng.chance(0.3)) {
      return `{"$obj":${rng.pick(["null", "1", "true", "[]", '"x"'])}}`;
    }
    const child = genWireNode(rng, Math.max(0, depth - 1), budget);
    return child.startsWith("{") ? `{"$obj":${child}}` : `{"$obj":{"v":${child}}}`;
  }
  if (kind === 8) {
    return '{"$obj":{"$int":"1"}}';
  }
  if (kind === 9) {
    return '{"$obj":{"a":1},"x":2}';
  }
  if (kind === 10) {
    return `{"${rng.pick(["$custom", "$weird", "$intx"])}":${rng.pick(["1", "null", '"x"', "[]", "{}"])}}`;
  }
  if (kind === 11) {
    return `{"$int":${JSON.stringify(rng.pick(INT_STRINGS))},}`;
  }
  if (kind === 12) {
    return rng.pick([
      '{"$int":}',
      '{"$int":"42"',
      '{"$float":"ND"}',
      '{"$obj":}',
      '{"$int":"42" "x":1}',
      '{"$int":"42",}',
    ]);
  }
  return `{"$float":"NaN","$float":${JSON.stringify(rng.pick(FLOAT_TAGS))}}`;
}

function genWireNode(rng, depth, budget) {
  if (depth <= 0 || budget.left <= 0 || rng.chance(0.45)) {
    return genPrimitiveLeaf(rng, budget);
  }
  budget.left -= 1;
  const roll = rng.next();
  if (roll < 0.24) {
    let width = rng.pick([0, 1, 2, 3, 8, 32, 100, 500]);
    width = Math.min(width, Math.max(0, budget.left));
    if (width === 0) {
      return "[]";
    }
    budget.left -= width;
    const parts = [];
    for (let i = 0; i < width; i += 1) {
      parts.push(genWireNode(rng, depth - 1, budget));
    }
    return `[${parts.join(",")}]`;
  }
  if (roll < 0.48) {
    const width = Math.min(
      rng.pick([0, 1, 2, 3, 8, 32, 100]),
      Math.max(0, budget.left),
    );
    if (width === 0) {
      return "{}";
    }
    budget.left -= width;
    const parts = [];
    let lastKey = null;
    for (let i = 0; i < width; i += 1) {
      const key =
        lastKey !== null && rng.chance(0.15)
          ? lastKey
          : rng.chance(0.05)
            ? `${rng.pick(["long", "k"])}_${"z".repeat(rng.pick([16, 64, 128]))}`
            : rng.pick(WIRE_KEY_POOL);
      lastKey = key;
      parts.push(`${JSON.stringify(key)}:${genWireNode(rng, depth - 1, budget)}`);
    }
    return `{${parts.join(",")}}`;
  }
  if (roll < 0.7) {
    return genEscapeLeaf(rng, depth, budget);
  }
  return genPrimitiveLeaf(rng, budget);
}

function genWireText(rng, opts = {}) {
  const maxDepth =
    opts.maxDepth ?? rng.pick([0, 1, 2, 5, 16, 32, 63, 64, 65, 70]);
  const maxNodes =
    opts.maxNodes ?? rng.pick([1, 5, 20, 100, 500, 2000]);
  const budget = {
    left: maxNodes,
    allowMalformed: opts.allowMalformed ?? rng.chance(0.08),
  };
  return genWireNode(rng, maxDepth, budget);
}

function genDeepWireText(rng, depth) {
  const style = rng.int(5);
  const leaf = rng.pick([
    "null",
    "1",
    '{"$int":"9223372036854775807"}',
    '{"$float":"NaN"}',
    '{"$int":1}',
    "[]",
    "{}",
  ]);
  if (style === 0) {
    return `${"[".repeat(depth)}${leaf}${"]".repeat(depth)}`;
  }
  if (style === 1) {
    return `${'{"a":'.repeat(depth)}${leaf}${"}".repeat(depth)}`;
  }
  if (style === 2) {
    return `${'{"$obj":'.repeat(depth)}{}${"}".repeat(depth)}`;
  }
  let open = "";
  let close = "";
  for (let i = 0; i < depth; i += 1) {
    if (rng.chance(0.5)) {
      open += "[";
      close = `]${close}`;
    } else {
      open += '{"k":';
      close = `}${close}`;
    }
  }
  return `${open}${leaf}${close}`;
}

function pickDeepDepth(rng) {
  return rng.pick([0, 1, 2, 8, 16, 32, 63, 64, 65, 66, 100, 128, 129, 256, 512, 1024]);
}

function genResumeResultsText(rng, callIdText) {
  const roll = rng.next();
  if (roll < 0.06) {
    return rng.pick([
      "null",
      "{}",
      '"x"',
      "1",
      "true",
      '["x"]',
      "[null]",
      "[1]",
    ]);
  }
  if (roll < 0.13) {
    return rng.pick([
      "",
      "[",
      "[{",
      `[{"call_id":${callIdText},"ok":true,"value":}]`,
      `[{"call_id":${callIdText},"ok":true,"value":1},]`,
      `[{"call_id":${callIdText},"ok":true,"value":1`,
      `[{"call_id":${callIdText},"ok":true,"value":"unterminated}]`,
      "[{]",
      "[{},]",
    ]);
  }
  if (roll < 0.21) {
    return `[{"call_id":${genCallIdText(rng)},"ok":true,"value":${genWireText(rng, { maxDepth: 2, maxNodes: 20 })}}]`;
  }
  if (roll < 0.31) {
    const variants = [
      `[{}]`,
      `[{"call_id":${callIdText}}]`,
      `[{"call_id":${callIdText},"ok":true}]`,
      `[{"call_id":${callIdText},"ok":false}]`,
      `[{"call_id":${callIdText},"ok":1,"value":1}]`,
      `[{"call_id":${callIdText},"ok":"true","value":1}]`,
      `[{"call_id":${callIdText},"ok":true,"value":1,"error":"x"}]`,
      `[{"call_id":${callIdText},"ok":false,"value":1,"error":"x"}]`,
      `[{"call_id":${callIdText},"ok":true,"value":${genWireText(rng, { maxDepth: 2, maxNodes: 20 })},"extra":1}]`,
      `[{"call_id":${callIdText},"ok":true,"value":1,"call_id":0}]`,
      `[{"call_id":${callIdText},"ok":true,"ok":false,"value":1}]`,
    ];
    return rng.pick(variants);
  }
  if (roll < 0.39) {
    return `[{"call_id":${callIdText},"ok":true,"value":${genWireText(rng, { maxDepth: 4, maxNodes: 50 })}},{"call_id":${callIdText},"ok":false,"error":"dup"}]`;
  }
  if (roll < 0.47) {
    const depth = pickDeepDepth(rng);
    const deep = genDeepWireText(rng, depth);
    const ok = rng.chance(0.75);
    return `[{"call_id":${callIdText},"ok":${ok},"${ok ? "value" : "error"}":${deep}}]`;
  }
  if (roll < 0.55) {
    const width = rng.pick([0, 1, 2, 10, 100, 500, 2000]);
    const parts = [];
    for (let i = 0; i < width; i += 1) {
      parts.push(rng.pick(["0", "1", '"a"', "null"]));
    }
    return `[{"call_id":${callIdText},"ok":true,"value":[${parts.join(",")}]}]`;
  }
  if (roll < 0.63) {
    const width = rng.pick([0, 1, 2, 10, 100, 500]);
    const parts = [];
    const keys = ["a", "b", "c", "$custom", "__proto__", "café 🚀"];
    for (let i = 0; i < width; i += 1) {
      const key = i < keys.length ? keys[i] : `k${i}`;
      parts.push(`${JSON.stringify(key)}:${i}`);
    }
    return `[{"call_id":${callIdText},"ok":true,"value":{${parts.join(",")}}}]`;
  }
  const ok = rng.chance(0.75);
  const wire = genWireText(rng, {
    maxDepth: rng.pick([0, 1, 2, 5, 16, 32, 63, 64, 65]),
    maxNodes: rng.pick([1, 5, 20, 100, 500, 2000]),
  });
  return `[{"call_id":${callIdText},"ok":${ok},"${ok ? "value" : "error"}":${wire}}]`;
}

function corruptJsonText(text, rng) {
  const op = rng.int(14);
  if (op === 0 && text.length > 1) {
    return text.slice(0, 1 + rng.int(text.length - 1));
  }
  if (op === 1) {
    return text.slice(0, -1);
  }
  if (op === 2 && text.length > 0) {
    const pos = rng.int(text.length);
    return text.slice(0, pos) + text.slice(pos + 1);
  }
  if (op === 3) {
    return (
      text +
      rng.pick([
        "x",
        "{",
        "}",
        "]",
        ",",
        "'",
        "\\",
        "\u0000",
        " NaN",
        "/*x*/",
        "//x\n",
        '{"a":1}',
        " null",
        "</script>",
      ])
    );
  }
  if (op === 4) {
    const pos = text.length === 0 ? 0 : rng.int(text.length + 1);
    const ch = rng.pick([",", ":", '"', "'", "\\", "\u0000", "\u0001", "\n", "{", "}", "[", "]", "="]);
    return text.slice(0, pos) + ch + text.slice(pos);
  }
  if (op === 5 && text.length > 0) {
    const pos = rng.int(text.length);
    const ch = rng.pick([",", ":", '"', "'", "\\", "\u0000", "\u001f", "=", ";", "x", "0"]);
    return text.slice(0, pos) + ch + text.slice(pos + 1);
  }
  if (op === 6) {
    const pos = text.indexOf('"');
    if (pos >= 0) {
      return text.slice(0, pos) + "'" + text.slice(pos + 1);
    }
    return text + "'";
  }
  if (op === 7) {
    const pos = text.indexOf(",");
    if (pos >= 0) {
      return text.slice(0, pos) + ",," + text.slice(pos + 1);
    }
    return text.replace("{", "{,");
  }
  if (op === 8) {
    const pos = text.length === 0 ? 0 : rng.int(text.length + 1);
    return text.slice(0, pos) + rng.pick(["\\x", "\\uZZZZ", "\\u{1F600}", "\\q"]) + text.slice(pos);
  }
  if (op === 9) {
    return `\ufeff${text}`;
  }
  if (op === 10) {
    const pos = text.length === 0 ? 0 : rng.int(text.length + 1);
    return text.slice(0, pos) + "\u000b" + text.slice(pos);
  }
  if (op === 11) {
    return text.replace(":", "=");
  }
  if (op === 12) {
    return text.replace("{", "[");
  }
  return text.replace(/}/, "]");
}

// ---------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------

function createStats() {
  return {
    kinds: {},
    requestsByKind: {},
    totalRequests: 0,
    determinismChecks: 0,
    determinismRequests: 0,
    compiledAccepted: 0,
    compiledRejected: 0,
    statuses: {},
    okTrue: 0,
    okFalse: 0,
    recordResponse(json) {
      if (json && typeof json.status === "string") {
        this.statuses[json.status] = (this.statuses[json.status] ?? 0) + 1;
      } else if (json && json.ok === true) {
        this.okTrue += 1;
      } else if (json && json.ok === false) {
        this.okFalse += 1;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Iteration context
// ---------------------------------------------------------------------------

class IterationContext {
  constructor({ seed, iter, kind, session, stats, module }) {
    this.seed = seed;
    this.iter = iter;
    this.kind = kind;
    this.session = session;
    this.stats = stats;
    this.module = module;
    this.lastRequest = null;
  }

  send(input, label, options = {}) {
    const bytes = typeof input === "string" ? encoder.encode(input) : input;
    this.lastRequest = { bytes: bytes.slice(), label };
    this.stats.totalRequests += 1;
    this.stats.requestsByKind[this.kind] = (this.stats.requestsByKind[this.kind] ?? 0) + 1;
    try {
      const result = this.session.dispatch(bytes, options);
      this.stats.recordResponse(result.json);
      return result;
    } catch (error) {
      if (error instanceof FuzzFailure && !error.request) {
        error.request = { bytes: bytes.slice(), label };
      }
      throw error;
    }
  }

  recordDeterminismRequest(bytes, label) {
    this.lastRequest = { bytes: bytes.slice(), label };
    this.stats.determinismRequests += 1;
  }
}

// ---------------------------------------------------------------------------
// Iteration execution
// ---------------------------------------------------------------------------

function assertBadHandle(result, label) {
  if (
    !result.json ||
    result.json.status !== "rejected" ||
    !result.json.error ||
    result.json.error.code !== "E_BAD_HANDLE"
  ) {
    throw new FuzzFailure(
      "bad_handle_response",
      `${label}: expected rejected E_BAD_HANDLE, got ${truncateText(result.responseText)}`,
    );
  }
}

function assertFirstDropOk(result) {
  if (!result.json || result.json.ok !== true) {
    throw new FuzzFailure(
      "drop_compiled_handle_failed",
      `expected {"v":1,"ok":true} from drop of live handle, got ${truncateText(result.responseText)}`,
    );
  }
}

function dropCompiledHandleIfAny(ctx, result, label) {
  if (!result.json || result.json.ok !== true) {
    return;
  }
  const match = /"handle":([0-9]+)/.exec(result.responseText);
  if (!match) {
    return;
  }
  const dropped = ctx.send(
    encoder.encode(dropRequestText(match[1])),
    `${label}:drop-compiled-handle`,
  );
  assertFirstDropOk(dropped);
}

function pushResumeResultForCallIds(plan, callIds) {
  const pool = plan.resumeWirePool;
  const parts = [];
  for (let i = 0; i < callIds.length; i += 1) {
    const callId = callIds[i];
    const wire = pool[i % pool.length];
    const ok = plan.resumeOkMask[i % plan.resumeOkMask.length];
    if (ok) {
      parts.push(`{"call_id":${callId},"ok":true,"value":${wire}}`);
    } else {
      parts.push(`{"call_id":${callId},"ok":false,"error":${wire}}`);
    }
  }
  return `[${parts.join(",")}]`;
}

function executeProgram(ctx, plan) {
  const compileResult = ctx.send(plan.compileBytes, "compile", {
    smallCopyProbe: plan.probeSmallCopy,
  });
  const handle = extractCompileHandle(compileResult.responseText, compileResult.json);
  if (handle === null) {
    ctx.stats.compiledRejected += 1;
    return;
  }
  ctx.stats.compiledAccepted += 1;
  if (plan.determinism) {
    runDeterminismCheck(ctx, plan);
  }

  let primaryError = null;
  let status = null;
  try {
    let stepResult = ctx.send(
      encoder.encode(stepRequestText(handle, plan.limits)),
      "step",
      { smallCopyProbe: plan.probeSmallCopy },
    );
    status = stepResult.json.status;
    let rounds = 0;
    while (status === "need_tools" && rounds < plan.maxResumeRounds) {
      const callIds = extractCallIds(stepResult.responseText);
      if (callIds.length === 0) {
        throw new FuzzFailure(
          "need_tools_missing_call_ids",
          `need_tools response has no call_id values: ${truncateText(stepResult.responseText)}`,
        );
      }
      const resultsText = pushResumeResultForCallIds(plan, callIds);
      const resumeResult = ctx.send(
        encoder.encode(resumeRequestText(handle, resultsText)),
        `resume[${rounds}]`,
        { smallCopyProbe: plan.probeSmallCopy && rounds === 0 },
      );
      status = resumeResult.json.status;
      stepResult = resumeResult;
      rounds += 1;
    }
  } catch (error) {
    primaryError = error;
  } finally {
    try {
      const dropResult = ctx.send(
        encoder.encode(dropRequestText(handle)),
        "drop",
        { smallCopyProbe: plan.probeSmallCopy },
      );
      assertFirstDropOk(dropResult);
      if (plan.postDropProbe && !primaryError) {
        const doubleDrop = ctx.send(
          encoder.encode(dropRequestText(handle)),
          "double-drop",
        );
        assertBadHandle(doubleDrop, "double drop");
        const stepAfterDrop = ctx.send(
          encoder.encode(stepRequestText(handle, TIGHT_LIMITS)),
          "step-after-drop",
        );
        assertBadHandle(stepAfterDrop, "step after drop");
        const resumeAfterDrop = ctx.send(
          encoder.encode(resumeRequestText(handle, "[]")),
          "resume-after-drop",
        );
        assertBadHandle(resumeAfterDrop, "resume after drop");
      }
    } catch (dropError) {
      if (!primaryError) {
        primaryError = dropError;
      }
    }
  }
  if (primaryError) {
    throw primaryError;
  }
}

function runDetSequence(session, plan, ctx) {
  const steps = [];
  const runStep = (bytes, label) => {
    ctx.recordDeterminismRequest(bytes, `determinism:${label}`);
    try {
      return session.dispatch(bytes, {});
    } catch (error) {
      if (error instanceof FuzzFailure && !error.request) {
        error.request = { bytes: bytes.slice(), label: `determinism:${label}` };
      }
      throw error;
    }
  };
  const compileResult = runStep(plan.compileBytes, "compile");
  steps.push({ label: "compile", bytes: plan.compileBytes, response: compileResult.responseText });
  const handle = extractCompileHandle(compileResult.responseText, compileResult.json);
  if (handle === null) {
    return steps;
  }
  const stepBytes = encoder.encode(stepRequestText(handle, plan.detLimits));
  const stepResult = runStep(stepBytes, "step");
  steps.push({ label: "step", bytes: stepBytes, response: stepResult.responseText });
  if (stepResult.json.status === "need_tools") {
    const callIds = extractCallIds(stepResult.responseText);
    if (callIds.length > 0) {
      const parts = callIds.map(
        (callId) => `{"call_id":${callId},"ok":true,"value":${plan.detResumeWire}}`,
      );
      const resumeBytes = encoder.encode(
        resumeRequestText(handle, `[${parts.join(",")}]`),
      );
      const resumeResult = runStep(resumeBytes, "resume");
      steps.push({ label: "resume", bytes: resumeBytes, response: resumeResult.responseText });
    }
  }
  const dropBytes = encoder.encode(dropRequestText(handle));
  const dropResult = runStep(dropBytes, "drop");
  steps.push({ label: "drop", bytes: dropBytes, response: dropResult.responseText });
  return steps;
}

function runDeterminismCheck(ctx, plan) {
  const sessionA = new WasmSession(ctx.module, ctx.auxMemory);
  const sessionB = new WasmSession(ctx.module, ctx.auxMemory);
  const stepsA = runDetSequence(sessionA, plan, ctx);
  const stepsB = runDetSequence(sessionB, plan, ctx);
  const count = Math.min(stepsA.length, stepsB.length);
  for (let i = 0; i < count; i += 1) {
    if (stepsA[i].response !== stepsB[i].response) {
      const failing = stepsA[i];
      ctx.lastRequest = { bytes: failing.bytes.slice(), label: `determinism:${failing.label}` };
      const a = failing.response;
      const b = stepsB[i].response;
      let diffAt = 0;
      while (diffAt < a.length && diffAt < b.length && a[diffAt] === b[diffAt]) {
        diffAt += 1;
      }
      throw new FuzzFailure(
        "determinism_mismatch",
        `fresh instance responses differ at ${failing.label} (offset ${diffAt}): A=${truncateText(
          a.slice(Math.max(0, diffAt - 40)),
          240,
        )} B=${truncateText(b.slice(Math.max(0, diffAt - 40)), 240)}`,
        { request: ctx.lastRequest },
      );
    }
  }
  if (stepsA.length !== stepsB.length) {
    throw new FuzzFailure(
      "determinism_mismatch",
      `fresh instance step counts differ: A=${stepsA.length} B=${stepsB.length}`,
      { request: ctx.lastRequest },
    );
  }
  ctx.stats.determinismChecks += 1;
}

function executeEnvelope(ctx, plan) {
  const response = ctx.send(plan.bytes, plan.label, { smallCopyProbe: plan.probeSmallCopy });
  dropCompiledHandleIfAny(ctx, response, plan.label);
  if (plan.liveness) {
    const compiled = ctx.send(LIVENESS_COMPILE_BYTES, "liveness-compile");
    const handle = extractCompileHandle(compiled.responseText, compiled.json);
    if (handle === null) {
      throw new FuzzFailure(
        "post_malformed_compile_failed",
        `valid compile after malformed request failed: ${truncateText(compiled.responseText)}`,
      );
    }
    const dropped = ctx.send(encoder.encode(dropRequestText(handle)), "liveness-drop");
    assertFirstDropOk(dropped);
  }
}

function executeResumeWire(ctx, plan) {
  const compileResult = ctx.send(plan.compileBytes, "resume-wire-compile", {
    smallCopyProbe: plan.probeSmallCopy,
  });
  const handle = extractCompileHandle(compileResult.responseText, compileResult.json);
  if (handle === null) {
    return;
  }
  let primaryError = null;
  try {
    const stepResult = ctx.send(
      encoder.encode(stepRequestText(handle, plan.limits)),
      "resume-wire-step",
      { smallCopyProbe: plan.probeSmallCopy },
    );
    const callIds = extractCallIds(stepResult.responseText);
    if (stepResult.json.status === "need_tools" && callIds.length === 0) {
      throw new FuzzFailure(
        "need_tools_missing_call_ids",
        `need_tools response has no call_id: ${truncateText(stepResult.responseText)}`,
      );
    }
    let resultsText;
    if (plan.useCallId && callIds.length > 0) {
      resultsText = plan.resultsTemplate.split("$CALL_ID$").join(callIds[0]);
    } else {
      resultsText = plan.resultsTemplate.split("$CALL_ID$").join("1");
    }
    let resumeBytes = encoder.encode(resumeRequestText(handle, resultsText));
    if (plan.corruptUtf8) {
      resumeBytes = insertBytesAtAnchor(
        resumeBytes,
        plan.corruptUtf8.anchor,
        plan.corruptUtf8.offset,
        plan.corruptUtf8.seq,
      );
    }
    ctx.send(resumeBytes, "resume-wire-resume", { smallCopyProbe: plan.probeSmallCopy });
  } catch (error) {
    primaryError = error;
  } finally {
    try {
      const dropped = ctx.send(
        encoder.encode(dropRequestText(handle)),
        "resume-wire-drop",
        { smallCopyProbe: plan.probeSmallCopy },
      );
      assertFirstDropOk(dropped);
    } catch (dropError) {
      if (!primaryError) {
        primaryError = dropError;
      }
    }
  }
  if (primaryError) {
    throw primaryError;
  }
}

function executeHandleProbe(ctx, plan) {
  if (plan.variant === "bad_handles") {
    for (let i = 0; i < plan.requests.length; i += 1) {
      ctx.send(plan.requests[i], `bad-handle[${i}]`, {
        smallCopyProbe: plan.probeSmallCopy && i === 0,
      });
    }
    return;
  }
  // Lifecycle variants compile a real handle, exercise it, then drop it and probe.
  const compileResult = ctx.send(plan.compileBytes, "lifecycle-compile", {
    smallCopyProbe: plan.probeSmallCopy,
  });
  const handle = extractCompileHandle(compileResult.responseText, compileResult.json);
  if (handle === null) {
    throw new FuzzFailure(
      "probe_compile_failed",
      `valid lifecycle source failed to compile: ${truncateText(compileResult.responseText)}`,
    );
  }
  let primaryError = null;
  try {
    if (plan.preResume) {
      ctx.send(
        encoder.encode(resumeRequestText(handle, "[]")),
        "lifecycle-pre-resume",
        { smallCopyProbe: plan.probeSmallCopy },
      );
    }
    if (plan.doStep) {
      ctx.send(
        encoder.encode(stepRequestText(handle, plan.limits)),
        "lifecycle-step",
        { smallCopyProbe: plan.probeSmallCopy },
      );
    }
  } catch (error) {
    primaryError = error;
  } finally {
    try {
      const dropped = ctx.send(
        encoder.encode(dropRequestText(handle)),
        "lifecycle-drop",
        { smallCopyProbe: plan.probeSmallCopy },
      );
      assertFirstDropOk(dropped);
      if (plan.postDropProbe && !primaryError) {
        const doubleDrop = ctx.send(
          encoder.encode(dropRequestText(handle)),
          "lifecycle-double-drop",
        );
        assertBadHandle(doubleDrop, "lifecycle double drop");
        const stepAfterDrop = ctx.send(
          encoder.encode(stepRequestText(handle, TIGHT_LIMITS)),
          "lifecycle-step-after-drop",
        );
        assertBadHandle(stepAfterDrop, "lifecycle step after drop");
        const resumeAfterDrop = ctx.send(
          encoder.encode(resumeRequestText(handle, "[]")),
          "lifecycle-resume-after-drop",
        );
        assertBadHandle(resumeAfterDrop, "lifecycle resume after drop");
      }
    } catch (dropError) {
      if (!primaryError) {
        primaryError = dropError;
      }
    }
  }
  if (primaryError) {
    throw primaryError;
  }
}

function executeResponseAbi(ctx, plan) {
  const response = ctx.send(plan.bytes, "response-abi-request", { smallCopyProbe: true });
  dropCompiledHandleIfAny(ctx, response, "response-abi-request");
  const exp = ctx.session.exports;
  const scratchSize = 16;
  let scratchPtr = 0;
  let error = null;
  try {
    scratchPtr = ctx.session.call(() => exp.blood_alloc(scratchSize, 16), "blood_alloc(scratch)") >>> 0;
    if (scratchPtr === 0) {
      throw new FuzzFailure("blood_alloc_failed", `blood_alloc(${scratchSize}, 16) returned 0`);
    }
    const unknownHandles = [
      0n,
      1n,
      0xffffffffffffffffn,
      0xfffffffffffffffen,
      1234567890123456789n,
    ];
    for (const handle of unknownHandles) {
      const len = ctx.session.call(
        () => exp.blood_effect_response_len(handle),
        "response_len(unknown)",
      ) >>> 0;
      if (len !== 0) {
        throw new FuzzFailure(
          "response_len_unknown",
          `blood_effect_response_len(${handle}) returned ${len}, expected 0`,
        );
      }
      const copied = ctx.session.call(
        () => exp.blood_effect_response_copy(handle, scratchPtr, scratchSize),
        "response_copy(unknown)",
      ) >>> 0;
      if (copied !== 0) {
        throw new FuzzFailure(
          "response_copy_unknown",
          `blood_effect_response_copy(${handle}) returned ${copied}, expected 0`,
        );
      }
      ctx.session.call(
        () => exp.blood_effect_response_free(handle),
        "response_free(unknown)",
      );
      ctx.session.call(
        () => exp.blood_effect_response_free(handle),
        "response_free(unknown,double)",
      );
    }
  } catch (caught) {
    error = caught;
  }
  if (scratchPtr !== 0) {
    try {
      exp.blood_free(scratchPtr, scratchSize);
    } catch (cleanupError) {
      if (!error) {
        error = wrapWasmError("blood_free(scratch)", cleanupError);
      }
    }
  }
  try {
    ctx.session.noteMemory();
  } catch (memoryError) {
    if (!error) {
      error = memoryError;
    }
  }
  if (error) {
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Iteration planners (pure; consume RNG only during planning)
// ---------------------------------------------------------------------------

function createPlanner(rng, corpus) {
  let programSeq = 0;

  function planProgram() {
    programSeq += 1;
    const determinism = programSeq % 25 === 0;
    let source;
    let registry;
    let compileBytes;
    if (determinism) {
      const positive = corpus.files.filter((file) => !file.reject);
      const candidates = [
        { source: SUCCEED_SOURCE, registry: { services: [], tools: [] } },
        { source: FAIL_SOURCE, registry: { services: [], tools: [] } },
        { source: TOOL_SOURCE_A, registry: { services: [], tools: [{ name: "search" }] } },
        {
          source: TOOL_SOURCE_B,
          registry: { services: ["Console.log"], tools: [{ name: "search" }] },
        },
        ...positive.map((file) => ({ source: file.source, registry: file.registry })),
      ];
      const picked = rng.pick(candidates);
      source = picked.source;
      registry = picked.registry;
      compileBytes = encoder.encode(compileRequestText(source, registry));
    } else {
      const fixture = rng.pick(corpus.files);
      const extreme = rng.chance(0.12);
      source = extreme ? genExtremeSource(rng) : mutateSourceProgram(rng, fixture.source);
      registry = rng.chance(0.75) ? corpus.unionRegistry : fixture.registry;
      compileBytes = encoder.encode(compileRequestText(source, registry));
      if (rng.chance(0.1)) {
        compileBytes = injectInvalidUtf8(compileBytes, rng);
      }
    }
    const limitsRoll = rng.next();
    let limits;
    if (limitsRoll < 0.7) {
      limits = TIGHT_LIMITS;
    } else if (limitsRoll < 0.9) {
      limits = undefined;
    } else {
      limits = randomLimitsObject(rng);
    }
    if (determinism) {
      limits = TIGHT_LIMITS;
    }
    const resumeWirePool = [];
    const poolSize = 4;
    for (let i = 0; i < poolSize; i += 1) {
      if (rng.chance(0.12)) {
        resumeWirePool.push(genDeepWireText(rng, pickDeepDepth(rng)));
      } else {
        resumeWirePool.push(
          genWireText(rng, {
            maxDepth: rng.pick([0, 1, 2, 8, 32, 63, 64, 65]),
            maxNodes: rng.pick([1, 5, 20, 100, 500]),
          }),
        );
      }
    }
    const resumeOkMask = [rng.chance(0.7), rng.chance(0.7), rng.chance(0.7), rng.chance(0.7)];
    const plan = {
      kind: "program",
      determinism,
      compileBytes,
      limits,
      resumeWirePool,
      resumeOkMask,
      maxResumeRounds: rng.pick([1, 2, 3]),
      probeSmallCopy: rng.chance(0.25),
      postDropProbe: rng.chance(0.15),
      detLimits: TIGHT_LIMITS,
      detResumeWire: genWireText(rng, { maxDepth: 2, maxNodes: 20 }),
    };
    plan.run = (ctx) => executeProgram(ctx, plan);
    return plan;
  }

  function planEnvelope() {
    const special = rng.next();
    if (special < 0.05) {
      let bytes;
      let label;
      if (special < 0.01) {
        bytes = new Uint8Array(0);
        label = "envelope:empty";
      } else if (special < 0.02) {
        bytes = encoder.encode(rng.pick([" ", "\n\t\r ", "   \n   "]));
        label = "envelope:whitespace";
      } else if (special < 0.035) {
        const len = rng.pick([1, 2, 4, 8, 16, 32]);
        const raw = new Uint8Array(len);
        for (let i = 0; i < len; i += 1) {
          raw[i] = rng.pick([0x00, 0x01, 0x7b, 0x7d, 0x22, 0x5c, 0xff, 0x80, 0x41, rng.int(256)]);
        }
        bytes = raw;
        label = "envelope:raw-bytes";
      } else {
        const seq = rng.pick(INVALID_UTF8_SEQUENCES);
        bytes = new Uint8Array(seq);
        label = "envelope:raw-invalid-utf8";
      }
      const plan = {
        kind: "envelope",
        bytes,
        label,
        probeSmallCopy: rng.chance(0.3),
        liveness: rng.chance(0.15),
      };
      plan.run = (ctx) => executeEnvelope(ctx, plan);
      return plan;
    }

    const op = rng.pick(["compile", "step", "resume", "drop"]);
    const chaotic = !rng.chance(0.7);
    const omitProb = chaotic ? 0.35 : 0.07;
    const entries = [];

    if (!rng.chance(omitProb)) {
      const value =
        rng.chance(chaotic ? 0.45 : 0.18) ? rng.pick(V_INVALID_POOL) : "1";
      entries.push(`"v":${value}`);
    }
    if (!rng.chance(omitProb)) {
      const value =
        rng.chance(chaotic ? 0.45 : 0.15) ? rng.pick(OP_INVALID_POOL) : JSON.stringify(op);
      entries.push(`"op":${value}`);
    }

    if (op === "compile") {
      if (!rng.chance(omitProb)) {
        const wrongType = rng.chance(chaotic ? 0.3 : 0.08);
        if (wrongType) {
          entries.push(`"source":${rng.pick(["1", "true", "null", "[]", "{}", '""'])}`);
        } else {
          const base = rng.pick(corpus.files);
          const source = rng.chance(0.2) ? mutateSourceProgram(rng, base.source) : base.source;
          entries.push(`"source":${JSON.stringify(source)}`);
        }
      }
      if (!rng.chance(omitProb)) {
        const registryText = rng.chance(chaotic ? 0.5 : 0.2)
          ? genRegistryText(rng)
          : JSON.stringify({ services: [], tools: [] });
        entries.push(`"registry":${registryText}`);
      }
    } else if (op === "step") {
      if (!rng.chance(omitProb)) {
        const handle = rng.chance(chaotic ? 0.5 : 0.2) ? rng.pick(HANDLE_POOL) : "1";
        entries.push(`"handle":${handle}`);
      }
      if (!rng.chance(chaotic ? 0.4 : 0.15)) {
        entries.push(`"limits":${genLimitsText(rng, true)}`);
      }
    } else if (op === "resume") {
      if (!rng.chance(omitProb)) {
        const handle = rng.chance(chaotic ? 0.5 : 0.2) ? rng.pick(HANDLE_POOL) : "1";
        entries.push(`"handle":${handle}`);
      }
      if (!rng.chance(omitProb)) {
        const callIdSeed = rng.chance(chaotic ? 0.5 : 0.2)
          ? rng.pick(["1", "0", "999999999999999999999"])
          : "1";
        entries.push(`"results":${genResumeResultsText(rng, callIdSeed)}`);
      }
    } else {
      if (!rng.chance(omitProb)) {
        const handle = rng.chance(chaotic ? 0.5 : 0.2) ? rng.pick(HANDLE_POOL) : "1";
        entries.push(`"handle":${handle}`);
      }
    }

    if (rng.chance(chaotic ? 0.6 : 0.25)) {
      const key = rng.pick(["extra", "unknown", "$schema", "note", "op", "v", "handle", "limits"]);
      const value = rng.pick(["1", "null", '"x"', "[]", "{}", "true", '{"a":1}']);
      entries.push(`${JSON.stringify(key)}:${value}`);
    }
    if (rng.chance(chaotic ? 0.7 : 0.2)) {
      const dupKey = rng.pick(["v", "op", "handle", "limits", "source", "results"]);
      const value = rng.pick([
        "0",
        "1",
        "2",
        "null",
        "true",
        "[]",
        "{}",
        '"x"',
        '"step"',
        '"compile"',
        '"resume"',
        '"drop"',
      ]);
      entries.push(`${JSON.stringify(dupKey)}:${value}`);
    }
    if (rng.chance(0.3)) {
      rng.shuffle(entries);
    }

    let text = `{${entries.join(",")}}`;
    if (rng.chance(0.35)) {
      text = corruptJsonText(text, rng);
    }
    if (rng.chance(0.1)) {
      text = corruptJsonText(text, rng);
    }
    let bytes = encoder.encode(text);
    if (rng.chance(0.25)) {
      bytes = injectInvalidUtf8(bytes, rng);
    }
    const plan = {
      kind: "envelope",
      bytes,
      label: `envelope:${op}`,
      probeSmallCopy: rng.chance(0.2),
      liveness: rng.chance(0.12),
    };
    plan.run = (ctx) => executeEnvelope(ctx, plan);
    return plan;
  }

  function planResumeWire() {
    const toolSource = rng.chance(0.7)
      ? rng.pick([TOOL_SOURCE_A, TOOL_SOURCE_B])
      : mutateSourceProgram(rng, TOOL_SOURCE_A);
    const registry = { services: ["Console.log"], tools: [{ name: "search" }] };
    const compileBytes = encoder.encode(compileRequestText(toolSource, registry));
    const limitsRoll = rng.next();
    let limits;
    if (limitsRoll < 0.75) {
      limits = TIGHT_LIMITS;
    } else if (limitsRoll < 0.9) {
      limits = undefined;
    } else {
      limits = randomLimitsObject(rng);
    }
    let resultsTemplate = genResumeResultsText(rng, "$CALL_ID$");
    if (rng.chance(0.18)) {
      const depth = pickDeepDepth(rng);
      const deep = genDeepWireText(rng, depth);
      const ok = rng.chance(0.75);
      resultsTemplate = `[{"call_id":$CALL_ID$,"ok":${ok},"${ok ? "value" : "error"}":${deep}}]`;
    }
    let corruptUtf8 = null;
    if (rng.chance(0.12)) {
      corruptUtf8 = {
        anchor: '"results":',
        offset: rng.int(16),
        seq: rng.pick(INVALID_UTF8_SEQUENCES),
      };
    }
    const plan = {
      kind: "resume_wire",
      compileBytes,
      limits,
      resultsTemplate,
      useCallId: !rng.chance(0.15),
      corruptUtf8,
      probeSmallCopy: rng.chance(0.25),
    };
    plan.run = (ctx) => executeResumeWire(ctx, plan);
    return plan;
  }

  function planHandleProbe() {
    const variantRoll = rng.next();
    if (variantRoll < 0.55) {
      const source = rng.pick([SUCCEED_SOURCE, FAIL_SOURCE, TOOL_SOURCE_A]);
      const registry =
        source === TOOL_SOURCE_A
          ? { services: [], tools: [{ name: "search" }] }
          : { services: [], tools: [] };
      const compileBytes = encoder.encode(compileRequestText(source, registry));
      const limitsRoll = rng.next();
      const limits =
        limitsRoll < 0.7
          ? TIGHT_LIMITS
          : limitsRoll < 0.85
            ? undefined
            : randomLimitsObject(rng);
      const plan = {
        kind: "handle_probe",
        variant: "lifecycle",
        compileBytes,
        limits,
        doStep: rng.chance(0.55),
        preResume: rng.chance(0.15),
        postDropProbe: rng.chance(0.7),
        probeSmallCopy: rng.chance(0.25),
      };
      plan.run = (ctx) => executeHandleProbe(ctx, plan);
      return plan;
    }
    const requests = [];
    const count = 2 + rng.int(5);
    for (let i = 0; i < count; i += 1) {
      const op = rng.pick(["step", "resume", "drop"]);
      const handle = rng.pick(HANDLE_POOL);
      let text;
      if (op === "step") {
        text =
          rng.chance(0.2)
            ? `{"v":1,"op":"step","handle":${handle}}`
            : `{"v":1,"op":"step","handle":${handle},"limits":${genLimitsText(rng)}}`;
      } else if (op === "resume") {
        text = `{"v":1,"op":"resume","handle":${handle},"results":${genResumeResultsText(rng, genCallIdText(rng))}}`;
      } else {
        text = `{"v":1,"op":"drop","handle":${handle}}`;
      }
      let bytes = encoder.encode(text);
      if (rng.chance(0.15)) {
        bytes = injectInvalidUtf8(bytes, rng);
      }
      requests.push(bytes);
    }
    const plan = {
      kind: "handle_probe",
      variant: "bad_handles",
      requests,
      probeSmallCopy: rng.chance(0.2),
    };
    plan.run = (ctx) => executeHandleProbe(ctx, plan);
    return plan;
  }

  function planResponseAbi() {
    const requestText = rng.pick([
      '{"v":1,"op":"drop","handle":1}',
      '{"v":1,"op":"drop","handle":0}',
      `{"v":1,"op":"step","handle":1,"limits":${JSON.stringify(TIGHT_LIMITS)}}`,
      '{"v":1,"op":"drop","handle":18446744073709551615}',
      '{"v":1,"op":"drop"}',
      '{"v":1,"op":"compile","source":"import { Effect } from \\"effect\\"\\nEffect.succeed(1)","registry":{"services":[],"tools":[]}}',
    ]);
    const plan = {
      kind: "response_abi",
      bytes: encoder.encode(requestText),
    };
    plan.run = (ctx) => executeResponseAbi(ctx, plan);
    return plan;
  }

  return {
    planIteration(index) {
      const roll = rng.next();
      let plan;
      if (roll < 0.35) {
        plan = planProgram();
      } else if (roll < 0.6) {
        plan = planEnvelope();
      } else if (roll < 0.8) {
        plan = planResumeWire();
      } else if (roll < 0.95) {
        plan = planHandleProbe();
      } else {
        plan = planResponseAbi();
      }
      plan.index = index;
      return plan;
    },
  };
}

// ---------------------------------------------------------------------------
// Leak probe
// ---------------------------------------------------------------------------

function runLeakProbe(ctx) {
  const start = ctx.session.memoryBytes();
  let peak = start;
  for (let i = 0; i < LEAK_PROBE_CYCLES; i += 1) {
    const compiled = ctx.send(LIVENESS_COMPILE_BYTES, `leak-probe-compile[${i}]`);
    const handle = extractCompileHandle(compiled.responseText, compiled.json);
    if (handle === null) {
      throw new FuzzFailure(
        "leak_probe_compile_failed",
        `compile failed during leak probe cycle ${i}: ${truncateText(compiled.responseText)}`,
      );
    }
    const dropped = ctx.send(
      encoder.encode(dropRequestText(handle)),
      `leak-probe-drop[${i}]`,
    );
    assertFirstDropOk(dropped);
    peak = Math.max(peak, ctx.session.memoryBytes());
  }
  const end = ctx.session.memoryBytes();
  const growth = end - start;
  if (growth > LEAK_PROBE_MAX_GROWTH) {
    throw new FuzzFailure(
      "wasm_memory_leak",
      `linear memory grew ${growth} bytes across ${LEAK_PROBE_CYCLES} compile/drop cycles (limit ${LEAK_PROBE_MAX_GROWTH}); start=${start} end=${end}`,
      { request: ctx.lastRequest ?? undefined },
    );
  }
  return { cycles: LEAK_PROBE_CYCLES, start, peak, end, growth };
}

// ---------------------------------------------------------------------------
// Failure reporting and replay
// ---------------------------------------------------------------------------

function wasmPathForRun(args) {
  return args.wasm ?? process.env.BLOOD_EFFECT_WASM ?? defaultWasmPath;
}

function replayPrefix(args, resolvedWasm) {
  if (args.wasm) {
    return `node js/fuzz.mjs --wasm ${shellQuote(path.resolve(resolvedWasm))} `;
  }
  if (path.resolve(resolvedWasm) !== path.resolve(defaultWasmPath)) {
    return `BLOOD_EFFECT_WASM=${shellQuote(path.resolve(resolvedWasm))} node js/fuzz.mjs `;
  }
  return "node js/fuzz.mjs ";
}

function reportFailure({ seed, iter, kind, failure, ctx, args, resolvedWasm, replayNote }) {
  const lines = [];
  lines.push(replayNote ? "FUZZ REPLAY FAILURE" : "FUZZ FAILURE");
  lines.push(`seed: ${seed}`);
  lines.push(`iteration: ${iter}${iter < 0 ? " (final leak probe)" : ""}`);
  lines.push(`kind: ${kind}`);
  lines.push(`invariant: ${failure.invariant}`);
  lines.push(`detail: ${failure.detail}`);
  if (failure.stack) {
    lines.push("stack:");
    lines.push(failure.stack);
  }
  const request = failure.request ?? (ctx ? ctx.lastRequest : null);
  if (request) {
    const described = describeInput(request.bytes, request.label ?? "request");
    lines.push(`failing input label: ${described.label}`);
    lines.push(`failing input (${described.encoding === "base64" ? "base64" : "json"}):`);
    lines.push(described.display);
    lines.push(`failing input descriptor: ${JSON.stringify(described.descriptor)}`);
  } else {
    lines.push("failing input: <none recorded>");
  }
  const replaySpec = {
    v: 1,
    seed,
    iter,
    kind,
    invariant: failure.invariant,
  };
  const replayJson = JSON.stringify(replaySpec);
  const cmd = `${replayPrefix(args, resolvedWasm)}--replay ${shellQuote(replayJson)}`;
  lines.push(`replay command: ${cmd}`);
  console.error(lines.join("\n"));
}

function parseReplayArg(arg) {
  const trimmed = arg.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith('"')) {
    return JSON.parse(trimmed);
  }
  const resolved = path.resolve(process.cwd(), arg);
  if (existsSync(resolved)) {
    return JSON.parse(readFileSync(resolved, "utf8"));
  }
  return JSON.parse(trimmed);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`fuzz: ${error.message}`);
    console.error(usage());
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    process.stdout.write(usage());
    return;
  }
  const resolvedWasm = wasmPathForRun(args);
  if (!existsSync(resolvedWasm)) {
    console.error(`fuzz: wasm artifact not found: ${resolvedWasm}`);
    process.exitCode = 2;
    return;
  }
  const wasmBytes = readFileSync(resolvedWasm);
  const wasmModule = await WebAssembly.compile(wasmBytes);
  const corpus = loadCorpus();

  if (args.replay !== undefined) {
    runReplayMode({ args, wasmModule, corpus, resolvedWasm });
    return;
  }

  const seed = args.seed >>> 0;
  const stats = createStats();
  let globalMaxMemory = 0;
  let epoch = null;
  const epochs = [];
  const auxMemory = (bytes) => {
    if (bytes > globalMaxMemory) {
      globalMaxMemory = bytes;
    }
  };
  const mainOnMemory = (bytes) => {
    auxMemory(bytes);
    if (epoch) {
      if (bytes > epoch.peak) {
        epoch.peak = bytes;
      }
      const growth = epoch.peak - epoch.start;
      if (growth > MAX_EPOCH_GROWTH) {
        throw new FuzzFailure(
          "wasm_memory_growth",
          `linear memory grew ${growth} bytes since fresh instance (limit ${MAX_EPOCH_GROWTH}); start=${epoch.start} peak=${epoch.peak} epoch=${epoch.index}`,
        );
      }
    }
  };

  const rng = makeRng(seed);
  const planner = createPlanner(rng, corpus);
  let session = new WasmSession(wasmModule, mainOnMemory);
  epoch = {
    index: 0,
    startIter: 0,
    start: session.memoryBytes(),
    peak: session.memoryBytes(),
  };

  const startNs = process.hrtime.bigint();
  let completed = 0;
  let stoppedByBudget = false;

  for (let i = 0; i < args.iters; i += 1) {
    if (args.maxMs !== undefined) {
      const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      if (elapsedMs >= args.maxMs) {
        stoppedByBudget = true;
        break;
      }
    }
    if (i > 0 && i % EPOCH_ITERS === 0) {
      epochs.push({
        index: epoch.index,
        iterations: i - epoch.startIter,
        start: epoch.start,
        peak: epoch.peak,
        growth: epoch.peak - epoch.start,
      });
      session = new WasmSession(wasmModule, mainOnMemory);
      epoch = {
        index: epoch.index + 1,
        startIter: i,
        start: session.memoryBytes(),
        peak: session.memoryBytes(),
      };
    }
    let plan;
    try {
      plan = planner.planIteration(i);
    } catch (error) {
      const failure =
        error instanceof FuzzFailure
          ? error
          : new FuzzFailure("planner_error", String(error && error.stack ? error.stack : error));
      reportFailure({ seed, iter: i, kind: "planner", failure, ctx: null, args, resolvedWasm });
      process.exitCode = 1;
      return;
    }
    stats.kinds[plan.kind] = (stats.kinds[plan.kind] ?? 0) + 1;
    const ctx = new IterationContext({
      seed,
      iter: i,
      kind: plan.kind,
      session,
      stats,
      module: wasmModule,
    });
    ctx.auxMemory = auxMemory;
    try {
      plan.run(ctx);
    } catch (error) {
      const failure =
        error instanceof FuzzFailure
          ? error
          : new FuzzFailure("harness_error", String(error && error.stack ? error.stack : error));
      reportFailure({ seed, iter: i, kind: plan.kind, failure, ctx, args, resolvedWasm });
      process.exitCode = 1;
      return;
    }
    if (session.memoryBytes() > epoch.peak) {
      epoch.peak = session.memoryBytes();
    }
    completed += 1;
  }

  epochs.push({
    index: epoch.index,
    iterations: completed - epoch.startIter,
    start: epoch.start,
    peak: epoch.peak,
    growth: epoch.peak - epoch.start,
  });

  let leakProbe = null;
  if (!stoppedByBudget) {
    const probeSession = new WasmSession(wasmModule, auxMemory);
    const probeStats = createStats();
    const probeCtx = new IterationContext({
      seed,
      iter: -1,
      kind: "leak_probe",
      session: probeSession,
      stats: probeStats,
      module: wasmModule,
    });
    probeCtx.auxMemory = auxMemory;
    try {
      leakProbe = runLeakProbe(probeCtx);
    } catch (error) {
      const failure =
        error instanceof FuzzFailure
          ? error
          : new FuzzFailure("harness_error", String(error && error.stack ? error.stack : error));
      reportFailure({
        seed,
        iter: -1,
        kind: "leak_probe",
        failure,
        ctx: probeCtx,
        args,
        resolvedWasm,
      });
      process.exitCode = 1;
      return;
    }
  }

  const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
  const kindParts = Object.keys(stats.kinds)
    .sort()
    .map((kind) => `${kind}=${stats.kinds[kind]}`);
  const statusParts = Object.keys(stats.statuses)
    .sort()
    .map((status) => `${status}=${stats.statuses[status]}`);
  const epochParts = epochs.map(
    (ep) => `#${ep.index}(iters=${ep.iterations},start=${ep.start},peak=${ep.peak},growth=${ep.growth})`,
  );
  const lines = [];
  lines.push(
    `fuzz ok: seed=${seed} iterations=${completed} requested=${args.iters}${stoppedByBudget ? " (stopped by --max-ms)" : ""} elapsed=${elapsedMs.toFixed(1)}ms`,
  );
  lines.push(`iterations: ${kindParts.join(" ") || "none"}`);
  lines.push(
    `requests: total=${stats.totalRequests} determinism=${stats.determinismRequests} by_kind={${Object.keys(stats.requestsByKind)
      .sort()
      .map((kind) => `${kind}:${stats.requestsByKind[kind]}`)
      .join(",")}}`,
  );
  lines.push(
    `responses: ${statusParts.join(" ") || "none"} ok_true=${stats.okTrue} ok_false=${stats.okFalse} compiled_accepted=${stats.compiledAccepted} compiled_rejected=${stats.compiledRejected}`,
  );
  lines.push(
    `determinism: checks=${stats.determinismChecks} ${stats.determinismChecks > 0 ? "(identical fresh-instance responses)" : "(no compile+step check hit)"}`,
  );
  lines.push(`wasm memory: max=${globalMaxMemory} bytes (${(globalMaxMemory / 1048576).toFixed(3)} MiB)`);
  lines.push(`memory epochs: ${epochParts.join(" ")}`);
  if (leakProbe) {
    lines.push(
      `leak probe: cycles=${leakProbe.cycles} start=${leakProbe.start} peak=${leakProbe.peak} end=${leakProbe.end} growth=${leakProbe.growth} bytes`,
    );
  } else {
    lines.push("leak probe: skipped (--max-ms budget exhausted)");
  }
  console.log(lines.join("\n"));
}

function runReplayMode({ args, wasmModule, corpus, resolvedWasm }) {
  let spec;
  try {
    spec = parseReplayArg(args.replay);
  } catch (error) {
    console.error(`fuzz: invalid --replay value: ${error.message}`);
    process.exitCode = 2;
    return;
  }

  const seed =
    spec && typeof spec === "object" && typeof spec.seed === "number" && Number.isInteger(spec.seed)
      ? spec.seed >>> 0
      : args.seed >>> 0;

  if (spec && typeof spec === "object" && typeof spec.iter === "number" && Number.isInteger(spec.iter)) {
    const target = spec.iter;
    if (target < -1) {
      console.error("fuzz: replay iter must be >= -1");
      process.exitCode = 2;
      return;
    }
    if (target === -1) {
      let globalMaxMemory = 0;
      const auxMemory = (bytes) => {
        if (bytes > globalMaxMemory) globalMaxMemory = bytes;
      };
      const probeSession = new WasmSession(wasmModule, auxMemory);
      const probeStats = createStats();
      const probeCtx = new IterationContext({
        seed,
        iter: -1,
        kind: "leak_probe",
        session: probeSession,
        stats: probeStats,
        module: wasmModule,
      });
      probeCtx.auxMemory = auxMemory;
      try {
        const leakProbe = runLeakProbe(probeCtx);
        console.log(
          `replay ok: leak probe cycles=${leakProbe.cycles} start=${leakProbe.start} peak=${leakProbe.peak} end=${leakProbe.end} growth=${leakProbe.growth} bytes`,
        );
      } catch (error) {
        const failure =
          error instanceof FuzzFailure
            ? error
            : new FuzzFailure("harness_error", String(error && error.stack ? error.stack : error));
        reportFailure({
          seed,
          iter: -1,
          kind: "leak_probe",
          failure,
          ctx: probeCtx,
          args,
          resolvedWasm,
          replayNote: true,
        });
        process.exitCode = 1;
      }
      return;
    }

    const rng = makeRng(seed);
    const planner = createPlanner(rng, corpus);
    const stats = createStats();
    let globalMaxMemory = 0;
    let epoch = null;
    const auxMemory = (bytes) => {
      if (bytes > globalMaxMemory) globalMaxMemory = bytes;
    };
    const mainOnMemory = (bytes) => {
      auxMemory(bytes);
      if (epoch) {
        if (bytes > epoch.peak) epoch.peak = bytes;
        const growth = epoch.peak - epoch.start;
        if (growth > MAX_EPOCH_GROWTH) {
          throw new FuzzFailure(
            "wasm_memory_growth",
            `linear memory grew ${growth} bytes since fresh instance (limit ${MAX_EPOCH_GROWTH}); start=${epoch.start} peak=${epoch.peak} epoch=${epoch.index}`,
          );
        }
      }
    };
    const targetEpochStart = Math.floor(target / EPOCH_ITERS) * EPOCH_ITERS;
    const targetEpochIndex = Math.floor(target / EPOCH_ITERS);
    let session = null;
    epoch = null;
    for (let i = 0; i <= target; i += 1) {
      let plan;
      try {
        plan = planner.planIteration(i);
      } catch (error) {
        const failure =
          error instanceof FuzzFailure
            ? error
            : new FuzzFailure("planner_error", String(error && error.stack ? error.stack : error));
        reportFailure({
          seed,
          iter: i,
          kind: "planner",
          failure,
          ctx: null,
          args,
          resolvedWasm,
          replayNote: true,
        });
        process.exitCode = 1;
        return;
      }
      if (i < targetEpochStart) {
        // The planner consumed this iteration's randomness; earlier epochs are not replayed.
        continue;
      }
      if (i === targetEpochStart) {
        session = new WasmSession(wasmModule, mainOnMemory);
        epoch = {
          index: targetEpochIndex,
          startIter: i,
          start: session.memoryBytes(),
          peak: session.memoryBytes(),
        };
      }
      const ctx = new IterationContext({
        seed,
        iter: i,
        kind: plan.kind,
        session,
        stats,
        module: wasmModule,
      });
      ctx.auxMemory = auxMemory;
      try {
        plan.run(ctx);
      } catch (error) {
        const failure =
          error instanceof FuzzFailure
            ? error
            : new FuzzFailure("harness_error", String(error && error.stack ? error.stack : error));
        reportFailure({
          seed,
          iter: i,
          kind: plan.kind,
          failure,
          ctx,
          args,
          resolvedWasm,
          replayNote: true,
        });
        process.exitCode = 1;
        return;
      }
      if (session.memoryBytes() > epoch.peak) {
        epoch.peak = session.memoryBytes();
      }
    }
    console.log(
      `replay ok: seed=${seed} iteration=${target} completed without reproducing a failure (kind=${spec.kind ?? "unknown"})`,
    );
    return;
  }

  // Static raw request replay: {"input": ...} or {"requests": [...]}.
  let inputs;
  try {
    if (Array.isArray(spec)) {
      inputs = spec.map(decodeReplayDescriptor);
    } else if (spec && typeof spec === "object" && Array.isArray(spec.requests)) {
      inputs = spec.requests.map(decodeReplayDescriptor);
    } else if (spec && typeof spec === "object" && "input" in spec) {
      inputs = [decodeReplayDescriptor(spec.input)];
    } else if (spec && typeof spec === "object" && "request" in spec) {
      inputs = [decodeReplayDescriptor(spec.request)];
    } else if (spec && typeof spec === "object" && "encoding" in spec) {
      inputs = [decodeReplayDescriptor(spec)];
    } else {
      throw new Error("replay JSON must contain seed+iter, input, request, or requests");
    }
  } catch (error) {
    console.error(`fuzz: invalid --replay value: ${error.message}`);
    process.exitCode = 2;
    return;
  }

  let globalMaxMemory = 0;
  const auxMemory = (bytes) => {
    if (bytes > globalMaxMemory) globalMaxMemory = bytes;
  };
  const session = new WasmSession(wasmModule, auxMemory);
  const stats = createStats();
  const ctx = new IterationContext({
    seed,
    iter: 0,
    kind: "replay",
    session,
    stats,
    module: wasmModule,
  });
  ctx.auxMemory = auxMemory;
  try {
    for (let i = 0; i < inputs.length; i += 1) {
      const result = ctx.send(inputs[i], `replay[${i}]`, { smallCopyProbe: true });
      console.log(
        `replay[${i}] (${isValidUtf8(inputs[i]) ? "json" : "base64"}): ${truncateText(result.responseText, 2000)}`,
      );
    }
    console.log(`replay ok: ${inputs.length} request(s) completed without invariant violation`);
  } catch (error) {
    const failure =
      error instanceof FuzzFailure
        ? error
        : new FuzzFailure("harness_error", String(error && error.stack ? error.stack : error));
    reportFailure({
      seed,
      iter: 0,
      kind: "replay",
      failure,
      ctx,
      args,
      resolvedWasm,
      replayNote: true,
    });
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error("fuzz: fatal error");
  console.error(error && error.stack ? error.stack : String(error));
  process.exitCode = 1;
});
