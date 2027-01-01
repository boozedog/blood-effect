# Benchmarks

- **vs QuickJS + Effect 4** (apples-to-apples): ~45× faster cold start,
  1.3–6.6× faster on most Effect workloads (codemode is 1.50× slower), and
  smaller gzipped — **194 KB arm64 / 195 KB x64** vs **353 KB**.
- **Progress since `v0.1.0`**: codemode median **0.36 → 0.21 → 0.10 → 0.11 ms**
  (`v0.1.0` → `v0.2.0` → `v0.3.0` → `ee44ab8`).
- **Caveat**: `blood-effect` runs a confined Effect 4 subset (bare JS is
  rejected), so **QuickJS + Effect 4** is the real comparison; plain QuickJS is
  only an inner-loop yardstick.

Numbers are from `ee44ab8` (`linux-arm64`), Node `v24.22.3`, Blood `0.0.30`
(`#a0f93d20`), Binaryen `133`, `quickjs-emscripten` `0.32.0`, `effect`
`4.2.2`. All timing runs are interleaved, warmup is discarded, and medians/p95
are wall-clock `node:perf_hooks` measurements.

## Which build should I use? (`opt z` vs `opt 3`)

| | `opt z` (default, shipped) | `opt 3` (optional speed build) |
|---|---|---|
| Raw size (arm64) | 488,259 B | 851,328 B (+74.4%) |
| Gzip size (arm64) | 198,836 B (194.2 KB) | 287,719 B (281.0 KB, +44.7%) |
| Best for | Smallest download; the shipped artifact | Warm CPU-heavy work; ~1.2–1.7× faster warm |
| Tradeoff | Slower warm execution | +44.7% gzip; built separately under `/tmp` |

Two-stage pipeline: `blood build --release --opt z|3` sets Blood's own
optimization level, then Binaryen `wasm-opt -Oz|-O3` post-processes the emitted
wasm. We pair `opt z` with `-Oz` (size) and `opt 3` with `-O3` (speed) so each
artifact matches how it is shipped and measured.

## Download size

Raw and gzip sizes measured with `node:zlib` (`gzipSync` level 9).

| Artifact | Raw bytes | Gzip bytes | Gzip KB (÷1024) |
|---|---:|---:|---:|
| `blood-effect` (`opt z`, `linux-x64` CI) | 488,259 | 199,657 | 195.0 |
| `blood-effect` (`opt z`, `linux-arm64`) | 488,259 | 198,836 | 194.2 |
| `quickjs-emscripten` release-sync wasm | 503,134 | 231,494 | 226.1 |
| `blood-effect` (`opt 3`, `linux-arm64`) | 851,328 | 287,719 | 281.0 |
| Real Effect 4 JS bundle (esbuild minified IIFE) | 395,067 | 129,752 | 126.7 |
| QuickJS + Effect 4 (sum of the two gzipped parts) | 898,201 | 361,246 | 352.8 |

`linux-x64` values come from green PR #128 CI run `53157455801` (`f5c7e2a` /
`PATCH_IDENTICAL` to `ee44ab8`, `release --opt z + wasm-opt -Oz`,
`x86_64-linux`); `linux-arm64` values are local fresh builds on `ee44ab8`.
Versus `v0.3.0`, `linux-arm64` raw bytes shrink from `544,136` → `488,259`
(−10.27%); gzip is −11.36% on `linux-arm64` (`224,312` → `198,836`) and
−11.89% on `linux-x64` (`226,590` → `199,657`). Both platforms are well under
the +5% warning threshold.

```mermaid
xychart-beta
    title "Gzip size (KB)"
    x-axis ["opt z", "QuickJS", "opt 3", "QJS+Eff4"]
    y-axis "KB" 0 --> 400
    bar [194.2, 226.1, 281.0, 352.8]
```

The `opt z` bar is `linux-arm64` (194.2 KB); `linux-x64` CI is 195.0 KB. `opt z`
is smaller gzipped than the QuickJS wasm alone while carrying the Effect subset
VM and bytecode runtime.

## vs QuickJS + Effect 4 (apples-to-apples)

This is the fair comparison: both run real Effect 4 programs. `blood-effect`
also enforces sandboxing, fuel, and memory caps that QuickJS + Effect 4 does
not; QuickJS + Effect 4 is QuickJS running an esbuild-minified Effect 4 bundle
(which needs minimal `TextEncoder`, `TextDecoder`, `console`, and `performance`
shims; bundle preloaded outside warm runs, included in cold start; host tool
fanout omitted).

