import { App, applyDocumentTheme, applyHostStyleVariables, type McpUiHostContext } from "./mcp_app";
import { errorMessage, RemoteApi, resultError } from "./api";
import { createPdfApi, PdfViewer } from "./pdf";
import {
  canPrefetchDrag, canSaveAs, dragFileSize, manualPrefetchLimit, pickedFiles, readDrop, saveBlob, Transfers,
  type DragFileMetadata, type DragPrefetchResult,
} from "./transfer";
import {
  AGY_AUX_PANE, isDirectory, isPdf, isWithin, pathSeparator, type BookmarkItem, type CompleteDirsResult, type Conflict,
  type DirListing, type DirMatch, type ExplorerResult, type FileEntry, type HostInfo, type PathError,
  type PdfViewerResult, type PreviewResult, type RecentPdfItem, type SearchResult, type SortBy, type SortDir,
  type UpdateCheck, type UpdateResult,
} from "./types";
import "./styles.css";

const app = new App({ name: "agy-remote-files", version: "0.1.0" }, {});
const api = new RemoteApi(app);
const pdfApi = createPdfApi(app, api.scheduler);
const root = document.querySelector<HTMLDivElement>("#app")!;
const remoteDragType = "application/x-agy-remote-paths";
const dragHelp = "拖出到桌面取决于 Electron／Chromium 的 iframe 权限。仍可拖入上传，也可点击下载文件或 ZIP。";
const oversizedDragHint = "文件超过 16 MiB，无法拖出。请直接点击「下载」。";
function agyResult(result: Record<string, unknown>): { isError?: boolean } {
  const { isError, content } = result;
  if ((isError !== undefined && typeof isError !== "boolean") ||
      (content !== undefined && (!Array.isArray(content) || !content.every(item =>
        item && typeof item === "object" && !Array.isArray(item) && typeof item.type === "string" &&
        (item.text === undefined || typeof item.text === "string"))))) {
    throw new Error("Invalid Antigravity preview result");
  }
  return result as { isError?: boolean };
}

root.innerHTML =
  `<header class="app-header">` +
    `<button class="icon-button sidebar-toggle" type="button" data-action="sidebar" title="显示或隐藏侧栏" aria-label="显示或隐藏侧栏" aria-controls="sidebar">☰</button>` +
    `<span class="app-mark" aria-hidden="true"><span class="file-icon folder"></span></span>` +
    `<h1>远程文件</h1>` +
    `<span id="connection" role="status" class="connection"><span></span>正在连接</span>` +
    `<button id="update-open" class="button update-trigger" type="button" data-action="open-update"` +
      ` aria-haspopup="dialog" aria-label="同步更新" title="同步更新" disabled><span aria-hidden="true">↻</span><span class="update-label">同步更新</span></button>` +
  `</header>` +
  `<div class="layout">` +
    `<aside id="sidebar" aria-label="文件位置">` +
      `<div id="host" class="host"></div>` +
      `<section class="side-section">` +
        `<h2>常用位置</h2>` +
        `<div id="locations"></div>` +
      `</section>` +
      `<section class="side-section">` +
        `<div class="side-heading">` +
          `<h2>书签</h2>` +
          `<button class="icon-button" data-action="bookmark" id="pin" aria-label="收藏当前目录" title="收藏当前目录">＋</button>` +
        `</div>` +
        `<div id="bookmarks"></div>` +
      `</section>` +
    `</aside>` +
    `<section class="workbench" aria-label="文件浏览器">` +
      `<div class="navigation">` +
        `<div class="history">` +
          `<button class="icon-button" id="back" data-action="back" title="后退" aria-label="后退">←</button>` +
          `<button class="icon-button" id="forward" data-action="forward" title="前进" aria-label="前进">→</button>` +
          `<button class="icon-button" id="up" data-action="up" title="返回上一级" aria-label="返回上一级">↑</button>` +
          `<button class="icon-button" id="refresh" data-action="refresh" title="刷新" aria-label="刷新">↻</button>` +
        `</div>` +
        `<div class="address" id="address">` +
          `<nav id="breadcrumbs" aria-label="当前路径"></nav>` +
          `<button class="icon-button" data-action="edit-path" id="edit-path" title="编辑路径" aria-label="编辑路径">✎</button>` +
        `</div>` +
        `<form id="address-form" class="address-form" hidden>` +
          `<input id="address-input" role="combobox" aria-autocomplete="list" aria-expanded="false"` +
            ` aria-controls="path-suggestions" aria-label="远程目录路径" placeholder="/path 或 ~/path 或关键词"` +
            ` spellcheck="false" autocomplete="off">` +
          `<button class="icon-button" title="转到路径" aria-label="转到路径">↵</button>` +
          `<button class="icon-button" type="button" data-action="close-path" title="取消编辑路径" aria-label="取消编辑路径">×</button>` +
          `<div id="path-suggestions" class="path-suggestions" role="listbox" aria-label="匹配目录" hidden></div>` +
        `</form>` +
      `</div>` +
      `<div class="toolbar">` +
        `<form id="filter-form" class="filter">` +
          `<span aria-hidden="true">⌕</span>` +
          `<input id="filter" aria-label="筛选当前目录" placeholder="筛选当前目录" autocomplete="off" spellcheck="false">` +
          `<button id="filter-clear" class="icon-button" type="button" data-action="clear-filter" title="清除" aria-label="清除" hidden>×</button>` +
        `</form>` +
        `<button id="search-toggle" data-action="search" class="button" title="在当前目录及其子目录中搜索" aria-pressed="false">递归搜索</button>` +
        `<div class="view-options">` +
          `<label class="switch" title="显示隐藏文件"><input type="checkbox" id="hidden-files"><span>隐藏文件</span></label>` +
          `<label class="switch" id="agy-mode-wrap" title="双击非 PDF 文件时优先使用 Antigravity 原生文件预览（不支持时自动回退到内置预览）"><input type="checkbox" id="agy-preview-mode"><span>AGY 预览</span></label>` +
          `<div class="menu-select" id="sort-select">` +
            `<button type="button" class="button menu-trigger" id="sort" data-action="toggle-menu" data-menu="sort"` +
              ` aria-haspopup="listbox" aria-expanded="false" aria-label="排序方式" title="排序方式">` +
              `<span id="sort-label">名称</span><span class="menu-caret" aria-hidden="true">▾</span>` +
            `</button>` +
            `<div id="sort-menu" class="menu-popover align-end" role="listbox" aria-label="排序方式" hidden>` +
              `<button type="button" class="menu-item" role="option" data-action="pick-sort" data-value="name"><span>名称</span><span class="menu-check" aria-hidden="true">✓</span></button>` +
              `<button type="button" class="menu-item" role="option" data-action="pick-sort" data-value="size"><span>大小</span><span class="menu-check" aria-hidden="true">✓</span></button>` +
              `<button type="button" class="menu-item" role="option" data-action="pick-sort" data-value="mtime"><span>修改时间</span><span class="menu-check" aria-hidden="true">✓</span></button>` +
              `<button type="button" class="menu-item" role="option" data-action="pick-sort" data-value="kind"><span>类型</span><span class="menu-check" aria-hidden="true">✓</span></button>` +
              `<button type="button" class="menu-item" role="option" data-action="pick-sort" data-value="mode"><span>权限</span><span class="menu-check" aria-hidden="true">✓</span></button>` +
            `</div>` +
          `</div>` +
          `<button id="sort-dir" class="icon-button" data-action="sort-dir" aria-label="切换排序方向" title="切换排序方向">↑</button>` +
        `</div>` +
      `</div>` +
      `<div class="toolbar file-toolbar">` +
        `<div class="file-actions">` +
          `<button class="button primary" id="upload" data-action="upload"><span aria-hidden="true">↑</span> 上传文件</button>` +
          `<button class="button" id="upload-folder" data-action="upload-folder">上传文件夹</button>` +
          `<div class="menu-select" id="conflict-select">` +
            `<button type="button" class="button menu-trigger" id="conflict" data-action="toggle-menu" data-menu="conflict"` +
              ` aria-haspopup="listbox" aria-expanded="false" aria-label="上传冲突策略" title="上传冲突策略">` +
              `<span id="conflict-label">冲突时重命名</span><span class="menu-caret" aria-hidden="true">▾</span>` +
            `</button>` +
            `<div id="conflict-menu" class="menu-popover" role="listbox" aria-label="上传冲突策略" hidden>` +
              `<button type="button" class="menu-item" role="option" data-action="pick-conflict" data-value="rename"><span>冲突时重命名</span><span class="menu-check" aria-hidden="true">✓</span></button>` +
              `<button type="button" class="menu-item" role="option" data-action="pick-conflict" data-value="overwrite"><span>冲突时覆盖</span><span class="menu-check" aria-hidden="true">✓</span></button>` +
              `<button type="button" class="menu-item" role="option" data-action="pick-conflict" data-value="error"><span>冲突时报错</span><span class="menu-check" aria-hidden="true">✓</span></button>` +
            `</div>` +
          `</div>` +
          `<button class="button" id="new-folder" data-action="new-folder"><span aria-hidden="true">＋</span> 新建文件夹</button>` +
          `<input id="file-picker" type="file" multiple hidden>` +
          `<input id="folder-picker" type="file" webkitdirectory multiple hidden>` +
        `</div>` +
      `</div>` +
      `<div id="notice" class="notice" role="status" hidden></div>` +
      `<div class="content">` +
        `<div id="files-area" class="files-area" tabindex="0" aria-label="文件列表">` +
          `<table aria-label="远程目录">` +
            `<colgroup><col class="check-col"><col class="name-col"><col class="size-col"><col class="date-col"><col class="mode-col"></colgroup>` +
            `<thead><tr>` +
              `<th scope="col"><input id="select-all" type="checkbox" aria-label="选择全部可见项目"></th>` +
              `<th scope="col" id="head-name"><button data-action="sort" data-sort="name">名称 <span></span></button></th>` +
              `<th scope="col" id="head-size" class="size-cell"><button data-action="sort" data-sort="size">大小 <span></span></button></th>` +
              `<th scope="col" id="head-mtime" class="date-cell"><button data-action="sort" data-sort="mtime">修改时间 <span></span></button></th>` +
              `<th scope="col" id="head-mode" class="mode-cell"><button data-action="sort" data-sort="mode">权限 <span></span></button></th>` +
            `</tr></thead>` +
            `<tbody id="rows"></tbody>` +
          `</table>` +
          `<div id="empty" class="empty-state"></div>` +
        `</div>` +
        `<aside id="preview" class="preview" aria-label="文件预览" hidden></aside>` +
      `</div>` +
      `<div id="drop-overlay" class="drop-overlay" aria-hidden="true" hidden>` +
        `<div><span class="drop-symbol" aria-hidden="true">↑</span><strong>释放以上传到当前目录</strong><span id="drop-path"></span></div>` +
      `</div>` +
      `<div id="selection-actions" class="selection-actions" hidden></div>` +
      `<footer class="status-bar">` +
        `<span id="listing-status" aria-live="polite"></span>` +
        `<button class="icon-button drag-info" aria-label="${dragHelp}" title="${dragHelp}">ⓘ</button>` +
      `</footer>` +
      `<section class="transfers" aria-label="传输队列">` +
        `<div class="transfer-header">` +
          `<button class="transfer-toggle" id="transfer-toggle" data-action="transfers" aria-controls="transfer-list" aria-expanded="false"></button>` +
          `<button class="button quiet" data-action="clear-transfers" id="clear-transfers" hidden>清除已结束</button>` +
        `</div>` +
        `<div class="transfer-list" id="transfer-list" hidden></div>` +
      `</section>` +
    `</section>` +
  `</div>` +
  `<div id="toasts" class="toasts" aria-live="polite" aria-relevant="additions"></div>` +
  `<dialog id="update-dialog" aria-labelledby="update-title">` +
    `<div class="update-body">` +
      `<div class="dialog-heading">` +
        `<h2 id="update-title">同步更新</h2>` +
        `<button id="update-close" class="icon-button" type="button" data-action="close-update" aria-label="关闭" autofocus>×</button>` +
      `</div>` +
      `<p id="update-progress" class="update-progress" role="status" hidden><span class="update-spinner" aria-hidden="true"></span><span id="update-progress-text"></span></p>` +
      `<div id="update-details" hidden>` +
        `<dl class="update-details">` +
          `<dt>安装方式</dt><dd id="update-mode"></dd>` +
          `<dt>本地版本</dt><dd id="update-local"></dd>` +
          `<dt>GitHub 版本</dt><dd id="update-remote"></dd>` +
        `</dl>` +
        `<p id="update-source"></p>` +
        `<p id="update-commit"></p>` +
        `<p id="update-date"></p>` +
        `<span id="update-badge" class="update-badge"></span>` +
      `</div>` +
      `<p id="update-summary" role="status" hidden></p>` +
      `<p id="update-error" class="dialog-error" role="alert" hidden></p>` +
      `<div class="dialog-footer">` +
        `<button id="update-check" class="button" type="button" data-action="check-update">重新检查</button>` +
        `<button id="update-apply" class="button primary" type="button" data-action="apply-update" hidden>立即同步更新</button>` +
      `</div>` +
    `</div>` +
  `</dialog>` +
  `<dialog id="dialog" aria-labelledby="dialog-title">` +
    `<form id="dialog-form">` +
      `<div class="dialog-heading"><h2 id="dialog-title"></h2>` +
        `<button class="icon-button" type="button" data-action="cancel-dialog" title="关闭" aria-label="关闭">×</button>` +
      `</div>` +
      `<p id="dialog-detail"></p>` +
      `<input id="dialog-input" aria-label="新名称" spellcheck="false" autocomplete="off">` +
      `<p id="dialog-error" class="dialog-error" role="alert" hidden></p>` +
      `<div class="dialog-footer">` +
        `<button class="button" type="button" data-action="cancel-dialog">取消</button>` +
        `<button class="button primary" id="dialog-submit">确定</button>` +
      `</div>` +
    `</form>` +
  `</dialog>`;

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const rows = element<HTMLTableSectionElement>("rows");
const filesTable = rows.closest("table")!;
const filterInput = element<HTMLInputElement>("filter");
const addressInput = element<HTMLInputElement>("address-input");
const dialog = element<HTMLDialogElement>("dialog");
const updateDialog = element<HTMLDialogElement>("update-dialog");
const dialogForm = element<HTMLFormElement>("dialog-form");
const dialogInput = element<HTMLInputElement>("dialog-input");
const selectAll = element<HTMLInputElement>("select-all");
const workbench = root.querySelector<HTMLElement>(".workbench")!;
const compact = matchMedia("(max-width: 520px)");
const rowElements = new Map<string, HTMLTableRowElement>();
const selection = new Set<string>();
const history: string[] = [];
const timeFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });
const nameCollator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
const standaloneTheme = matchMedia("(prefers-color-scheme: dark)");

