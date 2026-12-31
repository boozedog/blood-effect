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

## Local commands

```sh
blood-gate
blood build --release --opt z --target wasm32-unknown-unknown --emit cdylib -o target/blood_effect.wasm
node js/smoke.mjs
```
