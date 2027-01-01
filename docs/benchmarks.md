# Benchmarks

Fresh authoritative numbers on `5d0e067` (`linux-arm64`) with Node `v24.22.3`,
Blood `0.0.28` (`#cfa97bf2`, store vintage `#b6a0044a`), Binaryen `133`
(`wasm-opt`), `quickjs-emscripten` `0.32.0` (release-sync WebAssembly build),
and `effect` `4.2.2`.

Artifacts are the shipped `release --opt z` + `wasm-opt -Oz` build and a
separately built `release --opt 3` + `wasm-opt -O3` artifact under `/tmp`.
All timing runs are interleaved, warmup is discarded, and medians and p95 values
are wall-clock `node:perf_hooks` measurements.

## Environment and build

- `5d0e06731fba981393624410be2b0e020608c026`
- Node `v24.22.3`
- Blood `0.0.28` (`#cfa97bf2`, store vintage `#b6a0044a`)
- Binaryen `133`
- `quickjs-emscripten` `0.32.0`
- `effect` `4.2.2`

## What is being compared

- **blood-effect (opt z / opt 3)**: the Effect 4 subset VM compiled to
  `wasm32-unknown-unknown`, running the fixture source through
  `target/blood_effect.wasm` (or `/tmp/bench-opt3.wasm`).
- **quickjs-emscripten (plain JS)**: QuickJS running equivalent plain
  JavaScript with no Effect runtime.
- **quickjs-emscripten + Effect 4**: QuickJS running real Effect 4 through an
  esbuild-minified IIFE bundle exposing `Effect`, `Fiber`, `Ref`, `Schedule`,
  `Schema`, `Clock`, `Console`, and `Duration` as `globalThis.EffectLib`.
  QuickJS lacks a few host globals, so the benchmark installs minimal
  `TextEncoder`, `TextDecoder`, `console`, and `performance` shims before
  evaluating the bundle. The bundle is preloaded outside timed warm runs; cold
  start includes bundle evaluation. Concurrent host tool fanout is omitted for
  QuickJS + Effect because the plain-JS host bridge is what is being compared
  there.

The opt 3 artifact is optional and is built separately in `/tmp` so it does not
replace the shipped opt z artifact.

## Binary sizes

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
local fresh builds on `5d0e067`. `linux-arm64` raw bytes grow from `v0.2.0`
(`526,538` → `544,136`, +3.34%); gzip is +3.89% on `linux-arm64`
(`215,914` → `224,312`) and +4.38% on `linux-x64` (`217,089` → `226,590`).
Both hold under the +5% warning threshold.

**Gzipped download size (KB, level 9), single series:**

```mermaid
xychart-beta
    title "Gzipped download size (KB, level 9)"
    x-axis ["opt z (linux-x64 CI)", "opt z (linux-arm64)", "QuickJS", "opt 3", "QJS + Effect 4"]
    y-axis "Gzipped KB (level 9)" 0 --> 400
    bar [221.3, 219.1, 226.1, 293.5, 352.8]
```

The opt 3 Blood wasm is 63.3% larger raw and 34.0% larger gzipped than opt z.
The opt z build is slightly smaller gzipped than the QuickJS release-sync wasm
while carrying the Effect subset VM and bytecode runtime instead of a general
JavaScript engine.
The real Effect 4 JS bundle is the smallest standalone artifact, but it still
needs a JavaScript runtime (QuickJS here) to execute.

## Progression: `v0.1.0` → `v0.2.0` → `5d0e067`

Historical `v0.1.0` and `v0.2.0` values are `linux-arm64` medians previously
recorded in `docs/bench-baseline.json` (and the `v0.1.0` release notes). The
`5d0e067` column is fresh from `node js/bench-ci.mjs --runs 1000 --json` on the
shipped `release --opt z + wasm-opt -Oz` artifact.

**Progression bar chart caption — series order per x group (left to right):**
`v0.1.0`, `v0.2.0`, `5d0e067`.

```mermaid
xychart-beta
    title "Progression v0.1.0 -> v0.2.0 -> 5d0e067 (opt z, bench-ci --runs 1000, median ms)"
    x-axis ["codemode", "fibers_20", "fibers_50", "retry", "schema"]
    y-axis "Median ms" 0 --> 0.7
    bar [0.3557, 0.2891, 0.6057, 0.0605, 0.0569]
    bar [0.2082, 0.1678, 0.3743, 0.0435, 0.0379]
    bar [0.1026, 0.126, 0.299, 0.0312, 0.0281]
```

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