let host: HostInfo | undefined;
let listing: DirListing | undefined;
let bookmarks: BookmarkItem[] = [];
let visible: FileEntry[] = [];
let visibleByPath = new Map<string, FileEntry>();
let historyIndex = -1;
let anchor: string | undefined;
let showHidden = false;
let sortBy: SortBy | "mode" = "name";
let sortDir: SortDir = "asc";
let conflict: Conflict = "rename";
let quickFilter = "";
let searchQuery = "";
let submittedSearch = "";
let searchMode = false;
let searchResult: SearchResult | undefined;
let searchBusy = false;
let searchRun: AbortController | undefined;
let listRun: AbortController | undefined;
let listBusy = false;
interface PathSuggestion {
  path: string;
  label: string;
  badge: string;
  detail?: string;
}
let pathSuggestions: PathSuggestion[] = [];
let pathRemoteMatches: DirMatch[] = [];
let pathRemoteParent: string | null = null;
let pathRemotePrefix = "";
let pathActiveIndex = -1;
let pathCompleteBusy = false;
let pathCompleteRun: AbortController | undefined;
let pathCompleteTimer: number | undefined;
let preview: { entry: FileEntry; data?: PreviewResult; error?: string } | undefined;
let previewRun: AbortController | undefined;
let pdfViewer: PdfViewer | undefined;
let standalonePdf = false;
let recentPdfs: RecentPdfItem[] = [];
let transfersOpen = false;
let refreshTimer: number | undefined;
let lastFocusRefresh = -Infinity;
let focusListingTimer: number | undefined;
let pendingFocusListing: { current: DirListing; next: DirListing; controller: AbortController } | undefined;
const tablePointers = new Set<number>();
let tableClickUntil = 0;
let transferFrame: number | undefined;
let connected = false;
let receivedInitial = false;
let receivedToolInput = false;
let initialPath: string | undefined;
let bootstrapTimer: number | undefined;
let bootstrapRun: AbortController | undefined;
let startupError = "";
let agyUnavailable = false;
let preferAgyPreview = false;
let agyPreviewTouched = false;
let sidebarOverride: boolean | undefined;
let dragMode: "local" | "remote" | undefined;
let dragSources: string[] = [];
let hoverPrefetch: { row: HTMLTableRowElement; timer: number } | undefined;
let selectionPrefetchTimer: number | undefined;
let dropTarget: HTMLElement | undefined;
let moveBusy = false;
let bookmarkBusy = false;
let modalAction: ((value: string) => Promise<void>) | undefined;
const uploadTargets = new Map<string, { path: string; conflict: Conflict }>();

const transfers = new Transfers(api, scheduleTransferRender, updateDragBadge, (target, path) => {
  transfers.invalidate(path);
  if (listing && (listing.path === target || isWithin(path, listing.path))) scheduleRefresh();
}, message => toast(message, "error"));

function escape(value: string | number): string {
  return String(value).replace(/[&<>"'\r]/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "\r": "&#13;",
  })[char]!);
}

function disabled(id: string, value: boolean): void {
  element<HTMLButtonElement>(id).disabled = value;
}

function bytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  return `${(value / 1024 ** 3).toFixed(1)} GB`;
}

function formattedDate(time: number): string {
  return Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? timeFormat.format(time) : "—";
}

function toast(message: string, type: "info" | "error" | "success" = "info"): void {
  const node = document.createElement("div");
  node.className = `toast ${type}`;
  node.textContent = message;
  const container = element("toasts");
  if (container.childElementCount >= 4) container.firstElementChild?.remove();
  container.append(node);
  window.setTimeout(() => node.remove(), type === "error" ? 6500 : 3500);
}

function notifyErrors(ok: string, errors: PathError[]): void {
  if (errors.length) {
    const detail = errors.slice(0, 3).map(item => `${item.path}：${item.error}`).join("\n");
    toast([ok, detail, errors.length > 3 ? `还有 ${errors.length - 3} 项失败` : ""].filter(Boolean).join("\n"), "error");
  } else {
    toast(ok, "success");
  }
}

function applyTheme(context?: McpUiHostContext): void {
  applyDocumentTheme(context?.theme ?? (standaloneTheme.matches ? "dark" : "light"));
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
  updateSidebar();
}

function updateSidebar(): void {
  const open = sidebarOverride ?? !compact.matches;
  root.classList.toggle("sidebar-closed", !open);
  element("sidebar").hidden = !open;
  root.querySelector(".sidebar-toggle")?.setAttribute("aria-expanded", String(open));
}

function supportsAgy(): boolean {
  return connected && !agyUnavailable;
}

function toFileUri(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const prefixed = normalized.startsWith("/") ? normalized : `/${normalized}`;
  return `file://${prefixed.split("/").map((segment, index) => (
    index === 1 && /^[A-Za-z]:$/.test(segment) ? segment : encodeURIComponent(segment)
  )).join("/")}`;
}

function canReference(): boolean {
  return connected && Boolean(app.getHostCapabilities()?.updateModelContext);
}

function renderConnection(): void {
  element<HTMLButtonElement>("update-open").disabled = !connected;
  element("connection").innerHTML = `<span></span>${startupError ? "连接异常" : connected ? "已连接" : "正在连接"}`;
  element("connection").dataset.state = startupError ? "error" : connected ? "ready" : "loading";
}

function setNotice(message = "", kind: "normal" | "error" = "normal"): void {
  const node = element("notice");
  node.hidden = !message;
  node.textContent = message;
  node.dataset.kind = kind;
}

function renderSidebar(): void {
  element("host").innerHTML = host
    ? `<span class="host-icon" aria-hidden="true">▤</span><div><strong title="${escape(`${host.username}@${host.hostname}`)}">${escape(`${host.username}@${host.hostname}`)}</strong><small>${escape(host.platform)}</small></div>`
    : '<span class="host-icon" aria-hidden="true">▤</span><div><strong>远程主机</strong><small>等待连接</small></div>';
  element("locations").innerHTML = (host?.roots ?? []).map(location =>
    locationMarkup(location.path, location.label)).join("");
  element("bookmarks").innerHTML = bookmarks.length ? bookmarks.map(bookmark => `
    <div class="bookmark">
      ${locationMarkup(bookmark.path, bookmark.label, !bookmark.exists)}
      <button class="icon-button remove-bookmark" data-action="remove-bookmark" data-path="${escape(bookmark.path)}"
        title="移除书签" aria-label="移除书签 ${escape(bookmark.label)}" ${bookmarkBusy ? "disabled" : ""}>×</button>
    </div>`).join("") : '<p class="side-empty">尚无书签</p>';
  const pinned = bookmarks.some(bookmark => bookmark.path === listing?.path);
  disabled("pin", !listing || bookmarkBusy || pinned);
  element("pin").title = pinned ? "已收藏当前目录" : "收藏当前目录";
}

function locationMarkup(path: string, label: string, missing = false): string {
  const active = listing?.path === path;
  return `<button class="location${active ? " active" : ""}" data-action="navigate" data-path="${escape(path)}"
    title="${escape(missing ? `${path}（目录不可用）` : path)}" ${active ? 'aria-current="location"' : ""} ${missing ? "disabled" : ""}>
    <span class="file-icon folder" aria-hidden="true"></span><span>${escape(label)}</span>
  </button>`;
}

function renderNavigation(): void {
  disabled("back", historyIndex <= 0);
  disabled("forward", historyIndex >= history.length - 1);
  disabled("up", !listing?.parent);
  disabled("refresh", !connected);
  disabled("edit-path", !connected);
  const crumbs = element("breadcrumbs");
  crumbs.innerHTML = listing
    ? listing.breadcrumbs.map((crumb, i) => `${i ? '<span class="crumb-divider" aria-hidden="true">/</span>' : ""}
      <button data-action="navigate" data-drop-path="${escape(crumb.path)}"
        data-path="${escape(crumb.path)}" title="${escape(crumb.path)}"
        ${i === listing!.breadcrumbs.length - 1 ? 'aria-current="location"' : ""}>${escape(crumb.name)}</button>`).join("")
    : '<span class="address-placeholder">远程路径</span>';
  crumbs.scrollLeft = crumbs.scrollWidth;
}

const sortLabels: Record<SortBy | "mode", string> = {
  name: "名称", size: "大小", mtime: "修改时间", kind: "类型", mode: "权限",
};
const conflictLabels: Record<Conflict, string> = {
  rename: "冲突时重命名", overwrite: "冲突时覆盖", error: "冲突时报错",
};
let openMenu: "sort" | "conflict" | undefined;

function closeMenus(restoreFocus = false): void {
  if (!openMenu) return;
  const previous = openMenu;
  openMenu = undefined;
  for (const name of ["sort", "conflict"] as const) {
    element(`${name}-menu`).hidden = true;
    element(name).setAttribute("aria-expanded", "false");
  }
  if (restoreFocus) element(previous).focus();
}

function toggleMenu(name: "sort" | "conflict"): void {
  const next = openMenu === name ? undefined : name;
  closeMenus();
  if (!next) return;
  openMenu = next;
  const menu = element(`${next}-menu`);
  menu.hidden = false;
  element(next).setAttribute("aria-expanded", "true");
  menu.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus({ preventScroll: true });
}

function syncMenuOptions(name: "sort" | "conflict", current: string): void {
  element(`${name}-label`).textContent = name === "sort"
    ? sortLabels[current as SortBy | "mode"]
    : conflictLabels[current as Conflict];
  element(`${name}-menu`).querySelectorAll<HTMLButtonElement>(".menu-item").forEach(item => {
    const selected = item.dataset.value === current;
    item.classList.toggle("selected", selected);
    item.setAttribute("aria-selected", String(selected));
  });
}