### Cold start: compile + run `Effect.succeed(42)`

Fresh `bench.mjs` interleaved comparison, fresh WebAssembly module/instance per
run, including compile/instantiate and running the program.

| Implementation | Median ms | P95 ms |
|---|---:|---:|
| `blood-effect` (`opt z`, cold wasm) | 1.506 | 3.182 |
| `blood-effect` (`opt 3`, cold wasm) | 1.365 | 2.910 |
| `quickjs-emscripten` (plain JS `42`, cold wasm) | 1.950 | 4.090 |
| `quickjs-emscripten` + Effect 4 (cold wasm) | 68.23 | 71.49 |

`bench-ci` cold start at 1,000 runs is lower: **0.7692 ms** median
(`2.0078 ms` p95). The `bench.mjs` cold row uses only 7 runs, so it is noisier
and higher. `opt z` is ~45.3× faster than QuickJS + Effect 4 (50.0× for
`opt 3`).

```mermaid
xychart-beta
    title "Cold start: succeed(42) (ms)"
    x-axis ["opt z", "opt 3", "QuickJS", "QJS+Eff4"]
    y-axis "ms" 0 --> 70
    bar [1.51, 1.37, 1.95, 68.23]
```

### Warm Effect workloads

Exact `bench.mjs` medians / p95s. Speedup is `QuickJS + Effect 4` median ÷
`blood-effect opt z` median (higher = blood faster).

| Workload | `opt z` med / p95 ms | `opt 3` med / p95 ms | `QuickJS + Effect 4` med / p95 ms | Winner / Speedup |
|---|---:|---:|---:|---|
| `fibers_20` (spawn/join + `Ref.update`) | 0.2035 / 0.2278 | 0.1166 / 0.1478 | 0.5475 / 0.5810 | **blood 2.69×** |
| `fibers_50` (spawn/join + `Ref.update`) | 0.4084 / 0.5126 | 0.2612 / 0.3306 | 1.294 / 1.378 | **blood 3.17×** |
| `retry` (`Schedule.recurs(3)` + `Effect.retry`) | 0.0428 / 0.0562 | 0.0299 / 0.0434 | 0.2837 / 0.3172 | **blood 6.63×** |
| `schema` (`Schema.Struct` JSON decode) | 0.0510 / 0.1192 | 0.0326 / 0.0987 | 0.0684 / 0.2130 | **blood 1.34×** |
| `codemode` (200 items, `filter`/`map`/`slice`) | 0.2350 / 0.3763 | 0.1907 / 0.3479 | 0.1568 / 0.3132 | **QuickJS 1.50×** |
| `fanout` (16 items, concurrency 4, 1 ms timer) | 5.458 / 6.792 | 5.412 / 6.588 | omitted | timer-bound; **blood 1.00×** vs QuickJS plain (5.454) |

`codemode` here uses `bench.mjs`'s 3-call `compile+step+drop` over 21 runs;
`bench-ci`'s single-shot `client.run()` gets **0.1063 ms** — faster than the
`0.1568 ms` QuickJS + Effect 4 value.

```mermaid
xychart-beta
    title "opt z speedup vs QuickJS+Eff4"
    x-axis ["Retry", "50 fib", "20 fib", "Schema"]
    y-axis "x faster" 0 --> 7
    bar [6.63, 3.17, 2.69, 1.34]
```

## Progress over time (`v0.1.0` → `v0.2.0` → `v0.3.0` → `ee44ab8`)

Historical `v0.1.0`, `v0.2.0`, and `v0.3.0` (`5d0e067`) values are
`linux-arm64` medians previously recorded in `docs/bench-baseline.json` (and
the `v0.1.0` release notes). The `ee44ab8` column is fresh from
`node js/bench-ci.mjs --runs 1000 --json` on the shipped
`release --opt z + wasm-opt -Oz` artifact. Progress from `v0.2.0` to `v0.3.0`
was broad; `ee44ab8` is mostly flat, with `fanout` (−7.77%), cold-instance
(−5.13%), and `retry` (−1.60%) lower and small regressions elsewhere within
run-to-run variance.

