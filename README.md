# blood-effect

A sandboxed, interpreted bytecode VM for an Effect 4 subset, written in Blood for codemode execution on native platforms and WebAssembly.

## Goal

Run untrusted codemode programs safely and predictably. Programs are parsed and checked against an allow-list before execution, compiled to register-based bytecode, and executed by a cooperative fiber VM that talks to the host only through an explicit suspend/resume protocol.

## Architecture

1. **Parser and allow-list gate** — pure Blood; parses source and rejects anything outside the supported Effect 4 surface before compilation.
2. **Register-based bytecode** — the validated program is lowered to a compact instruction set with explicit registers and structured control flow.
3. **Cooperative fiber VM** — executes bytecode in sandboxed fibers that yield cooperatively and observe deterministic step/heap budgets.
4. **`NeedTools` suspend/resume protocol** — when a program requests host capabilities, the VM suspends with a structured `NeedTools` request and resumes with the host's result.

## Non-goals

- No JIT or native code generation; execution is interpreted bytecode.
- No general JavaScript/TypeScript runtime or Node compatibility layer.
- No general-purpose language beyond the Effect 4 subset admitted by the allow-list gate.
- No ambient host access: capabilities are only available through the `NeedTools` protocol.

## WebAssembly ABI

The `wasm32-unknown-unknown` cdylib exports the versioned JSON protocol ABI (spec §6.5):

- `blood_effect_abi_version() -> u32`
- `blood_effect_dispatch(request: [u8]) -> u64`
- `blood_effect_response_len(response_handle: u64) -> u32`
- `blood_effect_response_copy(response_handle: u64, out: [u8]) -> u32`
- `blood_effect_response_free(response_handle: u64)`

The runtime also exports `memory`, `blood_alloc`, and `blood_free` for host scratch buffers. Requests are UTF-8 JSON with `"v": 1` (`compile`, `step`, `resume`, `drop`). Live programs are opaque `std.hot` handles; there are no host imports and no mutable globals.

## JavaScript wrapper and smoke test

`js/blood-effect.ts` is a zero-dependency TypeScript wrapper usable in browsers, Electron, mobile WebViews, and Node. It handles `__wasm_call_ctors()`, `blood_alloc`/`blood_free`, linear-memory view refresh after calls, exact `u64` handle serialization via `BigInt`, and the `compile -> step -> need_tools -> Promise.all -> resume -> drop` loop.

```ts
import { loadBloodEffect } from "./js/blood-effect.ts";

const client = await loadBloodEffect(bytes); // Uint8Array / ArrayBuffer / Module / Instance / Response
const result = await client.run(source, {
  services: ["Console.log", "Clock.now"],
  tools: [{ name: "search", description: "lookup" }],
  handlers: { search: async (args) => `found:${args}` },
});
```

To reuse one compiled `WebAssembly.Module` across fresh, isolated instances:

```ts
import { compileBloodEffect } from "./js/blood-effect.ts";

const compiled = await compileBloodEffect(bytes); // Uint8Array / ArrayBuffer / Module / Response
const first = await compiled.instantiate(); // fresh WebAssembly.Instance + linear memory
const second = await compiled.instantiate();
```

`compileBloodEffect` rejects non-OK `Response` sources, uses `WebAssembly.compileStreaming` when available, and falls back to `arrayBuffer()` plus `WebAssembly.compile` for non-streaming or MIME-incompatible responses. `run()` resolves to a narrow `RunResult` (never `CompileOk` or `need_tools`) and forwards its `AbortSignal` as optional `request.signal` to tool handlers. BigInt wire values must fit signed i64 (`-2^63` to `2^63 - 1`); out-of-range values throw `RangeError` at the JS boundary.

Pass `signal` in `run(source, { signal })` to cancel a run cooperatively and drop its Wasm handle promptly. `limits.fuel` bounds logical VM operations, not host tool stalls or wall-clock time; use a Web Worker with `worker.terminate()` when you need a hard wall-clock deadline:

