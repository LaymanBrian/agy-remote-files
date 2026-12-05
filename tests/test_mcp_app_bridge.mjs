import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setImmediate } from "node:timers/promises";

const require = createRequire(new URL("../ui/package.json", import.meta.url));
const referenceEntry = pathToFileURL(require.resolve("@modelcontextprotocol/ext-apps"));
assert.equal(JSON.parse(readFileSync(new URL("../../package.json", referenceEntry))).version, "2.0.4");
const reference = await import(referenceEntry);
const { z } = require("zod");
const { outputFiles: [bundle], metafile } = await require("esbuild").build({
  entryPoints: [fileURLToPath(new URL("../ui/src/mcp_app.ts", import.meta.url))],
  bundle: true, format: "esm", write: false, metafile: true,
});
assert.equal(Object.keys(metafile.inputs).length, 1, "the bridge must have no runtime dependencies");
const bridge = await import(`data:text/javascript;base64,${Buffer.from(bundle.contents).toString("base64")}`);
const appInfo = { name: "agy-remote-files", version: "0.1.0" };
const host = {
  protocolVersion: "2025-11-21", // The SDK accepts the host's version without requiring equality.
  hostInfo: { name: "reference host", version: "1" },
  hostCapabilities: { serverTools: {}, message: {}, updateModelContext: { text: {} } },
  hostContext: { theme: "dark", styles: { variables: { "--color-text-primary": "white" } }, locale: "zh-CN" },
};

const rpc = fields => ({ jsonrpc: "2.0", ...fields });
const notification = (method, params) => rpc({ method, params });
const flush = () => setImmediate();

function harness() {
  const saved = new Map();
  const install = (key, value) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  const messages = [];
  const window = new EventTarget();
  const emit = (data, source = window.parent) => {
    window.dispatchEvent(Object.assign(new Event("message"), { data, source }));
  };
  window.parent = {
    postMessage(message, origin) {
      assert.equal(origin, "*");
      messages.push(structuredClone(message));
    },
  };
  window.innerWidth = 799.1;
  const attributes = {};
  const properties = {};
  const style = { height: "100%", setProperty: (key, value) => { properties[key] = value; } };
  let height = 123.1;
  const root = {
    style,
    setAttribute: (key, value) => { attributes[key] = value; },
    getBoundingClientRect: () => {
      assert.equal(style.height, "max-content");
      return { height };
    },
  };
  const body = {};
  const observers = [];
  const frames = new Map();
  const timers = new Map();
  let nextId = 1;
  let time = 0;
  install("window", window);
  install("document", { documentElement: root, body });
  install("ResizeObserver", class {
    targets = [];
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe(target) { this.targets.push(target); }
    disconnect() { this.targets = []; }
  });
  install("requestAnimationFrame", callback => {
    frames.set(nextId, callback);
    return nextId++;
  });
  install("cancelAnimationFrame", id => frames.delete(id));
  install("setTimeout", (callback, delay) => {
    timers.set(nextId, { callback, at: time + delay });
    return nextId++;
  });
  install("clearTimeout", id => timers.delete(id));
  return {
    window, root, body, style, attributes, properties, observers, messages, timers, frames, emit,
    take: () => messages.shift(),
    reply: (id, result) => emit(rpc({ id, result })),
    notify: (method, params) => emit(notification(method, params)),
    setHeight: value => { height = value; },
    frame() {
      const batch = [...frames.values()];
      frames.clear();
      batch.forEach(callback => callback());
    },
    tick(delay) {
      const until = time + delay;
      while (true) {
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > until) break;
        const [id, { callback, at }] = next;
        timers.delete(id);
        time = at;
        callback();
      }
      time = until;
    },
    restore() {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    },
  };
}

async function connect(app, h, result = host) {
  const connected = app.connect();
  await flush();
  h.reply(h.messages[0].id, result);
  await connected;
}

function parity(name, run) {
  test(name, async t => {
    t.mock.method(console, "debug", () => {});
    t.mock.method(console, "log", () => {});
    const outcomes = [];
    for (const implementation of [reference, bridge]) {
      const h = harness();
      try {
        outcomes.push(await run(implementation, h));
      } finally {
        h.restore();
      }
    }
    assert.deepEqual(outcomes[1], outcomes[0]);
  });
}

