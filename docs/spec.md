# blood-effect Specification

Status: design contract for M1–M3. Version: 1 (protocol `v: 1`).

`blood-effect` is a pure-Blood, Effect 4–subset bytecode VM for agent codemode.
It targets native builds and `wasm32-unknown-unknown` cdylibs. This document
defines the contracts shared by the compiler, VM, host wrapper, and tests.

## 1. Goals and Safety Invariants

- **Pure Blood**: VM, compiler, and host ABI are implemented in Blood 0.0.28
  with no C dependencies on native targets.
- **Two artifacts from one VM**: native library/tests and a
  `wasm32-unknown-unknown` cdylib with no host imports during execution.
- **Zero ambient capabilities**: guest code has no filesystem, network,
  environment, clock, randomness, or code-generation access except what the
  host explicitly provides. The only host interactions are:
  - allow-listed pure built-in services enabled in the compile registry
    (`Console.log`, `Clock.now`), and
  - registered host tools, reached only through a `NeedTools` suspension.
- **Allow-list is the single source of truth**: one table in the compiler
  determines accepted syntax/API and diagnostic wording. The VM verifier
  accepts only opcodes enabled for the compiled milestone. No string-based
  runtime lookup of APIs, services, or tools exists.
- **No host Blood traps on guest faults**: guest arithmetic overflow, division
  by zero, bounds errors, type errors, malformed schema input, fuel/memory/
  fiber/tool/output/call-depth exhaustion, and host protocol misuse must
  produce values or protocol statuses. They must never panic, trap, or rely on
  host Wasm exceptions.
- **Deterministic execution**: single-threaded cooperative scheduling, virtual
  clock by default, stable arena indices, deterministic batch and error
  ordering. Host tool completion order is the only external nondeterminism and
  is normalized by `call_id`.
- **Bounded memory**: all mutable guest state lives in explicitly accounted
  flat arenas and bounded fiber stacks. No recursion in VM dispatch and no
  recursive `Value`/`Inst` enums.

## 2. Value Model

### 2.1 `Value`

Small, `Copy`, tagged value. Handles are `u32` indices into per-kind arenas;
mutating an arena never invalidates an index.

```blood
@derive(Copy)
pub enum Value {
    Unit,
    Null,
    Bool { value: bool },
    Int { value: i64 },
    Float { value: f64 },
    Str { idx: u32 },
    Array { idx: u32 },
    Object { idx: u32 },
    Ref { idx: u32 },     // M3
    Fiber { idx: u32 },   // M3
    Error { idx: u32 },
}
```

- Target `size_of::<Value>() <= 16`; assert this in tests on native and wasm.
- `Unit` is “no value” (`undefined`, missing field, void result). `Null` is
  explicit JavaScript `null`.
- `Error` indexes `ErrorArena` entries `{ value: Value }`. `Effect.fail(x)`
  stores `x`; VM-generated runtime errors store an object
  `{ "name": "TypeError", "message": "..." }` (or `RangeError`, etc.).
- `Ref`, `Fiber`, and `Error` are internal handles. They are not directly
  JSON-serializable across the host boundary (see §6.4); `Error` unwraps to its
  payload for `failed` status.

### 2.2 Transparent JavaScript Number Semantics

Numbers are `Int(i64)` or `Float(f64)`. Guest numeric operations never trap.

- **Literals**: integer syntax fitting `i64` and containing no `.`/`e`/`E`
  produces `Int`; otherwise `Float`. `undefined` → `Unit`, `null` → `Null`.
- **Unary `-`**: `Int(i)` with `i != i64::MIN` → `Int(-i)`; `Int(i64::MIN)` →
  `Float(9223372036854775808.0)`; `Int(0)` → `Float(-0.0)` (JavaScript `-0`);
  `Float` → negated `Float`.
- **`+`, `-`, `*`**:
  - both `Int`: checked `i64` arithmetic. On overflow, convert both operands to
    `f64` and return the `Float` result.
  - either `Float`: IEEE-754 `f64` arithmetic; `NaN`/`±Infinity` propagate.
  - `+` with either operand `Str`: string concatenation using `ToString` on
    each operand (also emitted for template literals by `STR_CONCAT`).
  - any other combination: guest runtime `TypeError` (fiber failure), never a
    host trap.
- **`/`**:
  - both `Int` with `rhs != 0`, exact quotient (`lhs % rhs == 0`), and not
    `i64::MIN / -1` → `Int(lhs / rhs)`.
  - `i64::MIN / -1` → `Float(9223372036854775808.0)`.
  - otherwise convert to `f64` and use IEEE division:
    `1/0 -> Infinity`, `-1/0 -> -Infinity`, `0/0 -> NaN`, `-0.0` sign preserved.
- **`%`**: JavaScript remainder (`lhs - trunc(lhs / rhs) * rhs`).
  - both `Int`, `rhs != 0`, not `i64::MIN % -1` → `Int(lhs % rhs)` (sign of
    dividend).
  - `rhs == 0` → `Float(NaN)`.
  - `i64::MIN % -1` → `Float(-0.0)`.
  - either `Float`: IEEE/ECMAScript remainder helper; `NaN` when divisor is zero
    or either operand is non-finite per ECMAScript `Number::remainder`.
- **Comparison** (`<`, `<=`, `>`, `>=`): numeric when both operands are numbers;
  both `Str` compare lexicographically by Unicode scalar value. NaN comparisons
  are always `false`. Mixed non-numeric types: `TypeError`.
- **Equality**:
  - `===` / `!==` (loose `==`/`!=` are rejected):
    `Int` and `Float` compare numerically (`Int(1) === Float(1.0)` is true,
    `-0 === 0` true, `NaN === NaN` false). `Str` compares UTF-8 bytes.
    `Array`/`Object`/`Ref`/`Fiber` compare by handle identity. `Unit` and
    `Null` are distinct (`Unit === Null` is false).
- **Truthiness** (`JMP_IF_FALSE`, `!`): `Unit`/`Null` false; `Bool` itself;
  `Int != 0`; `Float != 0.0 && !NaN`; `Str.len() > 0`; `Array`, `Object`,
  `Ref`, `Fiber` true. `&&`/`||` short-circuit and yield an operand value.
- **`ToString`**: `Unit` → `"undefined"`, `Null` → `"null"`, `Bool` →
  `"true"`/`"false"`, `Int` decimal, `Float` ECMAScript number formatting
  (`NaN`, `Infinity`, `-Infinity`, `-0` → `"0"`), `Str` itself, `Array` joins
  elements with `","` (`Unit`/`Null` elements become empty strings), `Object` →
  `"[object Object]"`.
- **`Int` → `Float`**: round-to-nearest-even IEEE conversion.
- **Non-finite values**: `NaN`, `±Infinity` propagate through float ops;
  truthiness of NaN is false; `NaN !== NaN`; they have no plain JSON number
  representation and use the wire escape in §6.4.

### 2.3 Arenas and Memory Accounting

All VM data uses flat index arenas owned by the VM handle:

- `StrArena`: `bytes: Vec<u8>` plus `spans: Vec<{ off: u32, len: u32 }>`.
  Strings are valid UTF-8 and immutable. All string operations index Unicode
  scalar values (`chars()`, `decode_char`, `is_char_boundary`), never raw byte
  offsets inside a character. Byte length is used only for memory/output
  accounting and UTF-8 copying.
- `ArrayArena`: flat `Vec<Value>` storage plus entry spans
  `{ off: u32, len: u32 }`. Arrays are dense; missing slots read as `Unit`.
