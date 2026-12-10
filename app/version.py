"""Welcher Stand laeuft hier gerade?

Die Versionsnummer wird von Hand gepflegt, die genaue Kennung kommt aus
Git - sofern die Installation ein Klon ist. Beides zusammen beantwortet
die Frage, die man sich im Betrieb wirklich stellt: entspricht das, was
hier laeuft, dem, was im Repository steht?
"""

from __future__ import annotations

import os
import re
import subprocess
import time
from pathlib import Path
from typing import Any, Dict, Optional

__version__ = "1.7.0"

_cache: Optional[Dict[str, Any]] = None


def _git(args, cwd: Path, timeout: float = 10) -> Optional[str]:
    try:
        result = subprocess.run(
            ["git", "-C", str(cwd), "-c", "safe.directory=%s" % cwd] + list(args),
            capture_output=True, text=True, timeout=timeout,
            env=dict(os.environ, GIT_TERMINAL_PROMPT="0", GIT_PAGER="cat"))
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode != 0:
        return None
    return result.stdout.strip()


def _web_url(remote: str, commit: str) -> Optional[str]:
    """Baut aus einer Git-Remote-Adresse einen Link auf den Commit."""
    if not remote or not commit:
        return None
    match = re.match(r"^(?:https://|git@)([^/:]+)[:/](.+?)(?:\.git)?$", remote.strip())
    if not match:
        return None
    host, path = match.group(1), match.group(2)
    if host.endswith("github.com"):
        return "https://%s/%s/commit/%s" % (host, path, commit)
    if "gitlab" in host:
        return "https://%s/%s/-/commit/%s" % (host, path, commit)
    return None


def build_info(package_dir: Optional[Path] = None, refresh: bool = False) -> Dict[str, Any]:
    """Versionsangaben der laufenden Installation.

    Das Ergebnis wird gemerkt: es aendert sich erst wieder beim Neustart,
    und bei jeder Statusabfrage Git zu bemuehen waere verschwendet.
    """
    global _cache
    if _cache is not None and not refresh:
        return _cache

    root = Path(package_dir) if package_dir else Path(__file__).resolve().parent.parent
    info: Dict[str, Any] = {
        "version": __version__,
        "directory": str(root),
        "from_git": False,
        "commit": None,
        "commit_short": None,
        "commit_date": None,
        "subject": None,
        "branch": None,
        "modified": False,
        "remote": None,
        "commit_url": None,
    }

    if (root / ".git").exists():
        commit = _git(["rev-parse", "HEAD"], root)
        if commit:
            info["from_git"] = True
            info["commit"] = commit
            info["commit_short"] = commit[:7]
            info["commit_date"] = _git(["log", "-1", "--format=%cI"], root)
            info["subject"] = _git(["log", "-1", "--format=%s"], root)
            branch = _git(["rev-parse", "--abbrev-ref", "HEAD"], root)
            info["branch"] = None if branch == "HEAD" else branch
            # Nur verfolgte Dateien zaehlen: config.yaml, state/ und venv/
            # stehen in der .gitignore und sind keine Abweichung vom Stand.
            changed = _git(["status", "--porcelain", "--untracked-files=no"], root)
            info["modified"] = bool(changed)
            remote = _git(["remote", "get-url", "origin"], root)
            info["remote"] = remote
            info["commit_url"] = _web_url(remote or "", commit)

    _cache = info
    return info


def short_label(info: Optional[Dict[str, Any]] = None) -> str:
    """Einzeiler fuer Protokoll und Kommandozeile."""
    info = info or build_info()
    parts = ["v%s" % info["version"]]
    if info.get("commit_short"):
        parts.append(info["commit_short"])
        if info.get("commit_date"):
            parts.append(info["commit_date"][:10])
    if info.get("modified"):
        parts.append("(lokal geaendert)")
    return " ".join(parts)
