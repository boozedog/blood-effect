# Benchmarks

Measured with `js/bench.mjs` on a single machine, Node `v24.22.3`, Blood
`0.0.28` (`#cfa97bf2`, store vintage `#b6a0044a`), `quickjs-emscripten`
`0.32.0` (release-sync WebAssembly build), and `effect` `4.2.2` (the latest v4
version eligible under the local npm `min-release-age` policy; `npm view effect
version` reported `4.2.3`).

Environment: Linux (arm64). All timing runs are interleaved, warmup is
discarded, and medians and p95 values are reported from wall-clock
`node:perf_hooks` measurements.

## What is being compared

- **blood-effect (opt z / opt 3)**: the Effect 4 subset VM compiled to
  `wasm32-unknown-unknown`, running the fixture source through
  `target/blood_effect.wasm`.
- **quickjs-emscripten (plain JS)**: QuickJS running equivalent plain
  JavaScript with no Effect runtime.
- **quickjs-emscripten + Effect 4**: QuickJS running real Effect 4 through an
  esbuild-minified IIFE bundle exposing `Effect`, `Fiber`, `Ref`, `Schedule`,
  `Schema`, `Clock`, `Console`, and `Duration` as `globalThis.EffectLib`.
  QuickJS lacks a few host globals, so the benchmark installs minimal
  `TextEncoder`, `TextDecoder`, `console`, and `performance` shims before
  evaluating the bundle. The bundle is preloaded outside timed warm runs; cold
  start includes bundle evaluation. The concurrent-host-fanout row is omitted
  for QuickJS + Effect because the plain-JS host bridge is what is being
  compared there.

The opt 3 artifact is optional and is built separately in `/tmp` so it does not
replace the shipped opt z artifact.

## Binary sizes

Raw and gzip sizes measured with `node:zlib` (`gzipSync` level 9).

| Artifact | Raw bytes | Gzip bytes |
|---|---:|---:|
| `blood-effect` (`blood_effect.wasm`, `--opt z`) | 547,621 | 206,834 |
| `blood-effect` (`--opt 3`) | 827,812 | 278,315 |
| `quickjs-emscripten` release-sync wasm | 503,134 | 231,494 |
| Real Effect 4 JS bundle (esbuild minified IIFE) | 395,067 | 129,752 |

The opt z Blood wasm is 34% smaller than the opt 3 build raw and 26% smaller
gzipped, and is slightly smaller gzipped than the QuickJS release-sync wasm
while carrying the Effect subset VM and bytecode runtime instead of a general
JavaScript engine. The real Effect 4 JS bundle is the smallest artifact, but it
still needs a JavaScript runtime (QuickJS here) to execute.

## Timings (milliseconds)

### Cold-start compile + run `Effect.succeed(42)`

Fresh WebAssembly module/instance per run, including compile/instantiate and
running the program.

| Implementation | Median ms | P95 ms |
|---|---:|---:|
| blood-effect (opt z, cold wasm) | 1.280 | 2.730 |
| blood-effect (opt 3, cold wasm) | 1.386 | 1.633 |
| quickjs-emscripten (plain JS `42`, cold wasm) | 2.131 | 4.559 |
| quickjs-emscripten + Effect 4 (cold wasm) | 64.52 | 68.91 |

### Pure codemode snippet (200 items, `filter`/`map`/`slice`, generator + arithmetic)

| Implementation | Median ms | P95 ms |
|---|---:|---:|
| blood-effect (opt z) | 0.3557 | 0.4564 |
| blood-effect (opt 3) | 0.2571 | 0.3837 |
| quickjs-emscripten (plain JS) | 0.1361 | 0.1648 |
| quickjs-emscripten + Effect 4 | 0.1376 | 0.1672 |

### Concurrent host tool fanout (16 items, concurrency 4, 1 ms async mock)

Each call awaits a 1 ms timer; 16 items at concurrency 4 create four waves, so
about 4 ms is host timer latency and the rest is runtime/overhead.

| Implementation | Median ms | P95 ms |
|---|---:|---:|
| blood-effect (opt z) | 5.100 | 9.052 |
| blood-effect (opt 3) | 4.951 | 6.144 |
| quickjs-emscripten (plain JS) | 5.469 | 6.795 |

### Fiber spawn/join + `Ref.update` (20 fibers)

| Implementation | Median ms | P95 ms |
|---|---:|---:|
| blood-effect (opt z) | 0.2891 | 0.5114 |
| blood-effect (opt 3) | 0.1897 | 0.3519 |
| quickjs-emscripten (plain JS promises) | 0.1155 | 0.1685 |
| quickjs-emscripten + Effect 4 | 0.5724 | 0.7594 |

### Fiber spawn/join + `Ref.update` (50 fibers)

| Implementation | Median ms | P95 ms |
|---|---:|---:|
| blood-effect (opt z) | 0.6057 | 0.6866 |
| blood-effect (opt 3) | 0.3953 | 0.4808 |
| quickjs-emscripten (plain JS promises) | 0.2248 | 0.2446 |
| quickjs-emscripten + Effect 4 | 1.313 | 1.430 |

### blood-effect Wasm linear memory growth (fresh instance, before `drop`)