function renderFilters(): void {
  const value = searchMode ? searchQuery : quickFilter;
  if (filterInput.value !== value) filterInput.value = value;
  filterInput.placeholder = searchMode ? "输入名称后按 Enter 搜索" : "筛选当前目录";
  filterInput.setAttribute("aria-label", searchMode ? "递归搜索当前目录" : "筛选当前目录");
  const toggle = element("search-toggle");
  toggle.setAttribute("aria-pressed", String(searchMode));
  toggle.textContent = searchMode ? "退出递归搜索" : "递归搜索";
  element("filter-clear").hidden = !value;
  disabled("search-toggle", !listing);
  const agyWrap = element("agy-mode-wrap");
  agyWrap.hidden = !supportsAgy();
  const agyCheck = element<HTMLInputElement>("agy-preview-mode");
  agyCheck.checked = preferAgyPreview;
  syncMenuOptions("sort", sortBy);
  syncMenuOptions("conflict", conflict);
  element("sort-dir").textContent = sortDir === "asc" ? "↑" : "↓";
  element("sort-dir").title = sortDir === "asc" ? "当前升序，切换为降序" : "当前降序，切换为升序";
  for (const key of ["name", "size", "mtime", "mode"] as const) {
    const th = element("head-" + key);
    th.setAttribute("aria-sort", key === sortBy ? (sortDir === "asc" ? "ascending" : "descending") : "none");
    th.querySelector("span")!.textContent = sortBy === key ? (sortDir === "asc" ? "↑" : "↓") : "";
  }
}

function renderFileActions(): void {
  for (const id of ["upload", "upload-folder", "new-folder", "conflict"]) disabled(id, !listing?.can_write);
}

function fileClass(entry: FileEntry): string {
  if (isDirectory(entry)) return "folder";
  if (entry.mime_type.startsWith("image/")) return "picture";
  if (/zip|tar|gzip|archive/.test(entry.mime_type)) return "archive";
  return "document";
}

function fileButtons(entry: FileEntry): string {
  const display = entry.readable && entry.target_kind !== "broken";
  const folder = isDirectory(entry);
  return `
    ${folder && display ? `<button class="icon-button" data-action="open-dir" title="进入目录" aria-label="进入 ${escape(entry.name)}">→</button>` : ""}
    ${canReference() ? `<button class="icon-button" data-action="reference" title="引用路径到对话" aria-label="引用 ${escape(entry.name)} 到对话">@</button>` : ""}
    <button class="icon-button" data-action="copy-path" title="复制路径" aria-label="复制 ${escape(entry.name)} 路径">⎘</button>
    ${display && !folder && supportsAgy() ? `<button class="icon-button" data-action="agy-open" title="用 AGY 原生预览打开" aria-label="用 AGY 原生预览打开 ${escape(entry.name)}">↗</button>` : ""}
    ${display && !folder ? `<button class="icon-button" data-action="preview" title="内置快速预览" aria-label="内置快速预览 ${escape(entry.name)}">◫</button>` : ""}
    ${display ? `<button class="icon-button" data-action="download" title="${folder ? "下载 ZIP" : "下载"}" aria-label="下载 ${escape(entry.name)}">↓</button>` : ""}
    ${canPrefetchDrag(entry, Infinity) ?
      `<button class="icon-button prefetch-button" data-action="prefetch" title="预载拖出 · ${dragHelp}" aria-label="预载拖出 ${escape(entry.name)}" ${dragFileSize(entry) > manualPrefetchLimit ? "hidden" : ""}>⇱</button>` : ""}`;
}

function renderEntries(): void {
  const source = searchMode ? searchResult?.matches ?? [] : listing?.entries ?? [];
  const query = searchMode ? "" : quickFilter.toLocaleLowerCase();
  visible = source.filter(entry => (!query || entry.name.toLocaleLowerCase().includes(query)) && (showHidden || !entry.is_hidden));
  if (searchMode || sortBy === "mode") {
    visible.sort((a, b) => {
      let difference: number;
      switch (sortBy) {
        case "mtime": difference = (a.target_mtime_ms ?? a.mtime_ms) - (b.target_mtime_ms ?? b.mtime_ms); break;
        case "size": difference = dragFileSize(a) - dragFileSize(b); break;
        case "kind": difference = nameCollator.compare(a.kind, b.kind); break;
        case "mode": difference = nameCollator.compare(a.mode_str, b.mode_str); break;
        default: difference = nameCollator.compare(a.name, b.name);
      }
      return (sortDir === "asc" ? 1 : -1) * (difference || nameCollator.compare(a.name, b.name));
    });
  }
  visibleByPath = new Map(visible.map(entry => [entry.path, entry]));
  for (const path of selection) {
    if (!visibleByPath.has(path)) selection.delete(path);
  }
  if (anchor && !visibleByPath.has(anchor)) anchor = undefined;
  const focused = document.activeElement?.closest<HTMLTableRowElement>("tr[data-path]");
  const focusedPath = focused?.dataset.path;
  const focusedAction = (document.activeElement as HTMLElement | null)?.dataset.action;
  rows.innerHTML = visible.map(entry => {
    const selected = selection.has(entry.path);
    const path = escape(entry.path);
    return `<tr tabindex="0" draggable="true" data-path="${path}" ${selected ? 'class="selected"' : ""}
      ${isDirectory(entry) ? `data-drop-path="${path}"` : ""}>
      <td><input type="checkbox" data-action="check" aria-label="选择 ${escape(entry.name)}" ${selected ? "checked" : ""}></td>
      <td class="name-cell">
        <div class="file-name-line">
          <span class="file-icon ${fileClass(entry)}${entry.kind === "symlink" ? " symlink" : ""}" aria-hidden="true"></span>
          <span class="file-label" title="${path}"><strong>${escape(entry.name)}</strong>${searchMode ? `<small>${path}</small>` : ""}</span>
          ${canPrefetchDrag(entry, Infinity) ? '<span class="drag-badge"></span>' : ""}
          <span class="row-actions">${fileButtons(entry)}</span>
        </div>
      </td>
      <td class="size-cell">${isDirectory(entry) ? "—" : bytes(dragFileSize(entry))}</td>
      <td class="date-cell">${formattedDate(entry.target_mtime_ms ?? entry.mtime_ms)}</td>
      <td class="mode-cell" title="${escape(entry.mode_str)}">${escape(entry.mode_str)}</td>
    </tr>`;
  }).join("");
  rowElements.clear();
  for (const row of rows.rows) {
    const path = row.dataset.path!;
    rowElements.set(path, row);
    updateDragBadge(path);
  }
  if (focusedPath) {
    const row = rowElements.get(focusedPath);
    (row && focusedAction ? row.querySelector<HTMLElement>(`[data-action="${focusedAction}"]`) ?? row : row)?.focus({ preventScroll: true });
  }
  renderEmpty();
  renderSelection();
}

function renderEmpty(): void {
  const empty = element("empty");
  empty.hidden = visible.length > 0;
  if (visible.length) return;
  let title = "此文件夹为空";
  let detail = listing?.can_write ? "将文件拖到此处，或使用上传按钮。" : "";
  if (startupError && !listing) {
    title = "无法打开文件浏览器";
    detail = startupError;
  } else if (listBusy || searchBusy || !listing) {
    title = searchBusy ? "正在搜索…" : "正在加载…";
    detail = "";
  } else if (searchMode || quickFilter) {
    title = searchMode && !searchResult ? "搜索当前目录及其子目录" : "未找到匹配项";
    detail = searchMode && !searchResult ? "输入文件名或文件夹名后按 Enter。" : "试试其他关键词。";
  }
  empty.innerHTML = `<span class="empty-icon" aria-hidden="true"><span class="file-icon folder"></span></span>
    <strong>${escape(title)}</strong>${detail ? `<span>${escape(detail)}</span>` : ""}`;
}

function updateDragBadge(path: string, result?: DragPrefetchResult, metadata?: DragFileMetadata): void {
  const row = rowElements.get(path);
  const entry = visibleByPath.get(path);
  // A listing may have replaced this row's data while the prefetch was in flight.
  if (entry && metadata?.entry === entry) {
    if (entry.kind === "symlink") {
      entry.target_size = metadata.size;
      entry.target_mtime_ms = metadata.mtime_ms ?? entry.target_mtime_ms;
      entry.target_version = metadata.version ?? entry.target_version;
    } else {
      entry.size = metadata.size;
      entry.mtime_ms = metadata.mtime_ms ?? entry.mtime_ms;
      entry.version = metadata.version ?? entry.version;
    }
    const size = row?.querySelector(".size-cell");
    const date = row?.querySelector(".date-cell");
    const button = row?.querySelector<HTMLButtonElement>(".prefetch-button");
    if (size) size.textContent = bytes(dragFileSize(entry));
    if (date) date.textContent = formattedDate(entry.target_mtime_ms ?? entry.mtime_ms);
    if (button) button.hidden = dragFileSize(entry) > manualPrefetchLimit;
  }
  const badge = row?.querySelector<HTMLElement>(".drag-badge");
  if (badge && entry) {
    const status = transfers.dragStatus(entry);
    badge.dataset.state = status ?? "";
    badge.textContent = status === "ready" ? "可拖出" : status === "preparing" ? "准备中" : status === "oversized" ? "超限" : "";
    badge.title = status === "ready" ? dragHelp : status === "preparing" ? "正在准备，完成后可拖出。" :
      status === "oversized" ? oversizedDragHint : "";
  }
  if (result) {
    if (result.outcome === "ready") toast(`「${result.name}」已校验，可以拖出了。`, "success");
    else if (result.outcome === "oversized") {
      toast(metadata && metadata.size <= manualPrefetchLimit ? "已校验文件大小，请再拖一次以准备文件。" : oversizedDragHint);
    }
    else toast(`无法准备「${result.name}」的拖出。请重试或使用「下载」。`, "error");
  }
}

function entriesSelected(): FileEntry[] {
  return Array.from(selection, path => visibleByPath.get(path)).filter((entry): entry is FileEntry => Boolean(entry));
}

function renderSelection(): void {
  selectAll.checked = Boolean(visible.length && selection.size === visible.length);
  selectAll.indeterminate = selection.size > 0 && selection.size < visible.length;
  selectAll.disabled = !visible.length;
  const selected = entriesSelected();
  const toolbar = element("selection-actions");
  toolbar.hidden = !selected.length;
  const canDownload = selected.every(entry => entry.readable && entry.target_kind !== "broken");
  const one = selected.length === 1;
  toolbar.innerHTML = selected.length ? `
    <span class="selected-count">已选 ${selected.length} 项</span>
    <button class="button" data-action="download" ${canDownload ? "" : "disabled"}>下载</button>
    ${canSaveAs() ? `<button class="button" data-action="save-as" ${canDownload ? "" : "disabled"}>另存为</button>` : ""}
    ${one && !isDirectory(selected[0]) && canDownload && supportsAgy() ? '<button class="button" data-action="agy-open">AGY 预览</button>' : ""}
    ${one && !isDirectory(selected[0]) && canDownload ? '<button class="button" data-action="preview">内置预览</button>' : ""}
    ${one ? '<button class="button" data-action="rename">重命名</button>' : ""}
    <button class="button danger-text" data-action="delete">删除</button>
    <button class="button" data-action="copy-path">复制路径</button>
    ${canReference() ? '<button class="button" data-action="reference">引用到对话</button>' : ""}
    <button class="icon-button selection-close" data-action="clear-selection" title="取消选择" aria-label="取消选择">×</button>
  ` : "";
  renderListingStatus();
}

function renderListingStatus(): void {
  const status = element("listing-status");
  if (searchMode) {
    status.textContent = searchBusy ? "正在递归搜索…" : searchResult
      ? `${visible.length} 个搜索结果 · ${searchResult.elapsed_ms} ms${searchResult.truncated ? " · 结果已截断" : ""}`
      : listing?.path ?? "";
  } else if (listing) {
    const count = quickFilter || listing.truncated ? `${visible.length} / ${listing.total_count}` : visible.length;
    status.textContent = `${count} 项${listing.truncated ? " · 列表已截断" : ""}${!listing.can_write ? " · 只读" : ""}${listBusy ? " · 正在加载…" : ""}`;
  } else {
    status.textContent = "";
  }
}

