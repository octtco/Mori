"""Standalone local Git backup manager for the private `data/` directory."""

from __future__ import annotations

from datetime import datetime
from pathlib import Path
import subprocess

DATA_GITIGNORE = """# Large raw audio binaries stay on disk / Time Machine, not inside Git history
raw/**/*.m4a
raw/**/*.wav
raw/**/*.aac
raw/**/*.mp3

# Transient lock files & OS metadata
logs/.*.lock
.DS_Store

# Private runtime databases, traces, backups, personas & derived memories stay strictly local on disk
assistant/persona_memory/
assistant/side_chat_images/
assistant/side_chat_states/
assistant/assistant.sqlite
assistant/assistant.sqlite-*
assistant/trace/
assistant/tool_replay/
assistant/tool_spills/
assistant/backups/
assistant/state.json
assistant/audit.jsonl
assistant/personas/
"""

PRIVATE_DATA_EXCLUDES = (
    "assistant/persona_memory/",
    "assistant/side_chat_images/",
    "assistant/side_chat_states/",
    "assistant/assistant.sqlite",
    "assistant/assistant.sqlite-*",
    "assistant/trace/",
    "assistant/tool_replay/",
    "assistant/tool_spills/",
    "assistant/backups/",
    "assistant/state.json",
    "assistant/audit.jsonl",
    "assistant/personas/",
)

PRIVATE_PATH_PREFIXES = (
    "assistant/persona_memory/",
    "assistant/side_chat_images/",
    "assistant/side_chat_states/",
    "assistant/assistant.sqlite",
    "assistant/trace/",
    "assistant/tool_replay/",
    "assistant/tool_spills/",
    "assistant/backups/",
    "assistant/state.json",
    "assistant/audit.jsonl",
    "assistant/personas/",
)


class DataGitBackup:
    """Initializes and commits snapshots in `data/` as an independent local Git repo."""

    def __init__(self, data_dir: Path | str = Path("data")) -> None:
        self.data_dir = Path(data_dir)

    def _run_git(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["git", *args],
            cwd=self.data_dir,
            check=True,
            capture_output=True,
            text=True,
        )

    def init_repo(self) -> bool:
        """Ensure `data/` directory layout and standalone Git repo exist.

        Returns True if a new Git repository was initialized, False if already initialized.
        """
        for sub in ("raw", "logs", "profile/voiceprints", "reviews"):
            (self.data_dir / sub).mkdir(parents=True, exist_ok=True)

        self._sync_gitignore()

        git_dir = self.data_dir / ".git"
        if git_dir.exists():
            return False

        self._run_git("init", "-b", "main")
        # Ensure local repo has commit identity even in fresh environments
        self._ensure_local_identity()
        self._run_git("add", ".gitignore")
        self._run_git("commit", "-m", "chore: initialize personal-agent data repository")
        return True

    def _sync_gitignore(self) -> None:
        gitignore_path = self.data_dir / ".gitignore"
        if not gitignore_path.exists():
            gitignore_path.write_text(DATA_GITIGNORE, encoding="utf-8")
            return
        existing = gitignore_path.read_text(encoding="utf-8")
        existing_lines = {line.strip() for line in existing.splitlines()}
        missing = [rule for rule in PRIVATE_DATA_EXCLUDES if rule not in existing_lines]
        if missing:
            sep = "" if not existing or existing.endswith("\n") else "\n"
            gitignore_path.write_text(existing + sep + "\n".join(missing) + "\n", encoding="utf-8")

    def _is_private_path(self, rel_path: str) -> bool:
        norm = rel_path.strip().lstrip("./")
        return any(
            norm == prefix.rstrip("/") or norm.startswith(prefix)
            for prefix in PRIVATE_PATH_PREFIXES
        )

    def _assert_no_tracked_private_paths(self) -> None:
        raw = self._run_git("-c", "core.quotepath=false", "ls-files", "-z").stdout
        tracked = [
            p for p in raw.split("\0")
            if p and self._is_private_path(p)
        ]
        if tracked:
            raise RuntimeError(f"Refusing to commit private runtime data tracked in Git: {', '.join(tracked)}")

    def _assert_no_staged_private_paths(self) -> None:
        raw = self._run_git("-c", "core.quotepath=false", "diff", "--cached", "--name-only", "-z").stdout
        staged = [
            p for p in raw.split("\0")
            if p and self._is_private_path(p)
        ]
        if staged:
            self._run_git("reset", "--", *staged)
            raise RuntimeError(f"Refusing to stage private runtime data in Git: {', '.join(staged)}")

    def _ensure_local_identity(self) -> None:
        name = subprocess.run(
            ["git", "config", "user.name"],
            cwd=self.data_dir,
            capture_output=True,
            text=True,
        )
        if name.returncode != 0 or not name.stdout.strip():
            self._run_git("config", "user.name", "Personal Agent")

        email = subprocess.run(
            ["git", "config", "user.email"],
            cwd=self.data_dir,
            capture_output=True,
            text=True,
        )
        if email.returncode != 0 or not email.stdout.strip():
            self._run_git("config", "user.email", "local@personal-agent.invalid")

    def commit_snapshot(self, message: str | None = None) -> bool:
        """Stage all tracked text/metadata changes and commit if dirty.

        Returns True if a new commit was created, False if working tree was clean.
        """
        if not (self.data_dir / ".git").exists():
            self.init_repo()
        else:
            self._sync_gitignore()

        self._assert_no_tracked_private_paths()
        self._run_git("add", "-A")
        self._assert_no_staged_private_paths()
        self._assert_no_tracked_private_paths()
        status = self._run_git("status", "--porcelain").stdout.strip()
        if not status:
            return False

        self._ensure_local_identity()
        commit_msg = message or f"backup: {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}"
        self._run_git("commit", "-m", commit_msg)
        return True