| Benchmark (`bench-ci.mjs --runs 1000`) | `v0.1.0` median ms | `v0.2.0` median ms | `v0.3.0` median ms | `ee44ab8` median ms | `ee44ab8` p95 ms | Δ vs `v0.3.0` |
|---|---:|---:|---:|---:|---:|---:|
| Cold-start compile + run `Effect.succeed(42)` | 1.2800 | 1.6587 | 0.7595 | 0.7692 | 2.0078 | +1.28% |
| Cold-instance startup (cached Module) | — | 0.1058 | 0.0721 | 0.0684 | 0.2919 | −5.13% |
| Pure codemode snippet (200 items) | 0.3557 | 0.2082 | 0.1026 | 0.1063 | 0.1355 | +3.61% |
| Concurrent host tool fanout (16 items, concurrency 4) | 5.1000 | 5.2582 | 5.1657 | 4.7643 | 6.2094 | −7.77% |
| Fiber spawn/join + `Ref.update` (20) | 0.2891 | 0.1678 | 0.1260 | 0.1295 | 0.1483 | +2.78% |
| Fiber spawn/join + `Ref.update` (50) | 0.6057 | 0.3743 | 0.2990 | 0.3040 | 0.3265 | +1.67% |
| `Schedule.recurs(3)` + `Effect.retry` | 0.0605 | 0.0435 | 0.0312 | 0.0307 | 0.0369 | −1.60% |
| `Schema.Struct` JSON decode | 0.0569 | 0.0379 | 0.0281 | 0.0289 | 0.0349 | +2.85% |

**Bar order left → right:** `v0.2.0` · `v0.3.0` · `ee44ab8`

```mermaid
xychart-beta
    title "bench-ci median (ms)"
    x-axis ["Codemode", "20 fib", "50 fib"]
    y-axis "ms" 0 --> 0.7
    bar [0.2082, 0.1678, 0.3743]
    bar [0.1026, 0.1260, 0.2990]
    bar [0.1063, 0.1295, 0.3040]
```

## Plain JS inner-loop yardstick (not apples-to-apples)

Bare JS is rejected by `blood-effect`, so plain QuickJS is not an equivalent
runtime — it is only a speed reference for the ordinary expressions inside
`Effect.gen(...)`. Ad hoc suite: 300 interleaved runs per implementation with 5
warmups, deep-equal checked across `opt z`, `opt 3`, and plain QuickJS
(`compile+step` includes Blood compile, step, and drop per run; QuickJS
`evalCode` + call + dispose).

`vs QuickJS` = QuickJS median ÷ blood median, so **> 1.0 = blood faster**.

| Workload (`compile+step`) | `opt z` med / p95 ms | `opt 3` med / p95 ms | QuickJS plain med / p95 ms | `opt z` vs QuickJS | `opt 3` vs QuickJS |
|---|---:|---:|---:|---:|---:|
| `Objects 50×50` (`Object.keys+entries`) | 0.3237 / 0.3678 | 0.1871 / 0.2429 | 0.8700 / 0.9440 | 2.69× | 4.65× |
| `10k for..of` (100×100 arithmetic) | 0.2440 / 0.2851 | 0.2127 / 0.3780 | 0.6264 / 0.6966 | 2.57× | 2.94× |
| `Schema ×200` (4-field decode) | 0.3890 / 0.4566 | 0.2422 / 0.3023 | 0.4793 / 0.5569 | 1.23× | 1.98× |
| `Strings ×200` (`trim`+`includes`+`split`) | 0.3216 / 0.3816 | 0.2070 / 0.2804 | 0.3424 / 0.3961 | 1.06× | 1.65× |
| `Capt. map ×200` (200-item filter+map, 4 captures) | 0.1241 / 0.1653 | 0.0790 / 0.1100 | 0.2137 / 0.2532 | 1.72× | 2.71× |
| `codemode 200` (`filter`/`map`/`slice`+`for..of`) | 0.1154 / 0.1488 | 0.0733 / 0.1067 | 0.2102 / 0.2496 | 1.82× | 2.87× |

Pre-compiled `step()` only vs cached QuickJS closure call: Blood handles are
compiled outside the timed region and each call runs one `step()` on a fresh
pre-compiled handle; QuickJS compiles the closure once and each call invokes it
via `ctx.callFunction` and dumps the result. Outputs verified on every run.