- `ObjectArena`: flat `Vec<{ key: u32, value: Value }>` entries plus entry
  spans. Keys are `Str` handles. Insertion order is preserved; setting an
  existing key updates in place.
- `ErrorArena`: `Vec<{ value: Value }>`, `RefArena`: `Vec<Value>` (M3),
  `FiberArena`: `Vec<Fiber>` (M3).
- Compression/relocation is allowed internally, but arena indices are stable
  and pointers are never exposed to guest code.

No GC runs during a run. Memory is charged before every allocation/in-place
growth and before growing a fiber stack or pending tool batch. Accounting uses
deterministic vector capacity growth so native and wasm report identical
numbers: backing vectors start empty (or at their preallocated program length)
and double their requested slot capacity as needed, charging only the new
capacity increment at the element's fixed layout size (`VALUE=16`, `INST=12`,
`FUNC_META=12`, `FRAME=24`, `HANDLER_ENTRY=12`, `SPAN=8`, object entry = 24,
ref = 16, error entry = 16), while fiber stacks, frames, handlers, array
operations, and ref updates grow lazily and charge their exact struct/capacity
growth. Program memory is `code.len()*12` + `const_pool.len()*16` +
`functions.len()*12` + string bytes + `services/tools` metadata; logs charge
log-vector capacity growth plus UTF-8 bytes. Exceeding `max_memory_bytes`
fails with `LimitExceeded(Memory)`; no partial mutation is visible. The sealed stdlib exposes no wasm32
`memory.size` primitive, so bounds are enforced by capacity-increment
accounting rather than a host linear-memory probe.

## 3. Module and Bytecode Format

### 3.1 `Program`

```blood
@derive(Copy)
pub struct StrSpan { pub off: u32, pub len: u32 }

@derive(Copy)
pub struct FuncMeta {
    pub entry_pc: u32,          // absolute instruction index
    pub reg_count: u16,         // registers per frame, including params
    pub param_count: u16,       // arguments copied into r0..r(param_count-1)
    pub max_handler_depth: u16, // statically computed handler nesting
}

pub struct Program {
    pub const_pool: Vec<Value>, // Unit/Null/Bool/Int/Float/Str only
    pub strings: Vec<u8>,       // compile-time UTF-8 bytes
    pub string_spans: Vec<StrSpan>, // index == compile-time Str handle
    pub services: Vec<str>,     // service ID -> name; IDs fixed at compile time
    pub tools: Vec<str>,        // tool ID -> registered name
    pub functions: Vec<FuncMeta>, // function 0 is the synthesized entry
    pub code: Vec<Inst>,
}
```

- `functions[0]` is the generated top-level effect program. Everything starts
  at its `entry_pc`; it ends with `SUCCEED`, `FAIL`, or `HALT`.
- At VM start, `Program.strings` is copied into the runtime `StrArena` in order,
  preserving compile-time `Value::Str` handles (`0..string_spans.len()`).
  Runtime-created strings append after them.
- `const_pool` entries are immutable scalars or `Str` handles. String constants
  use the compiler-assigned `string_spans` index. No composite values are in
  the pool (M3 schema descriptors are descriptor JSON strings).
- Service and tool names are resolved to table indices at compile time.
  `CALL_SVC`, `CALL_TOOL`, and batch entries carry integer IDs only. The
  tool/name pair in `NeedTools` is `(tool_id, Program.tools[tool_id])`.
- `services` is exactly the registry’s validated service list in registry
  order; `tools` is exactly the registry’s tool list in registry order.
  Duplicate names are a compile diagnostic. Unknown services/tools are
  rejected at compile; no runtime name resolution exists.
- Compiler/load-time verification checks: jump/handler PCs in bounds, register
  indices `< reg_count`, const/fn/svc/tool IDs in bounds, handler depth within
  declared metadata, verified opcode milestone, and non-overlapping frame
  invariants. Invalid verified bytecode yields `rejected` with
  `E_INVALID_PROGRAM`.

### 3.2 Instruction Encoding

Instructions are compact `Copy` values in one flat `Vec<Inst>`:

```blood
@repr(u8)
@derive(Copy)
pub enum Op { /* opcodes in §3.3 */ }

@repr(C)
@derive(Copy)
pub struct Inst {
    pub op: Op,  // opcode
    pub a: u16,  // dst / condition / first register operand
    pub b: u16,  // src1 / register base / operand 2
    pub c: u16,  // src2 / count / operand 3
    pub imm: u32, // const/fn/service/tool index, absolute PC, or immediate
}
```

- `a`, `b`, `c` are frame-relative register indices; `imm` is an unsigned
  table index or absolute instruction PC. `Op` fits in `u8` (<256 opcodes);
  `size_of::<Inst>() == 12` and `size_of::<FuncMeta>() == 12` (assert in tests).
- All PCs (jumps, handler PCs) are absolute indices into `Program.code`; next
  PC is `pc + 1` unless control flow changes it.
- Registers are per-frame, untyped `Value` slots. Out-of-range register access
  cannot occur in verified bytecode.
- Calling convention: `CALL_FN` copies `c` arguments from caller registers
  `b..b+c` into callee `r0..r(c-1)`; `c` must equal `callee.param_count`.
  Callee starts at `callee.entry_pc` with `reg_count` fresh registers.
  `RET a` returns `r[a]` into the caller’s call destination and restores the
  caller window. `FOR_EACH`/`FORK_ALL` calls follow the same parameter rule.

### 3.3 Opcodes

Operand notation below: `a=dst, b=src1, c=src2/aux, imm=immediate`.

**M1 — core VM**

| Opcode | Operands | Semantics |
|---|---|---|
| `LD_CONST` | `a=dst, imm=const_idx` | Load const-pool value. |
| `MOVE` | `a=dst, b=src` | Copy value. |
| `ADD` | `a=dst, b=lhs, c=rhs` | Numeric add or string concat per §2.2. |
| `SUB` | `a=dst, b=lhs, c=rhs` | Numeric subtract. |
| `MUL` | `a=dst, b=lhs, c=rhs` | Numeric multiply. |
| `DIV` | `a=dst, b=lhs, c=rhs` | Numeric divide per §2.2. |
| `MOD` | `a=dst, b=lhs, c=rhs` | Numeric remainder per §2.2. |
| `NEG` | `a=dst, b=src` | Numeric unary minus. |
| `NOT` | `a=dst, b=src` | Logical `!` (truthiness). |
| `EQ` | `a=dst, b=lhs, c=rhs` | `===` (strict equality). |
| `NE` | `a=dst, b=lhs, c=rhs` | `!==`. |
| `LT` | `a=dst, b=lhs, c=rhs` | `<`. |
| `LE` | `a=dst, b=lhs, c=rhs` | `<=`. |
| `GT` | `a=dst, b=lhs, c=rhs` | `>`. |
| `GE` | `a=dst, b=lhs, c=rhs` | `>=`. |
| `JMP` | `imm=target_pc` | Unconditional absolute jump. |
| `JMP_IF_FALSE` | `a=cond, imm=target_pc` | Jump if falsy. |
| `JMP_IF_TRUE` | `a=cond, imm=target_pc` | Jump if truthy. |
| `STR_CONCAT` | `a=dst, b=lhs, c=rhs` | `ToString(lhs) + ToString(rhs)`; template lowering. |
| `CALL_FN` | `a=dst, b=arg_base, c=argc, imm=fn_id` | Call user/lifted function; pushes frame. |
| `RET` | `a=src` | Return `r[a]` from current call frame. |
| `SUCCEED` | `a=value` | Complete root run as `done` with `r[a]`. |
| `FAIL` | `a=value` | Raise failure with payload `r[a]`; handlers apply. |
| `CALL_SVC` | `a=dst, b=arg_base, c=argc, imm=service_id` | Call allow-listed service (M1: `Console.log`, `Clock.now`). |
| `CALL_TOOL` | `a=dst, b=arg_base, c=argc, imm=tool_id` | Suspend fiber for host tool call; `c` must be 0 or 1 (0 → `Unit` args, 1 → `r[b]`). |
| `HALT` | — | Terminate root run normally with `Unit`. |