function updateSelection(next: Set<string>, focused?: string): void {
  for (const path of new Set([...selection, ...next])) {
    if (selection.has(path) === next.has(path)) continue;
    const row = rowElements.get(path);
    row?.classList.toggle("selected", next.has(path));
    const check = row?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (check) check.checked = next.has(path);
  }
  selection.clear();
  for (const path of next) selection.add(path);
  if (focused) anchor = focused;
  renderSelection();
  window.clearTimeout(selectionPrefetchTimer);
  if (selection.size === 1) {
    const [entry] = entriesSelected();
    if (entry && canPrefetchDrag(entry, Infinity)) {
      selectionPrefetchTimer = window.setTimeout(() => {
        const current = visibleByPath.get(entry.path);
        if (current && selection.size === 1 && selection.has(entry.path)) transfers.prefetch(current);
      }, 80);
    }
  }
}

function selectEntry(entry: FileEntry, event: MouseEvent | KeyboardEvent, toggle = false): void {
  const next = new Set(event.metaKey || event.ctrlKey || toggle ? selection : []);
  if (event.shiftKey && anchor) {
    const start = visible.findIndex(item => item.path === anchor);
    const end = visible.indexOf(entry);
    if (start !== -1) {
      for (const item of visible.slice(Math.min(start, end), Math.max(start, end) + 1)) next.add(item.path);
      updateSelection(next);
      return;
    }
  }
  if ((toggle || event.metaKey || event.ctrlKey) && next.has(entry.path)) next.delete(entry.path);
  else next.add(entry.path);
  updateSelection(next, entry.path);
}

function clearSearch(keepMode = false): void {
  searchRun?.abort();
  searchBusy = false;
  searchResult = undefined;
  if (!keepMode) {
    searchQuery = "";
    submittedSearch = "";
    searchMode = false;
  }
}

function renderListing(): void {
  renderConnection();
  renderNavigation();
  renderSidebar();
  renderFilters();
  renderFileActions();
  renderEntries();
}

function setListing(next: DirListing, historyMove?: number): void {
  const changed = next.path !== listing?.path;
  listing = next;
  if (historyMove !== undefined) {
    historyIndex = historyMove;
    history[historyIndex] = next.path;
  } else if (history[historyIndex] !== next.path) {
    history.splice(historyIndex + 1, history.length, next.path);
    historyIndex = history.length - 1;
  }
  if (changed) {
    clearSearch();
    quickFilter = "";
    selection.clear();
    anchor = undefined;
    closePreview();
    element("files-area").scrollTop = 0;
  }
  renderListing();
}

function listOptions(path?: string) {
  return {
    path,
    show_hidden: showHidden,
    sort_by: sortBy === "mode" ? "name" as const : sortBy,
    sort_dir: sortBy === "mode" ? "asc" as const : sortDir,
  };
}

async function navigate(path?: string, historyMove?: number): Promise<void> {
  if (!connected) return;
  if (listing && path === listing.path) transfers.markAllNeedsRevalidate();
  listRun?.abort();
  const controller = new AbortController();
  listRun = controller;
  listBusy = true;
  const area = element("files-area");
  area.setAttribute("aria-busy", "true");
  setNotice();
  renderEmpty();
  renderListingStatus();
  try {
    const next = await api.call("rf_list_dir", listOptions(path), "interactive", controller.signal);
    if (controller.signal.aborted) return;
    listBusy = false;
    startupError = "";
    setListing(next, historyMove);
    if (searchMode && submittedSearch) void search(submittedSearch);
  } catch (error) {
    if (controller.signal.aborted) return;
    const message = errorMessage(error);
    if (!listing) {
      startupError = message;
      renderConnection();
    }
    setNotice(message, "error");
  } finally {
    if (listRun === controller) {
      listBusy = false;
      area.removeAttribute("aria-busy");
      renderEmpty();
      renderListingStatus();
    }
  }
}

function scheduleRefresh(): void {
  window.clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(() => {
    if (listing && !listBusy) void navigate(listing.path);
    else if (listing) scheduleRefresh();
  }, 160);
}

function canRefreshOnFocus(): boolean {
  return connected && document.visibilityState === "visible" && !dialog.open && !updateDialog.open &&
    !standalonePdf && !searchMode;
}

function scheduleFocusListing(): void {
  if (!pendingFocusListing) return;
  window.clearTimeout(focusListingTimer);
  focusListingTimer = window.setTimeout(applyFocusListing, Math.max(0, Math.ceil(tableClickUntil - performance.now())));
}

function applyFocusListing(): void {
  const pending = pendingFocusListing;
  if (!pending) return;
  const { current, next, controller } = pending;
  if (controller.signal.aborted || listRun !== controller || listing !== current || !canRefreshOnFocus()) {
    pendingFocusListing = undefined;
    return;
  }
  if (tablePointers.size || dragMode || dragSources.length) return;
  if (performance.now() < tableClickUntil) {
    scheduleFocusListing();
    return;
  }
  pendingFocusListing = undefined;
  const area = element("files-area");
  const { scrollTop, scrollLeft } = area;
  setListing(next);
  area.scrollTop = scrollTop;
  area.scrollLeft = scrollLeft;
}

async function refreshOnFocus(): Promise<void> {
  transfers.markAllNeedsRevalidate();
  const current = listing;
  if (!current || listBusy || !canRefreshOnFocus() || dragMode || dragSources.length ||
      performance.now() - lastFocusRefresh < 3000) return;
  lastFocusRefresh = performance.now();
  const controller = new AbortController();
  listRun = controller;
  listBusy = true;
  try {
    const next = await api.call("rf_list_dir", listOptions(current.path), "interactive", controller.signal);
    if (controller.signal.aborted || listRun !== controller || listing !== current || next.path !== current.path) return;
    pendingFocusListing = { current, next, controller };
    scheduleFocusListing();
  } catch {
    // Keep the current view on a failed background refresh.
  } finally {
    if (listRun === controller) listBusy = false;
  }
}

async function search(value: string): Promise<void> {
  const query = value.trim();
  const path = listing?.path;
  if (!path || !searchMode) return;
  clearSearch(true);
  submittedSearch = query;
  selection.clear();
  anchor = undefined;
  setNotice();
  if (!query) {
    renderEntries();
    return;
  }
  const controller = new AbortController();
  searchRun = controller;
  searchBusy = true;
  element("files-area").scrollTop = 0;
  renderEntries();
  try {
    const result = await api.call("rf_search", {
      root: path, query, show_hidden: showHidden, max_results: 300,
    }, "interactive", controller.signal);
    if (!controller.signal.aborted) searchResult = result;
  } catch (error) {
    if (!controller.signal.aborted) setNotice(errorMessage(error), "error");
  } finally {
    if (!controller.signal.aborted) {
      searchBusy = false;
      renderEntries();
    }
  }
}

function changeSort(next: SortBy | "mode", direction: SortDir): void {
  sortBy = next;
  sortDir = direction;
  renderFilters();
  if (searchMode || sortBy === "mode") renderEntries();
  else if (listing) void navigate(listing.path);
}

function trailingSlash(path: string): string {
  const sep = pathSeparator(path);
  return path.endsWith(sep) ? path : path + sep;
}

function highlightMatch(text: string, needle: string): string {
  if (!needle) return escape(text);
  const idx = text.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase());
  if (idx === -1) return escape(text);
  return `${escape(text.slice(0, idx))}<mark>${escape(text.slice(idx, idx + needle.length))}</mark>${escape(text.slice(idx + needle.length))}`;
}

function collectPathSuggestions(rawInput: string): PathSuggestion[] {
  const query = rawInput.trim();
  const isPathLike = /^(?:\/|~(?:[\\/]|$)|[a-z]:[\\/]|\\\\)/i.test(query);
  const expanded = query.startsWith("~") && host?.home
    ? host.home + query.slice(1)
    : query;
  const queryLower = expanded.toLocaleLowerCase();
  const seen = new Set<string>();
  const remoteItems: PathSuggestion[] = [];
  const quickItems: PathSuggestion[] = [];

  for (const match of pathRemoteMatches) {
    if (seen.has(match.path)) continue;
    seen.add(match.path);
    remoteItems.push({
      path: match.path,
      label: match.name,
      badge: match.is_hidden ? "隐藏目录" : "目录",
      detail: match.path,
    });
  }

  const addQuick = (path: string, label: string, badge: string) => {
    if (!path || seen.has(path)) return;
    if (queryLower) {
      const pathHit = path.toLocaleLowerCase().includes(queryLower);
      const labelHit = label.toLocaleLowerCase().includes(queryLower);
      const tailHit = pathRemotePrefix
        ? path.toLocaleLowerCase().includes(pathRemotePrefix.toLocaleLowerCase())
          || label.toLocaleLowerCase().includes(pathRemotePrefix.toLocaleLowerCase())
        : false;
      if (!pathHit && !labelHit && !tailHit) return;
    }
    seen.add(path);
    quickItems.push({ path, label, badge, detail: path });
  };

  if (!isPathLike && listing) {
    for (const entry of listing.entries) {
      if (isDirectory(entry) && (showHidden || !entry.is_hidden)) {
        addQuick(entry.path, entry.name, "当前子目录");
      }
    }
  }
  for (const bookmark of bookmarks) {
    if (bookmark.exists) addQuick(bookmark.path, bookmark.label, "书签");
  }
  for (const location of host?.roots ?? []) {
    addQuick(location.path, location.label, "常用");
  }
  for (let i = history.length - 1; i >= 0; i--) {
    const item = history[i];
    const parts = item.split(/[\\/]/).filter(Boolean);
    addQuick(item, parts[parts.length - 1] || item, "最近");
  }

  return (isPathLike ? [...remoteItems, ...quickItems] : [...quickItems, ...remoteItems]).slice(0, 40);
}

function renderPathSuggestions(): void {
  const box = element("path-suggestions");
  const form = element("address-form");
  if (form.hidden) {
    box.hidden = true;
    addressInput.setAttribute("aria-expanded", "false");
    return;
  }
  pathSuggestions = collectPathSuggestions(addressInput.value);
  if (pathActiveIndex >= pathSuggestions.length) pathActiveIndex = pathSuggestions.length - 1;
  const query = addressInput.value.trim();
  const highlightNeedle = pathRemotePrefix || (!/^(?:\/|~|[a-z]:[\\/]|\\\\)/i.test(query) ? query : "");
  box.hidden = false;
  addressInput.setAttribute("aria-expanded", "true");
  const listHtml = pathSuggestions.length
    ? pathSuggestions.map((item, index) => {
      const active = index === pathActiveIndex;
      return `<div class="path-option${active ? " active" : ""}" role="option" aria-selected="${active}" data-index="${index}">
        <button type="button" class="path-option-main" data-action="drill-path" data-path="${escape(item.path)}" title="单击展开 ${escape(item.path)} 的子目录">
          <span class="file-icon folder" aria-hidden="true"></span>
          <span class="path-option-text">
            <strong>${highlightMatch(item.label, highlightNeedle)}</strong>
            <small>${highlightMatch(item.detail ?? item.path, highlightNeedle)}</small>
          </span>
          <span class="path-badge">${escape(item.badge)}</span>
        </button>
        <button type="button" class="button path-enter" data-action="pick-path" data-path="${escape(item.path)}"
          title="直接进入 ${escape(item.path)}" aria-label="进入 ${escape(item.label)}">进入</button>
      </div>`;
    }).join("")
    : `<div class="path-suggestions-empty">${pathCompleteBusy ? "正在匹配远端目录…" : pathRemoteParent ? "该目录下没有更多子目录，可点击上方「进入此目录」或按 Enter 直接进入" : "无匹配目录，可直接输入完整路径后按 Enter"}</div>`;
  const parentSep = pathRemoteParent ? pathSeparator(pathRemoteParent) : "/";
  const parentTrimmed = pathRemoteParent && pathRemoteParent.length > 1 ? pathRemoteParent.replace(/[\\/]+$/, "") : pathRemoteParent;
  const parentSlash = parentTrimmed ? parentTrimmed.lastIndexOf(parentSep) : -1;
  const upParent = parentTrimmed && parentSlash >= 0
    ? (parentSlash === 0 ? parentSep : parentTrimmed.slice(0, parentSlash))
    : null;
  const currentBar = pathRemoteParent
    ? `<div class="path-current-bar">
        ${upParent && upParent !== pathRemoteParent ? `<button type="button" class="icon-button" data-action="drill-path" data-path="${escape(upParent)}" title="返回上一级 ${escape(upParent)}" aria-label="返回上一级">↑</button>` : ""}
        <button type="button" class="button primary path-enter-current" data-action="pick-path" data-path="${escape(pathRemoteParent)}" title="进入 ${escape(pathRemoteParent)}">
          <span>↵ 进入此目录</span><small>${escape(pathRemoteParent)}</small>
        </button>
      </div>`
    : "";
  box.innerHTML = `${currentBar}<div class="path-suggestions-list">${listHtml}</div>
    <div class="path-suggestions-hint">${pathCompleteBusy ? "匹配中… · " : ""}单击展开子目录 · 点「进入」或 Enter 跳转 · ↑↓ 选择 · Tab 展开 · Esc 关闭</div>`;
  if (pathActiveIndex >= 0) {
    box.querySelector<HTMLElement>(`.path-option[data-index="${pathActiveIndex}"]`)?.scrollIntoView({ block: "nearest" });
  }
}

