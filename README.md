# Remote Files for Antigravity (`agy-remote-files`)

An Antigravity MCP App plugin that lets you browse remote server directories, preview code/images/PDFs, and upload or download files & folders (including drag-and-drop) directly inside Antigravity — reusing Antigravity's existing remote connection with zero extra SSH config or open ports.

## Features

- **Remote Directory Browser**: Fast directory listing, sorting (name/size/mtime/kind/mode), hidden-file toggle, quick filter, recursive remote search, persistent bookmarks, and active/recent AGY project shortcuts (via MCP `roots/list` + `SessionStart` hook).
- **Interactive Path Jump**: Click `✎` or double-click the breadcrumb bar to match remote directories (`/` and `~/...`), bookmarks, and recent locations; click any folder to expand its subdirectories step-by-step and enter with one click or `Enter`.
- **Upload (Files & Folders)**:
  - Drag-and-drop local files and folders into the current directory or onto any subfolder row (Windows/macOS/Linux compatible, with automatic fallback from legacy `webkitGetAsEntry` to `DataTransferItem.getAsFile()` / `getAsFileSystemHandle()`).
  - Toolbar file & folder pickers with configurable conflict policies (`rename`, `overwrite`, `error`) and atomic chunked commits (including fallback for non-hardlink filesystems).
- **Download & Drag-Out**:
  - Chunked single-file downloads (streaming via `showSaveFilePicker` for large files when available, plus Blob save with one-click fallback).
  - Multi-selection and folder ZIP archive downloads (`ZIP_DEFLATED`, cycle-safe, bounded size/file limits).
  - Optional LRU drag-out prefetch (`DownloadURL`) and in-browser drag-to-move between remote folders.
- **Smooth Built-in Preview & AGY Integration**:
  - **60fps Virtualized PDF Reader**: Server-side per-page rendering via PyMuPDF (with Poppler `pdfinfo`/`pdftoppm` fallback), thread-safe LRU cache, full-viewport reading mode, zoom, and page jump — no whole-PDF download or scroll jank.
  - Text/code and image preview drawer, one-click **AGY native `fileView` preview** (`↗`), copy path (`⎘`), and attach path directly to the chat context pill (`@` via `updateModelContext`).
- **Native Theme & Zero-Dependency Server**: Single-file self-contained HTML UI (`assets/app.html`, CSP-clean, light/dark host variables) backed by a pure Python 3.12+ standard-library stdio MCP server.

## Install

On the remote host where Antigravity runs (Python 3.12+ required):

```bash
git clone git@github.com:LaymanBrian/agy-remote-files.git
cd agy-remote-files
python3 scripts/install.py
```

Options:
- `--target /path/to/plugin`: custom installation directory (default: `~/.gemini/config/plugins/agy-remote-files`)
- `--symlink`: link `assets/`, `server/`, and `skills/` to this checkout for fast local iteration

After installing, open **Remote Files** from Antigravity's left sidebar (`global`) or side pane `+` menu (`aux_pane`), or ask Antigravity in chat to open the remote file browser.

## Development

### Backend (Python 3.12+ stdlib, optional `pymupdf` or `poppler-utils` for PDF preview)

```bash
python3 -m unittest discover -s tests -v
python3 server/mcp_server.py --data-dir /tmp/agy-remote-files-data
```

### Frontend (`ui/` -> `assets/app.html`)

```bash
cd ui
npm install
npm run build
```

Set `REMOTE_FILES_APP_HTML` to point to a custom HTML path during development. The server automatically reloads `assets/app.html` when its `mtime`/size changes.