**M2 — handlers, concurrency, pure data**

| Opcode | Operands | Semantics |
|---|---|---|
| `PUSH_HANDLER` | `imm=handler_pc` | Push `{handler_pc, frame_depth, handler_depth}`; no allocation. |
| `POP_HANDLER` | — | Pop innermost handler. |
| `CATCH` | `a=dst` | Copy pending error payload into `r[a]`, clear pending error. |
| `FORK_ALL` | `a=dst, b=jobs_reg, c=concurrency` | Spawn child fibers from jobs array (see below). |
| `AWAIT_ALL` | `a=dst, b=fibers_reg` | Wait all fiber handles; results array / fail-fast. |
| `FOR_EACH` | `a=dst, b=array_reg, c=env_reg, imm=fn_id` | Sequential map over array using `fn(item, index, env)`. |
| `ARR_NEW` | `a=dst` | New empty array. |
| `ARR_LEN` | `a=dst, b=arr` | `Int` length. |
| `ARR_GET` | `a=dst, b=arr, c=index` | Element or `Unit` if out of range/non-int index. |
| `ARR_SET` | `a=arr, b=index, c=value` | Set element, extending with `Unit` holes. |
| `ARR_PUSH` | `a=arr, b=value` | Append value (compiler-generated literal/builder use). |
| `ARR_SLICE` | `a=dst, b=arg_base, c=argc` | Args `(array, start, end?)`; JS negative/clamped indices. |
| `ARR_MAP` | `a=dst, b=arr, c=env, imm=fn_id` | `fn(item, index, env)` per element → new array. |
| `ARR_FILTER` | `a=dst, b=arr, c=env, imm=fn_id` | Keep elements where callback is truthy. |
| `ARR_FIND` | `a=dst, b=arr, c=env, imm=fn_id` | First truthy match or `Unit`. |
| `OBJ_NEW` | `a=dst` | New empty object (insertion order). |
| `OBJ_GET` | `a=dst, b=obj, c=key` | Value or `Unit` if absent; non-object fails `TypeError`. |
| `OBJ_SET` | `a=obj, b=key, c=value` | Set/update key. |
| `OBJ_HAS` | `a=dst, b=obj, c=key` | Bool own-property check. |
| `OBJ_KEYS` | `a=dst, b=value` | `Object.keys(value)`: new array of key strings in insertion order. |
| `OBJ_ENTRIES` | `a=dst, b=value` | `Object.entries(value)`: new array of `[key, value]` arrays in insertion order. |
| `STR_LEN` | `a=dst, b=str` | Unicode scalar count. |
| `STR_INCLUDES` | `a=dst, b=str, c=needle` | Substring test (Unicode scalar semantics). |
| `STR_TRIM` | `a=dst, b=str` | Trim Unicode whitespace. |
| `STR_SPLIT` | `a=dst, b=str, c=sep` | Split on literal separator (empty sep → code points). |

`FORK_ALL` jobs: `b` is an array where each job is an array whose element 0 is
`Int(fn_id)` and remaining elements are the call arguments (the trailing hidden
capture env for lifted functions). Function IDs are dynamic `Int` values
allowed only in job position. `c == 0` means unbounded (bounded by
`max_fibers`); otherwise at most `c` children run concurrently, starting jobs
in index order as slots free. `a` receives an array of `Value::Fiber` handles
in job order. `AWAIT_ALL` waits for every handle; success → array of results in
input order; on any failure, interrupts remaining siblings in reverse spawn
order and fails with the lowest-index failure payload. Deadlock (no runnable
fiber, no timer, no pending tool call) fails with a runtime error object
`{ "name": "DeadlockError", "message": "..." }`.

**M3 — refs, fibers, time, schema**

| Opcode | Operands | Semantics |
|---|---|---|
| `REF_NEW` | `a=dst, b=initial` | New `Ref` cell. |
| `REF_GET` | `a=dst, b=ref` | Read cell. |
| `REF_SET` | `a=ref, b=value` | Write cell; result `Unit`. |
| `REF_UPDATE` | `a=dst, b=ref, c=env, imm=fn_id` | Synchronously `fn(old, env)` → store + return new value. |
| `FIBER_FORK` | `a=dst, b=env, imm=fn_id` | Spawn child running `fn(env)`; return `Fiber` handle. |
| `FIBER_JOIN` | `a=dst, b=fiber` | Wait child; result or propagate failure. |
| `FIBER_INTERRUPT` | `a=fiber` | Interrupt child, wait until `Interrupted`; result `Unit`. |
| `RACE` | `a=dst, b=fibers` | Wait first success, interrupt losers; all fail → first failure. |
| `TIMEOUT` | `a=dst, b=fiber, c=duration` | Wait child or deadline; timeout interrupts child and fails with TimeoutError. |
| `SLEEP` | `a=ms` | Suspend until `clock + max(0, ms)`. |
| `SCHEDULE_RECURS` | `a=dst, b=times` | Schedule descriptor: fires attempts `0..times-1`. |
| `SCHEDULE_SPACED` | `a=dst, b=ms` | Schedule descriptor: constant delay `ms`. |
| `SCHEDULE_EXPONENTIAL` | `a=dst, b=base_ms, c=cap_ms` | Delay `min(cap_ms or max, base_ms * 2^attempt)`. |
| `SCHEDULE_NEXT` | `a=dst, b=schedule, c=attempt` | `Int` delay ms, or `Null` when `recurs` exhausted. |
| `SCHEMA_DECODE` | `a=dst, b=input, imm=const_idx` | Decode JSON string `r[b]` against schema descriptor string constant via `std.json.Cursor`. |

- Schedule descriptors are compiler-internal `Object` values with reserved keys
  (`_schedule_kind`, `base`, `cap`, `times`); they never need to cross the wire.
- `Effect.repeat(effect, schedule)` returns the value of the last `effect`
  execution, not the schedule output (see §7.4 for the upstream divergence).
- `TIMEOUT` duration is integer milliseconds; negative clamps to 0. Timeout
  failure payload is `{ "name": "TimeoutError", "message": "timeout" }`.
- `SCHEMA_DECODE` descriptor JSON:
  `{"type":"object","fields":{"name":{"type":"string","optional":false},...}}`
  with field types `string|number|int|boolean` and optional. Input must be a
  valid JSON object string; missing required, extra fields, wrong types, and
  fractional values for `int` fail with an error object naming the field and
  expected type. It never traps and allocates no intermediate JS objects.
- Compiler lowering of Effect combinators is static: there is no runtime
  `Effect` value. `Effect.gen` and `Effect.map`/`flatMap`/`andThen`/
  `catchAll`/`orElse`/`all`/`forEach`/`race`/`timeout`/`retry`/`repeat` fuse
  their effect graph into bytecode. Every user callback is lifted to a function
  whose user parameters are followed by one hidden trailing `env: Array`
  parameter holding captured locals by value. Effects are executed directly by
  the lifted function, which returns a plain `Value`. `catchAll`/`orElse` use
  `PUSH_HANDLER`/`CATCH`/`POP_HANDLER`; `all`/`forEach` use `FORK_ALL` +
  `AWAIT_ALL` (or sequential `FOR_EACH` when concurrency is 1); `retry`/
  `repeat` use `SCHEDULE_*` + `SLEEP`; `Ref.update`/`Fiber.fork` use their
  callback signatures above.