parity("initialization, resize coalescing, theme and style helpers match the SDK", async (sdk, h) => {
  const app = new sdk.App(appInfo);
  const attempt = app.connect();
  await flush();
  const initialize = h.take();
  assert.deepEqual(initialize, rpc({
    id: 0, method: "ui/initialize", params: { appInfo, appCapabilities: {}, protocolVersion: "2026-01-26" },
  }));
  h.emit(rpc({ id: 0, result: host }), {});
  await flush();
  assert.deepEqual(h.messages, []);
  h.reply(0, host);
  await attempt;
  const initialized = h.take();
  assert.deepEqual(initialized, rpc({ method: "ui/notifications/initialized" }));
  assert.deepEqual(app.getHostCapabilities(), host.hostCapabilities);
  const context = app.getHostContext();
  assert.deepEqual(JSON.parse(JSON.stringify(context)), host.hostContext);
  assert.deepEqual(app.getHostVersion(), host.hostInfo);
  assert.deepEqual(h.observers[0].targets, [h.root, h.body]);
  h.observers[0].callback();
  h.observers[0].callback();
  assert.equal(h.frames.size, 1);
  h.frame();
  assert.equal(h.style.height, "100%");
  const firstSize = h.take();
  assert.deepEqual(firstSize, notification("ui/notifications/size-changed", { width: 800, height: 124 }));
  h.observers[0].callback();
  h.frame();
  assert.deepEqual(h.messages, []);
  h.setHeight(234.5);
  h.observers[0].callback();
  h.frame();
  const nextSize = h.take();
  assert.deepEqual(nextSize, notification("ui/notifications/size-changed", { width: 800, height: 235 }));

  sdk.applyDocumentTheme("dark");
  sdk.applyHostStyleVariables({ "--color-text-primary": "white", "--font-sans": undefined });
  assert.equal(h.style.colorScheme, "dark");
  assert.deepEqual(h.attributes, { "data-theme": "dark" });
  assert.deepEqual(h.properties, { "--color-text-primary": "white" });
  await app.close();
  return [initialize, initialized, firstSize, nextSize, context, h.attributes, h.properties];
});

parity("tools/call result correlation, progress, aborts and timeout match the SDK", async (sdk, h) => {
  const app = new sdk.App(appInfo, {}, { autoResize: false });
  await connect(app, h);
  h.messages.length = 0;
  const params = { name: "rf_list_dir", arguments: { path: "/tmp" } };
  const first = app.callServerTool(params);
  const sent = h.take();
  assert.deepEqual(sent, rpc({ id: 1, method: "tools/call", params: { ...params, _meta: { progressToken: 1 } } }));
  assert.equal([...h.timers.values()][0].at, 60_000);
  h.reply("1", { structuredContent: { entries: [] }, isError: false });
  const result = await first;
  assert.deepEqual(result, { content: [], structuredContent: { entries: [] }, isError: false });

  const moving = app.callServerTool(params, { timeout: 100 });
  const move = h.take();
  h.tick(90);
  h.notify("notifications/progress", { progressToken: String(move.id), progress: 1, total: 2 });
  await flush();
  h.tick(20);
  assert.deepEqual(h.messages, [], "progress must extend the request past the original deadline");
  h.reply(move.id, { content: [{ type: "text", text: "done" }] });
  assert.deepEqual(await moving, { content: [{ type: "text", text: "done" }] });

  const pre = AbortSignal.abort("not started");
  await assert.rejects(app.callServerTool(params, { signal: pre }), { code: "REQUEST_TIMEOUT", message: "not started" });
  assert.deepEqual(h.messages, []);
  const active = new AbortController();
  const pending = app.callServerTool(params, { signal: active.signal });
  const aborted = h.take();
  active.abort("stopped");
  await assert.rejects(pending, { code: "REQUEST_TIMEOUT", message: "stopped" });
  const cancel = h.take();
  assert.deepEqual(cancel, notification("notifications/cancelled", { requestId: aborted.id, reason: "stopped" }));
  h.reply(aborted.id, { content: [] }); // A late response must not satisfy another call.

  const expired = app.callServerTool(params, { timeout: 10 });
  const timed = h.take();
  h.tick(10);
  await assert.rejects(expired, { code: "REQUEST_TIMEOUT", message: "Request timed out" });
  const timeout = h.take();
  assert.deepEqual(timeout, notification("notifications/cancelled", {
    requestId: timed.id, reason: "SdkError: Request timed out",
  }));
  await app.close();
  assert.equal(h.timers.size, 0);
  return [sent, result, move, aborted, cancel, timed, timeout];
});

