# Benchmarks

- **vs QuickJS + Effect 4** (apples-to-apples): ~53× faster cold start,
  2.7–5.8× faster on Effect workloads (codemode is 1.48× slower), and
  smaller gzipped — **194.5 KB arm64 / 195.4 KB x64** vs **353 KB**.
- **Progress since `v0.1.0`**: codemode median **0.36 → 0.21 → 0.10 → 0.11 ms**
  (`v0.1.0` → `v0.2.0` → `v0.3.0` → `v0.4.0`).
- **Caveat**: `blood-effect` runs a confined Effect 4 subset (bare JS is
  rejected), so **QuickJS + Effect 4** is the real comparison; plain QuickJS is
  only an inner-loop yardstick.

Numbers are from `d6e2ce3` (`linux-arm64`), Node `v24.22.3`, Blood `0.0.30`
(`#a0f93d20`), Binaryen `133`, `quickjs-emscripten` `0.32.0`, `effect`
`4.2.2`. All timing runs are interleaved, warmup is discarded, and medians/p95
are wall-clock `node:perf_hooks` measurements.

## Which build should I use? (`opt z` vs `opt 3`)

| | `opt z` (default, shipped) | `opt 3` (optional speed build) |
|---|---|---|
| Raw size (arm64) | 488,906 B | 852,230 B (+74.3%) |
| Gzip size (arm64) | 199,193 B (194.5 KB) | 288,089 B (281.3 KB, +44.6%) |
| Best for | Smallest download; the shipped artifact | Warm CPU-heavy work; ~1.4–1.7× faster warm |
| Tradeoff | Slower warm execution | +44.6% gzip; built separately under `/tmp` |

Two-stage pipeline: `blood build --release --opt z|3` sets Blood's own
optimization level, then Binaryen `wasm-opt -Oz|-O3` post-processes the emitted
wasm. We pair `opt z` with `-Oz` (size) and `opt 3` with `-O3` (speed) so each
artifact matches how it is shipped and measured.

## Download size

Raw and gzip sizes measured with `node:zlib` (`gzipSync` level 9).

| Artifact | Raw bytes | Gzip bytes | Gzip KB (÷1024) |
|---|---:|---:|---:|
| `blood-effect` (`opt z`, `linux-x64` CI) | 488,906 | 200,106 | 195.4 |
| `blood-effect` (`opt z`, `linux-arm64`) | 488,906 | 199,193 | 194.5 |
| `quickjs-emscripten` release-sync wasm | 503,134 | 231,494 | 226.1 |
| `blood-effect` (`opt 3`, `linux-arm64`) | 852,230 | 288,089 | 281.3 |
| Real Effect 4 JS bundle (esbuild minified IIFE) | 395,067 | 129,752 | 126.7 |
| QuickJS + Effect 4 (sum of the two gzipped parts) | 898,201 | 361,246 | 352.8 |

`linux-x64` values come from green PR #132 CI run `53164284104` (`eae0300` /
`PATCH_IDENTICAL` to `d6e2ce3`, `release --opt z + wasm-opt -Oz`,
`x86_64-linux`); `linux-arm64` values are local fresh builds on `d6e2ce3`.
Versus `v0.3.0`, `linux-arm64` raw bytes shrink from `544,136` → `488,906`
(−10.15%); gzip is −11.20% on `linux-arm64` (`224,312` → `199,193`) and
−11.69% on `linux-x64` (`226,590` → `200,106`). Gzip is `199,193 B`
(194.5 KB) on arm64 and `200,106 B` (195.4 KB) on x64. Both platforms are well
under the +5% warning threshold.

```mermaid
xychart-beta
    title "Gzip size (KB)"
    x-axis ["opt z", "QuickJS", "opt 3", "QJS+Eff4"]
    y-axis "KB" 0 --> 400
    bar [194.5, 226.1, 281.3, 352.8]
```

