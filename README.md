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

## Local commands

```sh
blood-gate
blood build --target wasm32-unknown-unknown --emit cdylib -o target/blood_effect.wasm
```

The library exports `blood_effect_abi_version` and the parser-gate diagnostic entry `blood_effect_check_m1_json`, plus the standard `blood_alloc` and `blood_free` host helpers.
