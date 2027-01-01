# Benchmarks

- **vs QuickJS + Effect 4** (apples-to-apples): ~30× faster cold start,
  1.5–6.3× faster on Effect workloads, and smaller gzipped — **219 KB arm64 /
  221 KB x64** vs **353 KB**.
- **Progress since `v0.1.0`**: codemode median **0.36 → 0.21 → 0.10 ms**.
- **Caveat**: `blood-effect` runs a confined Effect 4 subset (bare JS is
  rejected), so **QuickJS + Effect 4** is the real comparison; plain QuickJS is
  only an inner-loop yardstick.

Numbers are from `5d0e067` (`linux-arm64`), Node `v24.22.3`, Blood `0.0.28`,
Binaryen `133`, `quickjs-emscripten` `0.32.0`, `effect` `4.2.2`. All timing
runs are interleaved, warmup is discarded, and medians/p95 are wall-clock
`node:perf_hooks` measurements.

## Which build should I use? (`opt z` vs `opt 3`)

| | `opt z` (default, shipped) | `opt 3` (optional speed build) |
|---|---|---|
| Raw size (arm64) | 544,136 B | 888,446 B (+63.3%) |
| Gzip size (arm64) | 224,312 B (219.1 KB) | 300,552 B (293.5 KB, +34.0%) |
| Best for | Smallest download; the shipped artifact | Warm CPU-heavy work; ~1.2–1.7× faster warm |
| Tradeoff | Slower warm execution | +34% gzip; built separately under `/tmp` |

Two-stage pipeline: `blood build --release --opt z|3` sets Blood's own
optimization level, then Binaryen `wasm-opt -Oz|-O3` post-processes the emitted
wasm. We pair `opt z` with `-Oz` (size) and `opt 3` with `-O3` (speed) so each
artifact matches how it is shipped and measured.

## Download size

Raw and gzip sizes measured with `node:zlib` (`gzipSync` level 9).

| Artifact | Raw bytes | Gzip bytes | Gzip KB (÷1024) |
|---|---:|---:|---:|
| `blood-effect` (`opt z`, `linux-x64` CI) | 544,136 | 226,590 | 221.3 |
| `blood-effect` (`opt z`, `linux-arm64`) | 544,136 | 224,312 | 219.1 |
| `quickjs-emscripten` release-sync wasm | 503,134 | 231,494 | 226.1 |
| `blood-effect` (`opt 3`, `linux-arm64`) | 888,446 | 300,552 | 293.5 |
| Real Effect 4 JS bundle (esbuild minified IIFE) | 395,067 | 129,752 | 126.7 |
| QuickJS + Effect 4 (sum of the two gzipped parts) | 898,201 | 361,246 | 352.8 |

`linux-x64` values come from green `master` CI run `53142361745` (`5d0e067`,
`release --opt z + wasm-opt -Oz`, `x86_64-linux`); `linux-arm64` values are
local fresh builds on `5d0e067`. Versus `v0.2.0`, `linux-arm64` raw bytes grow
from `526,538` → `544,136` (+3.34%); gzip is +3.89% on `linux-arm64`
(`215,914` → `224,312`) and +4.38% on `linux-x64` (`217,089` → `226,590`).
Both platforms hold under the +5% warning threshold.

```mermaid
xychart-beta
    title "Gzip size (KB)"
    x-axis ["opt z", "QuickJS", "opt 3", "QJS+Eff4"]
    y-axis "KB" 0 --> 400
    bar [219.1, 226.1, 293.5, 352.8]
```

The `opt z` bar is `linux-arm64` (219.1 KB); `linux-x64` CI is 221.3 KB. `opt z`
is slightly smaller gzipped than the QuickJS wasm alone while carrying the
Effect subset VM and bytecode runtime.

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
| `blood-effect` (`opt z`, cold wasm) | 2.146 | 2.566 |
| `blood-effect` (`opt 3`, cold wasm) | 1.978 | 2.158 |
| `quickjs-emscripten` (plain JS `42`, cold wasm) | 2.511 | 3.629 |
| `quickjs-emscripten` + Effect 4 (cold wasm) | 64.18 | 66.07 |

`bench-ci` cold start at 1,000 runs is lower: **0.7595 ms** median
(`2.1498 ms` p95). The `bench.mjs` cold row uses only 7 runs, so it is noisier
and higher. `opt z` is ~29.9× faster than QuickJS + Effect 4 (32.4× for
`opt 3`).

```mermaid
xychart-beta
    title "Cold start: succeed(42) (ms)"
    x-axis ["opt z", "opt 3", "QuickJS", "QJS+Eff4"]
    y-axis "ms" 0 --> 70
    bar [2.15, 1.98, 2.51, 64.18]
```

### Warm Effect workloads

