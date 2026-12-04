import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(new URL("../ui/package.json", import.meta.url));
const { outputFiles: [bundle] } = await require("esbuild").build({
  stdin: {
    contents: 'export { Transfers } from "./transfer"; export { RemoteApi } from "./api";',
    resolveDir: fileURLToPath(new URL("../ui/src/", import.meta.url)),
  },
  bundle: true,
  format: "esm",
  write: false,
});
const { RemoteApi, Transfers } = await import(`data:text/javascript;base64,${Buffer.from(bundle.contents).toString("base64")}`);
const largeSize = 32 * 1024 * 1024;
const file = () => ({
  path: "/remote/file.txt", name: "file.txt", kind: "file", target_kind: null,
  size: 3, mtime_ms: 1000, version: "v1", readable: true,
});

function info(version, size, transfer_id = "") {
  return {
    version, size, transfer_id, mtime_ms: version === "v1" ? 1000 : 2000,
    name: "file.txt", mime_type: "text/plain", chunk_size: 393216, is_archive: false,
  };
}

function inline(version, content) {
  return {
    ...info(version, Buffer.byteLength(content)),
    not_modified: false, eof: true, data_b64: Buffer.from(content).toString("base64"),
  };
}

function harness(t, respond) {
  const calls = [];
  const results = [];
  const transfers = new Transfers(
    { async call(name, args, priority, _signal, onDispatch) {
      calls.push({ name, args, priority });
      onDispatch?.();
      return respond(name, args, priority);
    } },
    () => {},
    (_path, result, metadata) => {
      if (result) results.push(result.outcome);
      if (metadata) {
        // Mirror the panel applying metadata to the existing row entry.
        const { entry, size, mtime_ms, version } = metadata;
        Object.assign(entry, entry.kind === "symlink"
          ? { target_size: size, target_mtime_ms: mtime_ms, target_version: version }
          : { size, mtime_ms, version });
      }
    },
    () => {},
    message => assert.fail(message),
  );
  t.after(() => transfers.dispose());
  return { transfers, calls, results };
}

async function until(condition) {
  for (let i = 0; i < 50 && !condition(); i++) await setImmediate();
  assert.ok(condition(), "transfer did not reach the expected state");
}

test("blocks invalidated and expired drag URLs, then accepts conditional responses", async t => {
  let now = 10_000;
  t.mock.method(Date, "now", () => now);
  const entry = file();
  const replies = [
    inline("v1", "old"),
    { ...info("v1", 3), not_modified: true, eof: true },
    inline("v2", "new bytes"),
  ];
  const { transfers, calls, results } = harness(t, () => replies.shift());
  assert.equal(transfers.prefetch(entry), true);
  await until(() => transfers.dragStatus(entry) === "ready");
  const oldUrl = transfers.dragUrl(entry);
  assert.match(oldUrl, /b2xk$/);

  now += 1499;
  assert.equal(transfers.prefetch(entry, "pointer"), false);
  assert.equal(calls.length, 1);
  transfers.markAllNeedsRevalidate();
  assert.equal(transfers.dragUrl(entry), null);
  assert.equal(transfers.prefetch(entry, "pointer"), true);
  assert.equal(transfers.prefetch(entry, "drag"), true);
  assert.equal(transfers.dragUrl(entry), null);
  await until(() => transfers.dragStatus(entry) === "ready");
  assert.equal(transfers.dragUrl(entry), oldUrl);
  assert.deepEqual(calls[1], {
    name: "rf_download_begin",
    args: { path: entry.path, inline_max_bytes: 384 * 1024, if_version: "v1" },
    priority: "prefetch",
  });

  now += 5000;
  assert.equal(transfers.dragUrl(entry), null);
  assert.equal(transfers.prefetch(entry, "drag"), true);
  await until(() => transfers.dragStatus(entry) === "ready");
  assert.equal(calls[2].args.if_version, "v1");
  assert.equal(entry.size, 9);
  assert.equal(entry.mtime_ms, 2000);
  assert.equal(entry.version, "v2");
  assert.match(transfers.dragUrl(entry), /bmV3IGJ5dGVz$/);
  assert.deepEqual(results, ["ready", "ready"]);

  assert.equal(transfers.dragUrl({ ...entry, version: "v3" }), null);
  assert.equal(transfers.dragUrl(entry), null);
});

