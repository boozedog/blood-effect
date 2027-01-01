// Zero-dependency browser Wasm smoke test for js/blood-effect.ts.
// Run with: node js/browser-smoke.mjs
//
// Serves the wrapper (type-stripped via Node's built-in stripTypeScriptTypes)
// and Wasm artifact from an ephemeral 127.0.0.1 server under a strict CSP, then
// drives headless Chrome/Chromium/Brave over the DevTools protocol.

import { spawn } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const wrapperPath = join(scriptDir, "blood-effect.ts");
const htmlPath = join(scriptDir, "browser-smoke.html");
const clientPath = join(scriptDir, "browser-smoke-client.js");
const wasmPath =
  process.env.BLOOD_EFFECT_WASM || join(repoRoot, "target", "blood_effect.wasm");
const timeoutMs = Number(process.env.BROWSER_SMOKE_TIMEOUT_MS || 30000);

const CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'";

function fail(message) {
  throw new Error(`browser-smoke: ${message}`);
}

// ---------------------------------------------------------------------------
// Static browser-compat check: wrapper must not use Node-only APIs.
// ---------------------------------------------------------------------------
function checkNoNodeOnlyApis(wrapperSource) {
  const source = stripTypeScriptTypes(wrapperSource, {
    mode: "strip",
    sourceUrl: "blood-effect.js",
  });
  const forbidden = [
    [
      "node:",
      /(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["']node:/,
      "node: module import",
    ],
    [
      "process.",
      /(?:^|[^\w.$])process\./,
      "process global",
    ],
    ["Buffer", /\bBuffer\b/, "Node Buffer global"],
    ["require(", /\brequire\s*\(/, "CommonJS require"],
    ["__dirname", /\b__dirname\b/, "__dirname"],
    ["__filename", /\b__filename\b/, "__filename"],
    [
      "fs.",
      /(?:^|[^\w.$])fs\./,
      "fs module",
    ],
    [
      "bare builtin import",
      /(?:from\s*|import\s*(?:\(\s*)?)["'](?:fs|path|crypto|os|http|https|url|util|stream|child_process|worker_threads|module|buffer|events|zlib)["']/,
      "bare Node builtin import",
    ],
    ["import.meta.dirname", /\bimport\.meta\.dirname\b/, "import.meta.dirname"],
  ];
  for (const [token, pattern, label] of forbidden) {
    const match = source.match(pattern);
    if (match) {
      const line = source.slice(0, match.index).split("\n").length;
      fail(`js/blood-effect.ts uses Node-only API ${label} (${token}) at line ${line}`);
    }
  }
  return { forbiddenCount: forbidden.length, js: source };
}

// ---------------------------------------------------------------------------
// Browser discovery and launch.
// ---------------------------------------------------------------------------
function findBrowser() {
  const candidates = [];
  if (process.env.BROWSER_BIN) {
    candidates.push(process.env.BROWSER_BIN);
  } else {
    const names = [
      "google-chrome",
      "chromium",
      "chromium-browser",
      "brave",
      "brave-browser",
    ];
    const dirs = (process.env.PATH || "").split(delimiter).filter(Boolean);
    for (const name of names) {
      for (const dir of dirs) {
        candidates.push(join(dir, name));
      }
    }
  }
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, constants.X_OK);
        return candidate;
      }
    } catch {
      // Not an executable regular file; try the next candidate.
    }
  }
  fail(
    "no Chrome/Chromium/Brave browser found; set BROWSER_BIN or install google-chrome",
  );
}

function launchBrowser(binary, userDataDir) {
  const args = [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "about:blank",
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    let settled = false;
    child.on("error", (error) => {
      if (!settled) {
        settled = true;
        reject(new Error(`failed to launch browser ${binary}: ${error.message}`));
      }
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 8192) {
        stderr += chunk;
      }
    });
    child.once("spawn", () => {
      settled = true;
      resolve({ child, getStderr: () => stderr });
    });
  });
}

function killBrowser(child) {
  if (!child || child.exitCode !== null) {
    return;
  }
  const signalGroup = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // Already gone.
      }
    }
  };
  signalGroup("SIGTERM");
  const killTimer = setTimeout(() => signalGroup("SIGKILL"), 1000);
  killTimer.unref?.();
  child.once("exit", () => clearTimeout(killTimer));
}