## 4. Cooperative Fiber and Execution Model

### 4.1 Scheduler

- Single-threaded cooperative scheduler over a flat `Vec<Fiber>` arena. Root
  fiber is index 0. No OS threads, no preemption, no host imports.
- Fiber state enum:

```blood
@derive(Copy)
pub enum FiberState {
    Runnable,
    WaitingTools,
    WaitingTimer,
    WaitingFiber,
    Done,
    Failed,
    Interrupted,
}
```

- `Fiber` stores: state, current `fn_id`/PC, current frame index, parent and
  children handles, pending tool `call_id`, wake time (`u64` ms) or joined
  fiber handle, result/error `Value`, interrupt flag, and preallocated
  register/handler stacks reserved from `Program` metadata and `Limits`.
- Scheduling is deterministic round-robin over fiber index order. A runnable
  fiber executes until it suspends, blocks, completes, fails, or yields
  (`fuel` is decremented per dispatched instruction, so time slices are
  instruction-bounded). When no fiber is runnable:
  - pending tool calls exist → return `need_tools` with all of them;
  - else timers exist → advance the virtual clock to the earliest `wake_at`,
    mark due fibers `Runnable` in fiber-index order, and continue;
  - else deadlock → `failed` (unless root is terminal).
- **Frames**: each fiber has a bounded flat frame stack. A `Frame` records
  `fn_id`, return PC, return dst, register base, and handler base. Registers
  and the explicit handler stack grow lazily on call depth and handler push;
  their capacity growth is charged before growth, and happy-path instructions
  do not allocate once capacity is present. `CALL_FN` checks `max_call_depth`
  and then advances frame base.
- **Handlers and failures**: `FAIL`/runtime errors set the fiber’s pending
  error. The VM scans the handler stack top-down for the innermost handler in
  the current fiber: if present, it unwinds frames to that handler’s frame
  depth, truncates handler stack to its saved depth, jumps to `handler_pc`,
  and the handler starts with `CATCH dst`. `CATCH` moves the error payload to
  `dst`. No handler → fiber becomes `Failed`; if it is root, the run returns
  `failed` after interrupting remaining fibers in reverse spawn order.
- **Tools**: `CALL_TOOL` increments `max_tool_calls` accounting, assigns a
  monotonically increasing `call_id` starting at 1, stores the pending request
  `{ call_id, tool_id, tool, args }` on the fiber, marks it `WaitingTools`, and
  suspends before advancing PC. When the run becomes quiescent, all pending
  calls are emitted in ascending `call_id` order in one `NeedTools` batch.
  Hosts execute the batch concurrently and call `resume`; results are matched
  by `call_id`. A successful result writes `dst` and advances PC; a failed
  result raises the decoded error payload as a fiber failure (catchable by
  handlers). Pending calls on interrupted/failed fibers are discarded.
- **Refs**: `REF_*` opcodes never suspend or yield. `REF_UPDATE` executes its
  lifted callback synchronously to completion before returning; a callback
  that attempts `CALL_TOOL`, `SLEEP`, `FORK_*`, or any suspension fails with a
  runtime error. Therefore read/get/update/set are atomic between yield points
  and lock-free (single-threaded; no lock primitive exists).
- **Clock**: VM clock is virtual by default: monotonic integer milliseconds,
  starts at 0, advances only to the earliest pending timer when no fiber is
  runnable. `Clock.now` returns the current virtual time; `SLEEP`, `TIMEOUT`,
  and schedule delays use it, making tests deterministic. A native embedder may
  explicitly configure a host clock source (host time is supplied at each
  scheduling pump); the `wasm32` v1 protocol has no ambient/host clock (a host
  that needs wall time registers an explicit tool or service capability). Host
  time never affects virtual-mode scheduling.
- **Interruption**: `FIBER_INTERRUPT` sets the target’s interrupt flag. If the
  target is runnable or waiting, it is scheduled for unwinding before the
  caller continues: discard pending handlers (interruption is uncatchable),
  interrupt live children in reverse creation order, discard pending tool
  calls, unwind frames LIFO, run no user handlers, mark `Interrupted`, and
  wake joiners with an interruption failure object
  `{ "name": "InterruptError", "message": "interrupted" }`. `RACE` and
  `AWAIT_ALL` use this same order for loser/sibling cancellation.

## 5. Sandbox Limits

```blood
@derive(Copy)
pub struct Limits {
    pub fuel: u64,
    pub max_memory_bytes: u64,
    pub max_fibers: u32,
    pub max_tool_calls: u64,
    pub max_output_bytes: u64,
    pub max_call_depth: u32,
}

@derive(Copy)
pub enum LimitKind {
    Fuel, Memory, Fibers, ToolCalls, OutputBytes, CallDepth,
}
```

| Field | Default | Semantics |
|---|---:|---|
| `fuel` | `10_000_000` | Decremented by 1 per dispatched instruction (including failed/terminating instructions). `0` with a runnable instruction stops immediately. Does not reset on `resume`. |
| `max_memory_bytes` | `16_777_216` (16 MiB) | Cumulative nominal bytes charged per §2.3, including loaded program, arenas, fiber stacks, pending batches, logs. Checked before allocation/growth; no partial allocation. |
| `max_fibers` | `64` | Simultaneous live fibers per handle, including root. Exceeding on fork → `Fibers`. |
| `max_tool_calls` | `256` | Total `CALL_TOOL` invocations in the run, including retries/repeats. Exceeding → `ToolCalls`. |
| `max_output_bytes` | `65_536` (64 KiB) | Cumulative UTF-8 bytes appended to `logs` (sum of log-entry strings). A log that would exceed the cap is not appended; returns `OutputBytes`. |
| `max_call_depth` | `64` | Active call frames per fiber including the root frame. Exceeding on `CALL_FN`/callback → `CallDepth`. |

- Wire `limit_exceeded` reason is the `LimitKind` lower-snake string:
  `"fuel"`, `"memory"`, `"fibers"`, `"tool_calls"`, `"output_bytes"`,
  `"call_depth"`.
- Limits are supplied on the first `step` for a handle and retained for all
  `resume` calls. Omitted JSON fields take defaults; explicit `0` is valid and
  immediately unsatisfiable for cumulative limits. Negative/overflowing JSON
  values are protocol rejection (`E_PROTOCOL`).
- The cumulative `fuel`, `max_memory_bytes`, `max_output_bytes`, `max_fibers`,
  and `max_call_depth` budgets are clamped to the default ceilings
  (`10_000_000`, `16_777_216`, `65_536`, `64`, and `64`) so extreme host
  values stay within wasm32 linear memory and bounded run time; lower values
  are honored exactly.
- Any exhaustion ends the run terminally (handle remains valid only for
  `drop`). It is always `limit_exceeded`, never a trap or partial status.

## 6. Host Suspend/Resume Protocol (`NeedTools`)

All messages are UTF-8 JSON with `"v": 1`. Requests use `"op"`;
responses are discriminated by `"status"` (or `"ok"` for `compile`/`drop`,
with `run` returning either a compile failure or a status).
Field names are case-sensitive. Unknown/missing `v != 1` is rejected
(`E_PROTOCOL`). Binary framing may later encode the same structures with
`bind.Pack` under the same semantics and version.

Ingress and source ceilings are fixed and rejected as diagnostics, never traps:
request size > `4_194_304` bytes (4 MiB, checked before UTF-8/JSON parsing),
compile `source` > `524_288` bytes (512 KiB), `registry.services` or
`registry.tools` > `256` entries, a `resume` request with > `256` results or
more than `100_000` decoded wire nodes summed across all results, lexer output
> `100_000` tokens, template nesting > `64` levels, and `pipe(...)` > `64`
stages.