test("a two-second-old cache stays draggable on pointerdown, even while hover revalidates", async t => {
  let now = 10_000;
  t.mock.method(Date, "now", () => now);
  const entry = file();
  let reply;
  const { transfers, calls } = harness(t, (_name, args) => args.if_version
    ? new Promise(resolve => { reply = resolve; })
    : inline("v1", "old"));
  transfers.prefetch(entry);
  await until(() => transfers.dragStatus(entry) === "ready");
  const url = transfers.dragUrl(entry);
  assert.ok(url);
  now += 2000;
  assert.equal(transfers.prefetch(entry, "pointer"), false);
  assert.equal(transfers.dragUrl(entry), url);
  assert.equal(calls.length, 1);

  assert.equal(transfers.prefetch(entry), true);
  assert.equal(calls[1].args.if_version, "v1");
  try {
    assert.equal(transfers.prefetch(entry, "pointer"), false);
    assert.equal(transfers.dragUrl(entry), url);
    assert.equal(calls.length, 2);
    now += 3000;
    assert.equal(transfers.dragUrl(entry), null);
  } finally {
    reply({ ...info("v1", 3), not_modified: true, eof: true });
  }
  await until(() => transfers.dragStatus(entry) === "ready");
});

test("focus invalidation discards in-flight prefetch data and closes its session", async t => {
  const entry = file();
  let reply;
  const { transfers, calls } = harness(t, name => {
    if (name === "rf_download_begin") return new Promise(resolve => { reply = resolve; });
    assert.equal(name, "rf_download_finish");
    return { ok: true };
  });
  transfers.prefetch(entry, "pointer");
  transfers.markAllNeedsRevalidate();
  reply(info("v1", 3, "invalidated"));
  await until(() => calls.length === 2);
  assert.equal(calls[1].args.transfer_id, "invalidated");
  assert.equal(transfers.dragUrl(entry), null);
});

test("legacy server rejects if_version once and falls back to newly opened bytes", async t => {
  const entry = { ...file(), kind: "symlink", target_kind: "file", target_version: "v1", target_size: 3 };
  let payload = "old";
  const { transfers, calls } = harness(t, (_name, args) => {
    if (args.if_version) throw new Error("Unexpected argument: if_version");
    return { ...inline(undefined, payload), mtime_ms: undefined, not_modified: undefined };
  });
  transfers.prefetch(entry);
  await until(() => transfers.dragStatus(entry) === "ready");
  transfers.markAllNeedsRevalidate();
  payload = "fresh";
  transfers.prefetch(entry, "drag");
  await until(() => transfers.dragStatus(entry) === "ready");
  assert.deepEqual(calls.map(call => call.args.if_version), [undefined, "v1", undefined]);
  assert.equal(entry.target_size, 5);
  assert.match(transfers.dragUrl(entry), /ZnJlc2g=$/);
});

test("an oversized response drops old bytes and finishes its stream", async t => {
  const entry = file();
  const { transfers, calls, results } = harness(t, (name, args) => {
    if (name === "rf_download_finish") return { ok: true };
    if (args.if_version) return info("v2", largeSize, "oversized");
    return inline("v1", "old");
  });
  transfers.prefetch(entry);
  await until(() => transfers.dragStatus(entry) === "ready");
  transfers.markAllNeedsRevalidate();
  transfers.prefetch(entry, "drag");
  await until(() => results.includes("oversized"));
  assert.equal(transfers.dragStatus(entry), "oversized");
  assert.equal(transfers.dragUrl(entry), null);
  assert.equal(entry.size, largeSize);
  assert.deepEqual(calls.map(call => call.name), ["rf_download_begin", "rf_download_begin", "rf_download_finish"]);
  assert.equal(calls[2].args.transfer_id, "oversized");
});

