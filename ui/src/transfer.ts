import { errorMessage, RemoteApi } from "./api";
import { isDirectory, isWithin, pathSeparator, type Conflict, type DownloadInfo, type FileEntry } from "./types";

const MiB = 1024 * 1024;
const streamThreshold = 32 * MiB;
const inlinePrefetchLimit = 384 * 1024;
const dragRevalidationMs = 1500;
const dragFreshWindowMs = 5000;
export const autoPrefetchLimit = 4 * MiB;
export const manualPrefetchLimit = 16 * MiB;

export function dragFileSize(entry: FileEntry): number {
  return entry.target_size ?? entry.size;
}

export function canPrefetchDrag(entry: FileEntry, limit: number): boolean {
  return entry.readable && !isDirectory(entry) && entry.target_kind !== "broken" && dragFileSize(entry) <= limit;
}

export interface LocalFile {
  file: File;
  relativePath: string;
}

export interface LocalDrop {
  files: LocalFile[];
  emptyFolders: string[];
}

export function pickedFiles(files: FileList | File[]): LocalFile[] {
  return Array.from(files, file => ({ file, relativePath: file.webkitRelativePath || file.name }));
}

type DropItemExt = DataTransferItem & {
  getAsFileSystemHandle?: () => Promise<FileSystemHandle | null>;
};

type DirHandleExt = FileSystemDirectoryHandle & {
  values?: () => AsyncIterableIterator<FileSystemHandle>;
};

async function visitHandle(handle: FileSystemHandle, prefix: string, result: LocalDrop): Promise<void> {
  const relativePath = prefix + handle.name;
  if (handle.kind === "file") {
    const file = await (handle as FileSystemFileHandle).getFile();
    result.files.push({ file, relativePath });
    return;
  }
  const values = (handle as DirHandleExt).values?.();
  if (!values) throw new Error("Directory handle iteration unavailable");
  let hadEntries = false;
  for await (const child of values) {
    hadEntries = true;
    await visitHandle(child, relativePath + "/", result);
  }
  if (!hadEntries) result.emptyFolders.push(relativePath);
}

export async function readDrop(transfer: DataTransfer): Promise<LocalDrop> {
  // Capture live drag data synchronously before returning control to the browser.
  const fallbackFiles = Array.from(transfer.files);
  const items = Array.from(transfer.items).filter(item => item.kind === "file");
  if (!items.length) return { files: pickedFiles(fallbackFiles), emptyFolders: [] };

  const captured = items.map(item => {
    const directFile = item.getAsFile();
    let entry: FileSystemEntry | null = null;
    try {
      entry = item.webkitGetAsEntry?.() ?? null;
    } catch {
      entry = null;
    }
    const wantsHandle = Boolean(entry?.isDirectory || !directFile);
    let handlePromise: Promise<FileSystemHandle | null> | undefined;
    if (wantsHandle) {
      const getter = (item as DropItemExt).getAsFileSystemHandle;
      if (typeof getter === "function") {
        try {
          handlePromise = Promise.resolve(getter.call(item)).catch(() => null);
        } catch {
          handlePromise = undefined;
        }
      }
    }
    return { directFile, entry, handlePromise };
  });

  const result: LocalDrop = { files: [], emptyFolders: [] };

  async function visitEntry(entry: FileSystemEntry, prefix: string): Promise<void> {
    const relativePath = prefix + entry.name;
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) =>
        (entry as FileSystemFileEntry).file(resolve, reject));
      result.files.push({ file, relativePath });
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      let hadEntries = false;
      while (true) {
        const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
          reader.readEntries(resolve, reject));
        if (!batch.length) break;
        hadEntries = true;
        for (const child of batch) await visitEntry(child, relativePath + "/");
      }
      if (!hadEntries) result.emptyFolders.push(relativePath);
    }
  }

  let folderError: unknown;
  for (const { directFile, entry, handlePromise } of captured) {
    // Prefer synchronous DataTransfer File objects for regular files to avoid Chromium
    // opaque-origin EncodingError in FileSystemFileEntry.file() (notably on Windows).
    if (!entry?.isDirectory && directFile) {
      result.files.push({
        file: directFile,
        relativePath: directFile.webkitRelativePath || entry?.name || directFile.name,
      });
      continue;
    }
    if (entry?.isDirectory) {
      const snapshot: LocalDrop = { files: [], emptyFolders: [] };
      const handle = handlePromise ? await handlePromise : null;
      if (handle?.kind === "directory") {
        try {
          await visitHandle(handle, "", snapshot);
          result.files.push(...snapshot.files);
          result.emptyFolders.push(...snapshot.emptyFolders);
          continue;
        } catch {
          // Fall through to legacy webkitGetAsEntry traversal.
        }
      }
      try {
        await visitEntry(entry, "");
      } catch (error) {
        folderError ??= error;
      }
      continue;
    }
    if (entry?.isFile) {
      try {
        await visitEntry(entry, "");
        continue;
      } catch {
        const handle = handlePromise ? await handlePromise : null;
        if (handle?.kind === "file") {
          await visitHandle(handle, "", result);
        }
      }
    }
  }

  if (!result.files.length && !result.emptyFolders.length) {
    if (folderError) {
      throw new Error("当前浏览器沙箱限制了直接拖拽文件夹读取，请点击上方「上传文件夹」按钮上传（单文件与多文件拖拽不受影响）。");
    }
    if (fallbackFiles.length) return { files: pickedFiles(fallbackFiles), emptyFolders: [] };
  }
  return result;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