function requestPathCompletion(rawInput: string, immediate = false): void {
  window.clearTimeout(pathCompleteTimer);
  pathCompleteRun?.abort();
  const query = rawInput.trim();
  const isPathLike = /^(?:\/|~(?:[\\/]|$)|[a-z]:[\\/]|\\\\)/i.test(query);
  if (!connected || !isPathLike) {
    pathRemoteMatches = [];
    pathRemoteParent = null;
    pathRemotePrefix = "";
    pathCompleteBusy = false;
    renderPathSuggestions();
    return;
  }
  const run = () => {
    const controller = new AbortController();
    pathCompleteRun = controller;
    pathCompleteBusy = true;
    renderPathSuggestions();
    void api.call("rf_complete_dirs", {
      input: query,
      include_hidden: showHidden,
      limit: 40,
    }, "interactive", controller.signal).then((result: CompleteDirsResult) => {
      if (controller.signal.aborted) return;
      pathRemoteMatches = result.matches;
      pathRemoteParent = result.parent;
      pathRemotePrefix = result.prefix;
      pathCompleteBusy = false;
      renderPathSuggestions();
    }).catch(() => {
      if (controller.signal.aborted) return;
      pathRemoteMatches = [];
      pathRemoteParent = null;
      pathRemotePrefix = "";
      pathCompleteBusy = false;
      renderPathSuggestions();
    });
  };
  if (immediate) run();
  else {
    renderPathSuggestions();
    pathCompleteTimer = window.setTimeout(run, 100);
  }
}

function drillIntoSuggestion(path: string): void {
  addressInput.value = trailingSlash(path);
  pathActiveIndex = -1;
  addressInput.focus();
  addressInput.setSelectionRange(addressInput.value.length, addressInput.value.length);
  requestPathCompletion(addressInput.value, true);
}

function editPath(edit = true): void {
  if (edit && !connected) return;
  element("address").hidden = edit;
  element("address-form").hidden = !edit;
  if (!edit) {
    window.clearTimeout(pathCompleteTimer);
    pathCompleteRun?.abort();
    pathCompleteBusy = false;
    pathActiveIndex = -1;
    element("path-suggestions").hidden = true;
    addressInput.setAttribute("aria-expanded", "false");
    return;
  }
  const current = listing?.path ?? initialPath ?? "";
  addressInput.value = current;
  pathActiveIndex = -1;
  addressInput.focus();
  addressInput.select();
  requestPathCompletion(current ? trailingSlash(current) : "/", true);
}

async function updateBookmarks(action: "add" | "remove", path: string): Promise<void> {
  if (bookmarkBusy) return;
  bookmarkBusy = true;
  renderSidebar();
  try {
    bookmarks = (await api.call("rf_bookmarks", { action, path })).bookmarks;
    toast(action === "add" ? "已收藏当前目录" : "已移除书签", "success");
  } catch (error) {
    toast(errorMessage(error), "error");
  } finally {
    bookmarkBusy = false;
    renderSidebar();
  }
}

function renderPreview(): void {
  const drawer = element("preview");
  const showStandaloneEmpty = standalonePdf && !preview;
  drawer.hidden = !preview && !showStandaloneEmpty;
  const pdf = preview && isPdf(preview.entry);
  if (pdf && pdfViewer?.path === preview?.entry.path) {
    drawer.querySelector<HTMLButtonElement>('[data-action="agy-preview"]')!.hidden = !supportsAgy();
    drawer.querySelector<HTMLButtonElement>('[data-action="save-preview-as"]')!.hidden = !canSaveAs();
    return;
  }
  pdfViewer?.dispose();
  pdfViewer = undefined;
  drawer.classList.toggle("preview-fullscreen", Boolean(pdf || showStandaloneEmpty));
  if (showStandaloneEmpty) {
    const recentMarkup = recentPdfs.filter(item => item.exists).map(item =>
      `<button type="button" class="button recent-pdf-item" data-action="open-recent-pdf" data-path="${escape(item.path)}" title="${escape(item.path)}">${escape(item.name)}</button>`
    ).join("");
    drawer.innerHTML = `<div class="drawer-heading">
      <span class="file-icon document" aria-hidden="true"></span>
      <div><h2>PDF 阅读器</h2><small>${escape(host ? `${host.username}@${host.hostname}` : "远端服务器")}</small></div>
      <button class="button" data-action="browse-files">浏览远程文件</button>
    </div>
    <div class="drawer-body pdf-empty-window">
      <strong>尚未选择 PDF 文件</strong>
      <span>你可以点击下方浏览远端目录选择 PDF，或在 Remote Files 中双击任意 PDF 后再打开此独立窗口阅读。</span>
      <div class="pdf-empty-actions">
        <button class="button primary" data-action="browse-files">浏览远程目录选择 PDF</button>
      </div>
      ${recentMarkup ? `<div class="recent-pdfs"><small>最近打开的 PDF</small><div class="recent-pdf-list">${recentMarkup}</div></div>` : ""}
    </div>`;
    return;
  }
  if (!preview) {
    drawer.replaceChildren();
    return;
  }
  const { entry, data, error } = preview;
  let body = pdf ? "" : '<p class="drawer-message" role="status">正在加载预览…</p>';
  if (error) body = `<p class="drawer-message error" role="alert">${escape(error)}</p>`;
  if (data) {
    const metadata = `<dl class="metadata">
      <div><dt>大小</dt><dd>${bytes(data.size)}</dd></div>
      <div><dt>修改时间</dt><dd>${formattedDate(data.mtime_ms)}</dd></div>
      <div><dt>类型</dt><dd>${escape(data.mime_type || "未知")}</dd></div>
      ${data.encoding ? `<div><dt>编码</dt><dd>${escape(data.encoding)}</dd></div>` : ""}
    </dl>`;
    if (data.preview_kind === "text" && data.text !== undefined) {
      const lines = data.text.split(/\r?\n/, 5001);
      const trimmed = lines.length > 5000;
      body = `<div class="preview-meta">${escape(data.encoding ?? "文本")} · ${data.line_count ?? lines.length} 行
        ${data.truncated || trimmed ? " · 预览已截断" : ""}
        <button class="button" data-action="copy-preview">复制文本</button></div>
        <pre class="code-view" tabindex="0" aria-label="文件内容"><code>${lines.slice(0, 5000).map((line, i) =>
          `<span class="code-line"><span class="line-number" aria-hidden="true">${i + 1}</span><span>${escape(line)}</span></span>`).join("")}</code></pre>`;
    } else if (data.preview_kind === "image" && data.data_url &&
      /^data:image\/[a-z\d.+-]+;base64,[a-z\d+/=\r\n]+$/i.test(data.data_url)) {
      body = `<div class="image-view"><img src="${escape(data.data_url)}" alt="${escape(data.name)}"></div>${metadata}`;
    } else {
      body = `<p class="drawer-message">${data.preview_kind === "too_large" ? "文件过大，可下载后查看。" : "此文件类型无法预览。"}</p>${metadata}`;
    }
  }
  const otherRecent = recentPdfs.filter(item => item.exists && item.path !== entry.path).slice(0, 6);
  const recentMenu = pdf && otherRecent.length ? `<div class="menu-select" id="recent-pdf-select">
    <button type="button" class="button menu-trigger" data-action="toggle-recent-pdf" aria-expanded="false">最近 PDF <span class="menu-caret">▾</span></button>
    <div id="recent-pdf-menu" class="menu-popover align-end" role="listbox" hidden>
      ${otherRecent.map(item => `<button type="button" class="menu-item" role="option" data-action="open-recent-pdf" data-path="${escape(item.path)}" title="${escape(item.path)}"><span>${escape(item.name)}</span></button>`).join("")}
    </div>
  </div>` : "";
  drawer.innerHTML = `<div class="drawer-heading">
    ${pdf ? `<button class="button" data-action="${standalonePdf ? "browse-files" : "close-preview"}">← ${standalonePdf ? "浏览文件" : "返回目录"}</button>` : ""}
    <span class="file-icon ${fileClass(entry)}" aria-hidden="true"></span>
    <div><h2 title="${escape(entry.name)}">${escape(entry.name)}</h2><small title="${escape(entry.path)}">${escape(entry.path)}</small></div>
    ${recentMenu}
    ${pdf ? "" : '<button class="icon-button" data-action="close-preview" title="关闭预览" aria-label="关闭预览">×</button>'}
  </div>
  <div class="drawer-body">${body}</div>
  <div class="drawer-footer">
    <button class="button" data-action="download-preview">下载</button>
    <button class="button" data-action="save-preview-as"${canSaveAs() ? "" : " hidden"}>另存为</button>
    <button class="button" data-action="agy-preview"${supportsAgy() ? "" : " hidden"}>AGY 原生预览</button>
  </div>`;
  if (pdf) pdfViewer = new PdfViewer(pdfApi, entry.path, drawer.querySelector<HTMLElement>(".drawer-body")!, drawer, standalonePdf);
}

async function openPreview(entry: FileEntry): Promise<void> {
  if (!entry.readable || entry.target_kind === "broken" || isDirectory(entry)) return;
  if (isPdf(entry) && pdfViewer?.path === entry.path) return;
  previewRun?.abort();
  previewRun = undefined;
  const target: NonNullable<typeof preview> = { entry };
  preview = target;
  renderPreview();
  if (isPdf(entry)) return;
  const controller = new AbortController();
  previewRun = controller;
  try {
    target.data = await api.call("rf_preview", { path: entry.path }, "interactive", controller.signal);
  } catch (error) {
    target.error = errorMessage(error);
  }
  if (preview === target && !controller.signal.aborted) renderPreview();
}

function closePreview(): void {
  previewRun?.abort();
  previewRun = undefined;
  preview = undefined;
  renderPreview();
}

async function copyText(text: string): Promise<void> {
  try {
    if (!navigator.clipboard) throw new Error();
    await navigator.clipboard.writeText(text);
    toast("已复制", "success");
    return;
  } catch {
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const area = document.createElement("textarea");
    area.className = "copy-buffer";
    area.value = text;
    document.body.append(area);
    area.select();
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    } finally {
      area.remove();
    }
    active?.focus();
    if (copied) toast("已复制", "success");
    else {
      openDialog({
        title: "复制", detail: "请手动复制以下内容。", button: "完成", multiline: text,
        action: async () => {},
      });
    }
  }
}

async function referencePaths(entries: FileEntry[]): Promise<void> {
  if (!canReference() || !entries.length) return;
  try {
    const result = await app.updateModelContext({
      content: [{ type: "text", text: `远程主机 ${host?.hostname ?? ""} 中的文件路径：\n${entries.map(entry => entry.path).join("\n")}` }],
    });
    if ("isError" in result && result.isError) throw new Error("主机未接受文件引用。");
    toast("已引用到对话", "success");
  } catch (error) {
    toast(errorMessage(error), "error");
  }
}

