# Agent codemode eval corpus

`evals/codemode/` measures how realistic agent-written Effect 4 scripts fare
against the `blood-effect` allow-list gate and how actionable the compiler's
diagnostics are for self-repair. It complements `fixtures/manifest.json`, which
focuses on differential execution semantics, with codemode-shaped tasks that
compose mock host tools and a diagnostic-recovery loop.

## Layout

- `evals/codemode/manifest.json` — task metadata, registries, deterministic mock
  tool handlers, expected compile/execution outcomes, and paired repairs.
- `evals/codemode/tasks/*.ts` — one source script per task.
- `evals/codemode/repairs/*.ts` — minimal reference repairs paired with the
  rejected near-miss tasks.
- `js/eval-codemode.mjs` — zero-dependency offline runner (Node + local Wasm).

The corpus contains 25 tasks across six categories:

| Category | Tasks | Coverage |
|---|---:|---|
| `fanout` | 3 | Sequential tool calls, bounded `Effect.all(..., { concurrency: 2 })`, `Effect.forEach` fan-out and aggregation, console logs |
| `failure` | 3 | Partial failure isolation with per-call `Effect.catchAll`, `Effect.orElse` fallback, fail-fast batch recovery |
| `retry` | 3 | `Schedule.recurs` polling plus `Schedule.spaced`, capped `Schedule.exponential`, virtual `Clock.now` elapsed time, `Effect.timeout` recovery |
| `schema` | 2 | `Schema.Struct` decoding of JSON tool responses, optional fields, invalid-payload recovery, filtering/formatting |
| `fibers` | 3 | `Ref.update` accumulation under concurrency, `Fiber.fork`/`join` workers, `Fiber.interrupt` of an abandoned pending tool call |
| `near-miss` | 11 | 3 upstream Effect 4 alias spellings (`Effect.catch`, `Effect.forkChild`, `Clock.currentTimeMillis`) now accepted natively, plus 8 patterns that still hit the allow-list gate and pair with minimal reference repairs |

All accepted tasks use the supported Effect 4 subset and deterministic mock tool
handlers; no network, clock, or ambient host state is used. The remaining
rejected near-miss tasks assert the current diagnostic code and message.

## Running

Offline mode is the default, deterministic, and uses only local files:

```sh
BLOOD_EFFECT_WASM=target/blood_effect.wasm node js/eval-codemode.mjs --offline
BLOOD_EFFECT_WASM=target/blood_effect.wasm node js/eval-codemode.mjs --offline --json
BLOOD_EFFECT_WASM=target/blood_effect.wasm node js/eval-codemode.mjs --offline --category near-miss
```

`BLOOD_EFFECT_WASM` defaults to `target/blood_effect.wasm`. The runner exits `0`
when every compile expectation, execution expectation, diagnostic quality check,
and paired reference repair passes.

The runner reports:

- First-shot compile acceptance overall and per category.
- Execution correctness against the manifest's deterministic mock tool
  registries.
- Diagnostic quality for every rejected script: non-empty `code`, `message`,
  and `hint`; valid span bounds (`start_line >= 1`, `start_col >= 1`,
  `byte_start <= byte_end <= sourceBytes`, and line/column consistency with the
  UTF-8 byte offsets on scalar boundaries).
- Reference repair results: paired repair scripts are compiled and executed
  offline and labeled separately from LLM repair mode.
- Ranked allow-list/API friction points grouped by diagnostic `code` and a
  normalized `message` prefix (whitespace collapsed, numeric literals replaced
  with `N`, truncated at 64 characters if needed).

### Optional LLM-in-the-loop repair mode

LLM repair is opt-in and never runs in offline mode:

```sh
node js/eval-codemode.mjs --repair-cmd <executable> [--repair-arg <arg>]... [--repair-timeout-ms 120000]
```

The executable is spawned directly without a shell; repeatable `--repair-arg`
values are passed as its arguments. For each rejected script, the executable
receives one JSON object on stdin:

```json
{
  "task": "near_miss_pipe",
  "category": "near-miss",
  "source": "...original source...",
  "diagnostic": {
    "code": "E_UNSUPPORTED_API",
    "message": "unsupported effect import: pipe",
    "hint": "...",
    "span": { "...": 0 }
  }
}
```