Exact `bench.mjs` medians / p95s. Speedup is `QuickJS + Effect 4` median ÷
`blood-effect opt z` median (higher = blood faster).

| Workload | `opt z` med / p95 ms | `opt 3` med / p95 ms | `QuickJS + Effect 4` med / p95 ms | Winner / Speedup |
|---|---:|---:|---:|---|
| `fibers_20` (spawn/join + `Ref.update`) | 0.1847 / 0.2303 | 0.1082 / 0.1337 | 0.5194 / 0.5387 | **blood 2.81×** |
| `fibers_50` (spawn/join + `Ref.update`) | 0.3760 / 0.4352 | 0.2558 / 1.005 | 1.269 / 1.429 | **blood 3.37×** |
| `retry` (`Schedule.recurs(3)` + `Effect.retry`) | 0.0445 / 0.0584 | 0.0306 / 0.0447 | 0.2784 / 0.3341 | **blood 6.26×** |
| `schema` (`Schema.Struct` JSON decode) | 0.0411 / 0.0517 | 0.0294 / 0.0428 | 0.0613 / 0.0776 | **blood 1.49×** |
| `codemode` (200 items, `filter`/`map`/`slice`) | 0.1935 / 0.2290 | 0.1448 / 0.1641 | 0.1271 / 0.1646 | **QuickJS 1.52×** |
| `fanout` (16 items, concurrency 4, 1 ms timer) | 5.273 / 5.927 | 5.148 / 6.003 | omitted | timer-bound; **blood 1.05×** vs QuickJS plain (5.522) |

`codemode` here uses `bench.mjs`'s 3-call `compile+step+drop` over 21 runs;
`bench-ci`'s single-shot `client.run()` gets **0.1026 ms** — faster than the
`0.1271 ms` QuickJS + Effect 4 value.

```mermaid
xychart-beta
    title "opt z speedup vs QuickJS+Eff4"
    x-axis ["Retry", "50 fib", "20 fib", "Schema"]
    y-axis "x faster" 0 --> 7
    bar [6.26, 3.37, 2.81, 1.49]
```

## Progress over time (`v0.1.0` → `v0.2.0` → `5d0e067`)

Historical `v0.1.0` and `v0.2.0` values are `linux-arm64` medians previously
recorded in `docs/bench-baseline.json` (and the `v0.1.0` release notes). The
`5d0e067` column is fresh from `node js/bench-ci.mjs --runs 1000 --json` on the
shipped `release --opt z + wasm-opt -Oz` artifact. Every `bench-ci` workload
improves versus `v0.2.0`; `fanout` remains dominated by host timer latency.

| Benchmark (`bench-ci.mjs --runs 1000`) | `v0.1.0` median ms | `v0.2.0` median ms | `5d0e067` median ms | `5d0e067` p95 ms | Δ vs `v0.2.0` |
|---|---:|---:|---:|---:|---:|
| Cold-start compile + run `Effect.succeed(42)` | 1.2800 | 1.6587 | 0.7595 | 2.1498 | −54.21% |
| Cold-instance startup (cached Module) | — | 0.1058 | 0.0721 | 0.4651 | −31.88% |
| Pure codemode snippet (200 items) | 0.3557 | 0.2082 | 0.1026 | 0.1245 | −50.72% |
| Concurrent host tool fanout (16 items, concurrency 4) | 5.1000 | 5.2582 | 5.1657 | 5.7998 | −1.76% |
| Fiber spawn/join + `Ref.update` (20) | 0.2891 | 0.1678 | 0.1260 | 0.3362 | −24.91% |
| Fiber spawn/join + `Ref.update` (50) | 0.6057 | 0.3743 | 0.2990 | 0.3413 | −20.13% |
| `Schedule.recurs(3)` + `Effect.retry` | 0.0605 | 0.0435 | 0.0312 | 0.0444 | −28.28% |
| `Schema.Struct` JSON decode | 0.0569 | 0.0379 | 0.0281 | 0.0363 | −25.86% |

**Bar order left → right:** `v0.1.0` · `v0.2.0` · `5d0e067`