### 6.1 Operations

**compile**

Request:
```json
{"v":1,"op":"compile","source":"...","registry":{"services":["Console.log","Clock.now"],"tools":[{"name":"search","description":"..."}]}}
```
- `registry.services`: ordered subset of allow-listed built-ins
  (`"Console.log"`, `"Clock.now"`). IDs are array indices. Duplicate/unknown
  service → compile rejected `E_REGISTRY`.
- `registry.tools`: ordered array of `{ "name", "description"? }`. Names must
  match `[A-Za-z_][A-Za-z0-9_]*`, be unique, and be importable via
  `import { name } from "tools"`. IDs are array indices.
- `source` is UTF-8 source text. Compilation validates syntax and allow-list,
  emits `Program`, verifies bytecode, and allocates an opaque handle.
- Success: `{"v":1,"ok":true,"handle":7}`.
- Failure: `{"v":1,"ok":false,"error":Diagnostic}` (see §7.3).

**run**

Request:
```json
{"v":1,"op":"run","source":"...","registry":{"services":["Console.log","Clock.now"],"tools":[{"name":"search","description":"..."}]},"limits":{"fuel":1000000,"max_memory_bytes":16777216,"max_fibers":64,"max_tool_calls":256,"max_output_bytes":65536,"max_call_depth":64}}
```
- Single-shot compile-and-step: accepts the same `source` and `registry`
  fields as `compile` plus optional `limits` (same fields, defaults, clamping,
  and rejection rules as `step`).
- Source/registry decode or compilation failure: the exact `compile` failure
  response `{"v":1,"ok":false,"error":Diagnostic}`, with no handle allocated.
- Invalid `limits` (wrong type, negative or overflowing values): `rejected`
  `E_PROTOCOL`, with no handle allocated.
- On compile success the VM immediately runs one `step` with the supplied
  limits:
  - Terminal status (`done`, `failed`, `limit_exceeded`, `rejected`): returns
    the §6.2 status object and drops the VM immediately; no handle is
    allocated, returned, or leaked, so no `drop` call is needed.
  - Suspended on tools: returns the `need_tools` status with an added
    `"handle"` field (decimal `u64`, same encoding as `compile`):
    `{"v":1,"status":"need_tools","handle":7,"batch":[...],"logs":[str]?}`.
    The handle is owned by the host and must be advanced with `resume` and
    released with `drop`.
- Response byte ceilings and fallbacks are identical to `compile`/`step`; if
  an oversized `need_tools` response falls back to
  `{"v":1,"status":"limit_exceeded","limit":"memory"}`, the handle is dropped
  and no handle is returned or leaked.

**step**

Request:
```json
{"v":1,"op":"step","handle":7,"limits":{"fuel":1000000,"max_memory_bytes":16777216,"max_fibers":64,"max_tool_calls":256,"max_output_bytes":65536,"max_call_depth":64}}
```
- Requires a compiled handle not yet started. Sets limits (defaults for omitted
  fields) and runs until a terminal status or `need_tools`.
- Response is one of the status objects in §6.2. A handle in `need_tools`
  state accepts only `resume` (or `drop`).

**resume**

Request:
```json
{"v":1,"op":"resume","handle":7,"results":[{"call_id":1,"ok":true,"value":{"hits":["a"]}}]}
```
- Requires a handle waiting on `NeedTools`. `results` must contain exactly one
  entry for every pending `call_id`, no duplicates and no unknown IDs;
  otherwise `rejected` with `E_PROTOCOL`. Results may be in any order.
- Each result is `{"call_id":n,"ok":true,"value":<encoded Value>}` or
  `{"call_id":n,"ok":false,"error":<encoded Value>}`. `error` is the failure
  payload delivered to the tool call’s fiber.
- Response is the next status in §6.2 (same status union as `step`). Limits
  and remaining fuel carry over; they are never reset by `resume`.

**drop**

Request: `{"v":1,"op":"drop","handle":7}`.
Response: `{"v":1,"ok":true}`. Releases all VM/arena memory. Dropping an
unknown/already-dropped handle → `rejected` `E_BAD_HANDLE`. All other
operations on terminal or wrong-state handles → `rejected` `E_HANDLE_STATE`.

### 6.2 Status Objects

Every `step`/`resume` response has `"v":1` and `"status"`:

- `done`: `{"v":1,"status":"done","value":<encoded Value>,"logs":[str]?}`
- `failed`: `{"v":1,"status":"failed","error":<encoded Value>,"logs":[str]?}`
- `rejected`: `{"v":1,"status":"rejected","error":Diagnostic,"logs":[str]?}`
- `limit_exceeded`: `{"v":1,"status":"limit_exceeded","limit":<LimitKind>,"logs":[str]?}`
- `need_tools`:
```json
{"v":1,"status":"need_tools","batch":[{"call_id":1,"tool_id":0,"tool":"search","args":{"q":"alpha"}}],"logs":[str]?}
```
  `step` and `resume` omit `"handle"`; only `run` includes `"handle"` in a
  `need_tools` response.
- `logs` is optional and present only when non-empty. It is the **delta** of
  buffered console output produced since the previous response; entries are in
  emission order. Output bytes are still counted cumulatively against
  `max_output_bytes`.
- Serialized responses are byte-capped: an effective cap of
  `min(max(max_memory_bytes, 1_048_576), 4_194_304)` UTF-8 bytes
  (`4 MiB` absolute ceiling, documented as `max_response_bytes` in
  `protocol.blood`). Serialization checks remaining room before appending any
  value, escaped string, error payload, tool batch, diagnostic, or log entry.
  If a `step`/`resume` (or `run`) status body would exceed the cap, the
  response is replaced by
  `{"v":1,"status":"limit_exceeded","limit":"memory"}` (logs are appended only
  when they still fit within the cap) and the handle becomes terminally
  `limit_exceeded`; a `run` handle is dropped and never returned. Oversized
  `compile`/`rejected` diagnostics fall back to a compact diagnostic with the
  same code.
- `batch` is ordered by ascending `call_id`. All currently suspended fibers’
  calls are included, so independent tool calls execute concurrently in the
  host.
- `rejected` from `step`/`resume`/`drop`/`run` uses a `Diagnostic` with
  non-source codes (`E_PROTOCOL`, `E_BAD_HANDLE`, `E_HANDLE_STATE`,
  `E_INVALID_PROGRAM`) and an all-zero span; source rejections occur at
  `compile`.
- Formatting of console logs: `Console.log(a, b, ...)` joins `ToString` of its
  arguments with single spaces and appends one log entry (no trailing newline);
  it returns `Unit`. `Clock.now` takes no args and returns `Int` virtual ms.

### 6.3 Concrete Examples

Compile rejection:
```json
{"v":1,"ok":false,"error":{"code":"E_UNSUPPORTED_SYNTAX","message":"unsupported: while","hint":"use for..of or Effect.forEach","span":{"start_line":7,"start_col":3,"end_line":7,"end_col":8,"byte_start":118,"byte_end":123}}}
```

Step yielding two concurrent tool calls:
```json
{"v":1,"status":"need_tools","batch":[{"call_id":1,"tool_id":0,"tool":"search","args":{"q":"alpha"}},{"call_id":2,"tool_id":1,"tool":"fetch","args":{"url":"https://example.test/a"}}],"logs":["starting"]}
```

