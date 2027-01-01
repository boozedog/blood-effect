# blood-effect v0.2.0

`v0.2.0` focuses on host DX, Effect 4 / codemode ergonomics, Wasm size and runtime performance, and sandbox hardening. 25 PRs merged since `v0.1.0`.

## Highlights

### Host DX & TypeScript API

- **`compileBloodEffect()`**: compile a `WebAssembly.Module` once and spawn fresh isolated `BloodEffectClient` instances; `loadBloodEffect()` remains backward compatible.
- **`AbortSignal` cancellation**: `RunOptions.signal` cancels runs with listener cleanup, late-rejection suppression, null normalization, and deterministic handle drop; includes a reusable ES2022 Web Worker hard-timeout guide.
- **Narrow `RunResult`**: `client.run()` no longer exposes impossible `CompileOk` / `NeedToolsStatus` states; response status is checked cleanly (empty `statusText`), and `application/wasm` responses stream directly through `WebAssembly.compileStreaming` without cloning or swallowing `CompileError`.
- **`ToolRequest.signal`**: forwarded to host tool calls via shallow copy.
- **Streaming Wasm compile and `i64` validation**: `encodeWireValue` range-checks signed `i64` bigints before encoding.

### Effect 4 / Codemode Ergonomics

- Native **`pipe`** and **`Schema.decodeUnknownSync`** aliases, including `pipe` over Effect/tool stages and single-stage `JSON.parse` + decode, with exact `effect@4.2.2` parity.
- Native **`Object.keys`** and **`Object.entries`** with deterministic insertion-order semantics via dedicated opcodes and verifier bounds checks.
- Sharper unknown-method hints: **`reduce` → `for..of`**, **`startsWith` → `includes` / `split`**.
- Documented **`obj[str]`** computed reads and opaque `Ref` / `Fiber` TypeError behavior.
- `eval-codemode` first-shot acceptance increased **17/25 (68.0%) → 20/25 (80.0%)** overall, with **20/20 (100%)** in-subset acceptance and **5/5** reference repairs.

### Performance & Wasm Size

- **Binaryen `wasm-opt`** post-pass in CI and release: `-Oz` for the shipped artifact and `-O3` for the opt3 smoke artifact, with explicit portable feature flags.
- **4 peephole superinstructions** (`MoveLdConst`, `LdConstMove`, `MoveMove`, `ArrPush2`) covering hot adjacent dispatch pairs with target-aware jump/handler remapping and exact multi-op fuel charging.
- **Exact object sizing**: `Inst` and `FuncMeta` accounted at their real **12 B**, and `Fiber` narrowed to **344 B**; `Vm` shrunk to **816 B** native (**832 B** after adding `schema_cache`).
- **Capture-env reclamation** for non-escaping `Ref.update`, `Array.find`, `Array.map`, and `Array.filter` callbacks, guarded by a static non-escape proof.
- **Sync-callback frame reuse** on `Ret` and a lazy **64-entry `Schema` descriptor cache** with charge-before-mutate accounting.
- **`sort_unstable` bloat eliminated** from `compute_ref_env_reuse`, replaced by dense register-indexed summaries, a jump-target prefix-max array, and an entry bitmap.
- **Deduplication** of hot VM, parser, compiler, and protocol helpers (`vm` frame/spawn helpers and cold opcode handlers, parser combinators, generic compiler emitters, wire-node helpers), cutting hundreds of lines and shrinking the Wasm artifact.

### Sandbox & Security Hardening