async function openInAgy(path: string, fallbackEntry?: FileEntry): Promise<void> {
  if (!supportsAgy()) {
    if (fallbackEntry) void openPreview(fallbackEntry);
    return;
  }
  try {
    const result = await app.request(
      { method: AGY_AUX_PANE, params: { tabType: "fileView", uri: toFileUri(path) } },
      agyResult,
      { timeout: 6000 },
    );
    if (result.isError) {
      if (fallbackEntry) {
        toast("当前视图或路径不支持 AGY 原生预览（需在对话侧栏且位于工作区内），已切换为内置预览。");
        void openPreview(fallbackEntry);
      } else {
        toast("AGY 原生预览未能打开该文件（全屏全局视图无侧栏，或路径不在当前工作区内）。", "error");
      }
    }
  } catch (error) {
    if (typeof error === "object" && error && "code" in error && error.code === -32601) {
      agyUnavailable = true;
      preferAgyPreview = false;
      renderFilters();
      renderEntries();
      renderPreview();
      toast("当前 Antigravity 主机不支持 AGY 原生文件预览。");
      if (fallbackEntry) void openPreview(fallbackEntry);
    } else {
      toast(errorMessage(error), "error");
      if (fallbackEntry) void openPreview(fallbackEntry);
    }
  }
}

function openDialog(options: {
  title: string; detail: string; button: string; value?: string; danger?: boolean;
  multiline?: string; action: (value: string) => Promise<void>;
}): void {
  if (dialog.open) return;
  modalAction = options.action;
  element("dialog-title").textContent = options.title;
  const detail = element("dialog-detail");
  detail.textContent = options.detail;
  dialogInput.hidden = options.value === undefined;
  dialogInput.value = options.value ?? "";
  dialogInput.required = options.value !== undefined;
  element("dialog-error").hidden = true;
  const submit = element<HTMLButtonElement>("dialog-submit");
  submit.textContent = options.button;
  submit.classList.toggle("danger", Boolean(options.danger));
  dialogForm.querySelector("textarea")?.remove();
  if (options.multiline !== undefined) {
    const copy = document.createElement("textarea");
    copy.className = "manual-copy";
    copy.value = options.multiline;
    copy.readOnly = true;
    detail.after(copy);
  }
  dialog.showModal();
  if (!dialogInput.hidden) {
    dialogInput.focus();
    dialogInput.select();
  } else if (options.multiline !== undefined) {
    dialogForm.querySelector("textarea")?.select();
  } else {
    dialogForm.querySelector<HTMLButtonElement>(".dialog-footer [data-action=cancel-dialog]")?.focus();
  }
}

function checkName(value: string): string {
  if (!value.trim() || value === "." || value === ".." || /[/\\]/.test(value)) {
    throw new Error("请输入有效的名称，名称中不能包含路径分隔符。");
  }
  return value;
}

function newFolder(): void {
  if (!listing?.can_write) return;
  const path = listing.path;
  openDialog({
    title: "新建文件夹", detail: path, value: "", button: "创建",
    action: async value => {
      await api.call("rf_mkdir", { parent_dir: path, name: checkName(value) });
      scheduleRefresh();
      toast("已创建文件夹", "success");
    },
  });
}

function renameEntry(entry: FileEntry): void {
  openDialog({
    title: "重命名", detail: entry.path, value: entry.name, button: "重命名",
    action: async value => {
      if (value === entry.name) return;
      const result = await api.call("rf_rename", { path: entry.path, new_name: checkName(value) });
      invalidateAffected([result.old_path, result.entry.path]);
      scheduleRefresh();
      toast("已重命名", "success");
    },
  });
}

function deleteEntries(entries: FileEntry[]): void {
  if (!entries.length) return;
  openDialog({
    title: "删除远程项目", danger: true, button: "删除",
    detail: entries.length === 1
      ? `永久删除「${entries[0].name}」？文件夹中的内容也将删除。`
      : `永久删除选中的 ${entries.length} 项？文件夹中的内容也将删除。`,
    action: async () => {
      const { deleted, errors } = await api.call("rf_delete", { paths: entries.map(entry => entry.path) });
      invalidateAffected(deleted);
      updateSelection(new Set([...selection].filter(path => !deleted.some(removed => isWithin(path, removed)))));
      scheduleRefresh();
      notifyErrors(`已删除 ${deleted.length} 项`, errors);
    },
  });
}

function invalidateAffected(paths: string[]): void {
  for (const path of paths) {
    transfers.invalidate(path);
    if (preview && isWithin(preview.entry.path, path)) closePreview();
  }
}

async function moveEntries(paths: string[], target: string): Promise<void> {
  if (moveBusy) return;
  const sources = Array.from(new Set(paths)).filter(path => !isWithin(target, path) &&
    path.slice(0, path.lastIndexOf(pathSeparator(path)) + 1) !== (target.endsWith(pathSeparator(target)) ? target : target + pathSeparator(target)));
  if (!sources.length) {
    toast("所选项目已经位于此处，或目标位于所选文件夹内。");
    return;
  }
  moveBusy = true;
  try {
    const { moved, errors } = await api.call("rf_move", { sources, target_dir: target, conflict: "rename" });
    invalidateAffected(moved.flatMap(item => [item.from, item.to]));
    updateSelection(new Set([...selection].filter(path => !moved.some(item => isWithin(path, item.from)))));
    scheduleRefresh();
    notifyErrors(`已移动 ${moved.length} 项`, errors);
  } catch (error) {
    toast(errorMessage(error), "error");
  } finally {
    moveBusy = false;
  }
}

function scheduleTransferRender(): void {
  transferFrame ??= requestAnimationFrame(() => {
    transferFrame = undefined;
    renderTransfers();
  });
}

function renderTransfers(): void {
  const isPending = (status: string) => !["done", "failed", "cancelled"].includes(status);
  const pending = transfers.items.filter(item => isPending(item.status));
  const finished = transfers.items.length - pending.length;
  const toggle = element("transfer-toggle");
  toggle.innerHTML = `<span aria-hidden="true">${transfersOpen ? "▾" : "▸"}</span> 传输队列
    ${pending.length ? `<strong>${pending.length} 项进行中</strong>` : finished ? `<small>${finished} 项已结束</small>` : ""}`;
  toggle.setAttribute("aria-expanded", String(transfersOpen));
  element("clear-transfers").hidden = !transfersOpen || !finished;
  const list = element("transfer-list");
  list.hidden = !transfersOpen;
  if (!transfersOpen) return;
  const focus = list.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined;
  const statuses = {
    queued: "排队中", running: "传输中", waiting: "等待保存位置", cancelling: "正在取消", finishing: "正在完成",
    done: "已完成", failed: "失败", cancelled: "已取消",
  };
  list.innerHTML = transfers.items.length ? [...pending, ...transfers.items.filter(item => !isPending(item.status)).reverse()]
    .map(item => {
      const [amount, rate] = item.unit === "folders"
        ? [`${item.done} / ${item.total} 个`, ""]
        : [item.total ? `${bytes(item.done)} / ${bytes(item.total)}` : bytes(item.done), item.speed ? `${bytes(item.speed)}/s` : ""];
      const cancellable = ["queued", "running", "waiting"].includes(item.status);
      const progress = item.total ? Math.min(100, Math.floor(item.done / item.total * 100)) : 0;
      const label = item.status === "running" && item.total ? `${progress}% · ${amount}${rate ? " · " + rate : ""}` : statuses[item.status];
      return `<article class="transfer-item" data-state="${item.status}">
        <span class="transfer-direction" aria-hidden="true">${item.kind === "upload" ? "↑" : "↓"}</span>
        <div class="transfer-copy"><strong title="${escape(item.detail)}">${escape(item.name)}</strong>
          <small>${escape(item.error || label)}</small>
          ${item.status === "running" ? `<progress max="100" ${item.total ? `value="${progress}"` : ""} aria-label="${escape(item.name)} 进度"></progress>` : ""}
        </div>
        ${item.chooseDestination ? `<button class="button" data-action="choose-destination" data-id="${item.id}">选择保存位置</button>` : ""}
        ${cancellable ? `<button class="button" data-action="cancel-transfer" data-id="${item.id}">取消</button>` : ""}
        ${item.url && item.status === "done" ? `<button class="button" data-action="save-local" data-id="${item.id}" title="保存此前下载的副本。若要获取远程最新文件，请点击「下载」。">保存副本</button>` : ""}
      </article>`;
    }).join("") : '<p class="transfer-empty">暂无传输任务</p>';
  if (focus?.dataset.id && focus.dataset.action) {
    (list.querySelector<HTMLElement>(`[data-id="${focus.dataset.id}"][data-action="${focus.dataset.action}"]`) ?? toggle)
      .focus({ preventScroll: true });
  }
}

function download(entries: FileEntry[], saveAs = false): void {
  if (!entries.length || entries.some(entry => !entry.readable || entry.target_kind === "broken")) return;
  transfers.download(entries, saveAs);
  transfersOpen = true;
  renderTransfers();
}

function uploadPicked(input: HTMLInputElement): void {
  const target = uploadTargets.get(input.id);
  uploadTargets.delete(input.id);
  if (target && input.files?.length) {
    transfers.upload(target.path, pickedFiles(input.files), target.conflict);
    transfersOpen = true;
    renderTransfers();
  }
  input.value = "";
}

function openUploadPicker(id: string): void {
  if (!listing?.can_write) return;
  uploadTargets.set(id, { path: listing.path, conflict });
  element<HTMLInputElement>(id).click();
}

function clearDrag(): void {
  if (!dragMode) return;
  dragMode = undefined;
  dropTarget?.classList.remove("drop-target");
  dropTarget = undefined;
  element("drop-overlay").hidden = true;
  workbench.classList.remove("dragging-local");
  scheduleFocusListing();
}

function showDrop(mode: "local" | "remote", target?: HTMLElement): void {
  if (dragMode === mode && dropTarget === target) return;
  clearDrag();
  dragMode = mode;
  dropTarget = target;
  dropTarget?.classList.add("drop-target");
  if (mode === "local") {
    workbench.classList.add("dragging-local");
    if (!target && listing) {
      element("drop-overlay").hidden = false;
      element("drop-path").textContent = listing.path;
    }
  }
}

function localDropTarget(event: DragEvent): HTMLElement | undefined {
  return (event.target as HTMLElement).closest<HTMLTableRowElement>("tr[data-drop-path]") ?? undefined;
}

function remoteDropTarget(event: DragEvent): HTMLElement | undefined {
  const node = (event.target as HTMLElement).closest<HTMLElement>("[data-drop-path]");
  const path = node?.dataset.dropPath;
  if (path && dragSources.some(source => !isWithin(path, source))) return node!;
}

function cancelHoverPrefetch(): void {
  if (!hoverPrefetch) return;
  window.clearTimeout(hoverPrefetch.timer);
  hoverPrefetch = undefined;
}

rows.addEventListener("pointerenter", event => {
  const row = event.target;
  if (!(row instanceof HTMLTableRowElement) || !row.draggable || !event.isPrimary ||
      event.pointerType === "touch" || event.buttons) return;
  cancelHoverPrefetch();
  const path = row.dataset.path;
  const entry = path && visibleByPath.get(path);
  if (!entry || !canPrefetchDrag(entry, Infinity)) return;
  hoverPrefetch = { row, timer: window.setTimeout(() => {
    hoverPrefetch = undefined;
    const current = row.isConnected ? visibleByPath.get(entry.path) : undefined;
    if (current) transfers.prefetch(current);
  }, 80) };
}, true);

rows.addEventListener("pointerleave", event => {
  if (hoverPrefetch?.row === event.target) cancelHoverPrefetch();
}, true);

rows.addEventListener("pointerdown", event => {
  const target = event.target as HTMLElement;
  if (!event.isPrimary || event.button !== 0 || target.closest("button, input")) return;
  const row = target.closest<HTMLTableRowElement>("tr[draggable=true][data-path]");
  const entry = row?.dataset.path ? visibleByPath.get(row.dataset.path) : undefined;
  if (!entry || !canPrefetchDrag(entry, Infinity)) return;
  cancelHoverPrefetch();
  window.clearTimeout(selectionPrefetchTimer);
  transfers.prefetch(entry, "pointer");
});

function requestDragPrefetch(entry: FileEntry, source: "drag" | "manual"): void {
  if (transfers.prefetch(entry, source)) {
    toast("正在校验最新版本… 校验完成后再拖一次即可。");
  } else if (transfers.dragStatus(entry) === "oversized") {
    toast(oversizedDragHint);
  } else if (!transfers.dragStatus(entry)) {
    toast("暂时无法准备拖出，请重试或使用「下载」。");
  }
}