Resume with both results (either order allowed):
```json
{"v":1,"op":"resume","handle":7,"results":[{"call_id":1,"ok":true,"value":{"hits":["a"]}},{"call_id":2,"ok":false,"error":"timeout"}]}
```

Terminal result:
```json
{"v":1,"status":"done","value":{"count":1,"results":[{"hits":["a"]},null]},"logs":["finished"]}
```

### 6.4 Wire Value Encoding

Data values crossing the protocol boundary map as:

| Value | JSON |
|---|---|
| `Unit`, `Null` | `null` (decoded back as `Null`; `Unit` is internal/no-arg) |
| `Bool` | boolean |
| `Int` in `[-9007199254740991, 9007199254740991]` | JSON number |
| other `Int` | `{"$int":"<decimal>"}` |
| finite `Float` (not `-0.0`) | JSON number |
| `Float` `NaN`/`Infinity`/`-Infinity`/`-0.0` | `{"$float":"NaN"\|"Infinity"\|"-Infinity"\|"-0"}` |
| `Str` | JSON string |
| `Array` | JSON array |
| `Object` | JSON object (insertion order); a literal single-key object whose key starts with `$` is wrapped as `{"$obj":{...}}` |
| `Ref`, `Fiber`, `Error` | not data-serializable across boundary |

Decoding JSON integers that fit `i64` produces `Int`; other JSON numbers
produce `Float`. `Ref`/`Fiber` in a returned value, failed payload, tool arg,
or result fail the crossing as a runtime `TypeError` (never a host trap).
`Error` is unwrapped to its payload for `failed.error` and `resume` error
values.

### 6.5 Wasm cdylib Mapping

- Native and wasm share the same JSON protocol. `wasm32-unknown-unknown` cdylib
  exports:
  - `blood_effect_dispatch(request: [u8]) -> u64`: decodes one request
    (`compile`/`run`/`step`/`resume`/`drop`), executes it, serializes the
    response JSON into a `std.hot` response box, and returns that box’s opaque
    handle.
  - `blood_effect_response_len(response_handle: u64) -> u32`.
  - `blood_effect_response_copy(response_handle: u64, mut out: [u8]) -> u32`:
    copies the staged UTF-8 response into the caller buffer and returns bytes
    written (or the required length without consuming when `out` is too small).
  - `blood_effect_response_free(response_handle: u64)`.
  Requests are read immediately and never retained. Hosts allocate request and
  response scratch with `blood_alloc`/`blood_free`, and refresh linear-memory
  views after `memory.grow`. There are no slice returns and no mutable globals.
- VM state for each compile handle is stored with `std.hot.try_box_new` as an
  opaque `u64` (returned in the compile response); operations use
  `std.hot.try_with_box_mut`/`try_box_drop` and touch only that handle’s state.
  No mutable globals and no `std.Unsafe`.
- Execution performs **zero host imports** and no callbacks: tool calls return
  `need_tools` from `dispatch`, and the host calls `resume` in a new export
  invocation. There is no re-entrant host import during bytecode dispatch.
- Buffer ownership: host request/response scratch uses `blood_alloc`/`blood_free`;
  VM-owned arenas live inside the `std.hot` handle box and are freed by `drop`
  (or instance teardown).
- Future `bind.Pack` binary framing encodes the same `v`, op, status, batch,
  results, and Diagnostic structures; JSON remains the reference encoding.

## 7. Effect 4 Allow-List and Diagnostics

The compiler admits only the constructs below. Anything else is rejected
before execution with a `Diagnostic` naming the offending construct and, when
applicable, a supported alternative. The allow-list table is the single source
of truth shared by parser validation and opcode emission.

### 7.1 Admitted Constructs by Milestone

| Construct | Milestone | Lowering / notes |
|---|---|---|
| `import { Effect, Console, Clock } from "effect"` | M1 | Named imports only; `Console`/`Clock` calls require enabled registry services. |
| `import { toolName } from "tools"` | M1 | Each name must be in `registry.tools`; `yield* toolName(args)` lowers to `CALL_TOOL`. |
| `Effect.gen(function* () { ... yield* ... })` | M1 | Only generator form; `yield*` accepts allow-listed Effects. |
| `Effect.succeed(expr)`, `Effect.fail(expr)` | M1 | Entry program is one allowed Effect expression, bare or `export default`; no runtime Effect values. |
| literals: number, string, boolean, `null`, `undefined`, template literal `${expr}` | M1 | Number rules §2.2; template lowers to `STR_CONCAT`. |
| `const`, `let`, reassignment to `let` locals, `return` | M1 | `const` reassignment rejected; block-scoped locals; falling off/gen returns `Unit` success. |
| operators `+ - * / %`, unary `-`, `!`, `=== !== < <= > >=`, `&& \|\|`, grouping `()` | M1 | §2.2 semantics; no bitwise/loose equality/ternary. |
| `if (cond) { ... } else { ... }` | M1 | Statement form; condition via truthiness. |
| `Console.log(...)` (yielded), `Clock.now` / `Clock.currentTimeMillis` (yielded Effect property) | M1 | `CALL_SVC`; requires corresponding registry service (`Clock.now` for both clock spellings). |
| `yield* toolName(args)` | M1 | `args` is one expression (object expected); suspends for `NeedTools`. |
| `for (const x of iterable) { ... }`, `break`, `continue` | M2 | `for..of` only; lowers to index/length loop; iterable is an Array. |
| array literals `[...]`, object literals `{ key: value }` | M2 | Literal keys (identifier/string) only; built with `ARR_*`/`OBJ_*`. |
| field read `obj.x`, index read `arr[i]`, computed read `obj[str]` | M2 | `OBJ_GET`/`ARR_GET`; missing/out-of-range → `Unit` (`undefined`). Computed object reads accept dynamic string-key locals, while literal computed `__proto__`/`constructor`/`prototype` keys are rejected. Assignment to fields/indices is rejected. |
| `Object.keys(obj)`, `Object.entries(obj)` | M2 | `OBJ_KEYS`/`OBJ_ENTRIES`; pure and deterministic insertion order. Objects preserve creation order (literals, tool responses, `Schema.decode` struct fields); arrays and strings enumerate scalar index keys; other primitives yield `[]`; `null`/`undefined` and opaque `Ref`/`Fiber` handles fail with catchable `TypeError` (consistent with `eval_obj_get`/`eval_obj_has`). Other `Object.*` helpers remain rejected. |
| Array methods: `.length`, `.map(fn)`, `.filter(fn)`, `.find(fn)`, `.slice(start, end?)` | M2 | `ARR_LEN`/`ARR_*`; callbacks lifted with trailing env. |
| String methods: `.length`, `.includes(s)`, `.trim()`, `.split(sep)` | M2 | Unicode scalar semantics; `STR_*`. |
| arrow functions as direct callback arguments | M2 | `(x) => expr` / `(x, i) => { ... }`; 1–2 user params; captured by value; no escaping closures. |
| `Effect.map`, `flatMap`, `andThen`, `catchAll`/`catch`, `orElse` | M2 | Compiled/fused; handlers via `PUSH_HANDLER`/`CATCH`/`POP_HANDLER`. |
| `Effect.all(array, { concurrency? })`, `Effect.forEach(array, fn, { concurrency? })` | M2 | `all`: tasks array + `FORK_ALL`/`AWAIT_ALL`; `forEach`: `FOR_EACH` (concurrency 1) or jobs + `FORK_ALL`. Results in input order. |
| `import { Ref, Fiber, Schedule, Schema } from "effect"` | M3 | Named imports only. |
| `Ref.make`, `Ref.get`, `Ref.set`, `Ref.update` | M3 | `REF_*`; callback synchronous and pure relative to suspension. |
| `Fiber.fork(effect)` / `Effect.forkChild(effect)`, `Fiber.join(fiber)`, `Fiber.interrupt(fiber)` | M3 | `FIBER_*`; `fork`/`forkChild` lift the effect and capture env. |
| `Effect.race(effectA, effectB)`, `Effect.timeout(effect, ms)` | M3 | `FIBER_FORK` + `RACE`/`TIMEOUT`; losers interrupted. |
| `Effect.sleep(ms)`, `Effect.retry(effect, schedule)`, `Effect.repeat(effect, schedule)` | M3 | `SLEEP` + `SCHEDULE_*` + `SCHEDULE_NEXT`; deterministic under virtual clock. `repeat` returns the last effect value. |
| `Schedule.recurs(n)`, `Schedule.spaced(ms)`, `Schedule.exponential(baseMs)` | M3 | Schedule descriptors; exponential doubles per attempt (cap optional/internal). |
| `Schema.Struct({...})`, `Schema.String`, `Schema.Number`, `Schema.Int`, `Schema.Boolean`, `Schema.optional(schema)`, `Schema.decode(schema, jsonString)` | M3 | `SCHEMA_DECODE` over `std.json.Cursor`; typed field errors. |

