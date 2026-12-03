"""Explicit GitHub updates for installed Remote Files bundles."""

from __future__ import annotations

import ctypes
import fcntl
import gzip
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import unicodedata
import uuid
import zlib
from contextlib import contextmanager
from http.client import HTTPException
from io import BytesIO
from pathlib import Path
from urllib.error import URLError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

DEFAULT_REPO = "LaymanBrian/agy-remote-files"
SHA = re.compile(r"[0-9a-fA-F]{40}")
REPO = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}")
BRANCH = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}")
DIRECTORIES = ("assets", "server", "skills")
METADATA = ("plugin.json", "README.md", "mcp_config.json", "hooks.json")
MANAGED = (*DIRECTORIES, *METADATA)
GITHUB_HOSTS = {"api.github.com", "raw.githubusercontent.com", "codeload.github.com"}
ARCHIVE_LIMIT = 32 * 1024 * 1024
EXPANDED_LIMIT = 64 * 1024 * 1024
ENTRY_LIMIT = 500
WORK_NAME = ".agy-update-work"
CLEANUP_NAME = ".agy-update-cleanup"
OWNER_FILE = ".remote-files-updater"
RESTART = "请刷新 MCP 服务或重启 Antigravity 使其生效。"
REOPEN = "关闭并重开 Remote Files 面板即可生效。"


def _source() -> tuple[str, str]:
    repo = os.environ.get("REMOTE_FILES_UPDATE_REPO", DEFAULT_REPO)
    branch = os.environ.get("REMOTE_FILES_UPDATE_BRANCH", "main")
    if not REPO.fullmatch(repo) or repo.split("/", 1)[0].endswith("-"):
        raise ValueError("更新仓库必须使用 owner/repo 格式。")
    if not BRANCH.fullmatch(branch) or ".." in branch or branch.endswith(".") or any(
        not part or part.startswith(".") or part.endswith(".lock") for part in branch.split("/")
    ):
        raise ValueError("更新分支名称无效。")
    return repo, branch


def _github_url(url: str) -> None:
    parsed = urlsplit(url)
    if parsed.scheme != "https" or parsed.netloc not in GITHUB_HOSTS or parsed.fragment:
        raise ValueError("更新只能访问受支持的 GitHub HTTPS 地址。")


class _GitHubRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        _github_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _download(url: str, timeout: int, limit: int, output) -> None:
    _github_url(url)
    request = Request(url, headers={"User-Agent": "agy-remote-files", "Accept": "application/vnd.github+json"})
    deadline = time.monotonic() + timeout
    try:
        with build_opener(_GitHubRedirect()).open(request, timeout=timeout) as response:
            _github_url(response.geturl())
            size = 0
            while True:
                if time.monotonic() >= deadline:
                    raise TimeoutError
                block = response.read1(min(64 * 1024, limit - size + 1))
                if not block:
                    break
                size += len(block)
                if size > limit:
                    raise ValueError("GitHub 更新响应超过大小限制。")
                output.write(block)
    except (URLError, OSError, HTTPException) as exc:
        raise ValueError("无法读取 GitHub 更新，请检查网络或稍后重试。") from exc


def _get_json(url: str, timeout: int) -> dict:
    output = BytesIO()
    _download(url, timeout, 1024 * 1024, output)
    return _object(json.loads(output.getvalue()))


def _object(value) -> dict:
    if not isinstance(value, dict):
        raise ValueError("更新数据必须为 JSON 对象。")
    return value


def _read_json(path: Path) -> dict:
    return _object(json.loads(path.read_text(encoding="utf-8")))