```mermaid
xychart-beta
    title "bench-ci median (ms)"
    x-axis ["Codemode", "20 fib", "50 fib"]
    y-axis "ms" 0 --> 0.7
    bar [0.3557, 0.2891, 0.6057]
    bar [0.2082, 0.1678, 0.3743]
    bar [0.1026, 0.126, 0.299]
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
| `Objects 50×50` (`Object.keys+entries`) | 0.2740 / 0.3164 | 0.1726 / 0.2086 | 0.6465 / 0.7001 | 2.36× | 3.75× |
| `10k for..of` (100×100 arithmetic) | 0.1697 / 0.3132 | 0.1360 / 0.3054 | 0.4320 / 0.9413 | 2.55× | 3.18× |
| `Schema ×200` (4-field decode) | 0.3829 / 0.4503 | 0.2564 / 0.2979 | 0.3650 / 0.4276 | 0.95× | 1.42× |
| `Strings ×200` (`trim`+`includes`+`split`) | 0.2405 / 0.2765 | 0.1636 / 0.1974 | 0.1970 / 0.2314 | 0.82× | 1.20× |
| `Capt. map ×200` (200-item filter+map, 4 captures) | 0.1138 / 0.1434 | 0.0792 / 0.1062 | 0.1182 / 0.1399 | 1.04× | 1.49× |
| `codemode 200` (`filter`/`map`/`slice`+`for..of`) | 0.1050 / 0.1350 | 0.0712 / 0.1020 | 0.1038 / 0.1311 | 0.99× | 1.46× |

Pre-compiled `step()` only vs cached QuickJS closure call: Blood handles are
compiled outside the timed region and each call runs one `step()` on a fresh
pre-compiled handle; QuickJS compiles the closure once and each call invokes it
via `ctx.callFunction` and dumps the result. Outputs verified on every run.

| Workload (`step()` only) | `opt z` med / p95 ms | `opt 3` med / p95 ms | QuickJS cached med / p95 ms | `opt z` vs QuickJS | `opt 3` vs QuickJS |
|---|---:|---:|---:|---:|---:|
| `Objects 50×50` (`Object.keys+entries`) | 0.2399 / 1.3152 | 0.1461 / 1.0325 | 0.5855 / 0.6506 | 2.44× | 4.01× |
| `10k for..of` (100×100 arithmetic) | 0.1283 / 0.1704 | 0.1082 / 0.1550 | 0.3658 / 0.4136 | 2.85× | 3.38× |
| `Schema ×200` (4-field decode) | 0.3053 / 0.3677 | 0.2057 / 0.2607 | 0.2605 / 0.3085 | 0.85× | 1.27× |
| `Strings ×200` (`trim`+`includes`+`split`) | 0.1718 / 0.2079 | 0.1224 / 0.1538 | 0.1173 / 0.1350 | 0.68× | 0.96× |
| `Capt. map ×200` (200-item filter+map, 4 captures) | 0.0281 / 0.0386 | 0.0201 / 0.0269 | 0.0281 / 0.0366 | 1.00× | 1.40× |
| `codemode 200` (`filter`/`map`/`slice`+`for..of`) | 0.0277 / 0.0357 | 0.0191 / 0.0260 | 0.0264 / 0.0325 | 0.95× | 1.38× |

The `Objects 50×50` step-only p95 values include shared-host outliers; medians
are stable. `opt 3` beats plain QuickJS on all 6 `compile+step` rows and 5 of 6
`step()`-only rows (`Strings ×200` step-only is 1.04× behind).

```mermaid
xychart-beta
    title "opt z vs plain QuickJS (compile+step)"
    x-axis ["10k", "Objects", "Cap map", "Codemode", "Schema", "Strings"]
    y-axis "x faster" 0 --> 3
    bar [2.55, 2.36, 1.04, 0.99, 0.95, 0.82]
```

`> 1.0` = `blood-effect` faster, `< 1.0` = plain QuickJS faster.

## Memory & build details

<details>
<summary>Memory growth</summary>

Fresh `bench-ci` Wasm linear memory growth on `5d0e067` (fresh instance,
before `drop`), same shape as the `v0.2.0` baseline (`65,536 B` / `196,608 B`,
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
| `target/blood_effect.wasm` (`--opt z`) | `wasm-opt -Oz` | 544,136 | 224,312 |
| `/tmp/bench-opt3.wasm` (`--opt 3`) | `wasm-opt -O3` | 888,446 | 300,552 |

Overhead is ~1.18 s for `-Oz` and ~2.27 s for `-O3`, plus ~0.04–0.05 s of warm
`nix develop --command` startup. `--all-features` was skipped because Binaryen
133 emitted tail calls and GC rec-group types; `-Oz --converge` saved only 473
raw / 244 gzip bytes for ~1.6 s extra time; `-O3` on the `--opt z` build was
worse.

</details>

<details>
<summary>Environment &amp; caveats</summary>

- Commit `5d0e06731fba981393624410be2b0e020608c026`; Node `v24.22.3`
- Blood `0.0.28` (`#cfa97bf2`, store vintage `#b6a0044a`)
- Binaryen `133`; `quickjs-emscripten` `0.32.0`; `effect` `4.2.2`
- Single-machine medians on a shared arm64 host; `bench.mjs` uses small samples
  (7 cold runs; 11–21 warm runs) and ignores `--runs`; `bench-ci` uses 1000
  runs; expanded suite uses 300 interleaved runs with 5 warmups.
- `linux-x64` size numbers come from CI run `53142361745`.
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