function decodeBase64(data: string): Uint8Array<ArrayBuffer> {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function safeMime(mime: string): string {
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(mime)
    ? mime : "application/octet-stream";
}

function safeName(name: string): string {
  return name.replace(/[<>:"/\\|?*\x00-\x1f\x7f-\x9f]/g, "_").trim().replace(/\.+$/, "") || "download";
}

export function saveBlob(url: string, name: string): void {
  const link = document.createElement("a");
  link.href = url;
  link.download = safeName(name);
  document.body.append(link);
  link.click();
  link.remove();
}

type SavePicker = (options?: { suggestedName?: string }) => Promise<FileSystemFileHandle>;

function savePicker(): SavePicker | undefined {
  const picker = (window as Window & { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
  return typeof picker === "function" ? picker.bind(window) : undefined;
}

export function canSaveAs(): boolean {
  return Boolean(savePicker());
}

async function pickFile(name: string): Promise<FileSystemFileHandle | undefined> {
  try {
    return await savePicker()?.({ suggestedName: safeName(name) });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    // Chromium can expose the picker while forbidding it in a sandboxed frame.
    if (error instanceof DOMException && ["SecurityError", "NotAllowedError", "NotSupportedError"].includes(error.name)) {
      return undefined;
    }
    throw error;
  }
}

type TransferStatus = "queued" | "running" | "waiting" | "cancelling" | "finishing" | "done" | "failed" | "cancelled";

export interface TransferItem {
  id: number;
  kind: "upload" | "download";
  name: string;
  detail: string;
  status: TransferStatus;
  done: number;
  total: number;
  speed: number;
  unit?: "folders";
  error?: string;
  url?: string;
  chooseDestination?: () => void;
}

interface Task {
  item: TransferItem;
  controller: AbortController;
  run: () => Promise<void>;
}

export interface DragFileMetadata {
  entry: FileEntry;
  version?: string;
  size: number;
  mtime_ms?: number;
}

interface CachedDragFile extends DragFileMetadata {
  verifiedAt: number;
  cost: number;
}

interface CachedFile extends CachedDragFile {
  name: string;
  mime: string;
  blobUrl?: string;
  dataUrl?: string;
}

type DragCacheEntry = CachedFile | (CachedDragFile & { oversized: true });
type PrefetchSource = "speculative" | "manual" | "pointer" | "drag";
type PrefetchOutcome = "ready" | "failed" | "oversized";
export interface DragPrefetchResult {
  name: string;
  outcome: PrefetchOutcome;
}

const prefetchPriority: Record<PrefetchSource, number> = { speculative: 0, manual: 1, pointer: 2, drag: 3 };

interface PrefetchJob {
  entry: FileEntry;
  controller: AbortController;
  source: PrefetchSource;
  manual: boolean;
  started: boolean;
}

function sameDragVersion(a: FileEntry, b: FileEntry): boolean {
  return a.path === b.path && a.kind === b.kind && a.target_kind === b.target_kind &&
    a.size === b.size && a.mtime_ms === b.mtime_ms &&
    a.target_size === b.target_size && a.target_mtime_ms === b.target_mtime_ms &&
    dragVersion(a) === dragVersion(b);
}

function dragVersion(entry: FileEntry): string | undefined {
  return entry.target_version ?? entry.version;
}

function cacheMatches(cached: DragCacheEntry, entry: FileEntry): boolean {
  if (cached.entry.kind !== entry.kind || cached.entry.target_kind !== entry.target_kind) return false;
  const version = dragVersion(entry);
  if (version !== undefined && cached.version !== undefined) return cached.version === version;
  return cached.size === dragFileSize(entry) && cached.mtime_ms === (entry.target_mtime_ms ?? entry.mtime_ms);
}

function recentlyVerified(cached: DragCacheEntry, maxAge: number): boolean {
  return cached.verifiedAt !== 0 && Date.now() - cached.verifiedAt < maxAge;
}

type PickerResult = { handle?: FileSystemFileHandle; error?: unknown };

export class Transfers {
  readonly items: TransferItem[] = [];
  private sequence = 0;
  private readonly queue: Task[] = [];
  private readonly running = new Map<number, Task>();
  private readonly cache = new Map<string, DragCacheEntry>();
  private readonly pending = new Map<string, PrefetchJob>();
  private activePrefetch?: PrefetchJob;
  private prefetchTask?: Promise<void>;
  private inlinePrefetch = true;
  private conditionalPrefetch = true;
  private cacheBytes = 0;
  private closed = false;

  constructor(
    private readonly api: RemoteApi,
    private readonly onChange: () => void,
    private readonly onPrefetchChange: (path: string, result?: DragPrefetchResult, metadata?: DragFileMetadata) => void,
    private readonly onUpload: (target: string, writtenPath: string) => void,
    private readonly onError: (message: string) => void,
  ) {}

  upload(target: string, files: LocalFile[], conflict: Conflict): void {
    for (const { file, relativePath } of files) {
      this.enqueue("upload", relativePath, target, file.size, async (item, signal) => {
        let transferId: string | undefined;
        try {
          const info = await this.api.call("rf_upload_begin", {
            target_dir: target, rel_path: relativePath, total_size: file.size,
            conflict, mtime_ms: file.lastModified,
          }, "transfer", signal);
          transferId = info.transfer_id;
          signal.throwIfAborted();
          if (!Number.isSafeInteger(info.chunk_size) || info.chunk_size < 1) throw new Error("上传分块大小无效。");
          const start = performance.now();
          for (let offset = 0; offset < file.size;) {
            const end = Math.min(offset + info.chunk_size, file.size);
            const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
            const ack = await this.api.call("rf_upload_chunk", {
              transfer_id: transferId, offset, data_b64: encodeBase64(bytes),
            }, "transfer", signal);
            signal.throwIfAborted();
            if (ack.received_bytes !== end) throw new Error("服务器确认的上传字节数不一致。");
            offset = end;
            this.progress(item, offset, start);
          }
          item.status = "finishing";
          this.onChange();
          const { entry } = await this.api.call("rf_upload_commit", { transfer_id: transferId });
          transferId = undefined;
          this.onUpload(target, entry.path);
        } finally {
          if (transferId !== undefined) {
            await this.release(this.api.call("rf_upload_abort", { transfer_id: transferId }));
          }
        }
      });
    }
  }

  uploadEmptyFolders(target: string, folders: string[]): void {
    if (!folders.length) return;
    const known = new Map([["", target]]);
    this.enqueue("upload", "空文件夹", target, folders.length, async (item, signal) => {
      const start = performance.now();
      let firstFailure: unknown;
      for (const folder of folders) {
        try {
          let parent = target;
          let relative = "";
          for (const name of folder.split("/")) {
            relative = relative ? relative + "/" + name : name;
            const cached = known.get(relative);
            if (cached) {
              parent = cached;
              continue;
            }
            try {
              const { entry } = await this.api.call("rf_mkdir", { parent_dir: parent, name }, "transfer", signal);
              parent = entry.path;
              this.onUpload(target, parent);
            } catch (error) {
              signal.throwIfAborted();
              const separator = pathSeparator(parent);
              const path = parent.endsWith(separator) ? parent + name : parent + separator + name;
              parent = await this.api.call("rf_list_dir", { path, limit: 1 }, "transfer", signal)
                .then(listing => listing.path, () => { throw error; });
            }
            known.set(relative, parent);
          }
        } catch (error) {
          signal.throwIfAborted();
          firstFailure ??= error;
        }
        this.progress(item, item.done + 1, start);
      }
      if (firstFailure) throw firstFailure;
    }, "folders");
  }

  download(entries: FileEntry[], saveAs = false): void {
    if (!entries.length || this.closed) return;
    const first = entries[0];
    const archive = entries.length > 1 || isDirectory(first);
    const name = entries.length > 1 ? "remote-files.zip" : first.name + (archive ? ".zip" : "");
    const total = archive ? 0 : dragFileSize(first);
    // Invoke the first picker from the initiating click while activation is live.
    const initialPicker = canSaveAs() && (saveAs || total >= streamThreshold)
      ? pickFile(name).then<PickerResult, PickerResult>(handle => ({ handle }), error => ({ error }))
      : undefined;
    this.enqueue("download", name, archive ? "ZIP" : first.path, total, async (item, signal) => {
      let handle: FileSystemFileHandle | undefined;
      if (initialPicker) {
        const picked = await this.withAbort(initialPicker, signal);
        if (picked.error) throw picked.error;
        handle = picked.handle;
      }
      const begin = () => archive
        ? this.api.call("rf_download_archive_begin", {
          paths: entries.map(entry => entry.path),
        }, "transfer", signal)
        : this.api.call("rf_download_begin", { path: first.path }, "transfer", signal);
      let info = await begin();
      let writer: FileSystemWritableFileStream | undefined;
      try {
        signal.throwIfAborted();
        if (archive) {
          for (const entry of entries) this.invalidate(entry.path);
        } else {
          this.observeDownload(first, info);
        }
        item.total = info.size;
        if (!handle) item.name = info.name;
        if (!initialPicker && info.size >= streamThreshold && canSaveAs()) {
          if (!archive) {
            const transferId = info.transfer_id;
            info = { ...info, transfer_id: "" };
            await this.finishDownload(transferId);
          }
          handle = await this.chooseDestination(item, signal);
          if (!archive) {
            info = await begin();
            signal.throwIfAborted();
            this.observeDownload(first, info);
            item.total = info.size;
          }
        }
        if (handle) writer = await handle.createWritable();
        const parts: BlobPart[] = [];
        const start = performance.now();
        await this.readChunks(info, signal, async bytes => {
          if (writer) await writer.write(bytes);
          else parts.push(bytes);
          this.progress(item, item.done + bytes.byteLength, start);
        });
        signal.throwIfAborted();
        item.status = "finishing";
        this.onChange();
        if (writer) {
          await writer.close();
          writer = undefined;
        } else {
          item.url = URL.createObjectURL(new Blob(parts, { type: safeMime(info.mime_type) }));
          saveBlob(item.url, item.name);
        }
      } finally {
        if (writer) await this.release(writer.abort());
        if (info.transfer_id) await this.finishDownload(info.transfer_id);
      }
    });
  }

  cancel(id: number): void {
    const running = this.running.get(id);
    if (running && running.item.status !== "finishing" && !running.controller.signal.aborted) {
      running.item.status = "cancelling";
      running.controller.abort();
      this.onChange();
    }
    const index = this.queue.findIndex(task => task.item.id === id);
    if (index !== -1) {
      const [task] = this.queue.splice(index, 1);
      task.controller.abort();
      task.item.status = "cancelled";
      this.prune();
      this.onChange();
    }
  }

  clearFinished(): void {
    this.prune(0);
    this.onChange();
  }

  dragStatus(entry: FileEntry): "ready" | "preparing" | "oversized" | undefined {
    if (!canPrefetchDrag(entry, Infinity)) return;
    const cached = this.cache.get(entry.path);
    if (cached && cacheMatches(cached, entry) && recentlyVerified(cached, dragFreshWindowMs)) {
      return "oversized" in cached ? "oversized" : "ready";
    }
    const pending = this.pending.get(entry.path);
    if (pending && sameDragVersion(pending.entry, entry)) return "preparing";
    if (dragFileSize(entry) > manualPrefetchLimit) return "oversized";
  }

  dragUrl(entry: FileEntry): string | null {
    const cached = this.cache.get(entry.path);
    if (!cached) return null;
    if (!cacheMatches(cached, entry)) {
      this.evict(entry.path);
      return null;
    }
    if ("oversized" in cached || !canPrefetchDrag(entry, Infinity) || !recentlyVerified(cached, dragFreshWindowMs)) return null;
    this.cache.delete(entry.path);
    this.cache.set(entry.path, cached);
    return `${cached.mime}:${safeName(cached.name)}:${cached.dataUrl ?? cached.blobUrl}`;
  }

  prefetch(entry: FileEntry, source: PrefetchSource = "speculative"): boolean {
    const explicit = source === "drag" || source === "manual";
    if (this.closed || !canPrefetchDrag(entry, Infinity)) return false;
    let cached = this.cache.get(entry.path);
    if (cached && !cacheMatches(cached, entry)) {
      this.evict(entry.path);
      cached = undefined;
    }
    const maxAge = source === "pointer" || source === "drag" ? dragFreshWindowMs : dragRevalidationMs;
    if (cached && recentlyVerified(cached, maxAge)) return false;
    if (!cached && !explicit && dragFileSize(entry) > autoPrefetchLimit) return false;
    const current = this.pending.get(entry.path);
    const matching = current && sameDragVersion(current.entry, entry) ? current : undefined;
    const priority = prefetchPriority[source];
    for (const job of this.pending.values()) {
      if (job === matching) continue;
      if (job === current) {
        this.cancelPrefetch(job);
        continue;
      }
      const replaces = source !== "manual" && source === job.source && (source !== "drag" || !job.started);
      const preempts = job === this.activePrefetch && !job.manual && job.source !== "drag" &&
        priority > prefetchPriority[job.source];
      if (replaces || preempts) {
        // A manual request still owns its place after the pointer or drag moves to another row.
        if (job.manual) job.source = "manual";
        else this.cancelPrefetch(job);
      }
      if (job === this.activePrefetch && job.manual && !job.started && priority > prefetchPriority[job.source]) {
        // Yield a begin still queued in the RPC scheduler without dropping the manual request.
        this.pending.set(job.entry.path, { ...job, controller: new AbortController() });
        job.controller.abort();
      }
    }
    if (matching) {
      const alreadyExplicit = matching.manual || matching.source === "drag";
      if (source === "manual") matching.manual = true;
      if (priority > prefetchPriority[matching.source]) matching.source = source;
      return explicit && !alreadyExplicit;
    }
    if (this.pending.size >= 32) {
      const oldest = [...this.pending.values()].find(job => !job.started && prefetchPriority[job.source] < priority);
      if (!oldest) return false;
      this.cancelPrefetch(oldest);
    }
    this.pending.set(entry.path, { entry, controller: new AbortController(), source, manual: source === "manual", started: false });
    this.onPrefetchChange(entry.path);
    if (!this.activePrefetch) this.prefetchTask = this.drainPrefetch();
    return true;
  }

  private cancelPrefetch(job: PrefetchJob): void {
    this.pending.delete(job.entry.path);
    job.controller.abort();
    this.onPrefetchChange(job.entry.path);
  }

  markAllNeedsRevalidate(): void {
    for (const cached of this.cache.values()) cached.verifiedAt = 0;
    // Discard any result from a read that may have started before the invalidation.
    for (const job of this.pending.values()) this.cancelPrefetch(job);
    for (const path of this.cache.keys()) this.onPrefetchChange(path);
  }

  private observeDownload(entry: FileEntry, info: DownloadInfo): void {
    const pending = this.pending.get(entry.path);
    if (pending) this.cancelPrefetch(pending);
    const cached = this.cache.get(entry.path);
    if (cached && (!info.version || cached.version !== info.version)) this.evict(entry.path);
    this.onPrefetchChange(entry.path, undefined, { entry, version: info.version, size: info.size, mtime_ms: info.mtime_ms });
  }

  invalidate(path: string): void {
    const affected = (entry: FileEntry) => entry.kind === "symlink" || isWithin(entry.path, path);
    for (const job of this.pending.values()) {
      if (affected(job.entry)) this.cancelPrefetch(job);
    }
    for (const cached of this.cache.values()) {
      if (affected(cached.entry)) this.evict(cached.entry.path);
    }
  }

  async dispose(): Promise<void> {
    this.closed = true;
    for (const { controller } of this.pending.values()) controller.abort();
    this.pending.clear();
    for (const key of this.cache.keys()) this.evict(key);
    for (const { item } of [...this.queue, ...this.running.values()]) this.cancel(item.id);
    this.clearFinished();
    // Running tasks already own their cleanup. Wait for queue notifications to settle.
    if (this.running.size) await this.whenIdle();
    await this.prefetchTask;
  }

  private idle?: () => void;

  private whenIdle(): Promise<void> {
    return new Promise(resolve => { this.idle = resolve; });
  }

  private enqueue(
    kind: TransferItem["kind"], name: string, detail: string, total: number,
    action: (item: TransferItem, signal: AbortSignal) => Promise<void>,
    unit?: TransferItem["unit"],
  ): void {
    if (this.closed) return;
    const item: TransferItem = { id: ++this.sequence, kind, name, detail, total, unit, status: "queued", done: 0, speed: 0 };
    const controller = new AbortController();
    this.items.push(item);
    this.queue.push({ item, controller, run: () => action(item, controller.signal) });
    this.pump();
    this.onChange();
  }

  private pump(): void {
    while (!this.closed && this.running.size < 2) {
      const task = this.queue.shift();
      if (!task) break;
      this.running.set(task.item.id, task);
      task.item.status = "running";
      void this.run(task);
    }
  }

  private async run({ item, controller, run }: Task): Promise<void> {
    try {
      await run();
      item.status = "done";
    } catch (error) {
      const cancelled = controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError");
      item.status = cancelled ? "cancelled" : "failed";
      if (!cancelled) item.error = errorMessage(error);
    } finally {
      this.running.delete(item.id);
      if (this.running.size === 0) this.idle?.();
      this.prune(this.closed ? 0 : 32);
      this.pump();
      this.onChange();
    }
  }

  private prune(keep = 32): void {
    let retained = 0;
    for (let i = this.items.length - 1; i >= 0; i--) {
      const item = this.items[i];
      if (!["done", "failed", "cancelled"].includes(item.status)) continue;
      if (retained++ < keep) continue;
      if (item.url) URL.revokeObjectURL(item.url);
      this.items.splice(i, 1);
    }
  }

  private progress(item: TransferItem, bytes: number, start: number): void {
    item.done = bytes;
    item.speed = bytes / Math.max((performance.now() - start) / 1000, 0.1);
    this.onChange();
  }

  private async release(cleanup: Promise<unknown>): Promise<void> {
    try {
      await cleanup;
    } catch (error) {
      if (!this.closed) this.onError(errorMessage(error));
    }
  }

  private finishDownload(transferId: string): Promise<void> {
    return this.release(this.api.call("rf_download_finish", { transfer_id: transferId }).catch(error => {
      // The server already closes a stream whose file changed during a read.
      if (errorMessage(error) !== `Unknown or expired transfer: ${transferId}`) throw error;
    }));
  }

  private async readChunks(
    info: DownloadInfo, signal: AbortSignal, consume: (bytes: Uint8Array<ArrayBuffer>) => void | Promise<void>,
    priority: "transfer" | "prefetch" = "transfer",
  ): Promise<void> {
    if (!Number.isSafeInteger(info.size) || info.size < 0 ||
        !Number.isSafeInteger(info.chunk_size) || info.chunk_size < 1) throw new Error("下载大小或分块大小无效。");
    for (let offset = 0; offset < info.size;) {
      const length = Math.min(info.chunk_size, info.size - offset);
      const result = await this.api.call("rf_download_chunk", {
        transfer_id: info.transfer_id, offset, length,
      }, priority, signal);
      signal.throwIfAborted();
      const bytes = decodeBase64(result.data_b64);
      const end = offset + bytes.length;
      if (result.offset !== offset || result.total_size !== info.size || result.length !== bytes.length ||
          !bytes.length || bytes.length > length || result.eof !== (end === info.size)) {
        throw new Error("服务器返回的下载分块不完整。");
      }
      await consume(bytes);
      offset = end;
    }
  }

  private async chooseDestination(item: TransferItem, signal: AbortSignal): Promise<FileSystemFileHandle | undefined> {
    item.status = "waiting";
    try {
      const choice = new Promise<FileSystemFileHandle | undefined>((resolve, reject) => {
        item.chooseDestination = () => {
          item.chooseDestination = undefined;
          this.onChange();
          void pickFile(item.name).then(resolve, reject);
        };
      });
      this.onChange();
      return await this.withAbort(choice, signal);
    } finally {
      if (!signal.aborted) item.status = "running";
      item.chooseDestination = undefined;
      this.onChange();
    }
  }

  private withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
  }

  private async drainPrefetch(): Promise<void> {
    try {
      while (this.pending.size && !this.closed) {
        let job: PrefetchJob | undefined;
        for (const candidate of this.pending.values()) {
          if (!job || prefetchPriority[candidate.source] > prefetchPriority[job.source]) job = candidate;
        }
        if (!job) break;
        this.activePrefetch = job;
        const { entry, controller } = job;
        const signal = controller.signal;
        let outcome: PrefetchOutcome = "failed";
        let metadata: DragFileMetadata | undefined;
        const cached = this.cache.get(entry.path);
        try {
          const info = await this.beginPrefetch(job, cached?.version);
          try {
            signal.throwIfAborted();
            if (!Number.isSafeInteger(info.size) || info.size < 0) throw new Error("下载大小无效。");
            if (info.not_modified) {
              if (!cached || this.cache.get(entry.path) !== cached || !info.version || info.version !== cached.version ||
                  info.transfer_id !== "" || info.eof !== true || info.data_b64 !== undefined || info.size !== cached.size) {
                throw new Error("下载版本校验响应无效。");
              }
              cached.verifiedAt = Date.now();
              metadata = cached;
              outcome = "oversized" in cached ? "oversized" : "ready";
              continue;
            }
            if (cached && (cached.size !== info.size || (info.version && info.version !== cached.version))) {
              cached.verifiedAt = 0;
            }
            const opened: DragFileMetadata = {
              entry, version: info.version ?? dragVersion(entry), size: info.size,
              mtime_ms: info.mtime_ms ?? entry.target_mtime_ms ?? entry.mtime_ms,
            };
            const limit = this.explicitPrefetch(job) || (cached && !("oversized" in cached))
              ? manualPrefetchLimit : autoPrefetchLimit;
            if (info.size > limit) {
              if (info.size > manualPrefetchLimit) {
                this.putCache({ ...opened, oversized: true, cost: 0, verifiedAt: Date.now() });
              } else {
                this.evict(entry.path);
              }
              metadata = opened;
              outcome = "oversized";
              continue;
            }
            const mime = safeMime(info.mime_type);
            let dataUrl: string | undefined;
            let blob: Blob | undefined;
            if (info.data_b64 !== undefined) {
              if (info.transfer_id !== "" || info.eof !== true || info.size > inlinePrefetchLimit ||
                  decodeBase64(info.data_b64).byteLength !== info.size) throw new Error("内联下载响应无效。");
              dataUrl = `data:${mime};base64,${info.data_b64}`;
            } else {
              if (!info.transfer_id) throw new Error("下载会话无效。");
              const parts: BlobPart[] = [];
              await this.readChunks(info, signal, bytes => { parts.push(bytes); }, "prefetch");
              blob = new Blob(parts, { type: mime });
              if (info.size <= 2 * MiB) {
                dataUrl = `data:${mime};base64,${encodeBase64(new Uint8Array(await blob.arrayBuffer()))}`;
              }
            }
            signal.throwIfAborted();
            this.putCache({
              ...opened, name: info.name, mime, dataUrl, blobUrl: blob && !dataUrl ? URL.createObjectURL(blob) : undefined,
              cost: (dataUrl?.length ?? info.size) + 1024,
              verifiedAt: Date.now(),
            });
            metadata = opened;
            outcome = "ready";
          } finally {
            if (info.transfer_id) {
              await this.api.call("rf_download_finish", { transfer_id: info.transfer_id }, "prefetch");
            }
          }
        } catch {
          // Only explicit preparation reports errors.
        } finally {
          if (this.pending.get(entry.path) === job) {
            this.pending.delete(entry.path);
            const result = this.explicitPrefetch(job) ? { name: entry.name, outcome } : undefined;
            this.onPrefetchChange(entry.path, result, metadata && { ...metadata, entry });
          }
        }
      }
    } finally {
      this.activePrefetch = undefined;
    }
  }

  private explicitPrefetch(job: PrefetchJob): boolean {
    return job.manual || job.source === "drag";
  }

  private async beginPrefetch(job: PrefetchJob, version?: string): Promise<DownloadInfo> {
    const { entry: { path }, controller: { signal } } = job;
    const onDispatch = () => { job.started = true; };
    for (;;) {
      const args = {
        path,
        ...(this.inlinePrefetch ? { inline_max_bytes: inlinePrefetchLimit } : {}),
        ...(this.conditionalPrefetch && version !== undefined ? { if_version: version } : {}),
      };
      try {
        return await this.api.call("rf_download_begin", args, "prefetch", signal, onDispatch);
      } catch (error) {
        if (signal.aborted) throw error;
        const message = errorMessage(error);
        if (args.if_version !== undefined && /Unexpected argument:\s*if_version\b/i.test(message)) {
          this.conditionalPrefetch = false;
        } else if (args.inline_max_bytes !== undefined && /Unexpected argument:\s*inline_max_bytes\b/i.test(message)) {
          this.inlinePrefetch = false;
        } else {
          throw error;
        }
      }
    }
  }

  private putCache(cached: DragCacheEntry): void {
    const path = cached.entry.path;
    this.evict(path);
    this.cache.set(path, cached);
    this.cacheBytes += cached.cost;
    while (this.cacheBytes > 32 * MiB || this.cache.size > 128) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.evict(oldest);
    }
  }

  private evict(path: string): void {
    const cached = this.cache.get(path);
    if (!cached) return;
    this.cache.delete(path);
    this.cacheBytes -= cached.cost;
    if ("blobUrl" in cached && cached.blobUrl) URL.revokeObjectURL(cached.blobUrl);
    this.onPrefetchChange(path);
  }
}