- **Lazy fiber handlers** (0 → 2 → doubling) and deterministic doubling-capacity accounting across all VM containers, with `max_call_depth` clamped to 64.
- **4 MiB serialized JSON response cap** via a streaming wire budget across status bodies, wire values, JSON escaping, tool batches, logs, diagnostics, and control-character escape amplification.
- **`StrSpan` byte-range and `const_pool` `Value.Str` index validation** in `verify_program`.
- **`O(C + F)` `verify_program`** using an entry bitmap and disjoint forward PC scan; per-function handler depths sized to actual code bounds.
- **Compile/resume ingress caps**: 4 MiB request, 512 KiB source, 256 tools/services, 256 resume results, 100k cumulative wire nodes per resume request, 100k tokens, 64 template nesting, and 64 pipe stages; resume payloads moved instead of cloned.
- **Computed prototype-key ban**: rejects computed string/template `__proto__`, `constructor`, and `prototype` index keys.
- **Transient allocation caps**: bounded `Console.log` formatting, shared memory budget across `concat` operands, pre-checked string copies, and `intern_str_pair` writing directly into the string arena.
- **Real `schema_decode` accounting** with rollback on arena regrowth and `O(L log L)` `ref_env_reuse` computation.

### CI & Testing

- **Nightly `wasm-opt` fuzz workflow** with rotating seeds/opt levels and a Blood `verify_program` fuzzer covering malformed bytecode mutations and `StrSpan` probes.
- **`eval-codemode` gate** in `ci.yml` and `release.yml`.
- **`opt3` smoke coverage** for the `-O3` release artifact.
- **Platform-matched bench deltas** (`js/bench-ci.mjs` reports `n/a` / `null` timing deltas off the reference platform while keeping memory deltas valid).
- **`linux-x64` gzip size gate** in `js/check-size.mjs` backed by the `v0.1.0` release artifact baseline.
- **`browser-smoke` timeout fix**: raise headless Chrome `DevToolsActivePort` wait to 45s.

## Size vs v0.1.0

Measured with `release --opt z` + `wasm-opt -Oz` (Binaryen 133). `v0.2.0` linux-x64 figures come from master CI run `53079896778`; linux-arm64 and all `v0.1.0` figures are local builds.

| Platform | Artifact | v0.1.0 | v0.2.0 | Delta |
|---|---|---:|---:|---:|
| `linux-x64` | Raw Wasm | 520,479 B | 526,538 B | +6,059 B (+1.16%) |
| `linux-x64` | Gzip (level 9) | 206,860 B | 217,089 B | +10,229 B (+4.94%) |
| `linux-arm64` | Raw Wasm | 547,621 B | 526,538 B | −21,083 B (−3.85%) |
| `linux-arm64` | Gzip (level 9) | 206,834 B | 215,914 B | +9,080 B (+4.39%) |

Both platforms' gzip sizes remain within the +5% warning threshold (`linux-x64` +4.94%, `linux-arm64` +4.39%).

## Benchmarks vs v0.1.0

`linux-arm64`, `js/bench-ci.mjs --runs 1000 --json`, `release --opt z` + `wasm-opt -Oz`.

| Metric | v0.1.0 median (ms) | v0.2.0 median (ms) | Delta | v0.2.0 p95 (ms) |
|---|---:|---:|---:|---:|
| Cold-start compile + run | 1.2800 | 1.6587 | +29.59% | 2.7721 |
| Cold-instance startup (cached Module) | — | 0.1058 | new | 0.3214 |
| Codemode snippet (200 items) | 0.3557 | 0.2082 | −41.48% | 0.2494 |
| Host tool fanout (16 items, concurrency 4) | 5.1000 | 5.2582 | +3.10% | 5.6700 |
| Fibers 20 + `Ref.update` | 0.2891 | 0.1678 | −41.96% | 0.3948 |
| Fibers 50 + `Ref.update` | 0.6057 | 0.3743 | −38.20% | 0.4223 |
| `Schedule.recurs(3)` + retry | 0.0605 | 0.0435 | −28.16% | 0.0575 |
| `Schema.Struct` JSON decode | 0.0569 | 0.0379 | −33.33% | 0.0505 |

| Memory metric | v0.1.0 baseline | v0.2.0 | Delta |
|---|---:|---:|---:|
| `fibers_20_growth_bytes` | 131,072 B | 65,536 B | −50% |
| `fibers_50_growth_bytes` | 262,144 B | 196,608 B | −25% |

## Memory & eval improvements