The fresh `5d0e067` build improves every `bench-ci` workload versus the
`v0.2.0` baseline, with the largest reductions in cold start (−54%) and the
pure codemode snippet (−51%). The fanout row remains dominated by host timer
latency.

## Cold-start compile + run `Effect.succeed(42)`

Fresh `bench.mjs` interleaved comparison, fresh WebAssembly module/instance per
run, including compile/instantiate and running the program.

| Implementation | Median ms | P95 ms |
|---|---:|---:|
| blood-effect (opt z, cold wasm) | 2.146 | 2.566 |
| blood-effect (opt 3, cold wasm) | 1.978 | 2.158 |
| quickjs-emscripten (plain JS `42`, cold wasm) | 2.511 | 3.629 |
| quickjs-emscripten + Effect 4 (cold wasm) | 64.18 | 66.07 |

`bench-ci` cold-start is lower at this larger sample count: `0.7595 ms` median
(`2.1498 ms` p95) over 1000 runs. The `bench.mjs` cold row uses only 7 runs,
so it is noisier and higher than the 1000-run median.

**Cold-start bar chart, single series (median ms):**

```mermaid
xychart-beta
    title "Cold-start compile + run Effect.succeed(42) (median ms)"
    x-axis ["opt z", "opt 3", "QuickJS", "QJS + Effect 4"]
    y-axis "Median ms" 0 --> 70
    bar [2.146, 1.978, 2.511, 64.18]
```

Cold start pays a large one-time cost for real Effect 4 in QuickJS to
parse/evaluate the 395 KB JS bundle (64.18 ms median). blood-effect opt z is
about 29.9× faster than QuickJS + Effect 4 on this row (32.4× for opt 3) and
also faster than a fresh QuickJS module/context for plain JS in this run.

## Expanded warm CPU suite: `opt z` vs `opt 3` vs plain QuickJS

Fresh ad hoc suite over six workloads: 300 interleaved runs per implementation
with 5 warmups; every result is deep-equal checked across opt z, opt 3, and
plain QuickJS. `compile+step` includes Blood compile, step, and drop per run,
with QuickJS `evalCode` + call + dispose as the plain-JS counterpart.

- `10k for..of`: nested `100×100` arithmetic loop.
- `Capt. filter+map`: 200-item filter+map with four captured variables.
- `Schema x200`: 200 decodes of a 4-field `Schema.Struct`.
- `Object.keys+entries`: 50 keys × 50 iterations.
- `String x200`: 200 iterations of `trim` + `includes` + `split`.
- `codemode 200`: 200-item `filter`/`map`/`slice` + `for..of`.

### Compile + step (+ drop)

**Expanded warm CPU bar chart caption — series order per workload (left to
right):** `opt z`, `opt 3`, `QuickJS plain`.

```mermaid
xychart-beta
    title "Expanded warm CPU suite: compile+step (median ms)"
    x-axis ["Object.keys+entries", "10k for..of", "Schema x200", "String x200", "Capt. filter+map", "codemode 200"]
    y-axis "Median ms" 0 --> 0.7
    bar [0.274, 0.1697, 0.3829, 0.2405, 0.1138, 0.105]
    bar [0.1726, 0.136, 0.2564, 0.1636, 0.0792, 0.0712]
    bar [0.6465, 0.432, 0.365, 0.197, 0.1182, 0.1038]
```

| Workload | `opt z` median ms | `opt z` p95 ms | `opt 3` median ms | `opt 3` p95 ms | QuickJS plain median ms | QuickJS plain p95 ms |
|---|---:|---:|---:|---:|---:|---:|
| `Object.keys+entries` (50×50) | 0.2740 | 0.3164 | 0.1726 | 0.2086 | 0.6465 | 0.7001 |
| `10k for..of` (100×100) | 0.1697 | 0.3132 | 0.1360 | 0.3054 | 0.4320 | 0.9413 |
| `Schema x200` (4 fields) | 0.3829 | 0.4503 | 0.2564 | 0.2979 | 0.3650 | 0.4276 |
| `String x200` (`trim`+`includes`+`split`) | 0.2405 | 0.2765 | 0.1636 | 0.1974 | 0.1970 | 0.2314 |
| `Capt. filter+map` (200 items, 4 captures) | 0.1138 | 0.1434 | 0.0792 | 0.1062 | 0.1182 | 0.1399 |
| `codemode 200` (`filter`/`map`/`slice`+`for..of`) | 0.1050 | 0.1350 | 0.0712 | 0.1020 | 0.1038 | 0.1311 |

