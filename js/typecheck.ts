// Type-level contract checks for the public js/blood-effect.ts wrapper API.
// Erased by Node's native type stripping; no runtime imports or side effects.

import type {
  BloodEffectClient,
  CompiledBloodEffect,
  CompileErr,
  CompileOk,
  CompileResult,
  CompileSource,
  Diagnostic,
  DropResult,
  Handle,
  Limits,
  NeedToolsStatus,
  RegistryInput,
  ResumeResultInput,
  RunOptions,
  RunResult,
  Status,
  StepStatus,
  ToolHandler,
  ToolRequest,
  WasmSource,
  compileBloodEffect,
  loadBloodEffect,
} from "./blood-effect.ts";

type Expect<T extends true> = T;
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Accepts<Target, Value> = [Value] extends [Target] ? true : false;

// Handles and resume payloads accept both BigInt and JSON-safe forms.
type _BigIntHandle = Expect<Accepts<Handle, bigint>>;
type _NumericHandle = Expect<Accepts<Handle, number>>;
type _StringHandle = Expect<Accepts<Handle, string>>;
type _BigIntLimits = Expect<
  Accepts<
    Limits,
    {
      fuel: bigint;
      max_memory_bytes: bigint;
      max_fibers: bigint;
      max_tool_calls: bigint;
      max_output_bytes: bigint;
      max_call_depth: bigint;
    }
  >
>;
type _BigIntResumeCall = Expect<
  Accepts<ResumeResultInput, { call_id: bigint; ok: true; value: unknown }>
>;
type _NumberResumeCall = Expect<
  Accepts<ResumeResultInput, { call_id: number; ok: false; error: unknown }>
>;

// Compile and status results narrow cleanly on their discriminants.
type _CompileOk = Expect<Equal<Extract<CompileResult, { ok: true }>["handle"], bigint>>;
type _CompileErr = Expect<Equal<Extract<CompileResult, { ok: false }>["error"], Diagnostic>>;
type _StatusAlias = Expect<Equal<StepStatus, Status>>;
type _NeedTools = Expect<
  Equal<Extract<Status, { status: "need_tools" }>["batch"], ToolRequest[]>
>;
type _Rejected = Expect<Equal<Extract<Status, { status: "rejected" }>["error"], Diagnostic>>;
type _DropResult = Expect<Accepts<DropResult, { v: 1; ok: true }>>;
type _RejectedDrop = Expect<Accepts<DropResult, Extract<Status, { status: "rejected" }>>>;

// Handler maps and ToolHandler are ergonomic for sync and async handlers.
type _HandlerMap = Expect<Equal<NonNullable<RunOptions["handlers"]>, Record<string, ToolHandler>>>;
type _SyncHandler = Expect<Accepts<ToolHandler, (args: unknown, request: ToolRequest) => unknown>>;
type _AsyncHandler = Expect<
  Accepts<ToolHandler, (args: unknown, request: ToolRequest) => Promise<unknown>>
>;
type _RunOptions = Expect<
  Accepts<
    RunOptions,
    {
      services: string[];
      tools: Array<string | { name: string; description?: string }>;
      limits: Limits;
      handlers: Record<string, ToolHandler>;
    }
  >
>;
type _RunOptionsSignal = Expect<Accepts<RunOptions, { signal: AbortSignal }>>;
type _RunOptionsControllerSignal = Expect<
  Accepts<RunOptions, { signal: AbortController["signal"] }>
>;
type _RunOptionsTimeoutSignal = Expect<
  Accepts<RunOptions, { signal: ReturnType<typeof AbortSignal.timeout> }>
>;
type _RunOptionsRejectsStringSignal = Expect<
  Equal<Accepts<RunOptions, { signal: string }>, false>
>;
type _RunOptionsRejectsNumberSignal = Expect<
  Equal<Accepts<RunOptions, { signal: number }>, false>
>;

// Client methods retain their public signatures.
type _StepMethod = Expect<
  Equal<BloodEffectClient["step"], (handle: Handle, limits?: Limits) => StepStatus>
