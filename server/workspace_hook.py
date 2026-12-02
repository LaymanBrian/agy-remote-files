"""Record the active Antigravity workspace directory from lifecycle hooks."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import time
from pathlib import Path


def _is_plugin_dir(path: Path) -> bool:
    try:
        resolved = path.resolve()
        plugins_dir = (Path.home() / ".gemini" / "config" / "plugins").resolve()
        return resolved.is_relative_to(plugins_dir)
    except OSError:
        return False


def _extract_workspaces(payload: dict) -> list[str]:
    candidates: list[str] = []
    raw_workspaces = payload.get("workspacePaths")
    if isinstance(raw_workspaces, list):
        candidates.extend(item for item in raw_workspaces if isinstance(item, str) and item.strip())
    raw_cwd = payload.get("cwd")
    if isinstance(raw_cwd, str) and raw_cwd.strip():
        candidates.append(raw_cwd)

    valid: list[str] = []
    seen: set[Path] = set()
    for raw in candidates:
        try:
            path = Path(raw).expanduser().resolve(strict=True)
        except (OSError, RuntimeError, ValueError):
            continue
        if not path.is_dir() or _is_plugin_dir(path) or path in seen:
            continue
        seen.add(path)
        valid.append(str(path))
    return valid


def _data_dir() -> Path:
    env_dir = os.environ.get("PLUGIN_DATA")
    if env_dir:
        return Path(env_dir).expanduser().resolve()
    return (Path.home() / ".gemini" / "antigravity" / "plugin_data" / "agy-remote-files").resolve()


def _load_existing(target: Path) -> list[str]:
    try:
        raw = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    if not isinstance(raw, dict):
        return []
    items: list[str] = []
    for key in ("workspaces", "recent_workspaces"):
        values = raw.get(key)
        if isinstance(values, list):
            items.extend(v for v in values if isinstance(v, str) and v.strip())
    primary = raw.get("workspace")
    if isinstance(primary, str) and primary.strip():
        items.insert(0, primary)
    return items


def main() -> None:
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        if isinstance(payload, dict):
            workspaces = _extract_workspaces(payload)
            if workspaces:
                target = _data_dir() / "active_workspace.json"
                target.parent.mkdir(parents=True, exist_ok=True)
                merged: list[str] = []
                seen: set[str] = set()
                for item in (*workspaces, *_load_existing(target)):
                    if item in seen:
                        continue
                    try:
                        p = Path(item).expanduser().resolve(strict=True)
                    except (OSError, RuntimeError, ValueError):
                        continue
                    if not p.is_dir() or _is_plugin_dir(p):
                        continue
                    normalized = str(p)
                    if normalized in seen:
                        continue
                    seen.add(normalized)
                    merged.append(normalized)
                    if len(merged) >= 8:
                        break
                fd, tmp = tempfile.mkstemp(prefix=".workspace-", dir=target.parent)
                temporary = Path(tmp)
                try:
                    with os.fdopen(fd, "w", encoding="utf-8") as stream:
                        json.dump({
                            "workspace": workspaces[0],
                            "workspaces": workspaces,
                            "recent_workspaces": merged,
                            "updated_at": time.time(),
                        }, stream, indent=2)
                        stream.write("\n")
                        stream.flush()
                    os.replace(temporary, target)
                finally:
                    temporary.unlink(missing_ok=True)
    except Exception:
        pass
    sys.stdout.write("{}\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()