parity("context updates and Antigravity native preview validation match the SDK", async (sdk, h) => {
  const app = new sdk.App(appInfo, {}, { autoResize: false });
  await connect(app, h);
  assert.deepEqual(h.observers, []);
  h.messages.length = 0;
  const params = { content: [{ type: "text", text: "remote path" }] };
  const model = app.updateModelContext(params);
  const context = h.take();
  assert.deepEqual(context, rpc({ id: 1, method: "ui/update-model-context", params }));
  h.reply(context.id, { _meta: { kept: true } });
  assert.deepEqual(await model, { _meta: { kept: true } });
  const rejected = app.updateModelContext(params);
  const invalid = h.take();
  h.reply(invalid.id, { isError: true });
  await assert.rejects(rejected, { code: "INVALID_RESULT" });

  const req = {
    method: "com.google.antigravity/toggle-aux-pane",
    params: { tabType: "fileView", uri: "file:///tmp/example" },
  };
  const schema = z.object({ isError: z.boolean().optional() }).passthrough();
  const validator = sdk === reference ? schema : result => {
    if (result.isError !== undefined && typeof result.isError !== "boolean") throw new Error("Invalid isError");
    return result;
  };
  const preview = app.request(req, validator, { timeout: 6000 });
  const previewRequest = h.take();
  assert.deepEqual(previewRequest, rpc({ id: 3, ...req }));
  h.reply(previewRequest.id, { isError: false, vendorField: "preserved" });
  assert.deepEqual(await preview, { isError: false, vendorField: "preserved" });
  const malformed = app.request(req, validator);
  h.reply(h.take().id, { isError: "false" });
  await assert.rejects(malformed, { code: "INVALID_RESULT" });
  const unsupported = app.request(req, validator, { timeout: 6000 });
  const unsupportedRequest = h.take();
  const error = { code: -32601, message: "Method not found", data: { host: true } };
  h.emit(rpc({ id: unsupportedRequest.id, error }));
  await assert.rejects(unsupported, error);
  const expired = app.request(req, validator, { timeout: 6000 });
  const timed = h.take();
  h.tick(6000);
  await assert.rejects(expired, { code: "REQUEST_TIMEOUT" });
  const timeout = h.take();
  assert.deepEqual(timeout, notification("notifications/cancelled", {
    requestId: timed.id, reason: "SdkError: Request timed out",
  }));
  await app.close();
  return [context, invalid, previewRequest, unsupportedRequest, timed, timeout];
});

parity("host events, async teardown, inbound cancellation, ping and source filtering match the SDK", async (sdk, h) => {
  const app = new sdk.App(appInfo, {}, { autoResize: false });
  const events = [];
  let finish;
  app.ontoolinput = params => events.push(["input", params]);
  app.ontoolresult = result => events.push(["result", result]);
  app.onhostcontextchanged = delta => events.push(["host", delta, app.getHostContext()]);
  app.onteardown = (_params, { mcpReq: { id, signal } }) => {
    events.push(["teardown", id]);
    signal.addEventListener("abort", () => events.push(["cancel", signal.reason]));
    return new Promise(resolve => { finish = resolve; });
  };
  await connect(app, h);
  h.messages.length = 0;
  const input = notification("ui/notifications/tool-input", { arguments: { path: "/tmp" } });
  h.emit(input, { postMessage() {} });
  h.emit({ ...input, jsonrpc: "1.0" });
  h.emit(JSON.stringify(input));
  await flush();
  assert.deepEqual(events, []);
  h.emit(input);
  h.notify("ui/notifications/tool-result", { structuredContent: { view: "explorer" } });
  const delta = { theme: "light", styles: { css: { fonts: "@font-face{}" } } };
  h.notify("ui/notifications/host-context-changed", delta);
  h.notify("ui/notifications/tool-input-partial", { arguments: { ignored: true } });
  await flush();
  assert.deepEqual(events, [
    ["input", input.params],
    ["result", { content: [], structuredContent: { view: "explorer" } }],
    ["host", delta, { ...host.hostContext, ...delta }],
  ]);
  h.emit(rpc({ id: "ping", method: "ping" }));
  h.emit(rpc({ id: "unknown", method: "unknown/method" }));
  h.emit(rpc({ id: "teardown", method: "ui/resource-teardown", params: {} }));
  await flush();
  const prior = h.messages.splice(0).sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(prior, [
    rpc({ id: "ping", result: {} }),
    rpc({ id: "unknown", error: { code: -32601, message: "Method not found" } }),
  ]);
  assert.deepEqual(events.at(-1), ["teardown", "teardown"]);
  finish({});
  await flush();
  const teardown = h.take();
  assert.deepEqual(teardown, rpc({ id: "teardown", result: {} }));
  h.emit(rpc({ id: 7, method: "ui/resource-teardown", params: {} }));
  await flush();
  h.notify("notifications/cancelled", { requestId: 7, reason: "host detached" });
  await flush();
  assert.deepEqual(events.at(-1), ["cancel", "host detached"]);
  finish({});
  await flush();
  assert.deepEqual(h.messages, []);
  await app.close();
  return [events, prior, teardown];
});