rows.addEventListener("dragstart", event => {
  const target = event.target as HTMLElement;
  const row = target.closest<HTMLTableRowElement>("tr[data-path]");
  const entry = row?.dataset.path ? visibleByPath.get(row.dataset.path) : undefined;
  const data = event.dataTransfer;
  if (!entry || !data || target.closest("button, input")) {
    event.preventDefault();
    return;
  }
  const entries = selection.has(entry.path) ? entriesSelected() : [entry];
  dragSources = entries.map(item => item.path);
  data.setData(remoteDragType, JSON.stringify(dragSources));
  data.setData("text/plain", dragSources.join("\n"));
  data.effectAllowed = "all";
  if (entries.length !== 1 || isDirectory(entry) || !entry.readable || entry.target_kind === "broken") return;
  const url = transfers.dragUrl(entry);
  if (url) {
    data.setData("DownloadURL", url);
  } else {
    requestDragPrefetch(entry, "drag");
  }
});

window.addEventListener("dragend", () => {
  dragSources = [];
  clearDrag();
  scheduleFocusListing();
});
filesTable.addEventListener("pointerdown", event => {
  tablePointers.add(event.pointerId);
}, true);
function releaseTablePointer(event: PointerEvent): void {
  const pressedInTable = tablePointers.delete(event.pointerId);
  const releasedOnRow = event.target instanceof Element && event.target.closest("tr")?.parentElement === rows;
  if (event.type === "pointerup" && (pressedInTable || releasedOnRow)) {
    tableClickUntil = performance.now() + 350;
  }
  scheduleFocusListing();
}
window.addEventListener("pointerup", releaseTablePointer, true);
window.addEventListener("pointercancel", releaseTablePointer, true);
window.addEventListener("blur", () => {
  tablePointers.clear();
  scheduleFocusListing();
});
window.addEventListener("focus", refreshOnFocus);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void refreshOnFocus();
});

workbench.addEventListener("dragover", event => {
  const data = event.dataTransfer;
  if (!data || !listing) return;
  if (dragSources.length && data.types.includes(remoteDragType)) {
    const target = remoteDropTarget(event);
    if (!target) {
      clearDrag();
      return;
    }
    event.preventDefault();
    data.dropEffect = "move";
    showDrop("remote", target);
  } else if (data.types.includes("Files")) {
    const target = localDropTarget(event);
    if (!target && !listing.can_write) {
      clearDrag();
      return;
    }
    event.preventDefault();
    data.dropEffect = "copy";
    showDrop("local", target);
  }
});

workbench.addEventListener("dragleave", event => {
  if (!(event.relatedTarget instanceof Node) || !workbench.contains(event.relatedTarget)) clearDrag();
});

workbench.addEventListener("drop", event => {
  const data = event.dataTransfer;
  clearDrag();
  if (!data || !listing) return;
  if (dragSources.length && data.types.includes(remoteDragType)) {
    event.preventDefault();
    const target = remoteDropTarget(event)?.dataset.dropPath;
    if (target) void moveEntries(dragSources, target);
    dragSources = [];
  } else if (data.types.includes("Files") || data.files.length) {
    event.preventDefault();
    const target = localDropTarget(event)?.dataset.path ?? (listing.can_write ? listing.path : undefined);
    if (!target) {
      toast("目标目录不可写。", "error");
      return;
    }
    const policy = conflict;
    void readDrop(data).then(({ files, emptyFolders }) => {
      if (!files.length && !emptyFolders.length) return;
      transfers.upload(target, files, policy);
      transfers.uploadEmptyFolders(target, emptyFolders);
      transfersOpen = true;
      renderTransfers();
    }).catch(error => toast(errorMessage(error), "error"));
  }
});

window.addEventListener("dragover", event => {
  if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
});
window.addEventListener("drop", event => {
  if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
});

function openEntry(entry: FileEntry): void {
  if (isDirectory(entry)) void navigate(entry.path);
  else if (!isPdf(entry) && preferAgyPreview && supportsAgy()) void openInAgy(entry.path, entry);
  else void openPreview(entry);
}

root.addEventListener("click", event => {
  const target = event.target as HTMLElement;
  const control = target.closest<HTMLButtonElement>("button[data-action]");
  const row = target.closest<HTMLTableRowElement>("tr[data-path]");
  const entry = row?.dataset.path ? visibleByPath.get(row.dataset.path) : undefined;
  if (!control) {
    if (entry) selectEntry(entry, event, target instanceof HTMLInputElement);
    return;
  }
  if (control.disabled) return;
  const action = control.dataset.action;
  const paths = control.dataset.path;
  const selected = entry ? [entry] : entriesSelected();
  const task = transfers.items.find(item => item.id === Number(control.dataset.id));
  switch (action) {
    case "open-update":
      if (!updateDialog.open && !dialog.open) {
        updateDialog.showModal();
        void checkUpdate();
      }
      break;
    case "close-update": if (updateBusy !== "apply") updateDialog.close(); break;
    case "check-update": void checkUpdate(); break;
    case "apply-update": void applyUpdate(); break;
    case "sidebar": sidebarOverride = element("sidebar").hidden; updateSidebar(); break;
    case "back": if (historyIndex > 0) void navigate(history[historyIndex - 1], historyIndex - 1); break;
    case "forward": if (historyIndex + 1 < history.length) void navigate(history[historyIndex + 1], historyIndex + 1); break;
    case "up": if (listing?.parent) void navigate(listing.parent); break;
    case "refresh": if (listing || host) void navigate(listing?.path ?? initialPath); else void bootstrap(); break;
    case "navigate": if (paths) { editPath(false); void navigate(paths); } break;
    case "pick-path": if (paths) { editPath(false); void navigate(paths); } break;
    case "drill-path": if (paths) drillIntoSuggestion(paths); break;
    case "edit-path": editPath(); break;
    case "close-path": editPath(false); break;
    case "search":
      if (searchMode) clearSearch();
      else searchMode = true;
      setNotice();
      renderFilters();
      renderEntries();
      filterInput.focus();
      break;
    case "clear-filter":
      if (searchMode) { searchQuery = ""; void search(""); }
      else { quickFilter = ""; renderEntries(); }
      renderFilters();
      filterInput.focus();
      break;
    case "sort": {
      const next = control.dataset.sort as typeof sortBy;
      changeSort(next, sortBy === next && sortDir === "asc" ? "desc" : "asc");
      break;
    }
    case "toggle-menu": {
      const menu = control.dataset.menu as "sort" | "conflict" | undefined;
      if (menu) toggleMenu(menu);
      break;
    }
    case "pick-sort": {
      const next = control.dataset.value as typeof sortBy | undefined;
      closeMenus(true);
      if (next) changeSort(next, sortDir);
      break;
    }
    case "pick-conflict": {
      const next = control.dataset.value as Conflict | undefined;
      closeMenus(true);
      if (next) {
        conflict = next;
        syncMenuOptions("conflict", conflict);
      }
      break;
    }
    case "sort-dir": changeSort(sortBy, sortDir === "asc" ? "desc" : "asc"); break;
    case "bookmark": if (listing) void updateBookmarks("add", listing.path); break;
    case "remove-bookmark": if (paths) void updateBookmarks("remove", paths); break;
    case "upload": openUploadPicker("file-picker"); break;
    case "upload-folder": openUploadPicker("folder-picker"); break;
    case "new-folder": newFolder(); break;
    case "download": download(selected); break;
    case "open-dir": if (entry && isDirectory(entry)) void navigate(entry.path); break;
    case "clear-selection": updateSelection(new Set()); break;
    case "save-as": download(selected, true); break;
    case "preview": if (selected[0]) void openPreview(selected[0]); break;
    case "prefetch": if (entry) requestDragPrefetch(entry, "manual"); break;
    case "rename": if (selected.length === 1) renameEntry(selected[0]); break;
    case "delete": deleteEntries(selected); break;
    case "copy-path": if (selected.length) void copyText(selected.map(item => item.path).join("\n")); break;
    case "reference": void referencePaths(selected); break;
    case "agy-open": if (selected.length === 1 && !isDirectory(selected[0])) void openInAgy(selected[0].path, selected[0]); break;
    case "agy-preview": if (preview) void openInAgy(preview.entry.path); break;
    case "download-preview": if (preview) download([preview.entry]); break;
    case "save-preview-as": if (preview) download([preview.entry], true); break;
    case "copy-preview": if (preview?.data?.text !== undefined) void copyText(preview.data.text); break;
    case "close-preview": closePreview(); break;
    case "browse-files": {
      standalonePdf = false;
      closePreview();
      if (!listing) {
        receivedInitial = false;
        void bootstrap();
      }
      break;
    }
    case "toggle-recent-pdf": {
      const menu = document.getElementById("recent-pdf-menu");
      if (menu) {
        const nextHidden = !menu.hidden;
        menu.hidden = nextHidden;
        control.setAttribute("aria-expanded", String(!nextHidden));
      }
      break;
    }
    case "open-recent-pdf": {
      if (paths) {
        const name = paths.split(/[\\/]/).filter(Boolean).pop() || paths;
        const synthetic: FileEntry = {
          name, path: paths, kind: "file", target_kind: null, size: 0, mtime_ms: 0,
          mode_str: "-rw-r--r--", readable: true, writable: false, is_hidden: false,
          ext: "pdf", mime_type: "application/pdf",
        };
        void openPreview(synthetic);
      }
      break;
    }
    case "transfers": transfersOpen = !transfersOpen; renderTransfers(); break;
    case "clear-transfers": transfers.clearFinished(); break;
    case "cancel-transfer": if (task) transfers.cancel(task.id); break;
    case "choose-destination": task?.chooseDestination?.(); break;
    case "save-local": if (task?.url) saveBlob(task.url, task.name); break;
    case "cancel-dialog": if (!element<HTMLButtonElement>("dialog-submit").disabled) dialog.close(); break;
  }
});

element("address").addEventListener("dblclick", () => editPath());
element("path-suggestions").addEventListener("mousedown", event => {
  event.preventDefault();
});
element("path-suggestions").addEventListener("mousemove", event => {
  const option = (event.target as HTMLElement).closest<HTMLElement>(".path-option");
  if (!option) return;
  const idx = Number(option.dataset.index);
  if (Number.isInteger(idx) && idx !== pathActiveIndex) {
    pathActiveIndex = idx;
    const box = element("path-suggestions");
    box.querySelectorAll<HTMLElement>(".path-option").forEach((node, i) => {
      node.classList.toggle("active", i === pathActiveIndex);
      node.setAttribute("aria-selected", String(i === pathActiveIndex));
    });
  }
});
element("address-form").addEventListener("submit", event => {
  event.preventDefault();
  if (pathActiveIndex >= 0 && pathSuggestions[pathActiveIndex]) {
    const picked = pathSuggestions[pathActiveIndex].path;
    editPath(false);
    void navigate(picked);
    return;
  }
  const raw = addressInput.value.trim();
  if (/^(?:\/|~(?:[\\/]|$)|[a-z]:[\\/]|\\\\)/i.test(raw)) {
    editPath(false);
    void navigate(raw);
    return;
  }
  if (pathSuggestions.length) {
    const picked = pathSuggestions[0].path;
    editPath(false);
    void navigate(picked);
    return;
  }
  toast("请输入绝对路径（如 /path 或 ~/path），或从下拉列表中选择目录。", "error");
});
addressInput.addEventListener("input", () => {
  pathActiveIndex = -1;
  requestPathCompletion(addressInput.value);
});
addressInput.addEventListener("keydown", event => {
  if (event.key === "Escape") {
    event.preventDefault();
    editPath(false);
    element("edit-path").focus();
  } else if (event.key === "ArrowDown") {
    if (!pathSuggestions.length) return;
    event.preventDefault();
    pathActiveIndex = (pathActiveIndex + 1) % pathSuggestions.length;
    renderPathSuggestions();
  } else if (event.key === "ArrowUp") {
    if (!pathSuggestions.length) return;
    event.preventDefault();
    pathActiveIndex = pathActiveIndex <= 0 ? pathSuggestions.length - 1 : pathActiveIndex - 1;
    renderPathSuggestions();
  } else if (event.key === "Tab") {
    if (!pathSuggestions.length) return;
    event.preventDefault();
    const chosen = pathSuggestions[pathActiveIndex >= 0 ? pathActiveIndex : 0];
    if (chosen) drillIntoSuggestion(chosen.path);
  }
});
document.addEventListener("mousedown", event => {
  const target = event.target as Node;
  const form = element("address-form");
  if (!form.hidden && !form.contains(target)) editPath(false);
  if (openMenu && !element(`${openMenu}-select`).contains(target)) closeMenus();
  const recentBox = document.getElementById("recent-pdf-select");
  const recentMenu = document.getElementById("recent-pdf-menu");
  if (recentMenu && !recentMenu.hidden && recentBox && !recentBox.contains(target)) {
    recentMenu.hidden = true;
    recentBox.querySelector<HTMLElement>('[data-action="toggle-recent-pdf"]')?.setAttribute("aria-expanded", "false");
  }
});
document.addEventListener("keydown", event => {
  if (!openMenu) return;
  const menu = element(`${openMenu}-menu`);
  const items = Array.from(menu.querySelectorAll<HTMLButtonElement>(".menu-item"));
  if (!items.length) return;
  if (event.key === "Escape") {
    event.preventDefault();
    closeMenus(true);
  } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const next = index === -1 ? 0 : (index + delta + items.length) % items.length;
    items[next].focus();
  }
});