async function waitForDevTools(child, userDataDir, getStderr) {
  const portFile = join(userDataDir, "DevToolsActivePort");
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      fail(
        `browser exited early with code ${child.exitCode}${getStderr() ? `: ${getStderr().trim()}` : ""}`,
      );
    }
    if (existsSync(portFile)) {
      const text = await readFile(portFile, "utf8").catch(() => "");
      const lines = text.trim().split("\n");
      const port = Number(lines[0]);
      if (Number.isInteger(port) && port > 0) {
        return port;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  fail(`timed out waiting for DevToolsActivePort${getStderr() ? `: ${getStderr().trim()}` : ""}`);
}

async function findPageTarget(port) {
  const deadline = Date.now() + 5000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await response.json();
      const page = targets.find(
        (target) => target.type === "page" && target.webSocketDebuggerUrl,
      );
      if (page) {
        return page;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  fail(`no page target available on DevTools port ${port}${lastError ? `: ${lastError}` : ""}`);
}

// ---------------------------------------------------------------------------
// Minimal CDP client over Node's built-in WebSocket.
// ---------------------------------------------------------------------------
function openCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    let nextId = 1;
    let settled = false;
    let rejectFatal;
    const fatal = new Promise((_, rejectFatalFn) => {
      rejectFatal = rejectFatalFn;
    });
    // Prevent an unhandled rejection if the test resolves before a late error.
    fatal.catch(() => {});

    const api = {
      fatal,
      send(method, params = {}) {
        const id = nextId;
        nextId += 1;
        return new Promise((resolveSend, rejectSend) => {
          pending.set(id, { resolveSend, rejectSend });
          try {
            ws.send(JSON.stringify({ id, method, params }));
          } catch (error) {
            pending.delete(id);
            rejectSend(error);
          }
        });
      },
      close() {
        try {
          ws.close();
        } catch {
          // Ignore close errors.
        }
      },
    };

    ws.addEventListener("open", () => {
      settled = true;
      resolve(api);
    });
    ws.addEventListener("error", () => {
      if (!settled) {
        settled = true;
        reject(new Error("DevTools WebSocket failed to open"));
      } else {
        rejectFatal(new Error("DevTools WebSocket error"));
      }
    });
    ws.addEventListener("close", () => {
      const error = new Error("DevTools WebSocket closed");
      for (const { rejectSend } of pending.values()) {
        rejectSend(error);
      }
      pending.clear();
      if (!settled) {
        settled = true;
        reject(error);
      } else {
        rejectFatal(error);
      }
    });
    ws.addEventListener("message", (event) => {
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (message.id !== undefined) {
        const entry = pending.get(message.id);
        if (!entry) {
          return;
        }
        pending.delete(message.id);
        if (message.error) {
          entry.rejectSend(
            new Error(`${message.error.message || "CDP error"} (${message.error.code})`),
          );
        } else {
          entry.resolveSend(message.result);
        }
        return;
      }
      if (message.method === "Runtime.exceptionThrown") {
        const details = message.params?.exceptionDetails;
        const description =
          details?.exception?.description ||
          details?.text ||
          "uncaught exception";
        rejectFatal(new Error(`uncaught page exception: ${description}`));
      } else if (
        message.method === "Runtime.consoleAPICalled" &&
        message.params?.type === "error"
      ) {
        const text = (message.params.args || [])
          .map((arg) => arg.value ?? arg.description ?? "")
          .join(" ");
        rejectFatal(new Error(`console error: ${text}`));
      } else if (
        message.method === "Log.entryAdded" &&
        message.params?.entry?.level === "error"
      ) {
        const entry = message.params.entry;
        rejectFatal(
          new Error(`page log error: ${entry.text}${entry.url ? ` (${entry.url})` : ""}`),
        );
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Main.
// ---------------------------------------------------------------------------
async function main() {
  if (!existsSync(wasmPath)) {
    fail(
      `Wasm artifact not found at ${wasmPath}; build it or set BLOOD_EFFECT_WASM`,
    );
  }
  const wasmBytes = readFileSync(wasmPath);
  const wrapperSource = readFileSync(wrapperPath, "utf8");
  const { forbiddenCount: staticTokens, js: wrapperJs } =
    checkNoNodeOnlyApis(wrapperSource);
  const html = readFileSync(htmlPath, "utf8");
  const clientJs = readFileSync(clientPath, "utf8");

  const browserBinary = findBrowser();

  let resultResolve;
  let resultReject;
  const resultPromise = new Promise((resolve, reject) => {
    resultResolve = resolve;
    resultReject = reject;
  });
  resultPromise.catch(() => {});

  let serverUrl = "";
  const server = createServer((request, response) => {
    const url = new URL(request.url || "/", "http://127.0.0.1");
    const send = (status, headers, body) => {
      response.writeHead(status, headers);
      response.end(body);
    };
    if (request.method === "GET" && url.pathname === "/") {
      send(
        200,
        {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": CSP,
          "cache-control": "no-store",
        },
        html,
      );
      return;
    }
    if (request.method === "GET" && url.pathname === "/browser-smoke-client.js") {
      send(
        200,
        {
          "content-type": "application/javascript; charset=utf-8",
          "cache-control": "no-store",
        },
        clientJs,
      );
      return;
    }
    if (request.method === "GET" && url.pathname === "/blood-effect.js") {
      send(
        200,
        {
          "content-type": "application/javascript; charset=utf-8",
          "cache-control": "no-store",
        },
        wrapperJs,
      );
      return;
    }
    if (request.method === "GET" && url.pathname === "/blood_effect.wasm") {
      send(
        200,
        {
          "content-type": "application/wasm",
          "content-length": String(wasmBytes.length),
          "cache-control": "no-store",
        },
        wasmBytes,
      );
      return;
    }
    if (request.method === "GET" && url.pathname === "/favicon.ico") {
      send(204, {}, "");
      return;
    }
    if (request.method === "POST" && url.pathname === "/__result") {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        let payload;
        try {
          payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch (error) {
          response.writeHead(400, { "content-type": "text/plain" });
          response.end("invalid JSON");
          resultReject(new Error(`invalid browser result payload: ${error}`));
          return;
        }
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("ok");
        if (payload.ok === true) {
          resultResolve(payload);
        } else {
          const stack = payload.stack ? `\n${payload.stack}` : "";
          resultReject(
            new Error(
              `browser assertions failed after ${payload.assertions ?? 0} assertions: ${payload.error}${stack}`,
            ),
          );
        }
      });
      return;
    }
    send(404, { "content-type": "text/plain; charset=utf-8" }, "not found");
  });

  const userDataDir = await mkdtemp(join(tmpdir(), "blood-effect-browser-smoke-"));
  let browser;
  let cdp;
  let timer;
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      fail("HTTP server did not bind to a TCP port");
    }
    serverUrl = `http://127.0.0.1:${address.port}`;

    browser = await launchBrowser(browserBinary, userDataDir);
    const devToolsPort = await waitForDevTools(
      browser.child,
      userDataDir,
      browser.getStderr,
    );
    const target = await findPageTarget(devToolsPort);
    cdp = await openCdp(target.webSocketDebuggerUrl);
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Log.enable");
    await cdp.send("Page.navigate", { url: `${serverUrl}/` });

    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`timed out after ${timeoutMs}ms waiting for browser result`)),
        timeoutMs,
      );
    });

    const result = await Promise.race([
      resultPromise,
      cdp.fatal,
      timeoutPromise,
    ]);

    console.log(`ok: browser Wasm smoke passed (${result.assertions} assertions)`);
    for (const check of result.checks || []) {
      console.log(`  check: ${check}`);
    }
    console.log(
      `browser: ${browserBinary}; static Node-API guard: ${staticTokens} forbidden patterns clear`,
    );
  } catch (error) {
    if (browser?.getStderr()) {
      const stderr = browser.getStderr().trim();
      if (stderr) {
        console.error(`browser stderr:\n${stderr}`);
      }
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (cdp) {
      cdp.close();
    }
    if (browser) {
      killBrowser(browser.child);
      if (browser.child.exitCode === null) {
        await Promise.race([
          new Promise((resolve) => browser.child.once("exit", resolve)),
          new Promise((resolve) => setTimeout(resolve, 2000)),
        ]);
      }
    }
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch((error) => {
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  if (error instanceof Error && error.stack && !error.message.includes("assertion")) {
    console.error(error.stack);
  }
  process.exitCode = 1;
});