test("large explicit download waits for the picker and invalidates old drag bytes", async t => {
  const entry = file();
  let chosen;
  const written = [];
  globalThis.window = { showSaveFilePicker: () => new Promise(resolve => { chosen = resolve; }) };
  t.after(() => { delete globalThis.window; });
  const { transfers, calls } = harness(t, (name, _args, priority) => {
    if (name === "rf_download_chunk") {
      return { data_b64: "bmV3", offset: 0, total_size: 3, eof: true, length: 3 };
    }
    if (name === "rf_download_finish") return { ok: true };
    return priority === "prefetch" ? inline("v1", "old") : info("v2", 3, "download");
  });
  transfers.prefetch(entry);
  await until(() => transfers.dragStatus(entry) === "ready");
  transfers.download([{ ...entry, size: largeSize }]);
  await setImmediate();
  assert.equal(typeof chosen, "function");
  assert.equal(calls.length, 1);
  chosen({ createWritable: async () => ({ write: bytes => written.push(Buffer.from(bytes)), close: () => {} }) });
  await until(() => transfers.items[0].status === "done");
  assert.deepEqual(calls[1].args, { path: entry.path });
  assert.equal(Buffer.concat(written).toString(), "new");
  assert.equal(transfers.dragUrl(entry), null);
});

test("an unexpectedly large file is reopened after the picker; cancelling the initial picker opens no session", async t => {
  const entry = file();
  let cancelPicker = false;
  globalThis.window = {
    async showSaveFilePicker() {
      if (cancelPicker) throw new DOMException("Cancelled", "AbortError");
      return { createWritable: async () => ({ close: () => {} }) };
    },
  };
  t.after(() => { delete globalThis.window; });
  let begins = 0;
  const { transfers, calls } = harness(t, name => {
    if (name === "rf_download_finish") return { ok: true };
    assert.equal(name, "rf_download_begin");
    return ++begins === 1 ? info("v1", largeSize, "probe") : info("v2", 0, "download");
  });
  transfers.download([entry]);
  await until(() => transfers.items[0].status === "waiting");
  assert.equal(begins, 1);
  assert.equal(calls[1].args.transfer_id, "probe");
  transfers.items[0].chooseDestination();
  await until(() => transfers.items[0].status === "done");
  assert.equal(begins, 2);
  assert.equal(calls[3].args.transfer_id, "download");

  cancelPicker = true;
  transfers.download([{ ...entry, size: largeSize }]);
  await until(() => transfers.items[1].status === "cancelled");
  assert.equal(begins, 2);
});

test("cancelling a dispatched post-picker file or archive begin closes the returned session", async t => {
  for (const name of ["rf_download_begin", "rf_download_archive_begin"]) {
    await t.test(name, async () => {
      const calls = [];
      let reply;
      let pickerOpened = false;
      let writerOpened = false;
      globalThis.window = { async showSaveFilePicker() {
        pickerOpened = true;
        return { createWritable() { writerOpened = true; } };
      } };
      const api = new RemoteApi({
        callServerTool(request, options) {
          calls.push(request);
          if (request.name === "rf_download_finish") return Promise.resolve({ structuredContent: { ok: true } });
          assert.equal(request.name, name);
          assert.ok(pickerOpened);
          return new Promise((resolve, reject) => {
            reply = resolve;
            options?.signal?.addEventListener("abort", () => reject(options.signal.reason), { once: true });
          });
        },
      });
      const transfers = new Transfers(api, () => {}, () => {}, () => {}, message => assert.fail(message));
      try {
        const entries = name === "rf_download_begin" ? [{ ...file(), size: largeSize }]
          : [file(), { ...file(), path: "/remote/other.txt" }];
        transfers.download(entries, true);
        await until(() => typeof reply === "function");
        transfers.cancel(transfers.items[0].id);
        reply({ structuredContent: info("v2", 3, "cancelled-session") });
        await until(() => transfers.items[0].status === "cancelled");
        assert.deepEqual(calls.map(call => call.name), [name, "rf_download_finish"]);
        assert.equal(calls[1].arguments.transfer_id, "cancelled-session");
        assert.equal(writerOpened, false);
      } finally {
        await transfers.dispose();
        delete globalThis.window;
      }
    });
  }
});