rows.addEventListener("dblclick", event => {
  const node = event.target as HTMLElement;
  if (node.closest("button, input")) return;
  const row = node.closest<HTMLTableRowElement>("tr[data-path]");
  const entry = row?.dataset.path ? visibleByPath.get(row.dataset.path) : undefined;
  if (entry) openEntry(entry);
});
rows.addEventListener("keydown", event => {
  if (!(event.target instanceof HTMLTableRowElement)) return;
  const path = event.target.dataset.path;
  const entry = path ? visibleByPath.get(path) : undefined;
  if (!entry) return;
  if (event.key === "Enter") {
    event.preventDefault();
    openEntry(entry);
  } else if (event.key === " ") {
    event.preventDefault();
    selectEntry(entry, event, true);
  } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
    event.preventDefault();
    const next = event.key === "ArrowUp" ? event.target.previousElementSibling : event.target.nextElementSibling;
    if (next instanceof HTMLTableRowElement) next.focus();
  }
});

selectAll.addEventListener("change", () => {
  updateSelection(new Set(selectAll.checked ? visible.map(entry => entry.path) : []));
});
element("filter-form").addEventListener("submit", event => {
  event.preventDefault();
  if (searchMode) void search(filterInput.value);
});
filterInput.addEventListener("input", () => {
  if (searchMode) {
    searchQuery = filterInput.value;
    if (!searchQuery && (searchResult || searchBusy)) void search("");
  } else {
    quickFilter = filterInput.value;
    renderEntries();
  }
  element("filter-clear").hidden = !filterInput.value;
});
element<HTMLInputElement>("hidden-files").addEventListener("change", event => {
  showHidden = (event.target as HTMLInputElement).checked;
  if (listing) void navigate(listing.path);
});
element<HTMLInputElement>("agy-preview-mode").addEventListener("change", event => {
  agyPreviewTouched = true;
  preferAgyPreview = (event.target as HTMLInputElement).checked;
});
for (const id of ["file-picker", "folder-picker"]) {
  const input = element<HTMLInputElement>(id);
  input.addEventListener("change", () => uploadPicked(input));
  input.addEventListener("cancel", () => uploadTargets.delete(id));
}
const updateModes: Record<UpdateCheck["install_mode"], string> = {
  git_direct: "Git 工作区",
  git_symlink: "Git 符号链接",
  standalone: "独立副本",
  unsupported: "不支持",
};
const updateStatuses: Record<UpdateCheck["status"], string> = {
  up_to_date: "已是最新",
  update_available: "有可用更新",
  dirty: "有本地改动",
  ahead: "本地提交领先",
  diverged: "提交已分叉",
  detached: "未检出分支",
  unsupported: "无法同步",
};
let updateCheck: UpdateCheck | undefined;
let updateResult: UpdateResult | undefined;
let updateBusy: "check" | "apply" | undefined;
let pendingUpdateSha: string | undefined;
let updateError = "";

function renderUpdate(): void {
  const check = updateCheck;
  element("update-details").hidden = !check;
  element("update-progress").hidden = !updateBusy;
  element("update-progress-text").textContent = updateBusy === "apply" ? "正在同步，请保持面板打开…" : "正在检查 GitHub…";
  element<HTMLButtonElement>("update-close").disabled = updateBusy === "apply";
  element<HTMLButtonElement>("update-check").disabled = Boolean(updateBusy);
  const apply = element<HTMLButtonElement>("update-apply");
  apply.hidden = !check?.can_apply || Boolean(updateResult) || Boolean(pendingUpdateSha);
  apply.disabled = Boolean(updateBusy);
  const summary = element("update-summary");
  summary.textContent = updateResult?.summary ?? check?.summary ?? "";
  summary.hidden = !summary.textContent;
  const error = element("update-error");
  error.textContent = updateError;
  error.hidden = !updateError;
  if (!check) return;
  const version = (value: string | null, sha?: string | null) => `${value ?? "版本未知"} · ${sha ?? "提交未知"}`;
  element("update-mode").textContent = updateModes[check.install_mode];
  const local = element("update-local");
  local.textContent = version(check.local_version, check.local_short_sha);
  local.title = check.local_sha ?? "";
  const remote = element("update-remote");
  remote.textContent = version(check.remote_version, check.remote_short_sha);
  remote.title = check.remote_sha ?? "";
  element("update-source").textContent = `${check.repo} · ${check.branch}`;
  element("update-commit").textContent = check.commit_message ?? "";
  element("update-date").textContent = check.commit_date ?? "";
  const badge = element("update-badge");
  badge.textContent = updateResult ? "同步完成" : updateStatuses[check.status];
  badge.dataset.status = updateResult ? "up_to_date" : check.status;
}

async function checkUpdate(): Promise<void> {
  if (updateBusy) return;
  updateBusy = "check";
  updateCheck = undefined;
  updateResult = undefined;
  updateError = "";
  renderUpdate();
  try {
    updateCheck = await api.update("rf_update_check", {});
    if (pendingUpdateSha && updateCheck.local_sha === pendingUpdateSha) {
      updateError = "目标提交已安装。如界面或服务仍使用旧版本，请重开面板或刷新 MCP 服务。";
    }
    pendingUpdateSha = undefined;
  } catch (error) {
    updateError = errorMessage(error);
  } finally {
    updateBusy = undefined;
    renderUpdate();
  }
}

async function applyUpdate(): Promise<void> {
  const sha = updateCheck?.remote_sha;
  if (updateBusy || pendingUpdateSha || updateResult || !updateCheck?.can_apply || !sha) return;
  updateBusy = "apply";
  updateError = "";
  renderUpdate();
  try {
    updateResult = await api.update("rf_update_apply", { target_sha: sha });
    if (updateResult.reload_scope === "restart_required" && transfers.items.some(
      item => !["done", "failed", "cancelled"].includes(item.status),
    )) {
      updateResult.summary += " 有传输任务尚未结束，请等待传输完成后再刷新或重启。";
    }
  } catch (error) {
    pendingUpdateSha = sha;
    updateError = `${errorMessage(error)} 请重新检查安装状态后再试。`;
  } finally {
    updateBusy = undefined;
    renderUpdate();
    if (updateDialog.open) element<HTMLButtonElement>("update-check").focus();
  }
}

updateDialog.addEventListener("cancel", event => {
  if (updateBusy === "apply") event.preventDefault();
});
updateDialog.addEventListener("click", event => {
  if (event.target === updateDialog && updateBusy !== "apply") updateDialog.close();
});
updateDialog.addEventListener("close", () => element<HTMLButtonElement>("update-open").focus());

dialog.addEventListener("cancel", event => {
  if (element<HTMLButtonElement>("dialog-submit").disabled) event.preventDefault();
});
dialogForm.addEventListener("submit", event => {
  event.preventDefault();
  const submit = element<HTMLButtonElement>("dialog-submit");
  if (!modalAction || submit.disabled) return;
  const error = element("dialog-error");
  submit.disabled = true;
  error.hidden = true;
  void modalAction(dialogInput.value).then(() => dialog.close()).catch(problem => {
    error.textContent = errorMessage(problem);
    error.hidden = false;
  }).finally(() => { submit.disabled = false; });
});
compact.addEventListener("change", () => {
  sidebarOverride = undefined;
  updateSidebar();
});
standaloneTheme.addEventListener("change", () => applyTheme(app.getHostContext()));

async function bootstrap(): Promise<void> {
  if (bootstrapRun || receivedInitial || !connected) return;
  const controller = new AbortController();
  bootstrapRun = controller;
  const startingListRun = listRun;
  listBusy = true;
  startupError = "";
  renderConnection();
  setNotice();
  renderEmpty();
  try {
    const [hostInfo, directory] = await Promise.all([
      api.call("rf_host_info", {}, "interactive", controller.signal),
      api.call("rf_list_dir", listOptions(initialPath), "interactive", controller.signal),
    ]);
    if (controller.signal.aborted) return;
    host = hostInfo;
    if (listRun === startingListRun) {
      listBusy = false;
      setListing(directory);
    } else {
      renderSidebar();
    }
    void api.call("rf_bookmarks", { action: "list" }, "interactive", controller.signal).then(saved => {
      if (controller.signal.aborted) return;
      bookmarks = saved.bookmarks;
      renderSidebar();
    }).catch(() => {});
  } catch (error) {
    if (!controller.signal.aborted && listRun === startingListRun) {
      startupError = errorMessage(error);
      renderConnection();
      setNotice(startupError, "error");
    }
  } finally {
    if (bootstrapRun === controller) bootstrapRun = undefined;
    if (listRun === startingListRun) {
      listBusy = false;
      renderEmpty();
    }
  }
}

app.ontoolinput = ({ arguments: args }) => {
  receivedToolInput = true;
  if (typeof args?.path === "string") initialPath = args.path;
};
app.ontoolresult = result => {
  window.clearTimeout(bootstrapTimer);
  if (result.isError) {
    if (listing) toast(resultError(result), "error");
    else {
      startupError = resultError(result);
      renderListing();
      setNotice(startupError, "error");
    }
    return;
  }
  const data = result.structuredContent as Partial<ExplorerResult | PdfViewerResult> | undefined;
  if (data?.view === "pdf" && data.host_info) {
    receivedInitial = true;
    standalonePdf = true;
    bootstrapRun?.abort();
    listRun?.abort();
    listBusy = false;
    host = data.host_info;
    recentPdfs = Array.isArray(data.recent_pdfs) ? data.recent_pdfs : [];
    startupError = "";
    setNotice();
    renderConnection();
    renderSidebar();
    if (data.entry) void openPreview(data.entry);
    else {
      preview = undefined;
      renderPreview();
    }
    return;
  }
  if (data?.view !== "explorer" || !data.host_info || !data.listing || !Array.isArray(data.bookmarks)) {
    if (connected && !listing) void bootstrap();
    return;
  }
  receivedInitial = true;
  standalonePdf = false;
  bootstrapRun?.abort();
  listRun?.abort();
  listBusy = false;
  element("files-area").removeAttribute("aria-busy");
  host = data.host_info;
  bookmarks = data.bookmarks;
  startupError = "";
  setNotice();
  setListing(data.listing);
};
app.onhostcontextchanged = context => applyTheme(app.getHostContext() ?? context);
app.onteardown = async () => {
  cancelHoverPrefetch();
  window.clearTimeout(selectionPrefetchTimer);
  window.clearTimeout(bootstrapTimer);
  window.clearTimeout(refreshTimer);
  window.clearTimeout(focusListingTimer);
  pendingFocusListing = undefined;
  window.clearTimeout(pathCompleteTimer);
  bootstrapRun?.abort();
  listRun?.abort();
  pathCompleteRun?.abort();
  searchRun?.abort();
  closePreview();
  await transfers.dispose();
  return {};
};

applyTheme();
renderListing();
renderTransfers();
void app.connect().then(() => {
  connected = true;
  if (!agyPreviewTouched) {
    const caps = app.getHostCapabilities();
    preferAgyPreview = Boolean(caps?.message || caps?.updateModelContext);
  }
  applyTheme(app.getHostContext());
  renderListing();
  if (!receivedInitial && !startupError) {
    bootstrapTimer = window.setTimeout(() => void bootstrap(), receivedToolInput ? 2200 : 600);
  }
}).catch(error => {
  startupError = errorMessage(error);
  renderListing();
  setNotice(startupError, "error");
});
