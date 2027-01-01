// Zero-dependency host wrapper for the blood-effect WebAssembly ABI.
// Usable in browsers, Electron, mobile WebViews, and Node (type stripping).

export type Handle = bigint | number | string;

export interface DiagnosticSpan {
  start_line: number;
  start_col: number;
  end_line: number;
  end_col: number;
  byte_start: number;
  byte_end: number;
}

export interface Diagnostic {
  code: string;
  message: string;
  hint: string;
  span: DiagnosticSpan;
}

export interface ToolRegistration {
  name: string;
  description?: string;
}

export interface RegistryInput {
  services?: string[];
  tools?: Array<string | ToolRegistration>;
}

export interface Limits {
  fuel?: number | bigint;
  max_memory_bytes?: number | bigint;
  max_fibers?: number | bigint;
  max_tool_calls?: number | bigint;
  max_output_bytes?: number | bigint;
  max_call_depth?: number | bigint;
}

export interface CompileOk {
  v: 1;
  ok: true;
  handle: bigint;
}

export interface CompileErr {
  v: 1;
  ok: false;
  error: Diagnostic;
}

export type CompileResult = CompileOk | CompileErr;

export interface ToolRequest {
  call_id: number | bigint;
  tool_id: number;
  tool: string;
  args: unknown;
  signal?: AbortSignal;
}

export interface DoneStatus {
  v: 1;
  status: "done";
  value: unknown;
  logs?: string[];
}

export interface FailedStatus {
  v: 1;
  status: "failed";
  error: unknown;
  logs?: string[];
}

export interface RejectedStatus {
  v: 1;
  status: "rejected";
  error: Diagnostic;
  logs?: string[];
}

export interface LimitExceededStatus {
  v: 1;
  status: "limit_exceeded";
  limit: string;
  logs?: string[];
}

export interface NeedToolsStatus {
  v: 1;
  status: "need_tools";
  batch: ToolRequest[];
  logs?: string[];
}

export type Status =
  | DoneStatus
  | FailedStatus
  | RejectedStatus
  | LimitExceededStatus
  | NeedToolsStatus;

// Alias for consumers referring to the step/resume result as StepStatus.
export type StepStatus = Status;

// Result of a complete run(): compile errors, a terminal status, or a limit.
export type RunResult =
  | CompileErr
  | DoneStatus
  | FailedStatus
  | RejectedStatus
  | LimitExceededStatus;

export interface DropOk {
  v: 1;
  ok: true;
}

export type DropResult = DropOk | RejectedStatus;

export type ResumeResultInput =
  | { call_id: number | bigint; ok: true; value?: unknown }
  | { call_id: number | bigint; ok: false; error?: unknown };

export type ToolHandler = (
  args: unknown,
  request: ToolRequest,
) => unknown | Promise<unknown>;

export interface RunOptions {
  services?: string[];
  tools?: Array<string | ToolRegistration>;
  limits?: Limits;
  handlers?: Record<string, ToolHandler>;
  signal?: AbortSignal;
}

export interface BloodEffectClient {
  abiVersion(): number;
  dispatch(request: string | Uint8Array | Record<string, unknown>): Record<string, unknown>;
  compile(source: string, registry?: RegistryInput): CompileResult;
  step(handle: Handle, limits?: Limits): Status;
  resume(handle: Handle, results: ResumeResultInput[]): Status;
  drop(handle: Handle): DropResult;
  run(source: string, options?: RunOptions): Promise<RunResult>;
}

export type WasmSource =
  | ArrayBuffer
  | ArrayBufferView
  | WebAssembly.Module
  | WebAssembly.Instance
  | Response
  | Promise<ArrayBuffer | ArrayBufferView | WebAssembly.Module | WebAssembly.Instance | Response>;

type CompiledWasmSource =
  | ArrayBuffer
  | ArrayBufferView
  // lib.dom types WebAssembly.Module as an empty interface, so excluding
  // Instance's `exports` keeps instances out of the compile-only source type.
  | (WebAssembly.Module & { readonly exports?: never })
  | Response;

export type CompileSource =
  | CompiledWasmSource
  | Promise<CompiledWasmSource>;

export interface CompiledBloodEffect {
  module: WebAssembly.Module;
  instantiate(): Promise<BloodEffectClient>;
}