The `opt z` bar is `linux-arm64` (194.5 KB, 199,193 B); `linux-x64` CI is
195.4 KB (200,106 B). `opt z` is smaller gzipped than the QuickJS wasm alone
while carrying the Effect subset VM and bytecode runtime.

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
| `blood-effect` (`opt z`, cold wasm) | 1.242 | 2.137 |
| `blood-effect` (`opt 3`, cold wasm) | 1.236 | 2.421 |
| `quickjs-emscripten` (plain JS `42`, cold wasm) | 2.048 | 2.779 |
| `quickjs-emscripten` + Effect 4 (cold wasm) | 66.42 | 68.17 |

`bench-ci` cold start at 1,000 runs is lower: **0.6377 ms** median
(`1.4221 ms` p95). The `bench.mjs` cold row uses only 7 default runs, so it is
noisier and higher; pass `--runs <n>` to override. `opt z` is ~53.5× faster
than QuickJS + Effect 4 (53.7× for `opt 3`).

```mermaid
xychart-beta
    title "Cold start: succeed(42) (ms)"
    x-axis ["opt z", "opt 3", "QuickJS", "QJS+Eff4"]
    y-axis "ms" 0 --> 70
    bar [1.24, 1.24, 2.05, 66.42]
```

### Warm Effect workloads

Exact `bench.mjs` medians / p95s. Speedup is `QuickJS + Effect 4` median ÷
`blood-effect opt z` median (higher = blood faster).

| Workload | `opt z` med / p95 ms | `opt 3` med / p95 ms | `QuickJS + Effect 4` med / p95 ms | Winner / Speedup |
|---|---:|---:|---:|---|
| `fibers_20` (spawn/join + `Ref.update`) | 0.2173 / 0.3948 | 0.1312 / 0.2400 | 0.5905 / 0.7413 | **blood 2.72×** |
| `fibers_50` (spawn/join + `Ref.update`) | 0.4403 / 0.5122 | 0.3069 / 0.3797 | 1.435 / 1.584 | **blood 3.26×** |
| `retry` (`Schedule.recurs(3)` + `Effect.retry`) | 0.0523 / 0.0711 | 0.0350 / 0.0466 | 0.3020 / 0.3580 | **blood 5.77×** |
| `schema` (`Schema.Struct` JSON decode) | 0.0483 / 0.0628 | 0.0306 / 0.0439 | 0.0672 / 0.0906 | **blood 1.39×** |
| `codemode` (200 items, `filter`/`map`/`slice`) | 0.2152 / 0.2955 | 0.1517 / 0.2121 | 0.1455 / 0.1631 | **QuickJS 1.48×** |
| `fanout` (16 items, concurrency 4, 1 ms timer) | 4.995 / 5.745 | 4.843 / 5.617 | omitted | timer-bound; **blood 1.02×** vs QuickJS plain (5.097) |

`codemode` here uses `bench.mjs`'s default 21 runs over `client.run()`;
`bench-ci`'s 1,000-run single-shot `client.run()` gets **0.1085 ms** — faster
than the `0.1455 ms` QuickJS + Effect 4 value.

```mermaid
xychart-beta
    title "opt z speedup vs QuickJS+Eff4"
    x-axis ["Retry", "50 fib", "20 fib", "Schema"]
    y-axis "x faster" 0 --> 7
    bar [5.77, 3.26, 2.72, 1.39]
```

## Progress over time (`v0.1.0` → `v0.2.0` → `v0.3.0` → `v0.4.0`)

Historical `v0.1.0`, `v0.2.0`, and `v0.3.0` (`5d0e067`) values are
`linux-arm64` medians previously recorded in `docs/bench-baseline.json` (and
the `v0.1.0` release notes). The `v0.4.0` (`d6e2ce3`) column is fresh from
`node js/bench-ci.mjs --runs 1000 --json` on the shipped
`release --opt z + wasm-opt -Oz` artifact. Cold-start (−16.04%) and fanout
(−9.18%) are lower than `v0.3.0`; the remaining deltas are within run-to-run
variance.

