# blood-effect v0.3.0

`v0.3.0` focuses on VM, compiler, and frontend throughput, a single-shot JS protocol op, and refreshed Wasm size and benchmark baselines. 12 PRs merged since `v0.2.0`.

## Highlights

### VM & Runtime Performance

- **`run_hot_slice` inner loop** with cold opcode arms outlined into `exec_*` helpers (pre-`wasm-opt` `run()` drops from `26,664 B` / 129 locals to `6,127 B` / 57 locals, −77.0%), inline wrap+overflow checks for `Add`/`Sub`, a 31-bit fast `Mul` path avoiding `__multi3` on wasm32, and exact per-instruction fuel charging including mid-pair `pc`.
- **`ForOfNext` superinstruction** with a pre-loop `ArrLen` check preserving non-array `TypeError`, read-before-write aliasing safety, and full verifier/handler-depth/remap/fuzz coverage.
- **Compare-branch fusion**: `JmpIfNot{Eq,Ne,Lt,Le,Gt,Ge}` emitted by `.If` for all six comparisons, with an `int`/`int` fast path (2 fuel, exact cold fallback).
- **`FuncMeta.capture_count`** packed into 2 free padding bytes (`FuncMeta` stays 12 B, asserted): array callback captures preload once before element 0, verifier enforces read-only capture slots across all writing opcodes, `map`/`filter`/`find` emit zero capture-unpack ops, `zero_regs_from` starts at `3 + capture_count`, and a hot-slice sync-callback `Ret` fast path covers `map`/`find`/non-matching `filter` (`ref_env_reuse` preserved).
- **Hoisted `run()` views and inline `i64` fast path**: immutable `code_view`/`const_view` hoisted out of the dispatch loop with OOB PC and `const_pool` handling preserved; `(.Int, .Int)` fast path for arithmetic/comparison with checked ops and `Mod` 0 / `MIN % -1` guards; single-slice `zero_regs` plus `zero_regs_from` for sync-callback frame reuse; `ArrayOpState` caches callback `entry_pc` and mutates `next_index` in place.
- **Skip duplicate `verify_program`**: `program_verified` + `Vm.new_verified` lets `Vm.step` skip re-verification (`Vm.new` still verifies); `verify_program` indexes `Vec.view_of`, computes operand flags per opcode arm, and skips the handler-depth fixed point when no `PushHandler`/`PopHandler` exists.
- **`compute_ref_env_reuse` tightening** (early exit when no reuse sites, narrowed summary arrays with overlap bailout, reused scratch `Vec`s), `min_runnable: u16` lower bound, guard on root-`Done` child cleanup, and `fiber_state_live` check before work allocation in `interrupt_fiber`.
- **`vm_from_program` takes `move Program`** so `Vm.new_verified` avoids cloning.

### Frontend & Compiler

- **Dedicated keyword `TokenKind`s**: 18 `@repr(u8)` keyword variants (56 total, `size_of::<TokenKind>() == 1`), supported keywords no longer interned in the lexer string arena; move-not-clone strings, borrowed-slice keyword classification (all 18 supported and 31 rejected keywords, including `public`), capped pre-sizing, and ASCII fast paths for whitespace/comments/unescaped strings.
- **Single Pratt `parse_binary(min_prec)` loop** replacing 6 binary precedence functions, borrowed `text_idx_view`/`is`/`eq` guards, reverse `find_local`, and dropped `@inline(never)` on 5 hot tiny helpers.
- **`O(1)` intern tables**: compact open-addressed `Vec<u32>` hash tables replace linear `const_pool` and strings intern scans (exact equality, grow at >50% load, no `Map`/`sort_unstable`).
- **Direct `ArrayLit` emission** (left-to-right into a compiler `Vec<u16>`, removing `arg_base` and per-element `Move`s), hoisted `ForOf` `one_reg`, immutable callback params bound directly to `r0`/`r1`, and reused `compile_jobs_await`.
- **Loop-invariant `LdConst` hoisting** into a per-function `const_prologue` (capped at 32, fallback to normal `LdConst`) with entry/jump/handler-target remapping.
- **Direct destination forwarding** in `Assign`/`ConstDecl`/`LetDecl` for safe result-writing instructions and direct `ArrGet` capture emission in `compile_lifted_body` (removing a trailing `Move` and temp register per capture).

### Protocol & JS Client