interface BloodExports {
  memory: WebAssembly.Memory;
  __wasm_call_ctors?: () => void;
  blood_alloc(size: number, align: number): number;
  blood_free(ptr: number, size: number): void;
  blood_effect_abi_version(): number;
  blood_effect_dispatch(ptr: number, len: number): bigint | number;
  blood_effect_response_len(handle: bigint): number;
  blood_effect_response_copy(handle: bigint, ptr: number, len: number): number;
  blood_effect_response_free(handle: bigint): void;
}

const SAFE_INT = 9007199254740991n;
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");
const constructedInstances = new WeakSet<WebAssembly.Instance>();

function defineField(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function toBigInt(value: unknown, what = "handle"): bigint {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError(`blood-effect: ${what} number must be a safe integer; pass a bigint`);
    }
    return BigInt(value);
  }
  if (typeof value === "string") {
    if (!/^[0-9]+$/.test(value)) {
      throw new TypeError(`blood-effect: invalid ${what} string`);
    }
    return BigInt(value);
  }
  throw new TypeError(`blood-effect: invalid ${what}`);
}

// A 16+ digit run can hold an integer outside Number's safe range, so it must
// go through the exact parser. Any 16+ digit run (even inside a string) is a
// safe, conservative fallback trigger.
const JSON_UNSAFE_DIGITS = /[0-9]{16}/;
// Exponents with 3+ digits can overflow to Infinity, which the exact parser
// rejects while JSON.parse would return Infinity.
const JSON_UNSAFE_EXPONENT = /[eE][+-]?[0-9]{3}/;

// Exact JSON parser: JSON integers outside Number's safe range become BigInt.
// Wasm handles are opaque u64 values (std.hot tags high bits) and must survive
// compile -> step/resume/drop without precision loss.
function parseJsonExact(text: string): unknown {
  if (!JSON_UNSAFE_DIGITS.test(text) && !JSON_UNSAFE_EXPONENT.test(text)) {
    return JSON.parse(text);
  }
  let i = 0;
  const n = text.length;

  function fail(message: string): never {
    throw new SyntaxError(`blood-effect: invalid JSON response (${message}) at ${i}`);
  }

  function skipWs(): void {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 32 || c === 10 || c === 13 || c === 9) {
        i += 1;
      } else {
        break;
      }
    }
  }

  function parseString(): string {
    if (text.charCodeAt(i) !== 34) {
      fail("expected string");
    }
    const start = i;
    i += 1;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 34) {
        i += 1;
        return JSON.parse(text.slice(start, i)) as string;
      }
      if (c === 92) {
        i += 2;
        continue;
      }
      if (c < 32) {
        fail("control character in string");
      }
      i += 1;
    }
    return fail("unterminated string");
  }

  function parseNumber(): number | bigint {
    const start = i;
    if (text[i] === "-") {
      i += 1;
    }
    const intStart = i;
    let digits = 0;
    while (i < n && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) {
      i += 1;
      digits += 1;
    }
    if (digits === 0) {
      fail("invalid number");
    }
    if (digits > 1 && text.charCodeAt(intStart) === 48) {
      fail("leading zero");
    }
    let isInteger = true;
    if (text[i] === ".") {
      isInteger = false;
      i += 1;
      let frac = 0;
      while (i < n && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) {
        i += 1;
        frac += 1;
      }
      if (frac === 0) {
        fail("invalid fraction");
      }
    }
    if (text[i] === "e" || text[i] === "E") {
      isInteger = false;
      i += 1;
      if (text[i] === "+" || text[i] === "-") {
        i += 1;
      }
      let exp = 0;
      while (i < n && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) {
        i += 1;
        exp += 1;
      }
      if (exp === 0) {
        fail("invalid exponent");
      }
    }
    const raw = text.slice(start, i);
    if (isInteger) {
      const big = BigInt(raw);
      const magnitude = big < 0n ? -big : big;
      if (magnitude <= SAFE_INT) {
        return raw === "-0" ? -0 : Number(big);
      }
      return big;
    }
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      fail("number out of range");
    }
    return value;
  }

  function parseValue(): unknown {
    skipWs();
    if (i >= n) {
      return fail("unexpected end");
    }
    const ch = text[i];
    if (ch === "{") {
      i += 1;
      const obj: Record<string, unknown> = {};
      skipWs();
      if (text[i] === "}") {
        i += 1;
        return obj;
      }
      while (true) {
        skipWs();
        const key = parseString();
        skipWs();
        if (text[i] !== ":") {
          fail("expected ':'");
        }
        i += 1;
        defineField(obj, key, parseValue());
        skipWs();
        if (text[i] === ",") {
          i += 1;
          continue;
        }
        if (text[i] === "}") {
          i += 1;
          return obj;
        }
        fail("expected ',' or '}'");
      }
    }
    if (ch === "[") {
      i += 1;
      const arr: unknown[] = [];
      skipWs();
      if (text[i] === "]") {
        i += 1;
        return arr;
      }
      while (true) {
        arr.push(parseValue());
        skipWs();
        if (text[i] === ",") {
          i += 1;
          continue;
        }
        if (text[i] === "]") {
          i += 1;
          return arr;
        }
        fail("expected ',' or ']'");
      }
    }
    if (ch === '"') {
      return parseString();
    }
    if (text.startsWith("true", i)) {
      i += 4;
      return true;
    }
    if (text.startsWith("false", i)) {
      i += 5;
      return false;
    }
    if (text.startsWith("null", i)) {
      i += 4;
      return null;
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      return parseNumber();
    }
    fail("unexpected token");
  }

  const value = parseValue();
  skipWs();
  if (i !== n) {
    fail("trailing data");
  }
  return value;
}