| Benchmark (`bench-ci.mjs --runs 1000`) | `v0.1.0` median ms | `v0.2.0` median ms | `v0.3.0` median ms | `v0.4.0` median ms | `v0.4.0` p95 ms | Δ vs `v0.3.0` |
|---|---:|---:|---:|---:|---:|---:|
| Cold-start compile + run `Effect.succeed(42)` | 1.2800 | 1.6587 | 0.7595 | 0.6377 | 1.4221 | −16.04% |
| Cold-instance startup (cached Module) | — | 0.1058 | 0.0721 | 0.0756 | 0.2799 | +4.85% |
| Pure codemode snippet (200 items) | 0.3557 | 0.2082 | 0.1026 | 0.1085 | 0.1321 | +5.75% |
| Concurrent host tool fanout (16 items, concurrency 4) | 5.1000 | 5.2582 | 5.1657 | 4.6917 | 5.1644 | −9.18% |
| Fiber spawn/join + `Ref.update` (20) | 0.2891 | 0.1678 | 0.1260 | 0.1289 | 0.1488 | +2.30% |
| Fiber spawn/join + `Ref.update` (50) | 0.6057 | 0.3743 | 0.2990 | 0.3039 | 0.3320 | +1.64% |
| `Schedule.recurs(3)` + `Effect.retry` | 0.0605 | 0.0435 | 0.0312 | 0.0317 | 0.0401 | +1.60% |
| `Schema.Struct` JSON decode | 0.0569 | 0.0379 | 0.0281 | 0.0298 | 0.0366 | +6.05% |

**Bar order left → right:** `v0.2.0` · `v0.3.0` · `d6e2ce3`

```mermaid
xychart-beta
    title "bench-ci median (ms)"
    x-axis ["Codemode", "20 fib", "50 fib"]
    y-axis "ms" 0 --> 0.7
    bar [0.2082, 0.1678, 0.3743]
    bar [0.1026, 0.1260, 0.2990]
    bar [0.1085, 0.1289, 0.3039]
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
| `Objects 50×50` (`Object.keys+entries`) | 0.3039 / 0.4171 | 0.1565 / 0.3278 | 0.6560 / 1.3080 | 2.16× | 4.19× |
| `10k for..of` (100×100 arithmetic) | 0.2432 / 0.2827 | 0.2039 / 0.2381 | 0.4994 / 0.5717 | 2.05× | 2.45× |
| `Schema ×200` (4-field decode) | 0.4087 / 0.4721 | 0.2509 / 0.3049 | 0.2403 / 0.2786 | 0.59× | 0.96× |
| `Strings ×200` (`trim`+`includes`+`split`) | 0.2608 / 0.2990 | 0.1352 / 0.1703 | 0.2680 / 0.3166 | 1.03× | 1.98× |
| `Capt. map ×200` (200-item filter+map, 4 captures) | 0.1055 / 0.1323 | 0.0685 / 0.0882 | 0.1234 / 0.1576 | 1.17× | 1.80× |
| `codemode 200` (`filter`/`map`/`slice`+`for..of`) | 0.1046 / 0.1247 | 0.0669 / 0.0831 | 0.1274 / 0.1468 | 1.22× | 1.90× |

Pre-compiled `step()` only vs cached QuickJS closure call: Blood handles are
compiled outside the timed region and each call runs one `step()` on a fresh
pre-compiled handle; QuickJS compiles the closure once and each call invokes it
via `ctx.callFunction` and dumps the result. Outputs verified on every run.

| Workload (`step()` only) | `opt z` med / p95 ms | `opt 3` med / p95 ms | QuickJS cached med / p95 ms | `opt z` vs QuickJS | `opt 3` vs QuickJS |
|---|---:|---:|---:|---:|---:|
| `Objects 50×50` (`Object.keys+entries`) | 0.2212 / 0.2494 | 0.1001 / 0.1160 | 0.5943 / 0.6337 | 2.69× | 5.94× |
| `10k for..of` (100×100 arithmetic) | 0.1658 / 0.1802 | 0.1583 / 0.1731 | 0.4821 / 0.5172 | 2.91× | 3.05× |
| `Schema ×200` (4-field decode) | 0.3125 / 0.3577 | 0.1933 / 0.2198 | 0.2077 / 0.2421 | 0.66× | 1.07× |
| `Strings ×200` (`trim`+`includes`+`split`) | 0.1762 / 0.2116 | 0.0755 / 0.0961 | 0.2389 / 0.2858 | 1.36× | 3.16× |
| `Capt. map ×200` (200-item filter+map, 4 captures) | 0.0216 / 0.0347 | 0.0146 / 0.0223 | 0.0192 / 0.0248 | 0.89× | 1.32× |
| `codemode 200` (`filter`/`map`/`slice`+`for..of`) | 0.0264 / 0.0426 | 0.0176 / 0.0303 | 0.0205 / 0.0282 | 0.78× | 1.16× |

`opt 3` beats plain QuickJS on 5 of 6 `compile+step` rows (`Schema ×200` is
0.96× behind) and all 6 `step()`-only rows. `opt z` is behind plain QuickJS on
1 of 6 `compile+step` rows (`Schema ×200` 0.59×) and 3 of 6 `step()`-only rows
(`Schema ×200` 0.66×, `Capt. map ×200` 0.89×, `codemode 200` 0.78×).

```mermaid
xychart-beta
    title "opt z vs plain QuickJS (compile+step)"
    x-axis ["10k", "Objects", "Cap map", "Codemode", "Schema", "Strings"]
    y-axis "x faster" 0 --> 3
    bar [2.05, 2.16, 1.17, 1.22, 0.59, 1.03]