### Pre-compiled `step()` only vs cached QuickJS closure call

Blood handles are compiled outside the timed region and each timed call runs
one `step()` on a fresh pre-compiled handle. QuickJS compiles the closure once
and each timed call invokes that cached closure via `ctx.callFunction` and
dumps the result. Outputs are verified on every timed run.

**Step-only bar charts caption — series order per workload (left to right):**
`opt z`, `opt 3`, `QuickJS cached closure`.

Larger workloads:

```mermaid
xychart-beta
    title "Pre-compiled step() only vs QuickJS cached call (median ms)"
    x-axis ["Object.keys+entries", "10k for..of", "Schema x200", "String x200"]
    y-axis "Median ms" 0 --> 0.65
    bar [0.2399, 0.1283, 0.3053, 0.1718]
    bar [0.1461, 0.1082, 0.2057, 0.1224]
    bar [0.5855, 0.3658, 0.2605, 0.1173]
```

Sub-0.03 ms workloads (separate y-scale so bars stay readable):

```mermaid
xychart-beta
    title "Pre-compiled step() only vs QuickJS cached call (sub-0.03 ms)"
    x-axis ["Capt. filter+map", "codemode 200"]
    y-axis "Median ms" 0 --> 0.035
    bar [0.0281, 0.0277]
    bar [0.0201, 0.0191]
    bar [0.0281, 0.0264]
```

| Workload | `opt z` median ms | `opt z` p95 ms | `opt 3` median ms | `opt 3` p95 ms | QuickJS cached median ms | QuickJS cached p95 ms |
|---|---:|---:|---:|---:|---:|---:|
| `Object.keys+entries` (50×50) | 0.2399 | 1.3152 | 0.1461 | 1.0325 | 0.5855 | 0.6506 |
| `10k for..of` (100×100) | 0.1283 | 0.1704 | 0.1082 | 0.1550 | 0.3658 | 0.4136 |
| `Schema x200` (4 fields) | 0.3053 | 0.3677 | 0.2057 | 0.2607 | 0.2605 | 0.3085 |
| `String x200` (`trim`+`includes`+`split`) | 0.1718 | 0.2079 | 0.1224 | 0.1538 | 0.1173 | 0.1350 |
| `Capt. filter+map` (200 items, 4 captures) | 0.0281 | 0.0386 | 0.0201 | 0.0269 | 0.0281 | 0.0366 |
| `codemode 200` (`filter`/`map`/`slice`+`for..of`) | 0.0277 | 0.0357 | 0.0191 | 0.0260 | 0.0264 | 0.0325 |

The `Object.keys+entries` step-only p95 values include shared-host outliers;
the medians are stable. `opt 3` is consistently faster than `opt z` on warm
CPU execution, while `opt z` remains the delivered build.

## Official `bench.mjs` Effect workloads vs QuickJS and QuickJS + Effect 4

Fresh `js/bench.mjs` output on `5d0e067`. `js/bench.mjs` currently ignores an
unknown `--runs` flag, so it uses its built-in run counts (7 cold runs; 11–21
warm runs per scenario). Its warm medians are therefore noisier and generally
higher than the 1000-run `bench-ci` values for short snippets.

**Official workload bar chart caption — series order per workload (left to
right):** `opt z`, `opt 3`, `QuickJS plain`, `QuickJS + Effect 4`.

Fiber workloads:

```mermaid
xychart-beta
    title "Official bench.mjs fiber workloads (median ms)"
    x-axis ["fibers_20", "fibers_50"]
    y-axis "Median ms" 0 --> 1.4
    bar [0.1847, 0.376]
    bar [0.1082, 0.2558]
    bar [0.0971, 0.2064]
    bar [0.5194, 1.269]
```

Warm small workloads:

```mermaid
xychart-beta
    title "Official bench.mjs warm workloads (median ms)"
    x-axis ["retry", "schema", "codemode"]
    y-axis "Median ms" 0 --> 0.3
    bar [0.0445, 0.0411, 0.1935]
    bar [0.0306, 0.0294, 0.1448]
    bar [0.0203, 0.0418, 0.1275]
    bar [0.2784, 0.0613, 0.1271]
```

