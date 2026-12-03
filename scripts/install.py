"""Install the Remote Files plugin for Antigravity."""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import shlex
import shutil
import sys
import tempfile
from contextlib import ExitStack
from pathlib import Path

SOURCE = Path(__file__).resolve().parent.parent
DIRECTORIES = ("assets", "skills", "server")
FILES = ("plugin.json", "README.md")


def install(target: Path, *, symlink: bool = False) -> None:
    if sys.version_info < (3, 12):
        raise ValueError("Run the installer with Python 3.12 or newer")
    target = target.expanduser().resolve()
    if target == SOURCE or SOURCE.is_relative_to(target) or any(
        target.is_relative_to(SOURCE / directory) for directory in DIRECTORIES
    ):
        raise ValueError(f"Installation would overlap the plugin source: {target}")
    target.mkdir(parents=True, exist_ok=True)
    with ExitStack() as locks:
        for path in (target, SOURCE):
            fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
            locks.callback(os.close, fd)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise ValueError("An installation or GitHub sync is already running.") from exc
        if os.path.lexists(target / ".agy-update-work"):
            raise ValueError("An interrupted GitHub sync needs recovery. Reopen Remote Files and check for updates first.")
        _install_locked(target, symlink)


def _install_locked(target: Path, symlink: bool) -> None:
    if not (SOURCE / "assets" / "app.html").is_file():
        raise FileNotFoundError("Missing assets/app.html. Use a complete plugin bundle or build the UI first.")

    python_exe = os.path.abspath(sys.executable)
    config = json.loads((SOURCE / "mcp_config.json").read_text(encoding="utf-8"))
    config["mcpServers"]["remote_files"]["command"] = python_exe
    hooks_source = SOURCE / "hooks.json"
    hooks_data = None
    if hooks_source.is_file():
        hooks_data = json.loads(hooks_source.read_text(encoding="utf-8"))
        hook_cmd = f"{shlex.quote(python_exe)} server/workspace_hook.py"
        for event_list in hooks_data.get("agy-remote-files-workspace", {}).values():
            if isinstance(event_list, list):
                for entry in event_list:
                    if isinstance(entry, dict) and "command" in entry:
                        entry["command"] = hook_cmd
    work = Path(tempfile.mkdtemp(prefix=".agy-install-", dir=target))
    preserve_backup = False
    try:
        staged = work / "new"
        backup = work / "old"
        staged.mkdir()
        backup.mkdir()
        for name in FILES:
            shutil.copy2(SOURCE / name, staged / name)
        for name in DIRECTORIES:
            source = SOURCE / name
            destination = staged / name
            if symlink:
                destination.symlink_to(source, target_is_directory=True)
            else:
                shutil.copytree(source, destination, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
        (staged / "mcp_config.json").write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
        managed = [*FILES, *DIRECTORIES, "mcp_config.json"]
        if hooks_data is not None:
            (staged / "hooks.json").write_text(json.dumps(hooks_data, indent=2) + "\n", encoding="utf-8")
            managed.append("hooks.json")

        replaced = []
        backed_up = []
        try:
            for name in managed:
                current = target / name
                if os.path.lexists(current):
                    current.rename(backup / name)
                    backed_up.append(name)
                (staged / name).rename(current)
                replaced.append(name)
        except OSError:
            try:
                for name in reversed(replaced):
                    (target / name).rename(staged / name)
                for name in reversed(backed_up):
                    (backup / name).rename(target / name)
            except OSError as rollback_error:
                preserve_backup = True
                raise OSError(f"Installation rollback failed. Unrestored files are in {backup}") from rollback_error
            raise
    finally:
        if not preserve_backup:
            shutil.rmtree(work)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", type=Path, default=Path.home() / ".gemini/config/plugins/agy-remote-files")
    parser.add_argument("--symlink", action="store_true", help="Link assets, skills, and server to the source checkout")
    args = parser.parse_args()
    try:
        install(args.target, symlink=args.symlink)
    except (OSError, ValueError) as exc:
        parser.exit(1, f"Installation failed: {exc}\n")
    print(f"Installed Remote Files at {args.target.expanduser().resolve()}")
    print("Restart Antigravity, then open Remote Files from the global or auxiliary pane entry point.")
    print("You can also ask Antigravity to open the remote file browser for the current project.")


if __name__ == "__main__":
    main()