| Workload (`step()` only) | `opt z` med / p95 ms | `opt 3` med / p95 ms | QuickJS cached med / p95 ms | `opt z` vs QuickJS | `opt 3` vs QuickJS |
|---|---:|---:|---:|---:|---:|
| `Objects 50×50` (`Object.keys+entries`) | 0.2349 / 0.2682 | 0.1302 / 0.1500 | 0.6998 / 0.7437 | 2.98× | 5.38× |
| `10k for..of` (100×100 arithmetic) | 0.1847 / 0.2266 | 0.1617 / 0.1900 | 0.4562 / 0.4959 | 2.47× | 2.82× |
| `Schema ×200` (4-field decode) | 0.2864 / 0.3530 | 0.1782 / 0.2056 | 0.2690 / 0.2962 | 0.94× | 1.51× |
| `Strings ×200` (`trim`+`includes`+`split`) | 0.2401 / 0.2951 | 0.1467 / 0.1783 | 0.1459 / 0.1776 | 0.61× | 0.99× |
| `Capt. map ×200` (200-item filter+map, 4 captures) | 0.0315 / 0.0402 | 0.0194 / 0.0238 | 0.0290 / 0.0346 | 0.92× | 1.50× |
| `codemode 200` (`filter`/`map`/`slice`+`for..of`) | 0.0292 / 0.0371 | 0.0194 / 0.0251 | 0.0261 / 0.0325 | 0.89× | 1.35× |

`opt 3` beats plain QuickJS on all 6 `compile+step` rows and 5 of 6
`step()`-only rows (`Strings ×200` step-only is 0.99× behind). `opt z` is
behind plain QuickJS on 4 of 6 `step()`-only rows (`Schema ×200` 0.94×,
`Capt. map ×200` 0.92×, `codemode 200` 0.89×, `Strings ×200` 0.61×).

```mermaid
xychart-beta
    title "opt z vs plain QuickJS (compile+step)"
    x-axis ["10k", "Objects", "Cap map", "Codemode", "Schema", "Strings"]
    y-axis "x faster" 0 --> 3
    bar [2.57, 2.69, 1.72, 1.82, 1.23, 1.06]
```

`> 1.0` = `blood-effect` faster, `< 1.0` = plain QuickJS faster.

## Memory & build details

<details>
<summary>Memory growth</summary>

Fresh `bench-ci` Wasm linear memory growth on `ee44ab8` (fresh instance,
before `drop`), same shape as the `v0.3.0` baseline (`65,536 B` / `196,608 B`,
0% delta):

| Fibers | Baseline bytes | After compile | After step | After drop | Growth |
|---:|---:|---:|---:|---:|---:|
| 20 | 1,179,648 | 1,245,184 | 1,245,184 | 1,245,184 | 65,536 |
| 50 | 1,179,648 | 1,376,256 | 1,376,256 | 1,376,256 | 196,608 |

Growth is measured from `instance.exports.memory.buffer.byteLength` on a fresh
instance and includes the compiled program/handle and arena storage as well as
fiber preallocation; Wasm linear memory does not shrink after `drop`. The 50
vs 20 fiber delta is 196,608 − 65,536 = 131,072 bytes (about 4.3 KiB per extra
fiber in this build), and `step()` did not grow the heap beyond compile-time
growth.

- **#50 repeat growth**: adversarial `Effect.repeat` loops allocating arrays,
  objects, and strings stay bounded under the 2 MiB memory cap (suite asserts
  `limit_exceeded: memory` and bounded heap growth within the cap plus 256 KiB
  slack). Capturing `Ref.update` + `Effect.repeat` loops stay flat at
  `131,072 B` through 100k iterations.
- **#98 map/filter reclaim**: capturing `Array.map`/`Array.filter` callbacks
  compact their capture-env arrays via `reclaim_ref_env_result`; repeating
  empty-`map` dropped from `1,245,184 B` to `196,608 B` (−84.2%), and no-match
  `filter` from `1,114,112 B` to `196,608 B` (−82.4%).

</details>

<details>
<summary>Binaryen `wasm-opt` post-pass</summary>

The emitted module has no target-features section, so the post-pass starts from
`--mvp-features` and enables only needed features:
`--mvp-features --enable-simd --enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int --enable-mutable-globals`.
CI applies `-Oz` to the shipped `opt z` artifact; release additionally applies
`-O3` to `opt 3`.

| Artifact | Pass | Raw bytes | Gzip bytes |
|---|---|---:|---:|
| `target/blood_effect.wasm` (`--opt z`) | `wasm-opt -Oz` | 488,259 | 198,836 |
| `/tmp/bench-opt3.wasm` (`--opt 3`) | `wasm-opt -O3` | 851,328 | 287,719 |