| Workload | blood opt z median / p95 ms | blood opt 3 median / p95 ms | QuickJS plain median / p95 ms | QuickJS + Effect 4 median / p95 ms |
|---|---:|---:|---:|---:|
| `fibers_20` (spawn/join + `Ref.update`) | 0.1847 / 0.2303 | 0.1082 / 0.1337 | 0.0971 / 0.1092 | 0.5194 / 0.5387 |
| `fibers_50` (spawn/join + `Ref.update`) | 0.3760 / 0.4352 | 0.2558 / 1.005 | 0.2064 / 0.2291 | 1.269 / 1.429 |
| `retry` (`Schedule.recurs(3)` + `Effect.retry`) | 0.0445 / 0.0584 | 0.0306 / 0.0447 | 0.0203 / 0.0223 | 0.2784 / 0.3341 |
| `schema` (`Schema.Struct` JSON decode) | 0.0411 / 0.0517 | 0.0294 / 0.0428 | 0.0418 / 0.0505 | 0.0613 / 0.0776 |
| `codemode` (200 items, `filter`/`map`/`slice`) | 0.1935 / 0.2290 | 0.1448 / 0.1641 | 0.1275 / 0.1673 | 0.1271 / 0.1646 |
| `fanout` (16 items, concurrency 4, 1 ms timer) | 5.273 / 5.927 | 5.148 / 6.003 | 5.522 / 6.938 | omitted |

## Memory growth

Fresh `bench-ci` Wasm linear memory growth on `5d0e067` (fresh instance,
before `drop`), same shape as the `v0.2.0` baseline (`65,536 B` /
`196,608 B`, 0% delta):

| Fibers | Baseline bytes | After compile | After step | After drop | Growth |
|---:|---:|---:|---:|---:|---:|
| 20 | 1,179,648 | 1,245,184 | 1,245,184 | 1,245,184 | 65,536 |
| 50 | 1,179,648 | 1,376,256 | 1,376,256 | 1,376,256 | 196,608 |

Growth is measured from `instance.exports.memory.buffer.byteLength` on a fresh
instance and includes the compiled program/handle and arena storage as well as
fiber preallocation; Wasm linear memory does not shrink after `drop`. The 50
vs 20 fiber delta is 196,608 − 65,536 = 131,072 bytes (page granularity; about
4.3 KiB per extra fiber in this build), and the step call itself did not grow
the heap beyond the compile-time growth.

Memory regression highlights from the repository test suites:

- **#50 repeat growth**: adversarial `Effect.repeat` loops allocating arrays,
  objects, and strings stay bounded under the 2 MiB memory cap (the suite
  asserts `limit_exceeded: memory` and bounded heap growth within the cap plus
  256 KiB slack). Capturing `Ref.update` + `Effect.repeat` loops stay flat at
  `131,072 B` through 100k iterations.
- **#98 map/filter reclaim**: capturing `Array.map`/`Array.filter` callbacks
  compact their capture-env arrays via `reclaim_ref_env_result`; the repeating
  empty-`map` case dropped from `1,245,184 B` to `196,608 B` (−84.2%), and the
  no-match `filter` case from `1,114,112 B` to `196,608 B` (−82.4%).

## Binaryen `wasm-opt` post-pass

The emitted module has no target-features section, so the post-pass starts
from `--mvp-features` and enables only the features it needs:

```sh
--mvp-features --enable-simd --enable-bulk-memory --enable-sign-ext \
  --enable-nontrapping-float-to-int --enable-mutable-globals
```

CI applies `-Oz` to the shipped opt z artifact; release additionally applies
`-O3` to the opt 3 artifact. Fresh `5d0e067` post-pass artifacts on
`linux-arm64`:

| Artifact | Pass | Raw bytes | Gzip bytes |
|---|---|---:|---:|
| `target/blood_effect.wasm` (`--opt z`) | `wasm-opt -Oz` | 544,136 | 224,312 |
| `/tmp/bench-opt3.wasm` (`--opt 3`) | `wasm-opt -O3` | 888,446 | 300,552 |

Earlier `v0.1.0` evaluation showed `-Oz` reduced raw size by about 8.2% and
gzip by about 4.1% on the opt z build, and `-O3` reduced the opt 3 build by
about 2.4% raw / 2.6% gzip. `--all-features` was skipped because Binaryen 133
emitted tail calls and GC rec-group types; `-Oz --converge` saved only 473 raw /
244 gzip bytes for about 1.6 s of extra optimizer time, so plain `-Oz` is used.
Running `-O3` on the `--opt z` build was worse. Build-time overhead was about
1.18 s for `-Oz` and 2.27 s for `-O3`, plus about 0.04–0.05 s of warm
`nix develop --command` startup.

## Interpretation

