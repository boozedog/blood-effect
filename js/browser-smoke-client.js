// Browser-side smoke checks for js/blood-effect.ts and the Wasm cdylib.
// Served under a strict CSP by js/browser-smoke.mjs.

import { compileBloodEffect, loadBloodEffect } from "/blood-effect.js";

let assertions = 0;
const checks = [];

function chapter(name) {
  checks.push(name);
}

function assert(condition, message) {
  assertions += 1;
  if (!condition) {
    throw new Error(`assertion failed: ${message}`);
  }
}

function assertEqual(actual, expected, message) {
  assertions += 1;
  if (!Object.is(actual, expected)) {
    throw new Error(
      `assertion failed: ${message} (expected ${String(expected)}, got ${String(actual)})`,
    );
  }
}

function assertDeepEqual(actual, expected, message) {
  assertions += 1;
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) {
    throw new Error(`assertion failed: ${message} (expected ${b}, got ${a})`);
  }
}

async function report(payload) {
  try {
    await fetch("/__result", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    // Node-side timeout/CDP capture handles a failed report.
  }
}

const mainSource = `import { Effect, Console, Clock } from "effect"
import { search } from "tools"
Effect.gen(function* () {
    yield* Console.log("before")
    yield* Clock.now
    yield* search("alpha")
    yield* Console.log("after")
    return 7
})`;

const succeedSource = `import { Effect } from "effect"
Effect.succeed(1)`;

async function run() {
  chapter("instantiateStreaming with zero imports");
  const streamed = await WebAssembly.instantiateStreaming(
    fetch("/blood_effect.wasm"),
    {},
  );
  assert(streamed.module instanceof WebAssembly.Module, "streaming yields a module");
  assert(
    WebAssembly.Module.imports(streamed.module).length === 0,
    "module has zero imports",
  );
  const rawExports = streamed.instance.exports;
  if (typeof rawExports.__wasm_call_ctors === "function") {
    rawExports.__wasm_call_ctors();
  }
  assertEqual(
    rawExports.blood_effect_abi_version() >>> 0,
    1,
    "raw ABI version is 1",
  );

  chapter("loadBloodEffect from Response and ArrayBuffer");
  const fromResponse = await loadBloodEffect(fetch("/blood_effect.wasm"));
  assertEqual(fromResponse.abiVersion(), 1, "Response source ABI version is 1");
  const wasmBytes = await (await fetch("/blood_effect.wasm")).arrayBuffer();
  const fromBytes = await loadBloodEffect(wasmBytes);
  assertEqual(fromBytes.abiVersion(), 1, "ArrayBuffer source ABI version is 1");

  chapter("compile -> step -> need_tools -> async tool -> resume -> drop");
  const client = fromBytes;
  const compiled = client.compile(mainSource, {
    services: ["Console.log", "Clock.now"],
    tools: [{ name: "search", description: "lookup" }],
  });
  assertEqual(compiled.ok, true, "compile succeeds");
  assert(typeof compiled.handle === "bigint", "compile handle is BigInt");
  assert(
    compiled.handle > BigInt(Number.MAX_SAFE_INTEGER),
    "compile handle exceeds Number.MAX_SAFE_INTEGER (no precision loss)",
  );
  assert(compiled.handle > 0n, "compile handle is positive");
  const handle = compiled.handle;
  const stepStatus = client.step(handle);
  assertEqual(stepStatus.status, "need_tools", "step suspends with need_tools");
  assertEqual(stepStatus.batch.length, 1, "one pending tool call");
  assertEqual(stepStatus.batch[0].tool, "search", "tool name");
  assertEqual(stepStatus.batch[0].args, "alpha", "tool args");
  assertDeepEqual(stepStatus.logs, ["before"], "step logs delta");
  const toolResults = await Promise.all(
    stepStatus.batch.map(async (request) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return {
        call_id: request.call_id,
        ok: true,
        value: `async-${request.args}`,
      };
    }),
  );
  const resumeStatus = client.resume(handle, toolResults);
  assertEqual(resumeStatus.status, "done", "resume completes the program");
  assertEqual(resumeStatus.value, 7, "done value");
  assertDeepEqual(
    resumeStatus.logs,
    ["after"],
    "resume logs delta excludes earlier logs",
  );
  const dropStatus = client.drop(handle);
  assertEqual(dropStatus.ok, true, "drop succeeds");
  const doubleDrop = client.drop(handle);
  assertEqual(doubleDrop.status, "rejected", "double drop is rejected");
  assertEqual(doubleDrop.error.code, "E_BAD_HANDLE", "double drop is E_BAD_HANDLE");

  chapter("run with async handler and Console.log");
  const runStatus = await client.run(mainSource, {
    services: ["Console.log", "Clock.now"],
    tools: ["search"],
    handlers: {
      search: async (args) => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return `ran-${args}`;
      },
    },
  });
  assertEqual(runStatus.status, "done", "run completes");
  assertEqual(runStatus.value, 7, "run value");
  assertDeepEqual(
    runStatus.logs,
    ["before", "after"],
    "run preserves logs across need_tools",
  );

  chapter("handler signal forwarding, HTTP errors, and i64 bounds");
  const forwardController = new AbortController();
  let forwardedSignal;
  const forwardRun = await client.run(mainSource, {
    services: ["Console.log", "Clock.now"],
    tools: ["search"],
    handlers: {
      search: (args, request) => {
        forwardedSignal = request.signal;
        return `ok-${args}`;
      },
    },
    signal: forwardController.signal,
  });
  assertEqual(forwardRun.status, "done", "browser signal-forwarding run completes");
  assertEqual(
    forwardedSignal,
    forwardController.signal,
    "browser handler request.signal is the run signal",
  );
  let omittedSignal = "unset";
  const omittedRun = await client.run(mainSource, {
    services: ["Console.log", "Clock.now"],
    tools: ["search"],
    handlers: {
      search: (args, request) => {
        omittedSignal = request.signal;
        return `ok-${args}`;
      },
    },
  });
  assertEqual(omittedRun.status, "done", "browser signal-omitted run completes");
  assertEqual(omittedSignal, undefined, "browser handler request.signal undefined without signal");

  let notFoundError;
  try {
    await compileBloodEffect(new Response("missing", { status: 404, statusText: "Not Found" }));
  } catch (error) {
    notFoundError = error;
  }
  assert(notFoundError instanceof Error, "browser non-OK Response rejects with Error");
  assert(notFoundError.message.includes("404 Not Found"), "browser 404 error includes status");

  const bigintSource = `import { Effect } from "effect"
import { echo } from "tools"
Effect.gen(function* () {
    const r = yield* echo("v")
    return r
})`;
  const runBigint = (value) =>
    client.run(bigintSource, { tools: ["echo"], handlers: { echo: () => value } });
  const i64Max = 2n ** 63n - 1n;
  const i64Min = -(2n ** 63n);
  const maxRun = await runBigint(i64Max);
  assertEqual(maxRun.status, "done", "browser i64 max run completes");
  assertEqual(maxRun.value, i64Max, "browser i64 max round-trips");
  const minRun = await runBigint(i64Min);
  assertEqual(minRun.status, "done", "browser i64 min run completes");
  assertEqual(minRun.value, i64Min, "browser i64 min round-trips");
  for (const [label, value] of [
    ["i64 max + 1", 2n ** 63n],
    ["i64 min - 1", -(2n ** 63n) - 1n],
  ]) {
    let rangeError;
    try {
      await runBigint(value);
    } catch (error) {
      rangeError = error;
    }
    assert(rangeError instanceof RangeError, `browser out-of-range bigint ${label} throws RangeError`);
  }

  chapter("compileBloodEffect reuses one Module with isolated instances");
  const cached = await compileBloodEffect(wasmBytes);
  assert(
    cached.module instanceof WebAssembly.Module,
    "compileBloodEffect yields a WebAssembly.Module",
  );
  assertEqual(
    WebAssembly.Module.imports(cached.module).length,
    0,
    "compiled module has zero imports",
  );
  const fromCachedResponse = await compileBloodEffect(fetch("/blood_effect.wasm"));
  assert(
    fromCachedResponse.module instanceof WebAssembly.Module,
    "compileBloodEffect accepts a Response",
  );
  const cachedA = await cached.instantiate();
  const cachedB = await cached.instantiate();
  assert(cachedA !== cachedB, "cached instantiate returns a fresh client");
  assertEqual(cachedA.abiVersion(), 1, "cached client A ABI version is 1");
  assertEqual(cachedB.abiVersion(), 1, "cached client B ABI version is 1");
  const cachedCompiledA = cachedA.compile(mainSource, {
    services: ["Console.log", "Clock.now"],
    tools: ["search"],
  });
  const cachedCompiledB = cachedB.compile(mainSource, {
    services: ["Console.log", "Clock.now"],
    tools: ["search"],
  });
  assertEqual(cachedCompiledA.ok, true, "cached client A compile succeeds");
  assertEqual(cachedCompiledB.ok, true, "cached client B compile succeeds");
  const cachedStepA = cachedA.step(cachedCompiledA.handle);
  const cachedStepB = cachedB.step(cachedCompiledB.handle);
  assertEqual(cachedStepA.status, "need_tools", "cached client A suspends independently");
  assertEqual(cachedStepB.status, "need_tools", "cached client B suspends independently");
  assertDeepEqual(cachedStepA.logs, ["before"], "cached client A logs are isolated");
  assertDeepEqual(cachedStepB.logs, ["before"], "cached client B logs are isolated");
  const cachedResumeA = cachedA.resume(cachedCompiledA.handle, [
    { call_id: cachedStepA.batch[0].call_id, ok: true, value: "a" },
  ]);
  const cachedResumeB = cachedB.resume(cachedCompiledB.handle, [
    { call_id: cachedStepB.batch[0].call_id, ok: true, value: "b" },
  ]);
  assertEqual(cachedResumeA.status, "done", "cached client A resumes to done");
  assertEqual(cachedResumeB.status, "done", "cached client B resumes to done");
  assertDeepEqual(cachedResumeA.logs, ["after"], "cached client A resume logs");
  assertDeepEqual(cachedResumeB.logs, ["after"], "cached client B resume logs");
  assertEqual(cachedA.drop(cachedCompiledA.handle).ok, true, "cached client A drop succeeds");
  const cachedBAfterADrop = await cachedB.run(succeedSource);
  assertEqual(cachedBAfterADrop.status, "done", "cached client B works after A drops");
  assertEqual(cachedBAfterADrop.value, 1, "cached client B isolated value");

  chapter("AbortSignal cancellation and listener cleanup");
  const abortSucceedSource = `import { Effect } from "effect"
Effect.succeed(1)`;
  const preAborted = new AbortController();
  preAborted.abort("pre-aborted-browser");
  let preAbortedCalls = 0;
  let preAbortedRejection;
  try {
    await cachedA.run(mainSource, {
      services: ["Console.log", "Clock.now"],
      tools: ["search"],
      handlers: {
        search: () => {
          preAbortedCalls += 1;
          return "should-not-run";
        },
      },
      signal: preAborted.signal,
    });
  } catch (error) {
    preAbortedRejection = error;
  }
  assertEqual(
    preAbortedRejection,
    "pre-aborted-browser",
    "pre-aborted browser run rejects with signal.reason",
  );
  assertEqual(preAbortedCalls, 0, "pre-aborted browser run does not invoke handlers");
  const afterPreAbort = await cachedA.run(abortSucceedSource);
  assertEqual(afterPreAbort.status, "done", "browser client usable after pre-aborted run");
  assertEqual(afterPreAbort.value, 1, "browser post-pre-abort run value");

  const unhandledBrowser = [];
  const onBrowserUnhandled = (event) => {
    unhandledBrowser.push(event.reason);
    event.preventDefault();
  };
  window.addEventListener("unhandledrejection", onBrowserUnhandled);
  try {
    const stalledController = new AbortController();
    let stalledCalls = 0;
    const stalledStart = Date.now();
    const stalledRun = cachedA.run(mainSource, {
      services: ["Console.log", "Clock.now"],
      tools: ["search"],
      handlers: {
        search: () => {
          stalledCalls += 1;
          return new Promise(() => {});
        },
      },
      signal: stalledController.signal,
    });
    setTimeout(() => stalledController.abort("stalled-browser-tool"), 5);
    let stalledReason;
    try {
      await stalledRun;
    } catch (error) {
      stalledReason = error;
    }
    assertEqual(stalledReason, "stalled-browser-tool", "stalled browser handler rejects with reason");
    assertEqual(stalledCalls, 1, "stalled browser handler invoked once before abort");
    assert(Date.now() - stalledStart < 1000, "stalled browser handler abort returns promptly");
    const afterStalled = await cachedA.run(abortSucceedSource);
    assertEqual(afterStalled.status, "done", "browser client usable after aborted tool batch");
    assertEqual(afterStalled.value, 1, "browser post-stalled-abort value");

    const lateRejectController = new AbortController();
    const lateRejectRun = cachedA.run(mainSource, {
      services: ["Console.log", "Clock.now"],
      tools: ["search"],
      handlers: {
        search: () =>
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("late browser handler failure")), 20),
          ),
      },
      signal: lateRejectController.signal,
    });
    setTimeout(() => lateRejectController.abort("late-browser-abort"), 2);
    let lateRejectReason;
    try {
      await lateRejectRun;
    } catch (error) {
      lateRejectReason = error;
    }
    assertEqual(lateRejectReason, "late-browser-abort", "late-reject browser handler aborts promptly");
    await new Promise((resolve) => setTimeout(resolve, 40));
    assertEqual(
      unhandledBrowser.length,
      0,
      "aborted browser tool batch produced no unhandled rejections",
    );
  } finally {
    window.removeEventListener("unhandledrejection", onBrowserUnhandled);
  }

  const cleanController = new AbortController();
  let addedListeners = 0;
  let removedListeners = 0;
  const rawAdd = cleanController.signal.addEventListener.bind(cleanController.signal);
  const rawRemove = cleanController.signal.removeEventListener.bind(cleanController.signal);
  cleanController.signal.addEventListener = (type, listener, options) => {
    if (type === "abort") addedListeners += 1;
    return rawAdd(type, listener, options);
  };
  cleanController.signal.removeEventListener = (type, listener, options) => {
    if (type === "abort") removedListeners += 1;
    return rawRemove(type, listener, options);
  };
  const cleanRun = await cachedA.run(mainSource, {
    services: ["Console.log", "Clock.now"],
    tools: ["search"],
    handlers: { search: () => "ok" },
    signal: cleanController.signal,
  });
  assertEqual(cleanRun.status, "done", "non-aborted browser signal run completes");
  assertEqual(cleanRun.value, 7, "non-aborted browser signal run value");
  assertEqual(addedListeners, 1, "non-aborted browser signal attaches one abort listener");
  assertEqual(removedListeners, 1, "non-aborted browser signal removes abort listener");

  chapter("repeated fresh instantiation stays stable");
  for (let i = 0; i < 5; i += 1) {
    const freshBytes = await (await fetch("/blood_effect.wasm")).arrayBuffer();
    const fresh = await loadBloodEffect(freshBytes);
    assertEqual(fresh.abiVersion(), 1, `fresh client ${i} ABI version is 1`);
    const result = await fresh.run(
      `import { Effect } from "effect"\nEffect.succeed(${i})`,
    );
    assertEqual(result.status, "done", `fresh client ${i} run completes`);
    assertEqual(result.value, i, `fresh client ${i} run value`);
  }
  const finalCheck = await client.run(succeedSource);
  assertEqual(finalCheck.status, "done", "first client still works after fresh clients");
  assertEqual(finalCheck.value, 1, "first client final value");

  return checks;
}

(async () => {
  try {
    const ran = await run();
    await report({ ok: true, assertions, checks: ran });
    document.getElementById("status").textContent = "passed";
  } catch (error) {
    await report({
      ok: false,
      assertions,
      checks,
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    document.getElementById("status").textContent = "failed";
  }
})();
