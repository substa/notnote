// Exercise the production bundles in a real browser without adding a browser-test dependency.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const delay = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function chromeExecutable() {
  const candidates = [
    process.env.CHROME_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate));
}

async function waitForJson(url, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return response.json();
    } catch {}
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

class DevToolsClient {
  constructor(url) {
    this.socket = new WebSocket(url);
    this.sequence = 0;
    this.pending = new Map();
    this.events = [];
    this.socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result || {});
      } else this.events.push(message);
    };
  }

  async open() {
    if (this.socket.readyState === WebSocket.OPEN) return;
    await new Promise((resolve, reject) => {
      this.socket.onopen = resolve;
      this.socket.onerror = reject;
    });
  }

  call(method, params = {}) {
    const id = ++this.sequence;
    this.socket.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) =>
      this.pending.set(id, { resolve, reject }),
    );
  }

  async value(expression) {
    const result = await this.call("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails)
      throw new Error(result.exceptionDetails.text || "Evaluation failed");
    return result.result?.value;
  }

  close() {
    this.socket.close();
  }
}

test("the browser starts, restores cached notes, and synchronizes without blocking editing", async (context) => {
  const chrome = chromeExecutable();
  if (!chrome || typeof WebSocket === "undefined") {
    context.skip("Chrome and WebSocket support are required");
    return;
  }

  const [appPort, debugPort] = await Promise.all([freePort(), freePort()]);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "notnote-chrome-"));
  const python = spawnSync("python3", ["--version"]).status === 0
    ? "python3"
    : "python";
  const server = spawn(
    python,
    ["-m", "http.server", String(appPort), "--bind", "127.0.0.1"],
    { cwd: root, stdio: "ignore" },
  );
  const browser = spawn(
    chrome,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      `--remote-debugging-port=${debugPort}`,
      "--remote-allow-origins=*",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  let client;
  try {
    const tabs = await waitForJson(`http://127.0.0.1:${debugPort}/json`);
    const page = tabs.find((tab) => tab.type === "page");
    assert.ok(page, "Chrome did not expose a page target");
    client = new DevToolsClient(page.webSocketDebuggerUrl);
    await client.open();
    await client.call("Runtime.enable");
    await client.call("Log.enable");
    await client.call("Page.enable");
    await client.call("Page.navigate", {
      url: `http://127.0.0.1:${appPort}/`,
    });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (
        await client.value(
          'document.querySelector("#app") && !document.querySelector("#app").classList.contains("initial-loading") && /Welcome to notnote/.test(document.querySelector("#editor")?.textContent || "") && performance.getEntriesByType("resource").some((entry) => new URL(entry.name).pathname === "/app.bundle.js")',
        )
      )
        break;
      await delay(100);
    }

    assert.match(
      await client.value('document.querySelector("#editor").textContent'),
      /Welcome to notnote/,
    );
    assert.deepEqual(
      await client.value(
        `performance.getEntriesByType("resource")
          .map((entry) => new URL(entry.name).pathname)
          .filter((pathname) => pathname === "/app.bundle.js" || pathname === "/app.js" || pathname === "/graph.js" || pathname.startsWith("/app/"))`,
      ),
      ["/app.bundle.js"],
    );
    assert.deepEqual(
      await client.value(
        `performance.getEntriesByType("resource")
          .map((entry) => new URL(entry.name).pathname)
          .filter((pathname) => pathname === "/app.bundle.css" || pathname === "/styles.css" || pathname === "/theme-config.css")`,
      ),
      ["/app.bundle.css"],
    );
    assert.equal(
      await client.value(
        '(() => { document.querySelector("#commandButton").click(); return document.querySelector("#commandPalette").hidden; })()',
      ),
      false,
    );
    assert.equal(
      await client.value(`(() => {
        const field = document.querySelector("#sourceEditor");
        field.value = "selected text";
        field.setSelectionRange(0, field.value.length);
        const clipboard = new DataTransfer();
        clipboard.setData("text/plain", "https://example.com/page");
        field.dispatchEvent(new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: clipboard,
        }));
        return field.value;
      })()`),
      "[selected text](https://example.com/page)",
    );

    await delay(200);
    const errors = client.events.filter((event) => {
      if (event.method === "Runtime.exceptionThrown") return true;
      const entry = event.params?.entry;
      return (
        event.method === "Log.entryAdded" &&
        entry?.level === "error" &&
        !entry.url?.endsWith("/api/graph/status")
      );
    });
    assert.deepEqual(errors, []);

    // Restore a real IndexedDB replica while the API status request is stalled.
    // The editor must become usable before that request is released.
    await client.value(`(async () => {
      await navigator.serviceWorker.ready;
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open("notnote-graph-v1", 3);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const transaction = db.transaction(["remoteGraphs", "remoteOperations"], "readwrite");
        transaction.objectStore("remoteGraphs").put({
          status: { enabled: true, name: "Cached graph", config: {} },
          settings: { schemaVersion: 1, theme: "system", journal: {} },
          files: { config: {}, files: [{
            path: "pages/cached.md", name: "cached.md", folder: "pages",
            content: "- Available without waiting\\n  - Parent & child\\n    - Nested block", revision: "1",
          }] },
          operations: [],
        }, "/api/graph");
        transaction.objectStore("remoteOperations").put([], "/api/graph");
        transaction.oncomplete = resolve;
        transaction.onerror = () => reject(transaction.error);
      });
      db.close();
      history.replaceState({}, "", "/pages/cached");
    })()`);
    await client.call("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        const originalFetch = window.fetch;
        window.fetch = async (input, options) => {
          const url = new URL(typeof input === "string" ? input : input.url, location.href);
          if (!url.pathname.startsWith("/api/graph/")) return originalFetch(input, options);
          const endpoint = url.pathname.slice("/api/graph".length);
          let payload = {};
          if (endpoint === "/status") {
            await new Promise((resolve) => { window.releaseNotnoteStatus = resolve; });
            payload = { enabled: true, name: "Cached graph", config: {} };
          } else if (endpoint === "/settings") {
            payload = { schemaVersion: 1, theme: "system", journal: {} };
          } else if (endpoint === "/manifest") {
            payload = { config: {}, files: [{
              path: "pages/cached.md", name: "cached.md", folder: "pages", revision: "2",
            }] };
          } else if (endpoint === "/file") {
            payload = { content: "- Updated in background", revision: "2" };
          }
          return new Response(JSON.stringify(payload), { headers: { "Content-Type": "application/json" } });
        };
      })();`,
    });
    await client.call("Page.reload");
    const cachedDeadline = Date.now() + 5000;
    let cachedReady = false;
    while (Date.now() < cachedDeadline) {
      cachedReady = await client.value(`Boolean(
        window.releaseNotnoteStatus &&
        !document.querySelector("#app")?.classList.contains("initial-loading") &&
        document.querySelector("#outliner")?.textContent.includes("Available without waiting")
      )`);
      if (cachedReady) break;
      await delay(50);
    }
    assert.equal(cachedReady, true, "cached notes remained blocked by the stalled API");
    assert.deepEqual(await client.value(`(async () => {
      const breadcrumb = document.querySelector("#zoomBreadcrumb");
      const trail = () => [...breadcrumb.querySelectorAll("[data-zoom-ancestor], [aria-current]")]
        .map((item) => item.textContent);
      [...document.querySelectorAll("[data-block-bullet]")].at(-1).click();
      await new Promise(requestAnimationFrame);
      const nested = trail();
      [...breadcrumb.querySelectorAll("[data-zoom-ancestor]")].at(-1).click();
      await new Promise(requestAnimationFrame);
      const parent = trail();
      breadcrumb.querySelector("[data-clear-zoom]").click();
      return { nested, parent, cleared: breadcrumb.hidden };
    })()`), {
      nested: ["Available without waiting", "Parent & child", "Nested block"],
      parent: ["Available without waiting", "Parent & child"],
      cleared: true,
    });
    assert.equal(await client.value(`(() => {
      document.querySelector(".graph-block-content").click();
      window.cachedNoteField = document.querySelector("#outliner textarea");
      return Boolean(window.cachedNoteField?.isConnected);
    })()`), true);
    await client.value("window.releaseNotnoteStatus()");
    const syncDeadline = Date.now() + 5000;
    while (Date.now() < syncDeadline) {
      if (await client.value('document.querySelector("#saveState")?.textContent === "Ready"')) break;
      await delay(50);
    }
    assert.equal(await client.value(
      'window.cachedNoteField.isConnected && window.cachedNoteField.value.includes("Available without waiting")',
    ), true, "background synchronization replaced the active editor");
    await client.value(`(() => {
      document.querySelector("#fileName").focus();
      window.cachedNoteField.dispatchEvent(new FocusEvent("blur"));
    })()`);
    await delay(100);
    await client.value('window.dispatchEvent(new Event("focus"))');
    const refreshDeadline = Date.now() + 5000;
    let refreshed = false;
    while (Date.now() < refreshDeadline) {
      refreshed = await client.value(
        'document.querySelector("#outliner")?.textContent.includes("Updated in background")',
      );
      if (refreshed) break;
      await delay(50);
    }
    assert.equal(refreshed, true, "background synchronization did not update the cached note");
  } finally {
    client?.close();
    browser.kill("SIGTERM");
    server.kill("SIGTERM");
    await delay(200);
    fs.rmSync(profile, { recursive: true, force: true });
  }
});