// Exact JSON serializer: BigInt is emitted as a raw JSON integer token so u64
// handles reach the Wasm protocol without precision loss.
function stringifyJson(value: unknown, seen: WeakSet<object> = new WeakSet()): string {
  if (value === null) {
    return "null";
  }
  const type = typeof value;
  if (type === "boolean") {
    return value ? "true" : "false";
  }
  if (type === "string") {
    return JSON.stringify(value);
  }
  if (type === "bigint") {
    return (value as bigint).toString();
  }
  if (type === "number") {
    const num = value as number;
    if (!Number.isFinite(num)) {
      throw new TypeError("blood-effect: non-finite numbers must use wire value encoding");
    }
    return Object.is(num, -0) ? "-0" : String(num);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new TypeError("blood-effect: circular reference in request object");
    }
    seen.add(value);
    try {
      const parts: string[] = [];
      for (let i = 0; i < value.length; i += 1) {
        const item = value[i];
        parts.push(item === undefined ? "null" : stringifyJson(item, seen));
      }
      return `[${parts.join(",")}]`;
    } finally {
      seen.delete(value);
    }
  }
  if (type === "object") {
    const obj = value as Record<string, unknown>;
    if (seen.has(obj)) {
      throw new TypeError("blood-effect: circular reference in request object");
    }
    seen.add(obj);
    try {
      const parts: string[] = [];
      for (const key of Object.keys(obj)) {
        const item = obj[key];
        if (item === undefined) {
          continue;
        }
        parts.push(`${JSON.stringify(key)}:${stringifyJson(item, seen)}`);
      }
      return `{${parts.join(",")}}`;
    } finally {
      seen.delete(obj);
    }
  }
  throw new TypeError(`blood-effect: cannot encode ${type} as JSON`);
}

const WIRE_DEPTH_LIMIT = 64;

function assertPlainWireObject(obj: object, path: string): void {
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) {
    const ctor: unknown = proto.constructor;
    const name = typeof ctor === "function" && typeof ctor.name === "string" ? ctor.name : "object";
    throw new TypeError(
      `blood-effect: wire values must be plain objects, got ${name} (${path})`,
    );
  }
}