The executable must print repaired source on stdout. The runner reports the
repair rate (compiled and executed correctly) separately from the offline
reference repair rate. Passing both `--offline` and `--repair-cmd` skips the hook
cleanly.

## Baseline metrics

Baseline from `node js/eval-codemode.mjs --offline` against the current
`blood_effect.wasm`:

| Metric | Result |
|---|---:|
| Tasks | 25 |
| First-shot compile acceptance, overall | 17/25 (68.0%) |
| First-shot compile acceptance, expected in-subset tasks | 17/17 (100.0%) |
| Expected compile outcomes matched | 25/25 (100.0%) |
| Execution correctness (accepted tasks) | 17/17 (100.0%) |
| Diagnostic quality (rejected scripts) | 8/8 (100.0%) |
| Reference repairs (paired offline scripts) | 8/8 (100.0%) |
| LLM repair | skipped (offline default) |

Per-category first-shot compile acceptance:

| Category | Compile acceptance | Execution correctness | Reference repairs |
|---|---:|---:|---:|
| `fanout` | 3/3 (100.0%) | 3/3 (100.0%) | n/a |
| `failure` | 3/3 (100.0%) | 3/3 (100.0%) | n/a |
| `retry` | 3/3 (100.0%) | 3/3 (100.0%) | n/a |
| `schema` | 2/2 (100.0%) | 2/2 (100.0%) | n/a |
| `fibers` | 3/3 (100.0%) | 3/3 (100.0%) | n/a |
| `near-miss` | 3/11 (27.3%) | 3/3 (100.0%) | 8/8 (100.0%) |

The overall compile acceptance rate includes the intentionally rejected
near-miss tasks; the in-subset acceptance rate is the first-shot success rate
for tasks expected to compile. In the `near-miss` category, 3 upstream alias
tasks are expected to compile and the remaining 8 are expected to reject.

## Ranked allow-list/API friction points

Ranked from the offline run, grouped by diagnostic `code` + normalized message
prefix:

1. `E_UNSUPPORTED_API: unsupported effect import: pipe` — 1 task
   (`near_miss_pipe`)
2. `E_UNSUPPORTED_API: unsupported method: push` — 1 task
   (`near_miss_array_push`)
3. `E_UNSUPPORTED_API: unsupported method: reduce` — 1 task
   (`near_miss_array_reduce`)
4. `E_UNSUPPORTED_API: unsupported Schema API: Schema.decodeUnknownSync` — 1 task
   (`near_miss_schema_decode_unknown_sync`)
5. `E_UNSUPPORTED_API: unsupported: Object` — 1 task
   (`near_miss_object_entries`)
6. `E_UNSUPPORTED_SYNTAX: unsupported: async/await` — 1 task
   (`near_miss_async_await`)
7. `E_UNSUPPORTED_SYNTAX: unsupported: try/catch` — 1 task
   (`near_miss_try_catch`)
8. `E_UNSUPPORTED_SYNTAX: unsupported: while` — 1 task
   (`near_miss_while_loop`)

Notes for future subset and diagnostic work:

- `Effect.catch(...)` is now a native alias for `Effect.catchAll`, and
  `Effect.forkChild` / `Clock.currentTimeMillis` are native aliases for
  `Fiber.fork` / `Clock.now` (`Clock.currentTimeMillis` shares the `Clock.now`
  registry service). Standalone JavaScript `try`/`catch` remains rejected as
  `unsupported: try/catch`.
- `Object.entries(...)` reports `unsupported: Object` with the hint
  `"Object.* helpers are not supported; use object literals"` (the stale
  "object literals are available in M2" wording was removed).
- Remaining upstream Effect 4 spellings (`Schema.decodeUnknownSync`, `pipe`)
  are actionable via hints, but each is still a distinct self-repair step for
  an agent.
- JavaScript data/control patterns (`reduce`, `push`, `Object.entries`,
  `while`, `try/catch`, `async/await`) remain intentionally rejected for
  sandbox simplicity; the paired reference repairs show the supported
  `for..of`, array-method, `Effect.catchAll`, and `yield*` replacements.