### 7.2 Explicitly Rejected Categories

All are compile-time rejections (`E_UNSUPPORTED_SYNTAX` or
`E_UNSUPPORTED_API`):

- Arbitrary JavaScript: `while`, `do..while`, C-style `for (;;)`, `for..in`,
  `switch`, labels, `with`, `debugger`, `try`/`catch`/`finally`, `throw`, JS
  `class`, `new`, `this`/`super`, `typeof`/`instanceof`/`in`, `delete`,
  `async`/`await`, Promises, generators other than the one `function*` form
  inside `Effect.gen`, function declarations/expressions, rest/spread,
  destructuring, default parameters, optional chaining, nullish coalescing,
  ternary, regex literals, bitwise operators, `++`/`--`, compound assignments.
- Dynamic or metaprogramming escape: `eval`, `Function`, `require`,
  dynamic `import()`, `import * as`, default/namespace imports, string
  `import`, `Reflect`, `Proxy`, `Object.*` other than `Object.keys` and
  `Object.entries` (for example `Object.assign`, `Object.values`,
  `Object.fromEntries`, `Object.defineProperty`), `globalThis`, `window`,
  `process`, `global`, `setTimeout`, `setInterval`, `fetch`, `Date`, `Math`,
  `JSON`, `console` (un-imported global), prototype access (`__proto__`,
  `constructor`, `prototype`, including string/template-literal computed index
  keys such as `o["__proto__"]`), mutation via property/index assignment.
- Unlisted or mutating methods: every method not in §7.1 (including `push`,
  `pop`, `shift`, `unshift`, `splice`, `sort`, `reverse`, `join`, `forEach`,
  `reduce`, `flat`, `concat`, `charAt`, `substring`, `replace`, `match`,
  `startsWith`, `endsWith`, `toUpperCase`, `toLowerCase`, `Array.isArray`,
  and all prototype methods). `reduce` hints `for..of`; `startsWith` hints
  `includes`/`split`; other methods report the allowed-method list.
- Unlisted Effect APIs: any `Effect.*`, `Console.*`, `Clock.*`, `Ref.*`,
  `Fiber.*`, `Schedule.*`, `Schema.*` not listed for the active milestone
  (for example `Effect.sync`, `Effect.try`, `Effect.fork`, `Effect.sleep` in
  M1/M2, `Console.error`, `Clock.hostNow`, `Ref.modify`).
- Unlisted services/tools: a host call whose name is not enabled in the
  compile registry; tools imported from `"tools"` but absent from the registry
  (`E_UNKNOWN_TOOL`), services used without registry enablement
  (`E_SERVICE_NOT_ALLOWED`), or imports from modules other than `"effect"` and
  `"tools"` (`E_UNSUPPORTED_API`).
- Syntax outside the milestone (e.g., `for..of` in an M1 compile,
  `Ref.make` in an M2 compile) is rejected with the milestone named in the
  hint.

### 7.3 Diagnostic JSON Format

```json
{
  "code": "E_UNSUPPORTED_SYNTAX",
  "message": "unsupported: while",
  "hint": "use for..of or Effect.forEach",
  "span": {
    "start_line": 7,
    "start_col": 3,
    "end_line": 7,
    "end_col": 8,
    "byte_start": 118,
    "byte_end": 123
  }
}
```

- `code`: stable identifier: `E_SYNTAX`, `E_UNSUPPORTED_SYNTAX`,
  `E_UNSUPPORTED_API`, `E_UNKNOWN_TOOL`, `E_SERVICE_NOT_ALLOWED`,
  `E_REGISTRY`, `E_INVALID_UTF8`, `E_INVALID_PROGRAM`, `E_PROTOCOL`,
  `E_BAD_HANDLE`, `E_HANDLE_STATE`.
- `message`: exact concise description naming the construct or API, e.g.
  `"unsupported: while"`, `"unsupported method: sort"`,
  `"unknown tool: weather"`, `"unsupported: try/catch"`.
- `hint`: optional actionable alternative, e.g. `"use for..of or
  Effect.forEach"`, `"allowed array methods: length, map, filter, find,
  slice"`, `"use Effect.catchAll or Effect.orElse"`, `"use Effect.gen and
  yield*"`, `"registered tools: search, fetch"`. Method-specific hints include
  `reduce` → `"use for..of to accumulate state"` and `startsWith` →
  `"use includes(...) or split(...)"`.
- `span`: required; `start_line`/`start_col`/`end_line`/`end_col` are 1-based
  (columns count Unicode scalar values, end exclusive); `byte_start`/
  `byte_end` are 0-based UTF-8 byte offsets into the original source (end
  exclusive). Spans are never produced by slicing inside a multi-byte
  character. For non-source rejections (`E_PROTOCOL`, etc.), all span fields
  are `0`.
- The compiler reports the first diagnostic in source order and stops; no
  partial program is emitted.

### 7.4 Differences from upstream Effect 4.2

`blood-effect` implements an Effect 4 subset with deliberate API and semantic
divergences. Upstream Effect 4.2 spellings `Effect.catch`,
`Effect.forkChild`, `Clock.currentTimeMillis`, `pipe`, and
`Schema.decodeUnknownSync` are native allow-listed aliases for the subset
spellings below. Full differential mode shims only the
legacy subset spellings and signatures in `js/diff-effect4.mjs`; other
differences are intentional and documented.

**API names and signatures**

- `Effect.catchAll` maps to upstream `Effect.catch` through the differential
  shim's single `catchCause` wrapper, which treats `SchemaError` and
  `SyntaxError` defects thrown by `Schema.decode` as catchable runtime errors
  while unrelated JS defects fail loudly. `Effect.catch` is a native alias
  that passes straight through to upstream `Effect.catch` without that
  `Schema.decode` defect shim. `Effect.orElse` maps to `Effect.catch`.
- `Fiber.fork` and `Effect.forkChild` map to `Effect.forkChild`.
- `Clock.now` and `Clock.currentTimeMillis` map to `Clock.currentTimeMillis`;
  both use the `Clock.now` registry service.
- `Schema.decode(schema, json)` maps to
  `Schema.decodeUnknownSync(schema)(JSON.parse(json))`. The upstream spelling
  `Schema.decodeUnknownSync(schema)(JSON.parse(json))` is accepted natively and
  desugars to the same `SCHEMA_DECODE` path.