```ts
// js/worker.ts — start compiling eagerly, register the handler synchronously,
// then serve every run in a fresh isolated instance.
import { compileBloodEffect } from "./blood-effect.ts";

const compiledPromise = compileBloodEffect(
  fetch(new URL("../target/blood_effect.wasm", import.meta.url)),
);

self.onmessage = async (event: MessageEvent<{ source: string }>) => {
  try {
    const compiled = await compiledPromise;
    const client = await compiled.instantiate();
    const result = await client.run(event.data.source, { services: ["Console.log"] });
    self.postMessage({ ok: true, result });
  } catch (error) {
    self.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
};

// main.ts — enforce a hard wall-clock timeout with worker.terminate().
// The worker stays alive between runs; terminate it only on timeout or error.
const worker = new Worker(new URL("./js/worker.ts", import.meta.url), { type: "module" });
const timeoutMs = 5000;
const result = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => {
    worker.terminate();
    reject(new Error(`blood-effect timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  worker.onmessage = (event) => {
    clearTimeout(timer);
    const message = event.data;
    if (message.ok) {
      resolve(message.result);
    } else {
      reject(new Error(message.error));
    }
  };
  worker.onerror = (event) => {
    clearTimeout(timer);
    worker.terminate();
    reject(event.error ?? new Error(event.message));
  };
  worker.postMessage({ source: `import { Effect } from "effect"\nEffect.succeed(42)` });
});
```

## Differential fixtures and benchmarks

- `fixtures/effect4/` holds positive Effect 4 subset programs; `fixtures/reject/` holds negative compile-diagnostic programs; `fixtures/manifest.json` describes registries, handlers, and expected outcomes.
- `node js/diff-effect4.mjs --blood-only` runs the whole corpus against `target/blood_effect.wasm` with zero external dependencies. With an isolated `effect` v4 install (for example `EFFECT_NODE_MODULES=/tmp/blood-effect-m4/node_modules`), full mode also runs the positive fixtures against real Effect 4 through a compatibility shim (`js/diff-effect4.mjs`) and compares observable outcomes, with intentional API and behavioral differences documented below.
- `node js/fuzz.mjs --seed 1 --iters 500` runs the deterministic mutating Wasm ABI/VM fuzzer (grammar-mutated sources, malformed envelopes, wire result trees, handle lifecycle probes) against `target/blood_effect.wasm` with zero dependencies. Failures print the seed, iteration, failing input, and a `--replay` command.
- `node js/bench.mjs` compares `target/blood_effect.wasm` against `quickjs-emscripten`; measured results and reproduction steps are in [docs/benchmarks.md](docs/benchmarks.md).

## Differences from upstream Effect 4.2

`blood-effect` implements an Effect 4 subset, not the full upstream API.
Upstream Effect 4.2 spellings `Effect.catch`, `Effect.forkChild`,
`Clock.currentTimeMillis`, `pipe`, and `Schema.decodeUnknownSync` are native
allow-listed aliases for the subset spellings below. Full differential mode maps the legacy subset surface onto
real Effect 4 with a small compatibility shim and flags intentional divergences
explicitly.

### API names and signatures

| blood-effect subset | Upstream Effect 4.2 |
|---|---|
| `Effect.catchAll` / `Effect.catch` | `Effect.catch` |
| `Effect.orElse` | `Effect.catch` |
| `Fiber.fork` / `Effect.forkChild` | `Effect.forkChild` |
| `Clock.now` / `Clock.currentTimeMillis` | `Clock.currentTimeMillis` |
| `Schema.decode(schema, json)` / `Schema.decodeUnknownSync(schema)(JSON.parse(json))` | `Schema.decodeUnknownSync(schema)(JSON.parse(json))` |
| `pipe(effect, Effect.map(fn), ...)` | `pipe(effect, Effect.map(fn), ...)` |
| `Schedule.exponential(base, cap)` | `Schedule.exponential(base, factor?)` + `Schedule.modifyDelay` |

`js/diff-effect4.mjs` shims only the legacy subset spellings and signatures
that upstream Effect 4 does not expose directly; native upstream aliases pass
through unchanged.

### Behavioral differences

These return/signature semantics are intentionally kept for `v0.1.0` as
non-breaking choices:

- `Ref.update` returns the updated value (like `Ref.updateAndGet`); upstream
  Effect 4.2 returns `void`. Side effects match.
- `Effect.repeat` returns the last effect value; upstream Effect 4.2 returns
  the schedule output.
- `Schedule.exponential(base, cap)` takes an explicit `cap` argument; upstream
  uses `Schedule.exponential(base, factor?)` plus `Schedule.modifyDelay`.
- `Schema.decode(schema, jsonString)` parses a JSON string directly; upstream
  uses `Schema.decodeUnknownSync(schema)(JSON.parse(jsonString))`. Both forms
  are accepted natively.
- The deterministic virtual clock starts at `0`; upstream wall-clock
  `Clock.currentTimeMillis` is Unix epoch milliseconds.
- String `.length` counts Unicode scalar values; JavaScript/upstream
  counts UTF-16 code units.
- Float `ToString` uses shortest scientific notation past 16 digits
  (`9.223372036854776e18`), whereas JavaScript renders `9223372036854776000`.
- `Schema.Int` accepts strict integer JSON syntax only; tokens like `1.0` and
  `1e2` are rejected. Struct decoding also rejects excess fields.

## Local commands

```sh
blood-gate
blood build --release --opt z --target wasm32-unknown-unknown --emit cdylib -o target/blood_effect.wasm
node js/smoke.mjs
node js/fuzz.mjs --seed 1 --iters 500
node js/diff-effect4.mjs --blood-only
```