>;
type _ResumeMethod = Expect<
  Equal<BloodEffectClient["resume"], (handle: Handle, results: ResumeResultInput[]) => StepStatus>
>;
type _CompileMethod = Expect<
  Equal<BloodEffectClient["compile"], (source: string, registry?: RegistryInput) => CompileResult>
>;
type _DropMethod = Expect<Equal<BloodEffectClient["drop"], (handle: Handle) => DropResult>>;
type _RunMethod = Expect<
  Equal<
    BloodEffectClient["run"],
    (source: string, options?: RunOptions) => Promise<RunResult>
  >
>;
type _RunResultAssignable = Expect<Accepts<CompileResult | Status, RunResult>>;
type _RunResultExcludesCompileOk = Expect<Equal<Accepts<RunResult, CompileOk>, false>>;
type _RunResultExcludesNeedTools = Expect<Equal<Accepts<RunResult, NeedToolsStatus>, false>>;
type _RunResultCompileErr = Expect<Equal<Extract<RunResult, { ok: false }>, CompileErr>>;
type _ToolRequestSignal = Expect<Equal<ToolRequest["signal"], AbortSignal | undefined>>;
type _ToolRequestSignalInput = Expect<
  Accepts<
    ToolRequest,
    {
      call_id: bigint;
      tool_id: number;
      tool: string;
      args: unknown;
      signal: AbortSignal;
    }
  >
>;
type _ToolRequestNoSignalInput = Expect<
  Accepts<ToolRequest, { call_id: bigint; tool_id: number; tool: string; args: unknown }>
>;
type _StepHandle = Expect<Accepts<Parameters<BloodEffectClient["step"]>[0], bigint>>;
type _DropHandle = Expect<Accepts<Parameters<BloodEffectClient["drop"]>[0], bigint>>;

// Wasm loading accepts every documented source shape and excludes nullish values.
type _WasmArrayBuffer = Expect<Accepts<WasmSource, ArrayBuffer>>;
type _WasmArrayBufferView = Expect<Accepts<WasmSource, ArrayBufferView>>;
type _WasmModule = Expect<Accepts<WasmSource, WebAssembly.Module>>;
type _WasmInstance = Expect<Accepts<WasmSource, WebAssembly.Instance>>;
type _WasmResponse = Expect<Accepts<WasmSource, Response>>;
type _WasmPromise = Expect<Accepts<WasmSource, Promise<Response>>>;
type _WasmRejectsNull = Expect<Equal<Accepts<WasmSource, null>, false>>;
type _WasmRejectsUndefined = Expect<Equal<Accepts<WasmSource, undefined>, false>>;
type _LoadBloodEffect = Expect<
  Equal<typeof loadBloodEffect, (source: WasmSource) => Promise<BloodEffectClient>>
>;

// Compiled module handles expose the reusable Module and a fresh-instance factory.
type _CompiledModule = Expect<Equal<CompiledBloodEffect["module"], WebAssembly.Module>>;
type _CompiledInstantiate = Expect<
  Equal<CompiledBloodEffect["instantiate"], () => Promise<BloodEffectClient>>
>;
type _CompileSourceArrayBuffer = Expect<Accepts<CompileSource, ArrayBuffer>>;
type _CompileSourceArrayBufferView = Expect<Accepts<CompileSource, ArrayBufferView>>;
type _CompileSourceModule = Expect<Accepts<CompileSource, WebAssembly.Module>>;
type _CompileSourceResponse = Expect<Accepts<CompileSource, Response>>;
type _CompileSourcePromise = Expect<Accepts<CompileSource, Promise<Response>>>;
type _CompileSourceRejectsInstance = Expect<
  Equal<Accepts<CompileSource, WebAssembly.Instance>, false>
>;
type _CompileSourceRejectsNull = Expect<Equal<Accepts<CompileSource, null>, false>>;
type _CompileSourceRejectsUndefined = Expect<Equal<Accepts<CompileSource, undefined>, false>>;
type _CompileBloodEffect = Expect<
  Equal<typeof compileBloodEffect, (source: CompileSource) => Promise<CompiledBloodEffect>>
>;