function encodeWireValue(
  value: unknown,
  path: string,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (depth > WIRE_DEPTH_LIMIT) {
    throw new TypeError(`blood-effect: wire value nesting is too deep (${path})`);
  }
  const type = typeof value;
  if (type === "boolean" || type === "string") {
    return value;
  }
  if (type === "bigint") {
    const big = value as bigint;
    if (big < I64_MIN || big > I64_MAX) {
      throw new RangeError(
        `blood-effect: bigint ${big.toString()} is out of signed i64 range (${path})`,
      );
    }
    if (big >= -SAFE_INT && big <= SAFE_INT) {
      return Number(big);
    }
    return { $int: big.toString() };
  }
  if (type === "number") {
    const num = value as number;
    if (Number.isNaN(num)) {
      return { $float: "NaN" };
    }
    if (num === Infinity) {
      return { $float: "Infinity" };
    }
    if (num === -Infinity) {
      return { $float: "-Infinity" };
    }
    if (Object.is(num, -0)) {
      return { $float: "-0" };
    }
    return num;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new TypeError(`blood-effect: circular reference in wire value (${path})`);
    }
    seen.add(value);
    try {
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i += 1) {
        const item = value[i];
        out.push(
          item === undefined ? null : encodeWireValue(item, `${path}[${i}]`, depth + 1, seen),
        );
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  if (type === "object") {
    const obj = value as Record<string, unknown>;
    assertPlainWireObject(obj, path);
    if (seen.has(obj)) {
      throw new TypeError(`blood-effect: circular reference in wire value (${path})`);
    }
    seen.add(obj);
    try {
      const keys = Object.keys(obj);
      const out: Record<string, unknown> = {};
      const present: string[] = [];
      for (const key of keys) {
        const item = obj[key];
        if (item === undefined) {
          continue;
        }
        defineField(out, key, encodeWireValue(item, `${path}.${key}`, depth + 1, seen));
        present.push(key);
      }
      if (present.length === 1 && present[0].startsWith("$")) {
        const wrapped: Record<string, unknown> = {};
        defineField(wrapped, "$obj", out);
        return wrapped;
      }
      return out;
    } finally {
      seen.delete(obj);
    }
  }
  throw new TypeError(
    `blood-effect: unsupported wire value type ${type} (${path})`,
  );
}

function decodeWireValue(value: unknown, depth = 0): unknown {
  if (depth > WIRE_DEPTH_LIMIT) {
    throw new TypeError("blood-effect: wire value nesting is too deep");
  }
  if (Array.isArray(value)) {
    return value.map((item) => decodeWireValue(item, depth + 1));
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.length === 1) {
      const key = keys[0];
      if (key === "$int" && typeof obj.$int === "string" && /^-?[0-9]+$/.test(obj.$int)) {
        return BigInt(obj.$int);
      }
      if (key === "$float" && typeof obj.$float === "string") {
        if (obj.$float === "NaN") {
          return Number.NaN;
        }
        if (obj.$float === "Infinity") {
          return Infinity;
        }
        if (obj.$float === "-Infinity") {
          return -Infinity;
        }
        if (obj.$float === "-0") {
          return -0;
        }
      }
      if (key === "$obj" && obj.$obj !== null && typeof obj.$obj === "object" && !Array.isArray(obj.$obj)) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(obj.$obj as Record<string, unknown>)) {
          defineField(out, k, decodeWireValue(v, depth + 1));
        }
        return out;
      }
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      defineField(out, k, decodeWireValue(v, depth + 1));
    }
    return out;
  }
  return value;
}

function decodeStatus(response: Record<string, unknown>): Status {
  const status = { ...response } as Record<string, unknown>;
  if (status.status === "done" && "value" in status) {
    status.value = decodeWireValue(status.value);
  } else if (status.status === "failed" && "error" in status) {
    status.error = decodeWireValue(status.error);
  } else if (status.status === "need_tools" && Array.isArray(status.batch)) {
    status.batch = (status.batch as unknown[]).map((entry) => {
      const req = { ...(entry as Record<string, unknown>) };
      req.args = decodeWireValue(req.args);
      return req;
    });
  }
  return status as unknown as Status;
}

function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) {
    return signal.reason;
  }
  if (typeof DOMException === "function") {
    return new DOMException("This operation was aborted", "AbortError");
  }
  const error = new Error("This operation was aborted");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw abortReason(signal);
  }
}

function errorPayload(error: unknown): unknown {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string" || typeof error === "number" || typeof error === "bigint" || typeof error === "boolean" || error === null) {
    return error;
  }
  return String(error);
}

async function compileModule(source: CompileSource): Promise<WebAssembly.Module> {
  const resolved = await source;
  if (resolved instanceof WebAssembly.Module) {
    return resolved;
  }
  let bytes: ArrayBuffer | ArrayBufferView;
  if (resolved instanceof Response) {
    if (!resolved.ok) {
      throw new Error(
        `blood-effect: failed to fetch Wasm (${resolved.status}${resolved.statusText ? ` ${resolved.statusText}` : ""})`,
      );
    }
    const contentType = resolved.headers
      .get("content-type")
      ?.split(";", 1)[0]
      .trim()
      .toLowerCase();
    const canStream =
      contentType === "application/wasm" &&
      typeof WebAssembly.compileStreaming === "function" &&
      !resolved.bodyUsed &&
      !resolved.body?.locked;
    if (canStream) {
      try {
        return await WebAssembly.compileStreaming(resolved);
      } catch (error) {
        if (
          error instanceof WebAssembly.CompileError ||
          resolved.bodyUsed ||
          resolved.body?.locked
        ) {
          throw error;
        }
        // Pre-consumption MIME/non-streaming rejection: retry via compile(bytes).
      }
    }
    bytes = await resolved.arrayBuffer();
  } else if (resolved instanceof ArrayBuffer || ArrayBuffer.isView(resolved)) {
    bytes = resolved;
  } else {
    throw new TypeError("blood-effect: unsupported Wasm source");
  }
  return WebAssembly.compile(bytes);
}