def _text(value, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    first = next(iter(value.splitlines()), "")
    return "".join(char for char in first[:limit] if unicodedata.category(char)[0] != "C").strip()


def _tip(repo: str, branch: str) -> dict:
    info = _get_json(f"https://api.github.com/repos/{repo}/commits/{quote(branch, safe='')}", 15)
    sha = info.get("sha")
    if not isinstance(sha, str) or not SHA.fullmatch(sha):
        raise ValueError("GitHub 返回的提交 SHA 无效。")
    sha = sha.lower()
    commit = _object(info.get("commit"))
    committer = commit.get("committer")
    return {
        "remote_sha": sha,
        "remote_short_sha": sha[:8],
        "commit_message": _text(commit.get("message"), 250),
        "commit_date": _text(committer.get("date"), 40) if isinstance(committer, dict) else "",
        "commit_url": f"https://github.com/{repo}/commit/{sha}",
    }


def _version(path: Path) -> str | None:
    try:
        return _text(_read_json(path).get("version"), 80) or None
    except (OSError, ValueError):
        return None


def _git(root: Path, *args: str, allowed: tuple[int, ...] = (0,), capture=True):
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env.update(GIT_TERMINAL_PROMPT="0", GIT_OPTIONAL_LOCKS="0", GIT_NO_LAZY_FETCH="1")
    try:
        result = subprocess.run(
            ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", str(root), *args],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
            stderr=subprocess.PIPE, env=env, timeout=15, check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise ValueError("Git 不可用或操作超时。") from exc
    if result.returncode not in allowed:
        raise ValueError(f"Git {args[0]} 操作失败，请检查仓库配置或网络。")
    return result


def _git_text(root: Path, *args: str) -> str:
    return os.fsdecode(_git(root, *args).stdout).strip()


def _git_root(root: Path) -> bool:
    try:
        return Path(_git_text(root, "rev-parse", "--show-toplevel")).resolve() == root
    except ValueError:
        return False


def _fetch_branch(root: Path, repo: str, branch: str) -> str:
    # The configured origin identifies the repository. Use HTTPS even for SSH clones.
    url = f"https://github.com/{repo}.git"
    if _git_text(root, "ls-remote", "--get-url", url) != url:
        raise ValueError("本地 Git URL 重写阻止了安全更新。")
    _git(root, "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
         "-c", "http.followRedirects=false", "-c", "http.sslVerify=true",
         "-c", "credential.helper=", "fetch",
         "--no-tags", "--no-recurse-submodules", "--", url, f"refs/heads/{branch}", capture=False)
    return _git_text(root, "rev-parse", "FETCH_HEAD")


def _git_status(root: Path, repo: str, branch: str, local: str, remote: str) -> tuple[str, str]:
    current_branch = _git(root, "symbolic-ref", "--quiet", "--short", "HEAD", allowed=(0, 1))
    if current_branch.returncode:
        return "detached", "当前处于 detached HEAD，请先切换到更新分支。"
    if _git(root, "config", "--get-regexp", r"^(extensions\.partialclone|remote\..*\.promisor)$",
            allowed=(0, 1)).stdout:
        return "unsupported", "此 Git 部分克隆可能缺少更新所需的对象，请先使用完整检出。"
    if _git(root, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none").stdout:
        return "dirty", "工作区有未提交或未跟踪的文件，请处理后再同步。"
    url = _git(root, "config", "--get-all", "remote.origin.url", allowed=(0, 1)).stdout.decode(errors="replace").splitlines()
    origins = {f"{prefix}{repo.lower()}{suffix}" for prefix in (
        "https://github.com/", "git@github.com:", "ssh://git@github.com/",
    ) for suffix in ("", ".git")}
    if len(url) != 1 or url[0].lower() not in origins:
        return "unsupported", "Git origin 与配置的 GitHub 更新仓库不一致。"
    upstream = _git(root, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}", allowed=(0, 128))
    if upstream.returncode or os.fsdecode(upstream.stdout).strip() != f"origin/{branch}":
        return "unsupported", f"当前分支必须跟踪 origin/{branch}。"
    if local == remote:
        return "up_to_date", "已同步到 GitHub 最新提交。"
    found = _git(root, "cat-file", "-t", remote, allowed=(0, 128))
    if found.returncode:
        return "update_available", "发现新提交，应用时将验证能否快进。"
    if found.stdout != b"commit\n":
        return "unsupported", "目标 SHA 不是 Git 提交。"
    if _git(root, "merge-base", "--is-ancestor", local, remote, allowed=(0, 1)).returncode == 0:
        return "update_available", "发现可快进的更新。"
    if _git(root, "merge-base", "--is-ancestor", remote, local, allowed=(0, 1)).returncode == 0:
        return "ahead", "本地提交领先于 GitHub，无法自动同步。"
    if _git_text(root, "rev-parse", "--is-shallow-repository") == "true":
        return "unsupported", "浅克隆缺少确认提交关系所需的历史，请先补全 Git 历史。"
    return "diverged", "本地提交与 GitHub 已分叉，无法自动同步。"


def _exists(path: Path) -> bool:
    return os.path.lexists(path)


def _extract(archive: Path, destination: Path) -> None:
    # Bound the tar stream itself as well as file data, including PAX metadata and padding.
    try:
        with tempfile.TemporaryFile(dir=destination.parent) as stream, gzip.open(archive, "rb") as compressed:
            remaining = EXPANDED_LIMIT + 1024 * 1024
            while block := compressed.read(min(64 * 1024, remaining + 1)):
                remaining -= len(block)
                if remaining < 0:
                    raise ValueError("更新归档解压后超过大小限制。")
                stream.write(block)
            stream.seek(0)
            with tarfile.open(fileobj=stream, mode="r:") as tar:
                _extract_members(tar, destination)
    except (tarfile.TarError, gzip.BadGzipFile, EOFError, zlib.error) as exc:
        raise ValueError("GitHub 更新归档无效。") from exc


def _extract_members(tar: tarfile.TarFile, destination: Path) -> None:
    seen: set[tuple[str, ...]] = set()
    archive_root = None
    size = 0
    for count, member in enumerate(tar, 1):
        name = member.name.removesuffix("/") if member.isdir() else member.name
        parts = tuple(name.split("/"))
        size += member.size
        if count > ENTRY_LIMIT or not 0 <= member.size <= EXPANDED_LIMIT or size > EXPANDED_LIMIT:
            raise ValueError("更新归档超过文件数量或大小限制。")
        if (
            any(part in {"", ".", ".."} or "\\" in part or ":" in part for part in parts)
            or any(ord(char) < 32 or ord(char) == 127 for char in name)
            or parts in seen
            or member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE)
            or member.sparse is not None
        ):
            raise ValueError("更新归档包含不安全或重复的路径或文件。")
        archive_root = archive_root or parts[0]
        if parts[0] != archive_root or (len(parts) == 1 and not member.isdir()):
            raise ValueError("更新归档必须包含一个顶层目录。")
        seen.add(parts)
        if any(part == "__pycache__" or part.endswith(".pyc") for part in parts[1:]):
            raise ValueError("更新归档包含 Python 缓存文件。")
        path = destination.joinpath(*parts[1:])
        try:
            if member.isdir():
                path.mkdir(parents=True, exist_ok=True)
            else:
                path.parent.mkdir(parents=True, exist_ok=True)
                with tar.extractfile(member) as source, path.open("xb") as target:
                    shutil.copyfileobj(source, target)
                path.chmod(0o644 | (member.mode & 0o111))
        except (FileExistsError, NotADirectoryError) as exc:
            raise ValueError("更新归档中的文件与目录路径冲突。") from exc


def _render_bundle(root: Path) -> None:
    for name in DIRECTORIES:
        if not (root / name).is_dir():
            raise ValueError(f"更新包缺少目录 {name}。")
    for name in ("assets/app.html", "server/mcp_server.py", "README.md"):
        if not (root / name).is_file() or not (root / name).stat().st_size:
            raise ValueError(f"更新包缺少有效文件 {name}。")
    plugin = _read_json(root / "plugin.json")
    if plugin.get("name") != "agy-remote-files" or not _text(plugin.get("version"), 80):
        raise ValueError("更新包的插件名称或版本无效。")
    logo = plugin.get("logo")
    if not isinstance(logo, str) or not logo.startswith("assets/") or any(
        part in {"", ".", ".."} for part in logo.split("/")
    ) or not (root / logo).is_file():
        raise ValueError("更新包的插件标志路径无效。")
    config = _read_json(root / "mcp_config.json")
    servers = _object(config.get("mcpServers"))
    remote = _object(servers.get("remote_files"))
    args = remote.get("args")
    env = remote.get("env", {})
    if set(servers) != {"remote_files"} or not isinstance(remote.get("command"), str) or (
        not isinstance(args, list) or not all(isinstance(arg, str) for arg in args)
        or args[:3] != ["${PLUGIN_ROOT}/server/mcp_server.py", "--data-dir", "${PLUGIN_DATA}"]
        or not isinstance(env, dict) or not all(isinstance(value, str) for value in env.values())
    ):
        raise ValueError("更新包的 MCP 配置无效。")
    python = os.path.abspath(sys.executable)
    remote["command"] = python
    _write_json(root / "mcp_config.json", config)
    hooks_path = root / "hooks.json"
    if hooks_path.exists():
        hooks = _read_json(hooks_path)
        events = _object(hooks.get("agy-remote-files-workspace"))
        if set(hooks) != {"agy-remote-files-workspace"}:
            raise ValueError("更新包的工作区钩子配置无效。")
        for entries in events.values():
            if not isinstance(entries, list):
                raise ValueError("更新包的工作区钩子配置无效。")
            for entry in entries:
                if not isinstance(entry, dict) or entry.get("type") != "command" or not isinstance(entry.get("command"), str):
                    raise ValueError("更新包的工作区钩子配置无效。")
                entry["command"] = f"{shlex.quote(python)} server/workspace_hook.py"
        if not (root / "server/workspace_hook.py").is_file():
            raise ValueError("更新包缺少工作区钩子脚本。")
        _write_json(hooks_path, hooks)


def _write_json(path: Path, payload: dict) -> None:
    path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def _sync_dir(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _atomic_json(path: Path, payload: dict) -> None:
    fd, temp = tempfile.mkstemp(prefix=".agy-update-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(payload, stream, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
        _sync_dir(path.parent)
    finally:
        Path(temp).unlink(missing_ok=True)


def _fingerprint(root: Path, names: tuple[str, ...]) -> dict[str, str]:
    files: dict[str, str] = {}

    def visit(path: Path) -> None:
        if path.is_symlink():
            raise ValueError("安装的受管理文件包含符号链接，无法安全同步。")
        if path.is_dir():
            files[path.relative_to(root).as_posix() + "/"] = "directory"
            for child in sorted(path.iterdir()):
                if child.name != "__pycache__" and not child.name.endswith(".pyc"):
                    visit(child)
        elif path.is_file():
            with path.open("rb") as stream:
                digest = hashlib.file_digest(stream, "sha256").hexdigest()
                files[path.relative_to(root).as_posix()] = f"{path.stat().st_mode & 0o111:o}:{digest}"
        elif _exists(path):
            raise ValueError("安装的受管理文件包含不支持的文件类型。")

    for name in names:
        visit(root / name)
    return files


def _snapshot(source: Path, target: Path) -> None:
    if source.is_dir():
        shutil.copytree(source, target, symlinks=True)
    else:
        shutil.copy2(source, target)


def _sync_tree(path: Path) -> None:
    if path.is_symlink():
        return
    if path.is_dir():
        for child in path.iterdir():
            _sync_tree(child)
        _sync_dir(path)
    else:
        with path.open("rb") as stream:
            os.fsync(stream.fileno())


def _publish_path(staged: Path, current: Path) -> None:
    if not staged.is_dir() or not current.is_dir():
        staged.replace(current)
        return
    # Replacing a nonempty directory with two renames can leave the MCP entry
    # point missing after a crash. Exchange it with its staged replacement.
    libc = ctypes.CDLL(None, use_errno=True)
    if hasattr(libc, "renameat2"):
        code = libc.renameat2(-100, os.fsencode(staged), -100, os.fsencode(current), 2)
    elif hasattr(libc, "renamex_np"):
        code = libc.renamex_np(os.fsencode(staged), os.fsencode(current), 2)
    else:
        raise ValueError("此系统不支持原子替换目录，无法安全更新。")
    if code:
        error = ctypes.get_errno()
        raise OSError(error, f"无法原子替换目录 {current.name}：{os.strerror(error)}")


def _changed(before: dict[str, str], after: dict[str, str]) -> list[str]:
    return sorted(path for path in before.keys() | after.keys() if before.get(path) != after.get(path))


def _result(sha: str, changed: list[str]) -> dict:
    override = bool(os.environ.get("REMOTE_FILES_APP_HTML"))
    if not changed:
        scope, summary = "none", "同步完成，安装文件没有变化。"
    elif changed == ["assets/app.html"]:
        scope, summary = "ui_only", REOPEN
    else:
        scope, summary = "restart_required", RESTART
    if override and "assets/app.html" in changed:
        summary += " 已设置 REMOTE_FILES_APP_HTML，面板可能继续使用该文件。"
    return {"commit_sha": sha, "changed_files": changed, "reload_scope": scope, "summary": summary}


@contextmanager
def _locked(fd: int):
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise ValueError("另一个同步或安装操作正在运行，请稍后重新检查。") from exc
        yield
    finally:
        os.close(fd)


class Updater:
    def __init__(self, server_file: str, data_dir: Path):
        script = Path(os.path.abspath(server_file))
        self.install_root = script.parent.parent
        self.source_root = script.resolve().parent.parent
        self.data_dir = data_dir
        self.state_path = data_dir / "update_state.json"
        self.work = self.install_root / WORK_NAME
        self.cleanup = self.install_root / CLEANUP_NAME
        self.review = None

    @contextmanager
    def _lock(self):
        if any(self.data_dir.is_relative_to(base / name)
               for base in (self.install_root, self.source_root) for name in (*MANAGED, WORK_NAME, CLEANUP_NAME)):
            raise ValueError("插件数据目录与更新管理的文件重叠。")
        self.data_dir.mkdir(parents=True, exist_ok=True)
        with _locked(os.open(self.data_dir / "update.lock", os.O_CREAT | os.O_NOFOLLOW | os.O_RDWR, 0o600)):
            with _locked(os.open(self.install_root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)):
                if self.install_root == self.source_root:
                    yield
                else:
                    with _locked(os.open(self.source_root, os.O_RDONLY | os.O_DIRECTORY)):
                        yield

    def _mode(self) -> tuple[str, str]:
        root, source = self.install_root, self.source_root
        if root != source:
            if _git_root(source) and all(
                (root / name).is_symlink() and (root / name).resolve() == source / name and (source / name).is_dir()
                for name in DIRECTORIES
            ) and not any((root / name).is_symlink() for name in METADATA):
                return "git_symlink", ""
        elif not any((root / name).is_symlink() for name in MANAGED):
            if _exists(root / ".git"):
                if _git_root(root):
                    return "git_direct", ""
            elif (root / "server/mcp_server.py").is_file():
                return "standalone", ""
        return "unsupported", "无法识别此安装布局，请重新安装 Remote Files。"

    def _states(self) -> dict:
        if self.state_path.is_symlink():
            raise ValueError("同步状态文件不能是符号链接。")
        try:
            return _object(_read_json(self.state_path).get("installs"))
        except FileNotFoundError:
            return {}

    def _state(self) -> dict:
        return _object(self._states().get(str(self.install_root), {}))

    def _baseline(self, mode: str, repo: str) -> tuple[str | None, dict[str, str]]:
        if mode == "standalone":
            current = _fingerprint(self.install_root, MANAGED)
            state = self._state()
            saved = state.get("files")
            if isinstance(saved, dict) and saved != current:
                raise ValueError("安装文件在上次更新后被修改。请恢复改动，或在备份后清除此安装的更新记录。")
            sha = state.get("commit_sha")
            if state.get("repo") == repo and isinstance(sha, str) and SHA.fullmatch(sha):
                return sha.lower(), current
            return None, current
        files = _fingerprint(self.install_root, METADATA) if mode == "git_symlink" else {}
        return _git_text(self.source_root, "rev-parse", "--verify", "HEAD"), files

    def _git_bundle(self, sha: str, stage: Path) -> None:
        root = self.source_root
        files = _git(root, "ls-tree", "-rlz", sha, "--", *MANAGED).stdout.split(b"\0")
        size = 0
        selected = set()
        for entry in filter(None, files):
            metadata, _, path = entry.partition(b"\t")
            mode, kind, _, length = metadata.split()
            if kind != b"blob" or mode not in {b"100644", b"100755"}:
                raise ValueError("Git 更新包包含不支持的文件类型。")
            selected.add(os.fsdecode(path.split(b"/", 1)[0]))
            size += int(length)
        if len(files) > ENTRY_LIMIT or size > EXPANDED_LIMIT:
            raise ValueError("Git 更新包超过大小限制。")
        if not selected:
            raise ValueError("Git 更新包缺少插件文件。")
        archive = stage.parent / "bundle.tar.gz"
        _git(root, "archive", "--format=tar.gz", "--prefix=bundle/", f"--output={archive}", sha, "--", *sorted(selected))
        _extract(archive, stage)
        _render_bundle(stage)

    def _remove_staging(self, directory: Path) -> None:
        # Keep the ownership marker until everything else has been removed.
        self._verify_staging(directory)
        for child in directory.iterdir():
            if child.name != OWNER_FILE:
                if child.is_dir() and not child.is_symlink():
                    shutil.rmtree(child)
                else:
                    child.unlink()
        (directory / OWNER_FILE).unlink()
        directory.rmdir()

    def _verify_staging(self, directory: Path) -> None:
        marker = directory / OWNER_FILE
        if directory.is_symlink() or not marker.is_file() or marker.is_symlink():
            raise ValueError(f"同步目录 {directory.name} 归属未知，请检查安装目录。")

    def _recover(self) -> None:
        if _exists(self.cleanup):
            self._remove_staging(self.cleanup)
        if not _exists(self.work):
            return
        self._verify_staging(self.work)
        try:
            journal = _read_json(self.work / "journal.json")
        except FileNotFoundError:
            self._remove_staging(self.work)
            return
        paths = journal.get("paths")
        original = journal.get("original")
        if not isinstance(paths, list) or not paths or not all(isinstance(name, str) and name in MANAGED for name in paths) or (
            not isinstance(original, list) or not all(name in paths for name in original)
        ):
            raise ValueError("同步恢复记录无效，请检查安装目录。")
        committed = self.work.joinpath("done.json").is_file() or (
            journal.get("standalone") and self._state().get("transaction") == journal.get("transaction")
        )
        if not committed:
            backup = self.work / "old"
            restore = self.work / "restore"
            if restore.exists():
                shutil.rmtree(restore)
            restore.mkdir()
            for name in reversed(paths):
                current = self.install_root / name
                if name in original:
                    if _fingerprint(backup, (name,)) != _fingerprint(self.install_root, (name,)):
                        _snapshot(backup / name, restore / name)
                        _sync_tree(restore / name)
                        _publish_path(restore / name, current)
                elif _exists(current):
                    current.rename(restore / name)
                _sync_dir(self.install_root)
        # Publish recovery completion before removing journal and backups.
        self.work.rename(self.cleanup)
        _sync_dir(self.install_root)
        self._remove_staging(self.cleanup)

    def _publish(self, stage: Path, paths: list[str], state: dict | None) -> None:
        backup = self.work / "old"
        backup.mkdir()
        original = [name for name in paths if _exists(self.install_root / name)]
        transaction = uuid.uuid4().hex
        if paths:
            for name in original:
                _snapshot(self.install_root / name, backup / name)
            _sync_tree(backup)
            _sync_tree(stage)
            _atomic_json(self.work / "journal.json", {
                "paths": paths, "original": original, "standalone": state is not None, "transaction": transaction,
            })
            _sync_dir(self.install_root)
            for name in paths:
                current = self.install_root / name
                if _exists(stage / name):
                    _publish_path(stage / name, current)
                    _sync_dir(stage)
                else:
                    current.unlink()
                _sync_dir(self.install_root)
        if state is not None:
            states = self._states()
            states[str(self.install_root)] = {**state, "transaction": transaction}
            _atomic_json(self.state_path, {"installs": states})
        elif paths:
            _atomic_json(self.work / "done.json", {"transaction": transaction})

    def check_update(self) -> dict:
        with self._lock():
            self.review = None
            repo, branch = _source()
            self._recover()
            mode, reason = self._mode()
            result = {
                "install_mode": mode, "repo": repo, "branch": branch,
                "local_version": _version(self.install_root / "plugin.json") or _version(self.source_root / "plugin.json"),
                "local_sha": None, "local_short_sha": None, "remote_version": None,
            }
            if mode == "unsupported":
                return {**result, "status": mode, "can_apply": False, "reason": reason, "summary": reason}
            try:
                local, files = self._baseline(mode, repo)
            except ValueError as exc:
                return {**result, "status": "unsupported", "can_apply": False, "reason": str(exc), "summary": str(exc)}
            result.update(local_sha=local, local_short_sha=local[:8] if local else None)
            info = _tip(repo, branch)
            remote = info["remote_sha"]
            try:
                upstream = _get_json(f"https://raw.githubusercontent.com/{repo}/{remote}/plugin.json", 10)
                result["remote_version"] = _text(upstream.get("version"), 80) or None
            except (OSError, ValueError):
                pass
            if mode == "standalone":
                status = "up_to_date" if local == remote else "update_available"
                reason = {
                    "up_to_date": "已同步到 GitHub 最新提交。",
                    "update_available": "发现新提交。" if local else f"本地提交未知，确认后将同步到 GitHub {branch} 上显示的提交。",
                }[status]
            else:
                status, reason = _git_status(self.source_root, repo, branch, local, remote)
                if mode == "git_symlink" and status == "up_to_date":
                    with tempfile.TemporaryDirectory(dir=self.data_dir) as directory:
                        stage = Path(directory) / "new"
                        stage.mkdir()
                        self._git_bundle(remote, stage)
                        if files != _fingerprint(stage, METADATA):
                            status, reason = "update_available", "源码已更新，安装目录的插件信息或配置需要同步。"
            can_apply = status == "update_available"
            if can_apply:
                self.review = (repo, branch, mode, local, remote, files)
            return {**result, **info, "status": status, "can_apply": can_apply, "reason": reason, "summary": reason}

    def apply_update(self, target_sha: str) -> dict:
        if not SHA.fullmatch(target_sha):
            raise ValueError("目标提交必须是完整的 40 位 Git SHA。")
        target_sha = target_sha.lower()
        with self._lock():
            repo, branch = _source()
            self._recover()
            mode, reason = self._mode()
            if mode == "unsupported":
                raise ValueError(reason)
            local, files = self._baseline(mode, repo)
            review = (repo, branch, mode, local, target_sha, files)
            if self.review != review:
                raise ValueError("本地安装或目标提交已变化，请重新检查后再同步。")
            if mode == "standalone":
                if _tip(repo, branch)["remote_sha"] != target_sha:
                    raise ValueError("GitHub 分支已更新，请重新检查后再同步。")
                result = self._apply_standalone(repo, target_sha, files)
            else:
                result = self._apply_git(repo, branch, target_sha, local, mode)
            self.review = None
            return result

    @contextmanager
    def _staging(self):
        self.work.mkdir(mode=0o700)
        (self.work / OWNER_FILE).touch(exist_ok=False)
        try:
            stage = self.work / "new"
            stage.mkdir()
            yield stage
        finally:
            self._recover()

    def _apply_standalone(self, repo: str, sha: str, before: dict[str, str]) -> dict:
        with self._staging() as stage:
            archive = self.work / "bundle.tar.gz"
            with archive.open("xb") as output:
                _download(f"https://codeload.github.com/{repo}/tar.gz/{sha}", 60, ARCHIVE_LIMIT, output)
            _extract(archive, stage)
            _render_bundle(stage)
            after = _fingerprint(stage, MANAGED)
            changed = _changed(before, after)
            if before != _fingerprint(self.install_root, MANAGED):
                raise ValueError("同步期间安装文件已被修改，请重新检查。")
            paths = sorted({path.split("/", 1)[0] for path in changed})
            self._publish(stage, paths, {
                "repo": repo, "commit_sha": sha, "files": after,
            })
        return _result(sha, changed)

    def _apply_git(self, repo: str, branch: str, sha: str, before: str, mode: str) -> dict:
        root = self.source_root
        self._require_fast_forward(repo, branch, before, sha)
        if _fetch_branch(root, repo, branch) != sha:
            raise ValueError("GitHub 分支已更新，请重新检查后再同步。")
        self._require_fast_forward(repo, branch, before, sha)
        diff = _git(root, "diff", "--name-only", "--no-renames", "-z", before, sha, "--").stdout
        changed = [os.fsdecode(path) for path in diff.split(b"\0") if path]
        # Validate and prepare exactly the fetched tree before mutating the checkout.
        with tempfile.TemporaryDirectory(dir=self.data_dir) as directory:
            stage = Path(directory) / "new"
            stage.mkdir()
            self._git_bundle(sha, stage)
            metadata = _fingerprint(stage, METADATA) if mode == "git_symlink" else {}
            installed = _fingerprint(self.install_root, METADATA) if mode == "git_symlink" else {}
            if mode == "git_symlink" and installed != self.review[-1]:
                raise ValueError("同步期间安装文件已被修改，请重新检查。")
            self._require_fast_forward(repo, branch, before, sha)
            if before != sha:
                _git(root, "-c", "merge.autostash=false", "merge", "--ff-only", "--no-overwrite-ignore", sha, capture=False)
            if mode == "git_symlink":
                metadata_changed = _changed(installed, metadata)
                if metadata_changed:
                    # A post-merge publication failure leaves a clean checkout. The next check
                    # reports the stale installed metadata and offers to finish the refresh.
                    with self._staging() as publish_stage:
                        for name in metadata_changed:
                            if (stage / name).is_file():
                                shutil.copy2(stage / name, publish_stage / name)
                        self._publish(publish_stage, metadata_changed, None)
                changed = [path for path in changed if path not in METADATA] + metadata_changed
        return _result(sha, sorted(changed))

    def _require_fast_forward(self, repo: str, branch: str, before: str, sha: str) -> None:
        if _git_text(self.source_root, "rev-parse", "--verify", "HEAD") != before:
            raise ValueError("同步期间本地 HEAD 已变化，请重新检查。")
        status, reason = _git_status(self.source_root, repo, branch, before, sha)
        if status not in {"up_to_date", "update_available"}:
            raise ValueError(reason)