- **100k sequential fiber flood**: `~60.6 MiB` → `16.31 MiB` under a 16 MiB limit.
- **`Ref.update` + `Effect.repeat`** capturing-callback loops stay flat at `131,072 B` through 100k iterations (previously exhausted memory).
- **Capturing empty `Array.map`** repeat loop memory growth: `1,245,184 B` → `196,608 B` (−84.2%).
- **Capturing `Array.filter`** with no matches repeat loop: `1,114,112 B` → `196,608 B` (−82.4%).
- **`eval-codemode`**: `20/25` (80.0%) overall, `20/20` (100%) in-subset, `5/5` reference repairs.
- **`diff-effect4`**: `36/36` positive fixtures and `22/22` reject fixtures; **27** exact `effect@4.2.2` matches, **9** documented intentional diffs, **0** mismatches.

## Pull requests

- **#62** (issue #51): Backfill `linux-x64` gzip baseline from the `v0.1.0` release artifact.
- **#63** (issue #52): Add Binaryen `wasm-opt` post-pass for release Wasm.
- **#64** (issues #57, #56): Add `compileBloodEffect()` and `AbortSignal` support.
- **#65** (issue #58): Add nightly fuzz workflow and `verify_program` fuzzer.
- **#66** (issues #54, #50): Lazy fiber handlers and deterministic `Vec` capacity accounting.
- **#67** (issue #60): Cap serialized JSON response bytes at 4 MiB.
- **#68** (issue #61): Validate `StrSpan` byte ranges and `const_pool` `Value.Str` indices.
- **#69** (issue #53): Reuse non-escaping `Ref.update` capture envs.
- **#72** (issue #70): Real `schema_decode` accounting, arena caps, and `O(L log L)` `ref_env_reuse`.
- **#74** (issue #55): Add 4 peephole superinstructions for hot dispatch pairs.
- **#75** (issue #73): Exact 12 B `Inst`/`FuncMeta` accounting and `u32` `Fiber` narrowing.
- **#76** (issue #71): Add native `pipe` and `Schema.decodeUnknownSync` aliases.
- **#78** (issue #77): Eliminate `sort_unstable` bloat in `compute_ref_env_reuse`.
- **#79** (issue #77): Raise `browser-smoke` `DevToolsActivePort` timeout to 45s.
- **#80** (issue #71): Reuse non-escaping capture envs for `Array.find` callbacks.
- **#90** (issue #81): Make `verify_program` `O(C + F)` with an entry bitmap.
- **#91** (issues #82, #85): Enforce compile/resume ingress caps and ban computed prototype keys.
- **#92** (issue #83): Run `wasm-opt` in nightly fuzz, gate `eval-codemode`, and fix bench platform deltas.
- **#93** (issue #84): Cap transient `Console.log`/`concat` allocations and add `intern_str_pair`.
- **#94** (issue #88): Narrow `RunResult`, stream Wasm compile, forward signal, check `i64` bigint.
- **#95** (issue #86): Deduplicate hot VM, parser, and protocol helpers to shrink Wasm.
- **#96** (issue #87): Reuse sync-callback frames and cache parsed `Schema` descriptors.
- **#97** (issue #89): Add `Object.keys`/`Object.entries`, sharper method hints, and `obj[str]` docs.
- **#101** (issue #98): Reclaim `Array.map`/`Array.filter` capture-env arrays via compaction.
- **#102** (issue #99): Deduplicate parser and compiler helpers to shrink Wasm size.

## Closed as skipped

- **#59** — Evaluate NaN-boxed 8-byte `Value`: skipped after evaluation because measured real-world savings were only ~3.5–12 KB (likely zero Wasm pages) while touching 71 production `Value` match blocks, losing exhaustiveness, and risking full-`i64` semantics and NaN canonicalization hazards.
- **#100** — Evaluate fusing capture-unpack triples (`LdConst; ArrGet; Move`): skipped after prototyping because real workloads execute the pattern too rarely to justify the extra opcode/verifier surface (Wasm size gain only −362 B raw / −407 B gzip9).

## Full Changelog

https://github.com/boozedog/blood-effect/compare/v0.1.0...v0.2.0