export async function compileBloodEffect(source: CompileSource): Promise<CompiledBloodEffect> {
  const module = await compileModule(source);
  return {
    module,
    instantiate: async () =>
      bindInstance(await WebAssembly.instantiate(module, {})),
  };
}

export async function loadBloodEffect(source: WasmSource): Promise<BloodEffectClient> {
  const resolved = await source;
  if (resolved instanceof WebAssembly.Instance) {
    return bindInstance(resolved);
  }
  const compiled = await compileBloodEffect(resolved);
  return compiled.instantiate();
}

function bindInstance(instance: WebAssembly.Instance): BloodEffectClient {
  const exports = instance.exports as unknown as BloodExports;
  const required: Array<keyof BloodExports> = [
    "memory",
    "blood_alloc",
    "blood_free",
    "blood_effect_abi_version",
    "blood_effect_dispatch",
    "blood_effect_response_len",
    "blood_effect_response_copy",
    "blood_effect_response_free",
  ];
  for (const name of required) {
    if (!(name in exports)) {
      throw new Error(`blood-effect: missing Wasm export ${name}`);
    }
  }
  if (!constructedInstances.has(instance)) {
    constructedInstances.add(instance);
    if (typeof exports.__wasm_call_ctors === "function") {
      exports.__wasm_call_ctors();
    }
  }
  const memory = exports.memory;

  function sendRequestBytes(requestBytes: Uint8Array): string {
    const len = requestBytes.length;
    let requestPtr = 0;
    if (len > 0) {
      requestPtr = exports.blood_alloc(len, 16) >>> 0;
      if (requestPtr === 0) {
        throw new Error("blood-effect: blood_alloc failed for request");
      }
      new Uint8Array(memory.buffer, requestPtr, len).set(requestBytes);
    }
    let rawHandle: bigint | number;
    try {
      rawHandle = exports.blood_effect_dispatch(requestPtr, len);
    } finally {
      if (requestPtr !== 0) {
        exports.blood_free(requestPtr, len);
      }
    }
    const handle = toBigInt(rawHandle, "response handle");
    if (handle === 0n) {
      throw new Error("blood-effect: dispatch returned no response handle");
    }
    try {
      const responseLen = exports.blood_effect_response_len(handle) >>> 0;
      if (responseLen === 0) {
        return "";
      }
      const outPtr = exports.blood_alloc(responseLen, 16) >>> 0;
      if (outPtr === 0) {
        throw new Error("blood-effect: blood_alloc failed for response");
      }
      try {
        const copied = exports.blood_effect_response_copy(handle, outPtr, responseLen) >>> 0;
        if (copied === 0) {
          return "";
        }
        if (copied > responseLen) {
          throw new Error("blood-effect: response_copy exceeded staged length");
        }
        const view = new Uint8Array(memory.buffer, outPtr, copied);
        return decoder.decode(view);
      } finally {
        exports.blood_free(outPtr, responseLen);
      }
    } finally {
      exports.blood_effect_response_free(handle);
    }
  }

  function dispatchRaw(request: string | Uint8Array | Record<string, unknown>): Record<string, unknown> {
    let bytes: Uint8Array;
    if (typeof request === "string") {
      bytes = encoder.encode(request);
    } else if (request instanceof Uint8Array) {
      bytes = request;
    } else {
      bytes = encoder.encode(stringifyJson(request));
    }
    const text = sendRequestBytes(bytes);
    const parsed = parseJsonExact(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("blood-effect: protocol response must be a JSON object");
    }
    return parsed as Record<string, unknown>;
  }

  function encodeRegistry(registry: RegistryInput = {}): Record<string, unknown> {
    const services = registry.services ?? [];
    const tools = (registry.tools ?? []).map((tool) => {
      if (typeof tool === "string") {
        return { name: tool };
      }
      return tool.description === undefined
        ? { name: tool.name }
        : { name: tool.name, description: tool.description };
    });
    return { services, tools };
  }

  function compile(source: string, registry: RegistryInput = {}): CompileResult {
    const response = dispatchRaw({
      v: 1,
      op: "compile",
      source,
      registry: encodeRegistry(registry),
    });
    if (response.ok === true) {
      return { v: 1, ok: true, handle: toBigInt(response.handle, "program handle") };
    }
    return response as unknown as CompileErr;
  }

  function step(handle: Handle, limits?: Limits): Status {
    const request: Record<string, unknown> = { v: 1, op: "step", handle: toBigInt(handle) };
    if (limits !== undefined) {
      request.limits = limits;
    }
    return decodeStatus(dispatchRaw(request));
  }

  function resume(handle: Handle, results: ResumeResultInput[]): Status {
    const encoded = results.map((result) => {
      if (result.ok === true) {
        return {
          call_id: result.call_id,
          ok: true,
          value: encodeWireValue(result.value, "resume result value"),
        };
      }
      return {
        call_id: result.call_id,
        ok: false,
        error: encodeWireValue(result.error, "resume result error"),
      };
    });
    return decodeStatus(
      dispatchRaw({ v: 1, op: "resume", handle: toBigInt(handle), results: encoded }),
    );
  }

  function drop(handle: Handle): DropResult {
    return dispatchRaw({ v: 1, op: "drop", handle: toBigInt(handle) }) as unknown as DropResult;
  }

  async function run(source: string, options: RunOptions = {}): Promise<RunResult> {
    const signal = options.signal ?? undefined;
    throwIfAborted(signal);
    const request: Record<string, unknown> = {
      v: 1,
      op: "run",
      source,
      registry: encodeRegistry(options),
    };
    if (options.limits !== undefined) {
      request.limits = options.limits;
    }
    const response = dispatchRaw(request);
    if (response.ok === false) {
      return response as unknown as CompileErr;
    }
    const logs: string[] = [];
    let status: Status = decodeStatus(response);
    if (Array.isArray(status.logs)) {
      for (const line of status.logs) {
        logs.push(line);
      }
    }
    if (status.status !== "need_tools") {
      return logs.length > 0 ? { ...status, logs } : status;
    }
    const handle = toBigInt(response.handle, "program handle");
    try {
      throwIfAborted(signal);
      while (status.status === "need_tools") {
        const batch = status.batch;
        const activeSignal = signal;
        throwIfAborted(activeSignal);
        let onAbort: (() => void) | null = null;
        const aborted =
          activeSignal === undefined
            ? null
            : new Promise<never>((_, reject) => {
                onAbort = () => reject(abortReason(activeSignal));
                activeSignal.addEventListener("abort", onAbort);
              });
        const handlerResults = Promise.all(
          batch.map(async (request) => {
            throwIfAborted(activeSignal);
            const handler =
              options.handlers != null &&
              Object.prototype.hasOwnProperty.call(options.handlers, request.tool)
                ? options.handlers[request.tool]
                : undefined;
            if (!handler) {
              return {
                call_id: request.call_id,
                ok: false as const,
                error: `no handler for tool: ${request.tool}`,
              };
            }
            try {
              const handlerRequest =
                activeSignal === undefined ? request : { ...request, signal: activeSignal };
              const value = await handler(request.args, handlerRequest);
              return { call_id: request.call_id, ok: true as const, value };
            } catch (error) {
              return { call_id: request.call_id, ok: false as const, error: errorPayload(error) };
            }
          }),
        );
        let results: ResumeResultInput[];
        try {
          results =
            aborted === null
              ? await handlerResults
              : await Promise.race([handlerResults, aborted]);
        } finally {
          if (activeSignal !== undefined && onAbort !== null) {
            activeSignal.removeEventListener("abort", onAbort);
          }
          // Observe late rejections from handlers that lost the abort race.
          handlerResults.catch(() => {});
        }
        throwIfAborted(activeSignal);
        status = resume(handle, results);
        if (Array.isArray(status.logs)) {
          for (const line of status.logs) {
            logs.push(line);
          }
        }
      }
      return logs.length > 0 ? { ...status, logs } : status;
    } finally {
      drop(handle);
    }
  }

  return {
    abiVersion: () => exports.blood_effect_abi_version() >>> 0,
    dispatch: dispatchRaw,
    compile,
    step,
    resume,
    drop,
    run,
  };
}
