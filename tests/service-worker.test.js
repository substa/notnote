// Exercise shell caching with a network that can remain pending indefinitely.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

function worker(cachedResponse, fetch) {
  const listeners = new Map();
  const puts = [];
  const cache = {
    match: async (key) => {
      cache.lastKey = key;
      return cachedResponse?.clone();
    },
    put: async (key, response) => puts.push([key, await response.text()]),
  };
  const context = {
    URL, Request, Response, Headers,
    fetch,
    caches: { open: async () => cache },
    self: {
      registration: { scope: "https://notnote.test/" },
      location: new URL("https://notnote.test/sw.js"),
      addEventListener: (name, listener) => listeners.set(name, listener),
    },
  };
  vm.runInNewContext(fs.readFileSync("sw.js", "utf8"), context);
  return {
    cache, puts,
    request(path, mode = "navigate") {
      let response;
      listeners.get("fetch")({
        request: { url: `https://notnote.test${path}`, method: "GET", mode },
        respondWith: (value) => { response = value; },
      });
      return response;
    },
  };
}

test("cached shell and bundles never wait for a slow network", async () => {
  let requests = 0;
  const runtime = worker(new Response("cached shell"), () => {
    requests++;
    return new Promise(() => {});
  });
  for (const [path, mode] of [["/pages/Note", "navigate"], ["/app.bundle.js", "cors"]]) {
    const response = await runtime.request(path, mode);
    assert.equal(await response.text(), "cached shell");
  }
  assert.equal(requests, 0);
});

test("graph routes use the index while settings retain their own shell", async () => {
  const runtime = worker(new Response("cached"), () => assert.fail("unexpected fetch"));
  await runtime.request("/journals/2026-01-01");
  assert.equal(runtime.cache.lastKey, "./index.html");
  await runtime.request("/settings/index.html");
  assert.equal(runtime.cache.lastKey.url, "https://notnote.test/settings/index.html");
});

test("missing shell resources are fetched and cached", async () => {
  const runtime = worker(null, async () => new Response("downloaded shell"));
  const response = await runtime.request("/pages/Note");
  assert.equal(await response.text(), "downloaded shell");
  assert.deepEqual(runtime.puts, [["./index.html", "downloaded shell"]]);
});

test("a missing shell returns an explicit offline response on network failure", async () => {
  const runtime = worker(null, async () => { throw new TypeError("offline"); });
  assert.equal((await runtime.request("/")).status, 503);
});
