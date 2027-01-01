# blood-effect v0.4.0

`v0.4.0` focuses on the Blood v0.0.30 toolchain, zero-copy String operations with a split memory-limit rollback fix, benchmark ergonomics, and refreshed size/benchmark baselines. 5 PRs merged since `v0.3.0`.

## Highlights

### Toolchain & Size

- **Blood `v0.0.30`** (`#a0f93d20`) via `nix-blood` `c769f3d` (#128): cleared the 6 new strict lint advice findings, renamed `SecondKind.None` / `WaitKind.None` to `Absent` / `Idle` (same 1 B layout; `Fiber` 344 B and `Vm` 832 B unchanged), folded `Vm.array_new` into `array_alloc`, replaced flag arguments with `LiftKind` / `PipeStageFlags`, grouped hot-loop state into `@derive(Copy) HotCursor`, and updated leak tests to use opaque `std.hot` handles without inspecting low handle bits.
- **Wasm size shrinks again**: `linux-x64` raw `544,136 → 488,906 B` (−10.15%) and gzip9 `226,590 → 200,106 B` (−11.69%, `195.4 KB`); `linux-arm64` gzip9 `224,312 → 199,193 B` (−11.20%, `194.5 KB`). Both platforms remain well under the +5% gzip warning threshold.
- **#132 size cost**: local `linux-arm64` raw `488,259 → 488,906 B` (+647 B) and gzip9 `198,836 → 199,193 B` (+357 B) for the zero-copy String paths and rollback fix.

### VM & String Performance / Bug Fix

- **Zero-copy `String.prototype.trim` / `includes` / `split`** (#132): removed redundant `get_str()` / `from_utf8_lossy` copies and byte-arena appends. Added `Vm.str_span` and `Vm.intern_str_slice` to borrow spans safely from the append-only `strings.bytes` arena while charging `strings.spans` without copying bytes.
- **`eval_str_includes`** searches borrowed byte ranges with `std.bytes.find`.
- **`eval_str_trim`** reads one span and scans inward with an ASCII whitespace fast path plus UTF-8 lead-byte backtracking; untrimmed input returns the original handle and empty input returns `(0, 0)`.
- **`eval_str_split`** uses a 1-byte ASCII separator fast path via `std.bytes.find_byte`, general separators via `std.bytes.find`, and preserves scalar splitting for an empty separator.
- **Bug fix**: `eval_str_split` now rolls back `strings.spans` / `arrays.spans` / `arrays.elems` lengths on any `LimitKind` error (retaining `*_cap` high-water marks), fixing missing rollback on mid-split memory limits.
- **Targeted tests** cover trim, includes, split (including multibyte separators and end-of-arena empty tails), zero `strings.bytes` growth, and mid-split `LimitExceeded(Memory)` rollback.
- **`Strings ×200` before/after** (300 interleaved runs, vs `06cadf1`, from PR #132):
  - `opt z`: `compile+step` `0.2974 → 0.1845 ms` (**−38.0%**, faster than plain QuickJS `0.1997 ms`); `step()`-only `0.2828 → 0.1699 ms` (**−39.9%**).
  - `opt 3`: `compile+step` `0.1978 → 0.1103 ms` (**−44.2%**); `step()`-only `0.1890 → 0.0982 ms` (**−48.0%**, beating cached QuickJS `0.1212 ms`).

### CI & Benchmarking

- **Wait for green `nix-blood` CI before bump PRs** (#130): the update workflow checks the latest `nix-blood` revision's CI workflow and skips with `should_bump=false` when no completed green run exists.
- **`bench.mjs` ergonomics** (#131): added `--runs <n>` / `--runs=<n>` parsing matching `bench-ci.mjs` (preserving existing defaults when omitted and capping warmup at 2 for overrides above 3), and unified cold/warm runs on `bloodWarmClientRun` (`client.run()`) while keeping the memory probe on `compile`/`step`/`drop`.

### Docs

- **Refreshed baselines and benchmarks** (#129) for Blood `v0.0.30` (`ee44ab8`) while preserving the simplified 5-chart Mermaid layout, memory/build `<details>` sections, and the apples-to-apples QuickJS + Effect 4 comparison.

## Highlights vs QuickJS + Effect 4

Apples-to-apples (`linux-arm64`, Node `v24.22.3`, Blood `0.0.30`, Binaryen `133`, `quickjs-emscripten` `0.32.0`, `effect` `4.2.2`):

- **~53.5× faster cold start** (`opt z` 1.242 ms vs 66.42 ms; `opt 3` 1.236 ms, ~53.7×).
- **2.7–5.8× faster on Effect workloads**: `retry` 5.77×, `fibers_50` 3.26×, `fibers_20` 2.72×, `schema` 1.39×. `bench-ci` single-shot `client.run()` for `codemode` is **0.1085 ms** vs 0.1455 ms for QuickJS + Effect 4 (`bench.mjs`'s 21-run sample reports `opt z` 0.2152 ms, 1.48× slower).
- **Smaller gzipped**: **194.5 KB arm64 / 195.4 KB x64** vs **353 KB** for QuickJS + Effect 4 (`opt 3` is 281.3 KB, ~1.4–1.7× faster warm on Effect workloads).

## Size vs v0.3.0

Measured with `release --opt z` + `wasm-opt -Oz` (Binaryen 133, Blood `v0.0.30`). `linux-x64` `v0.4.0` comes from PR #132 CI run `53164284104` (`eae0300` / `PATCH_IDENTICAL` to `d6e2ce3`); `linux-arm64` and `opt 3` are local fresh builds on `d6e2ce3`; `v0.3.0` figures are the prior baseline (`5d0e067` / CI run `53142361745`).

| Platform | Artifact | v0.3.0 | v0.4.0 | Delta |
|---|---|---:|---:|---:|
| `linux-x64` | Raw Wasm | 544,136 B | 488,906 B | −55,230 B (−10.15%) |
| `linux-x64` | Gzip (level 9) | 226,590 B | 200,106 B | −26,484 B (−11.69%) |
| `linux-arm64` | Raw Wasm | 544,136 B | 488,906 B | −55,230 B (−10.15%) |
| `linux-arm64` | Gzip (level 9) | 224,312 B | 199,193 B | −25,119 B (−11.20%) |
| `linux-arm64` (`opt 3`) | Raw Wasm | 888,446 B | 852,230 B | −36,216 B (−4.08%) |
| `linux-arm64` (`opt 3`) | Gzip (level 9) | 300,552 B | 288,089 B | −12,463 B (−4.15%) |

Gzip is `199,193 B` (`194.5 KB`) on arm64 and `200,106 B` (`195.4 KB`) on x64. Both platforms remain within the +5% warning threshold.

## Benchmarks vs v0.3.0

`linux-arm64`, `js/bench-ci.mjs --runs 1000 --json`, `release --opt z` + `wasm-opt -Oz`.

| Metric | v0.3.0 median (ms) | v0.4.0 median (ms) | Delta | v0.4.0 p95 (ms) |
|---|---:|---:|---:|---:|
| Cold-start compile + run | 0.7595 | 0.6377 | −16.04% | 1.4221 |
| Cold-instance startup (cached Module) | 0.0721 | 0.0756 | +4.85% | 0.2799 |
| Codemode snippet (200 items) | 0.1026 | 0.1085 | +5.75% | 0.1321 |
| Host tool fanout (16 items, concurrency 4) | 5.1657 | 4.6917 | −9.18% | 5.1644 |
| Fibers 20 + `Ref.update` | 0.1260 | 0.1289 | +2.30% | 0.1488 |
| Fibers 50 + `Ref.update` | 0.2990 | 0.3039 | +1.64% | 0.3320 |
| `Schedule.recurs(3)` + retry | 0.0312 | 0.0317 | +1.60% | 0.0401 |
| `Schema.Struct` JSON decode | 0.0281 | 0.0298 | +6.05% | 0.0366 |

Cold-start (−16.04%) and fanout (−9.18%) improve versus `v0.3.0`; the other deltas are within run-to-run variance. See the `Strings ×200` before/after summary above for the String-operation improvement not covered by `bench-ci`.

| Memory metric | v0.3.0 baseline | v0.4.0 | Delta |
|---|---:|---:|---:|
| `fibers_20_growth_bytes` | 65,536 B | 65,536 B | 0% |
| `fibers_50_growth_bytes` | 196,608 B | 196,608 B | 0% |

## Pull requests

- **#128**: bump `nix-blood` to `c769f3d` (Blood `v0.0.30`), clear strict lint advice, and update leak checks for opaque `std.hot` handles.
- **#129**: refresh baselines and benchmarks for Blood `v0.0.30` (`ee44ab8`) with the simplified 5-chart layout.
- **#130**: wait for green `nix-blood` CI before opening bump PRs.
- **#131**: honor `--runs` in `js/bench.mjs` and unify cold/warm runs on `client.run()`.
- **#132**: zero-copy `String.prototype.trim` / `includes` / `split` with ASCII fast paths and split rollback on memory limits.

## Full Changelog

https://github.com/boozedog/blood-effect/compare/v0.3.0...v0.4.0