Overhead is ~0.5 s for `-Oz` and ~1.3 s for `-O3`, plus ~0.04–0.05 s of warm
`nix develop --command` startup. `--all-features` was skipped because Binaryen
133 emitted tail calls and GC rec-group types.

</details>

<details>
<summary>Environment &amp; caveats</summary>

- Commit `ee44ab897b0598f8915802ee05ee36ded327f57e`; Node `v24.22.3`
- Blood `0.0.30` (`#a0f93d20`, store vintage `#0a10e4f8`); `nix-blood` `c769f3d`
- Binaryen `133`; `quickjs-emscripten` `0.32.0`; `effect` `4.2.2`
- Single-machine medians on a shared arm64 host; `bench.mjs` uses small samples
  (7 cold runs; 11–21 warm runs) and ignores `--runs`; `bench-ci` uses 1000
  runs; expanded suite uses 300 interleaved runs with 5 warmups.
- `linux-x64` size numbers come from PR #128 CI run `53157455801` (`f5c7e2a` /
  `PATCH_IDENTICAL` to `ee44ab8`).
- Blood and `wasm-opt` are always invoked via `nix develop --command ...` so
  builds use Blood `v0.0.30` (`#a0f93d20`) from `flake.lock`.
- QuickJS + Effect 4 is a real Effect 4 program in a different runtime, not the
  blood-effect VM; plain QuickJS rows are hand-written JavaScript, not Effect
  programs.

</details>

<details>
<summary>Reproducing</summary>

Isolated dependencies outside the repo:

```sh
mkdir -p /tmp/blood-effect-m4
cd /tmp/blood-effect-m4
printf '%s\n' '{"private":true,"type":"module"}' > package.json
npm install effect@4.2.2 quickjs-emscripten@0.32.0 esbuild
cat > effect-entry.mjs <<'EOF'
import { Effect, Fiber, Ref, Schedule, Schema, Clock, Console, Duration } from "effect"
globalThis.EffectLib = { Effect, Fiber, Ref, Schedule, Schema, Clock, Console, Duration }
EOF
npx esbuild effect-entry.mjs --bundle --format=iife --target=es2020 --minify --outfile=effect-bundle.js
```

Fresh builds and exact CI `wasm-opt` post-processing from the repository root:

```sh
nix develop --command blood --version
mkdir -p target
nix develop --command blood build --release --opt z \
  --target wasm32-unknown-unknown --emit cdylib -o target/blood_effect.wasm
nix develop --command wasm-opt \
  --mvp-features --enable-simd --enable-bulk-memory --enable-sign-ext \
  --enable-nontrapping-float-to-int --enable-mutable-globals \
  -Oz target/blood_effect.wasm -o target/blood_effect.wasm.tmp
mv target/blood_effect.wasm.tmp target/blood_effect.wasm

nix develop --command blood build --release --opt 3 \
  --target wasm32-unknown-unknown --emit cdylib -o /tmp/bench-opt3.wasm
nix develop --command wasm-opt \
  --mvp-features --enable-simd --enable-bulk-memory --enable-sign-ext \
  --enable-nontrapping-float-to-int --enable-mutable-globals \
  -O3 /tmp/bench-opt3.wasm -o /tmp/bench-opt3.wasm.tmp
mv /tmp/bench-opt3.wasm.tmp /tmp/bench-opt3.wasm
```

Size check and authoritative CI benchmarks:

```sh
node js/check-size.mjs --platform linux-arm64
node js/bench-ci.mjs --runs 1000 --json
```

Official comparison suite (note: `js/bench.mjs` ignores `--runs 500` and uses
built-in 7 cold / 11–21 warm sample counts):

```sh
EFFECT_NODE_MODULES=/tmp/blood-effect-m4/node_modules \
BLOOD_EFFECT_OPT3_WASM=/tmp/bench-opt3.wasm \
node js/bench.mjs --runs 500
```

Expanded 6-workload suite: measured with an ad hoc Node harness (not committed)
using `loadBloodEffect`, direct `compile`/`step`/`drop`, QuickJS
`evalCode`/`callFunction`, 300 interleaved runs, 5 warmups, and deep-equality
checks on every output; reproduce against the same fresh artifacts using the
workloads and methodology above.

Differential Effect 4 fixture suite:

```sh
node js/diff-effect4.mjs --blood-only
EFFECT_NODE_MODULES=/tmp/blood-effect-m4/node_modules node js/diff-effect4.mjs
```

</details>