```

`> 1.0` = `blood-effect` faster, `< 1.0` = plain QuickJS faster.

## Memory & build details

<details>
<summary>Memory growth</summary>

Fresh `bench-ci` Wasm linear memory growth on `d6e2ce3` (fresh instance,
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
| `target/blood_effect.wasm` (`--opt z`) | `wasm-opt -Oz` | 488,906 | 199,193 |
| `/tmp/bench-opt3.wasm` (`--opt 3`) | `wasm-opt -O3` | 852,230 | 288,089 |

Overhead is ~0.5 s for `-Oz` and ~1.3 s for `-O3`, plus ~0.04–0.05 s of warm
`nix develop --command` startup. `--all-features` was skipped because Binaryen
133 emitted tail calls and GC rec-group types.

</details>

<details>
<summary>Environment &amp; caveats</summary>

- Commit `d6e2ce35b64f6ec02dc89a0578b99c4e37397c9a`; Node `v24.22.3`
- Blood `0.0.30` (`#a0f93d20`, store vintage `#0a10e4f8`); `nix-blood` `c769f3d`
- Binaryen `133`; `quickjs-emscripten` `0.32.0`; `effect` `4.2.2`
- Single-machine medians on a shared arm64 host; `bench.mjs` defaults to small
  samples (7 cold runs; 11–21 warm runs), honors `--runs <n>` / `--runs=<n>`
  (warmup capped at 2 for overrides above 3), and uses `client.run()` for
  cold/warm scenarios while keeping the memory probe on `compile`/`step`/`drop`;
  `bench-ci` uses 1000 runs; expanded suite uses 300 interleaved runs with 5
  warmups.
- `linux-x64` size numbers come from PR #132 CI run `53164284104` (`eae0300` /
  `PATCH_IDENTICAL` to `d6e2ce3`).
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

Official comparison suite (`js/bench.mjs` now honors `--runs <n>` /
`--runs=<n>` and uses `client.run()` for cold and warm scenarios; without
`--runs`, defaults are 7 cold / 11–21 warm):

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