- **Single-shot `op: "run"`** in `src/protocol.blood`: compile + step + auto-drop in one request, enforcing the same ingress/source/registry and 4 MiB `WireBudget` response caps; terminal statuses are never boxed, `NeedTools` boxes and returns a handle, and fallback/cap-overflow drops the handle immediately. `client.run()` in `js/blood-effect.ts` uses it while preserving compile/step/resume/drop, `AbortSignal` cleanup, and public TS types.
- **`compile_run_vm(move req)`** compiles before stepping so request buffers drop before `vm.step`, and boxes the `Vm` into `std.hot` before stepping to match the `compile+step` heap layout (fixes the #50 object-repeat growth regression: `2,621,440 B` → `2,162,688 B`).
- **`parseJsonExact` fast path**: delegates to native `JSON.parse` for safe payloads (no 16+ digit run, no 3+ digit exponent), preserving exact large-int and non-finite error parity; the fallback aligns with RFC 8259 (`-0` integer parity, rejects multi-digit leading zeros). Public runtime exports stay strictly `compileBloodEffect` and `loadBloodEffect`.

### Benchmarks & Docs

- Refreshed `docs/bench-baseline.json` and rebuilt `docs/benchmarks.md` against `5d0e067` with an apples-to-apples **vs QuickJS + Effect 4** section, an `opt z` vs `opt 3` chooser, memory/build `<details>` sections, and GitHub-friendly Mermaid charts.
- Documented that `js/bench.mjs` ignores `--runs` and uses built-in sample counts.

## Highlights vs QuickJS + Effect 4

Apples-to-apples (`linux-arm64`, Node `v24.22.3`, Blood `0.0.28`, Binaryen `133`, `quickjs-emscripten` `0.32.0`, `effect` `4.2.2`):

- **~30× faster cold start** (`opt z` 2.146 ms vs 64.18 ms; `opt 3` 1.978 ms, ~32.4×).
- **1.5–6.3× faster on Effect workloads** (`retry` 6.26×, `fibers_50` 3.37×, `fibers_20` 2.81×, `schema` 1.49×); `codemode` quickjs+effect 0.1271 ms vs `bench-ci` single-shot `client.run()` 0.1026 ms.
- **Smaller gzipped**: **219 KB arm64 / 221 KB x64** vs **353 KB** for QuickJS + Effect 4 (`opt 3` is 293.5 KB, ~1.2–1.7× faster warm).

## Size vs v0.2.0

Measured with `release --opt z` + `wasm-opt -Oz` (Binaryen 133). `v0.2.0` linux-x64 figure comes from CI run `53079896778`; `v0.3.0` (`5d0e067`) linux-x64 comes from CI run `53142361745`; `v0.2.0` linux-arm64 and `opt 3` figures are local builds.

| Platform | Artifact | v0.2.0 | v0.3.0 | Delta |
|---|---|---:|---:|---:|
| `linux-x64` | Raw Wasm | 526,538 B | 544,136 B | +17,598 B (+3.34%) |
| `linux-x64` | Gzip (level 9) | 217,089 B | 226,590 B | +9,501 B (+4.38%) |
| `linux-arm64` | Raw Wasm | 526,538 B | 544,136 B | +17,598 B (+3.34%) |
| `linux-arm64` | Gzip (level 9) | 215,914 B | 224,312 B | +8,398 B (+3.89%) |
| `linux-arm64` (`opt 3`) | Raw Wasm | — | 888,446 B | +63.3% vs `opt z` |
| `linux-arm64` (`opt 3`) | Gzip (level 9) | — | 300,552 B | +34.0% vs `opt z` |

Both platforms' gzip sizes remain within the +5% warning threshold (`linux-x64` +4.38%, `linux-arm64` +3.89%).

## Benchmarks vs v0.2.0

`linux-arm64`, `js/bench-ci.mjs --runs 1000 --json`, `release --opt z` + `wasm-opt -Oz`.

| Metric | v0.2.0 median (ms) | v0.3.0 median (ms) | Delta | v0.3.0 p95 (ms) |
|---|---:|---:|---:|---:|
| Cold-start compile + run | 1.6587 | 0.7595 | −54.21% | 2.1498 |
| Cold-instance startup (cached Module) | 0.1058 | 0.0721 | −31.85% | 0.4651 |
| Codemode snippet (200 items) | 0.2082 | 0.1026 | −50.72% | 0.1245 |
| Host tool fanout (16 items, concurrency 4) | 5.2582 | 5.1657 | −1.76% | 5.7998 |
| Fibers 20 + `Ref.update` | 0.1678 | 0.1260 | −24.91% | 0.3362 |
| Fibers 50 + `Ref.update` | 0.3743 | 0.2990 | −20.12% | 0.3413 |
| `Schedule.recurs(3)` + retry | 0.0435 | 0.0312 | −28.28% | 0.0444 |
| `Schema.Struct` JSON decode | 0.0379 | 0.0281 | −25.86% | 0.0363 |

Every `bench-ci` workload improves versus `v0.2.0`; `fanout` remains dominated by host timer latency.

| Memory metric | v0.2.0 baseline | v0.3.0 | Delta |
|---|---:|---:|---:|
| `fibers_20_growth_bytes` | 65,536 B | 65,536 B | 0% |
| `fibers_50_growth_bytes` | 196,608 B | 196,608 B | 0% |

## Pull requests

- **#108** (issue #107): `O(1)` intern tables, direct `ArrayLit` emission, and loop/callback cleanup.
- **#109** (issue #104): Skip duplicate `verify_program`, tighten `ref_env_reuse`, and fast fiber scheduler.
- **#110** (issue #105): Dedicated keyword `TokenKind`s, fast lexer, and Pratt parser loop.
- **#111** (issue #106): Hoist `run()` views, inline `i64` fast path, and tighten sync-callback `Ret`.
- **#116** (issue #112): Add `run_hot_slice` inner loop, cold arm outlining, and 31-bit fast `Mul`.
- **#117** (issue #114): Fast-path `parseJsonExact` via native `JSON.parse` for safe payloads.
- **#118** (issue #113): Hoist loop-invariant `LdConst`, forward `Assign`/decl dst, drop capture `Move`.
- **#121** (issue #120): Add `ForOfNext`, compare-branch fusion, `FuncMeta.capture_count`, and move `Program`.
- **#122** (issue #119): Add single-shot op `run` (compile + step + auto-drop).
- **#124** (issue #123): Box `Vm` before stepping in op `run` to match `compile+step` memory layout.
- **#125**: Refresh baselines and benchmarks for `5d0e067` with Mermaid charts.
- **#126**: Simplify benchmarks page and make Mermaid charts GitHub-friendly.

## Full Changelog

https://github.com/boozedog/blood-effect/compare/v0.2.0...v0.3.0