| Fibers | Baseline bytes | After compile | After step | Growth |
|---:|---:|---:|---:|---:|
| 20 | 1,114,112 | 1,245,184 | 1,245,184 | 131,072 |
| 50 | 1,114,112 | 1,376,256 | 1,376,256 | 262,144 |

Growth is measured from `instance.exports.memory.buffer.byteLength` on a fresh
instance and includes the compiled program/handle and arena storage as well as
fiber preallocation; Wasm linear memory does not shrink after `drop`. The 50
vs 20 fiber delta is 131,072 bytes (page granularity; about 4.3 KiB per extra
fiber in this build), and the step call itself did not grow the heap beyond the
compile-time growth in this run.

### `Schedule.recurs(3)` + `Effect.retry`

| Implementation | Median ms | P95 ms |
|---|---:|---:|
| blood-effect (opt z) | 0.0605 | 0.0868 |
| blood-effect (opt 3) | 0.0420 | 0.0631 |
| quickjs-emscripten (plain JS loop) | 0.0206 | 0.0254 |
| quickjs-emscripten + Effect 4 | 0.2838 | 0.3151 |

### `Schema.Struct` JSON decode

The QuickJS plain-JS row is a hand-written `JSON.parse` plus field/type checks,
not a general schema library, so treat it as a lower bound.

| Implementation | Median ms | P95 ms |
|---|---:|---:|
| blood-effect (opt z) | 0.0569 | 0.0786 |
| blood-effect (opt 3) | 0.0440 | 0.0595 |
| quickjs-emscripten (JSON.parse + manual checks) | 0.0421 | 0.0509 |
| quickjs-emscripten + Effect 4 Schema | 0.0610 | 0.0731 |

## Interpretation

- **Cold start**: blood-effect opt z instantiates and runs `Effect.succeed(42)`
  faster than a fresh QuickJS module/context for plain JS in this run (1.28 ms
  vs 2.13 ms median). Running real Effect 4 inside QuickJS pays a large one-time
  cost to parse/evaluate the 395 KB JS bundle (64.5 ms median).
- **Pure codemode**: QuickJS is about 2.6x faster on a tight arithmetic/array
  snippet with no host tools (0.136 ms vs 0.356 ms for opt z; opt 3 closes the
  gap to 0.257 ms). Both are sub-millisecond; blood-effect still enforces its
  allow-list, bytecode verification, and sandbox limits.
- **Host tool fanout**: the 1 ms timer per tool dominates; blood-effect is
  slightly faster than QuickJS plain JS (5.10 ms vs 5.47 ms median), with opt 3
  at 4.95 ms. This is mostly a measure of batching/round-trip overhead rather
  than raw interpreter speed.
- **Fibers**: blood-effect is about 2.0–2.2x faster than real Effect 4 running
  in QuickJS for 20 and 50 fibers (0.289 ms vs 0.572 ms; 0.606 ms vs 1.313 ms),
  while plain JS promises remain faster (0.116 ms / 0.225 ms) because they do
  not implement Effect fibers, refs, or interruption. Opt 3 is roughly 1.5x
  faster than opt z on this workload.
- **Scheduling**: for zero-delay `Schedule.recurs(3)` + `Effect.retry`,
  blood-effect is about 4.7x faster than real Effect 4 in QuickJS (0.0605 ms vs
  0.2838 ms) and about 3x slower than a bare hand-written retry loop; opt 3 is
  0.042 ms.
- **Schema decode**: blood-effect opt z is roughly on par with real Effect 4
  Schema in QuickJS (0.0569 ms vs 0.0610 ms), while a hand-written `JSON.parse`
  plus checks is the lower bound at 0.0421 ms.
- **opt z vs opt 3**: opt z is the right default for delivered size; opt 3 is
  51% larger raw (35% larger gzipped) and measured 23–35% faster on warm
  execution scenarios, with no meaningful cold-start win.

Caveats: these are single-machine medians with small sample counts (7 runs for
cold start, 11–21 for warm scenarios). Timing noise is visibly larger on
cold-start rows. QuickJS + Effect 4 is a real Effect 4 program running in a
different runtime (not the blood-effect VM), and QuickJS plain JS rows are
equivalent hand-written JavaScript, not Effect programs. Use the commands
below to reproduce on another machine.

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

From the repository root:

```sh
blood build --release --opt z --target wasm32-unknown-unknown --emit cdylib -o target/blood_effect.wasm
blood build --release --opt 3 --target wasm32-unknown-unknown --emit cdylib -o /tmp/blood-effect-m4/blood_effect_opt3.wasm
EFFECT_NODE_MODULES=/tmp/blood-effect-m4/node_modules \
BLOOD_EFFECT_OPT3_WASM=/tmp/blood-effect-m4/blood_effect_opt3.wasm \
node js/bench.mjs
```

Differential Effect 4 fixture suite:

```sh
node js/diff-effect4.mjs --blood-only
EFFECT_NODE_MODULES=/tmp/blood-effect-m4/node_modules node js/diff-effect4.mjs
```

The opt 3 build is optional for `js/bench.mjs`; if the file is absent, opt 3
rows are omitted. If `effect-bundle.js` is absent, the QuickJS + Effect 4 rows
are skipped with a note.
