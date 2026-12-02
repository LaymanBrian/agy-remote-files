---
name: remote-files
description: Open the Remote Files panel to browse remote server files, upload local files or folders, or download remote files or folders in Antigravity.
---

When the user asks to browse files on the remote server, upload local files or folders, or download remote files or folders, call `open_remote_files` to open the interactive Remote Files panel in Antigravity. Always pass `path` set to the user's requested directory or the active workspace directory when known; otherwise call the tool with `{}`.