- `pipe(value, stage, ...)` is accepted natively and desugars left-to-right at
  parse time into nested calls; supported Effect stages are Effect combinators
  (`Effect.map`, `Effect.flatMap`, `Effect.andThen`, `Effect.catch`/`catchAll`,
  `Effect.orElse`, `Effect.timeout`, `Effect.retry`, `Effect.repeat`,
  `Effect.forkChild`) and imported tools. In value position, support is limited
  to the single-stage upstream pattern
  `pipe(JSON.parse(raw), Schema.decodeUnknownSync(schema))`, which maps to the
  same `SCHEMA_DECODE` path as `Schema.decodeUnknownSync(schema)(JSON.parse(raw))`.
- `Schedule.exponential(base, cap)` maps to `Schedule.exponential(base,
  factor?)` plus `Schedule.modifyDelay` for the cap.

**Behavioral differences**

- `Ref.update` returns the updated value (like `Ref.updateAndGet`); upstream
  Effect 4.2 returns `void`. Side effects match. Decision: kept intentionally
  for `v0.1.0` as a non-breaking return semantic.
- `Effect.repeat` returns the last effect value; upstream Effect 4.2 returns
  the schedule output. See §3.3 and §7.1. Decision: kept intentionally for
  `v0.1.0` as a non-breaking return semantic.
- `Schedule.exponential(base, cap)` takes an explicit `cap` argument; upstream
  uses `Schedule.exponential(base, factor?)` plus `Schedule.modifyDelay`.
  Decision: kept intentionally for `v0.1.0` as a non-breaking signature.
- `Schema.decode(schema, jsonString)` parses a JSON string directly; upstream
  uses `Schema.decodeUnknownSync(schema)(JSON.parse(jsonString))`. Both forms
  are accepted natively.
- The virtual clock starts at `0`; upstream `Clock.currentTimeMillis` reports
  wall-clock Unix epoch milliseconds.
- `.length` counts Unicode scalar values; JavaScript counts UTF-16 code units.
- `Object.keys`/`Object.entries` on objects, arrays, and non-string primitives
  match JavaScript ordering and values, except that objects preserve pure
  insertion order: array-index string keys are not reordered into ascending
  numeric order, so `{"2": "a", "1": "b"}` yields `["2", "1"]` here rather
  than JavaScript's `["1", "2"]`. On primitive strings, index keys and
  character entries use Unicode scalar indices (consistent with `.length`)
  rather than JavaScript UTF-16 code units. Computed `obj[str]` reads with
  dynamic keys return `Unit`/`undefined` for missing keys like JavaScript;
  literal computed `__proto__`/`constructor`/`prototype` keys remain
  compile-time rejections per §7.2.
- Float `ToString` uses shortest scientific notation past 16 digits
  (`9.223372036854776e18` vs JavaScript `9223372036854776000`).
- `Effect.retry`/`Effect.repeat` validate schedules eagerly, including before
  the first attempt even when the effect succeeds; invalid schedules fail with
  catchable `TypeError`. Upstream Effect 4.2 does not report an invalid
  schedule when the effect succeeds on the first try.
- `Schema.Int` accepts strict integer JSON syntax covering the full signed
  64-bit range and rejects float tokens such as `1.0` and `1e2`; struct
  decoding rejects excess and duplicate keys. Upstream Effect 4.2 decodes JSON
  through JavaScript `Number`, accepts `1.0`/`1e2`, ignores excess properties
  and duplicate keys, and limits `Schema.Int` to `Number.MAX_SAFE_INTEGER`.

## 8. Blood 0.0.28 Implementation Notes

- **Copy types and flat arenas**: annotate `Value`, `Op`, `Inst`, `FuncMeta`,
  `FiberState`, `LimitKind`, `StrSpan`, and small frame/handler records with
  `@derive(Copy)`. Use `@repr(u8)` for fieldless `Op` and `@repr(C)` for
  `Inst`. Never use recursive enums for bytecode values; store all variable-size
  data in the index arenas of §2.3. Use `size_of` assertions in tests for
  `Value <= 16`, `Inst == 12`, and `FuncMeta == 12`.
- **Dispatch loop**: implement execution as a flat `loop` over `code` using
  `continue(next_pc)` for instruction transitions. Do not use recursive
  `fn` calls, tail-call assumptions, or per-instruction closures. Keep frame
  push/pop and handler push/pop as index updates on preallocated stacks.
  Pre-reserve fiber stacks and arena capacities from metadata/limits; assert
  no heap allocation on straight-line dispatch paths (`@budget(max_heap_allocs:
  0)` where applicable).
- **Checked guest arithmetic**: never rely on unchecked `/` or `%` for guest
  values (`i64::MIN / -1` and divide-by-zero trap). Use checked helpers or
  `i128` intermediates for add/sub/mul; use `@overflow(wrap)` only where
  wrapping is explicitly part of an internal algorithm, never for guest
  semantics. Guard `f64` remainder with a helper for IEEE/ECMAScript edge
  cases; float ops cannot trap but must preserve NaN/Infinity/sign rules.
- **Bounds and UTF-8 safety**: use `get_view`/`get_cloned` and explicit bounds
  checks before any arena/register access; `v[i]` traps in Blood and is banned
  for guest-controlled indices. Strings are stored as UTF-8 bytes plus spans;
  never use `s[a..b]` unless both offsets are validated with
  `is_char_boundary`/`floor_char_boundary` or iterate with `.chars()` /
  `decode_char`. Use `std.bytes.validate_utf8` for source/JSON input and
  `std.bytes.Bytes` for UTF-8 output/escaping.
- **Allocation and ownership**: own all arenas in the VM state box; use
  `std.mem.take`/`replace` and `get_view`/`try_with_box_mut` to avoid clones
  and `Map.lookup` reinsert loops. Avoid allocating `Vec`s/strings in the
  instruction loop; append to pre-reserved arena storage and charge memory
  before growth. All user-triggered failures return `Result`/status values
  rather than panicking; `blood` `fails` may be used internally when mapped to
  protocol errors, but no guest path reaches a trap.
- **JSON and protocol**: implement a strict UTF-8 JSON encoder/decoder over
  `std.bytes.Bytes`/`std.json.Cursor` without external dependencies; reject
  non-`v:1`, malformed frames, and out-of-range integers as `E_PROTOCOL`.
  Preserve object insertion order; serialize non-finite floats and unsafe
  integers with the §6.4 escapes. Schema decode uses `std.json.Cursor` over
  the input string, validates field types/optionality/refinements, and returns
  typed failures naming the field.
- **`std.hot` and exports**: store live VM state in `std.hot` boxes keyed by
  opaque `u64` handles; no mutable globals and no `std.Unsafe`. `@export`
  functions use `[u8]`/`mut [u8]` parameters and return a `u32`/packed `u64`
  (no slice returns); host buffers are `blood_alloc`/`blood_free` scratch.
  Declare manifest `ffi: Ffi { symbols: ["blood_alloc", "blood_free",
  "blood_effect_*"] }` (exact/trailing `*` matching Blood rules) so exported
  symbols referenced by `blood test`/runtime ABI are recognized. Never call
  host imports during execution; all suspension happens by returning
  `need_tools`.
- **Repo gates**: keep `blood-lint.json` strictly `{"lexicon": true}`; no
  `allow`/`affine`/other keys or escape hatches. Finish with `blood-gate`
  (check, lint `--dead`, test) requiring 0 errors, warnings, advice, dead, and
  test-only definitions. Run scoped tests during iteration; run the gate once
  after edits. Keep all implementation/scaffolding public-safe: no internal
  hostnames, private forge URLs, internal repo names, or secrets in source,
  docs, fixtures, or artifacts.