- **Cold start**: blood-effect opt z instantiates and runs `Effect.succeed(42)`
  faster than a fresh QuickJS module/context for plain JS in this run (2.146 ms
  vs 2.511 ms median in `bench.mjs`; 0.7595 ms median over 1000 runs in
  `bench-ci`). Running real Effect 4 inside QuickJS pays a large one-time cost
  to parse/evaluate the 395 KB JS bundle (64.18 ms median, ~30× the opt z
  cold-start median).
- **Size**: opt z is `544,136 B` raw / `224,312 B` gzip on `linux-arm64` and
  `226,590 B` gzip on `linux-x64` CI, below the QuickJS release-sync wasm gzip
  size (`231,494 B`) while embedding the Effect subset VM. opt 3 is 63.3%
  larger raw and 34.0% larger gzipped.
- **Warm CPU execution**: in the expanded compile+step suite, opt z is faster
  than plain QuickJS on `Object.keys+entries` (0.2740 vs 0.6465 ms) and
  `10k for..of` (0.1697 vs 0.4320 ms), roughly on par for `Schema x200`,
  `Capt. filter+map`, and `codemode 200`, and slower on `String x200`
  (0.2405 vs 0.1970 ms). opt 3 is 1.2–1.6× faster than opt z on these warm
  workloads.
- **Pre-compiled step() only**: opt z is 2.4–2.8× faster than a cached QuickJS
  closure call on `Object.keys+entries` and `10k for..of`, ~17% slower on
  `Schema x200`, ~46% slower on `String x200`, and within noise on the
  sub-0.03 ms `Capt. filter+map` / `codemode 200` rows.
- **Fibers**: blood-effect opt z is about 2.8–3.4× faster than real Effect 4
  running in QuickJS for 20 and 50 fibers (`0.1847` vs `0.5194 ms`;
  `0.3760` vs `1.269 ms`), while plain JS promises remain faster
  (`0.0971` / `0.2064 ms`) because they do not implement Effect fibers, refs,
  or interruption. opt 3 is about 1.5–1.7× faster than opt z on fibers.
- **Scheduling**: for zero-delay `Schedule.recurs(3)` + `Effect.retry`,
  blood-effect is about 6.3× faster than real Effect 4 in QuickJS
  (`0.0445` vs `0.2784 ms`) and about 2.2× slower than a bare hand-written
  retry loop; opt 3 is `0.0306 ms`.
- **Schema decode**: blood-effect opt z and real Effect 4 Schema in QuickJS are
  close in `bench.mjs` (`0.0411` vs `0.0613 ms`), while a hand-written
  `JSON.parse` plus checks is the lower bound at `0.0418 ms`. The 1000-run
  `bench-ci` median for opt z is `0.0281 ms`.
- **Host tool fanout**: the 1 ms timer per tool dominates; blood-effect opt z is
  slightly faster than QuickJS plain JS (`5.273` vs `5.522 ms` median in
  `bench.mjs`), with opt 3 at `5.148 ms`.

Caveats: these are single-machine medians on a shared arm64 host; cold-start
and short `bench.mjs` rows have small sample counts (7 cold runs; 11–21 warm
runs), while `bench-ci` uses 1000 runs and the expanded suite uses 300
interleaved runs with 5 warmups. QuickJS + Effect 4 is a real Effect 4 program
running in a different runtime, not the blood-effect VM; QuickJS plain JS rows
are equivalent hand-written JavaScript, not Effect programs. `linux-x64` size
numbers come from CI run `53142361745`.

## Reproducing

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

Official comparison suite (note: `js/bench.mjs` currently ignores `--runs 500`
and uses its built-in 7 cold / 11–21 warm sample counts):

```sh
EFFECT_NODE_MODULES=/tmp/blood-effect-m4/node_modules \
BLOOD_EFFECT_OPT3_WASM=/tmp/bench-opt3.wasm \
node js/bench.mjs --runs 500
```

Expanded 6-workload suite: measured with an ad hoc Node harness (not committed
to the repo) using `loadBloodEffect`, direct `compile`/`step`/`drop`, QuickJS
`evalCode`/`callFunction`, 300 interleaved runs, 5 warmups, and deep-equality
checks on every output. It can be reproduced against the same fresh artifacts
using the workloads and methodology described in the expanded-suite section.

Differential Effect 4 fixture suite:

```sh
node js/diff-effect4.mjs --blood-only
EFFECT_NODE_MODULES=/tmp/blood-effect-m4/node_modules node js/diff-effect4.mjs
```
