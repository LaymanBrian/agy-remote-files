export const AGY_AUX_PANE = "com.google.antigravity/toggle-aux-pane";

export interface Location {
  label: string;
  path: string;
}

export interface HostInfo {
  hostname: string;
  username: string;
  platform: string;
  home: string;
  cwd: string;
  roots: Location[];
}

export interface BookmarkItem extends Location {
  exists: boolean;
}

export interface FileEntry {
  name: string;
  path: string;
  kind: "dir" | "file" | "symlink";
  target_kind: "dir" | "file" | "broken" | null;
  size: number;
  mtime_ms: number;
  version?: string;
  target_size?: number;
  target_mtime_ms?: number;
  target_version?: string;
  mode_str: string;
  readable: boolean;
  writable: boolean;
  is_hidden: boolean;
  ext: string;
  mime_type: string;
}

export interface DirListing {
  path: string;
  parent: string | null;
  breadcrumbs: { name: string; path: string }[];
  entries: FileEntry[];
  total_count: number;
  truncated: boolean;
  can_write: boolean;
}

export interface RecentPdfItem {
  path: string;
  name: string;
  exists: boolean;
}

export interface PdfViewerResult {
  view: "pdf";
  host_info: HostInfo;
  entry: FileEntry | null;
  recent_pdfs: RecentPdfItem[];
}

export interface ExplorerResult {
  view: "explorer";
  host_info: HostInfo;
  listing: DirListing;
  bookmarks: BookmarkItem[];
}

export interface DirMatch {
  name: string;
  path: string;
  is_hidden: boolean;
  readable: boolean;
  match_kind: "child" | "exact" | "prefix" | "contains";
}

export interface CompleteDirsResult {
  input: string;
  parent: string | null;
  prefix: string;
  matches: DirMatch[];
  truncated: boolean;
}

export interface SearchResult {
  root: string;
  query: string;
  matches: FileEntry[];
  truncated: boolean;
  elapsed_ms: number;
}

export interface PreviewResult {
  path: string;
  name: string;
  size: number;
  mime_type: string;
  mtime_ms: number;
  preview_kind: "text" | "image" | "binary" | "too_large";
  text?: string;
  data_url?: string;
  truncated: boolean;
  line_count?: number;
  encoding?: string;
}

export interface PdfPageMetric {
  width: number;
  height: number;
}

export interface PdfInfoResult {
  path: string;
  name: string;
  size: number;
  mtime_ms: number;
  page_count: number;
  pages: PdfPageMetric[];
  backend: "pymupdf" | "poppler";
  title: string;
}

export interface PdfPageResult {
  path: string;
  page: number;
  page_count: number;
  width: number;
  height: number;
  mime_type: string;
  data_url: string;
  cached: boolean;
}

export type Conflict = "rename" | "overwrite" | "error";
export type SortBy = "name" | "size" | "mtime" | "kind";
export type SortDir = "asc" | "desc";

export interface ListOptions {
  path?: string;
  show_hidden?: boolean;
  sort_by?: SortBy;
  sort_dir?: SortDir;
  filter?: string;
  limit?: number;
}

export interface PathError {
  path: string;
  error: string;
}

export interface DownloadInfo {
  /** Empty for an inline or not-modified response. */
  transfer_id: string;
  data_b64?: string;
  eof?: true;
  name: string;
  size: number;
  mime_type: string;
  chunk_size: number;
  is_archive: boolean;
  path?: string;
  file_count?: number;
  version?: string;
  mtime_ms?: number;
  not_modified?: boolean;
}

export interface UpdateCheck {
  install_mode: "git_symlink" | "git_direct" | "standalone" | "unsupported";
  status: "up_to_date" | "update_available" | "dirty" | "ahead" | "diverged" | "detached" | "unsupported";
  can_apply: boolean;
  repo: string;
  branch: string;
  local_version: string | null;
  local_sha: string | null;
  local_short_sha: string | null;
  remote_version: string | null;
  remote_sha?: string;
  remote_short_sha?: string;
  commit_message?: string;
  commit_date?: string;
  commit_url?: string;
  summary: string;
}

export interface UpdateResult {
  commit_sha: string;
  changed_files: string[];
  reload_scope: "none" | "ui_only" | "restart_required";
  summary: string;
}

export interface RemoteTools {
  rf_update_check: [Record<string, never>, UpdateCheck];
  rf_update_apply: [{ target_sha: string }, UpdateResult];
  rf_host_info: [Record<string, never>, HostInfo];
  rf_list_dir: [ListOptions, DirListing];
  rf_complete_dirs: [{ input: string; include_hidden?: boolean; limit?: number }, CompleteDirsResult];
  rf_search: [{ root: string; query: string; max_results?: number; show_hidden?: boolean }, SearchResult];
  rf_preview: [{ path: string; max_bytes?: number }, PreviewResult];
  rf_pdf_info: [{ path: string }, PdfInfoResult];
  rf_pdf_page: [{ path: string; page: number; width?: number }, PdfPageResult];
  rf_mkdir: [{ parent_dir: string; name: string }, { ok: true; entry: FileEntry }];
  rf_rename: [{ path: string; new_name: string }, { ok: true; old_path: string; entry: FileEntry }];
  rf_move: [
    { sources: string[]; target_dir: string; conflict?: Conflict },
    { ok: true; moved: { from: string; to: string }[]; errors: PathError[] },
  ];
  rf_delete: [{ paths: string[] }, { ok: true; deleted: string[]; errors: PathError[] }];
  rf_bookmarks: [{ action: "list" | "add" | "remove"; path?: string; label?: string }, { bookmarks: BookmarkItem[] }];
  rf_upload_begin: [
    { target_dir: string; rel_path: string; total_size: number; conflict?: Conflict; mtime_ms?: number },
    { transfer_id: string; final_path: string; final_name: string; chunk_size: number; total_size: number },
  ];
  rf_upload_chunk: [
    { transfer_id: string; offset: number; data_b64: string },
    { transfer_id: string; received_bytes: number; total_size: number },
  ];
  rf_upload_commit: [{ transfer_id: string }, { ok: true; entry: FileEntry }];
  rf_upload_abort: [{ transfer_id: string }, { ok: true; transfer_id: string }];
  rf_download_begin: [{ path: string; inline_max_bytes?: number; if_version?: string }, DownloadInfo];
  rf_download_archive_begin: [{ paths: string[]; archive_name?: string }, DownloadInfo];
  rf_download_chunk: [
    { transfer_id: string; offset: number; length?: number },
    { transfer_id: string; offset: number; length: number; total_size: number; data_b64: string; eof: boolean },
  ];
  rf_download_finish: [{ transfer_id: string }, { ok: true; transfer_id: string }];
}

export function isDirectory(entry: FileEntry): boolean {
  return entry.kind === "dir" || entry.target_kind === "dir";
}

export function isPdf(entry: FileEntry): boolean {
  return entry.mime_type === "application/pdf" || entry.ext === "pdf";
}

export function pathSeparator(path: string): string {
  return /^(?:[a-z]:\\|\\\\)/i.test(path) ? "\\" : "/";
}

export function isWithin(path: string, parent: string): boolean {
  const separator = pathSeparator(parent);
  const prefix = parent.endsWith(separator) ? parent : parent + separator;
  return path === parent || path.startsWith(prefix);
}