test("bridge closes failed initialization and releases timers, observer and listener on close", async t => {
  const h = harness();
  t.after(h.restore);
  const app = new bridge.App(appInfo);
  const bad = app.connect();
  const rejected = assert.rejects(bad, { code: "INVALID_RESULT" });
  h.reply(h.take().id, { ...host, protocolVersion: 3 });
  await rejected;
  assert.deepEqual(h.messages, []);
  h.emit(rpc({ id: "ping", method: "ping" }));
  await flush();
  assert.deepEqual(h.messages, []);
  await connect(app, h);
  h.messages.length = 0;
  assert.equal(h.frames.size, 1);
  const controller = new AbortController();
  const pending = app.callServerTool({ name: "pending" }, { signal: controller.signal });
  const closed = assert.rejects(pending, { code: "CONNECTION_CLOSED" });
  assert.equal(h.take().method, "tools/call");
  app.close();
  await closed;
  assert.equal(h.frames.size, 0);
  assert.equal(h.timers.size, 0);
  assert.deepEqual(h.observers[0].targets, []);
  controller.abort();
  h.emit(rpc({ id: "ping", method: "ping" }));
  await flush();
  assert.deepEqual(h.messages, []);
});

test("closing an initializing connection cannot interrupt an immediate reconnect", async t => {
  const h = harness();
  t.after(h.restore);
  for (const alreadyReplied of [false, true]) {
    const app = new bridge.App(appInfo, {}, { autoResize: false });
    const first = app.connect();
    const firstId = h.take().id;
    const closed = assert.rejects(first, { code: "CONNECTION_CLOSED" });
    if (alreadyReplied) h.reply(firstId, host);
    app.close();
    const second = app.connect();
    const secondId = h.take().id;
    await closed;
    assert.equal(app.getHostVersion(), undefined, "the stale initialization must not commit host state");
    assert.deepEqual(h.messages, []);

    const hostInfo = { name: "new host", version: "2" };
    h.reply(secondId, { ...host, hostInfo });
    await second;
    assert.deepEqual(app.getHostVersion(), hostInfo);
    assert.deepEqual(h.take(), rpc({ method: "ui/notifications/initialized" }));
    app.close();
  }
});

test("noncanonical response IDs and progress tokens cannot alias active requests", async t => {
  const h = harness();
  t.after(h.restore);
  const app = new bridge.App(appInfo, {}, { autoResize: false });
  const connected = app.connect();
  assert.equal(h.take().id, 0);
  for (const id of ["", " ", "00", "+0", "-0", "0.0", "0e0", "0x0", "0\n", -1, Number.MAX_SAFE_INTEGER + 1]) {
    h.reply(id, host);
  }
  await flush();
  assert.deepEqual(h.messages, []);
  h.reply("0", host);
  await connected;
  assert.deepEqual(h.take(), rpc({ method: "ui/notifications/initialized" }));

  const pending = app.callServerTool({ name: "rf_list_dir" }, { timeout: 100 });
  const expired = assert.rejects(pending, { code: "REQUEST_TIMEOUT" });
  const { id } = h.take();
  assert.equal(id, 1);
  h.tick(90);
  for (const progressToken of ["01", "+1", " 1", "1 ", "1\n", "1.0", "1e0", "0x1"]) {
    h.notify("notifications/progress", { progressToken, progress: 1 });
  }
  h.tick(10);
  assert.equal(h.take()?.params.requestId, id, "invalid progress tokens must not extend the deadline");
  await expired;
  assert.equal(h.timers.size, 0);
  app.close();
});

test("pre-aborted and dispatched requests safely format arbitrary abort reasons", async t => {
  const h = harness();
  t.after(h.restore);
  const app = new bridge.App(appInfo, {}, { autoResize: false });
  await connect(app, h);
  h.messages.length = 0;
  const params = { name: "rf_list_dir" };
  const cases = [
    [Symbol("stop"), "Symbol(stop)"],
    [Object.create(null), "Aborted"],
    [new Error("closed"), "closed"],
  ];
  for (const [reason, message] of cases) {
    const expected = { code: "REQUEST_TIMEOUT", message };
    await assert.rejects(app.callServerTool(params, { signal: AbortSignal.abort(reason) }), expected);
    assert.deepEqual(h.messages, []);
    assert.equal(h.timers.size, 0);

    const controller = new AbortController();
    const pending = app.callServerTool(params, { signal: controller.signal });
    const aborted = assert.rejects(pending, expected);
    const { id } = h.take();
    controller.abort(reason);
    assert.deepEqual(h.take(), notification("notifications/cancelled", { requestId: id, reason: message }));
    await aborted;
    assert.equal(h.timers.size, 0);
    h.reply(id, { content: [] });
  }
  app.close();
});
