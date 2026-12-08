"""Nur ausgewaehlte Schritte eines Playbooks ausfuehren.

Ansible selbst kann das nicht: es gibt --tags (setzt Tags voraus) und
--start-at-task (ab einem Schritt). Fuer eine beliebige Auswahl wird eine
gefilterte Kopie des Playbooks erzeugt - im selben Ordner wie das
Original, damit relative Pfade (roles/, files/, import_playbook) gleich
bleiben. Gelesen und geschrieben wird mit ruamel.yaml, damit Vault-Werte
(!vault) und alles andere unveraendert in die Kopie wandern.

Auswaehlbar sind die Eintraege, wie sie im Playbook stehen: einzelne Tasks,
Bloecke, eingebundene Task-Dateien und Rollen jeweils als Ganzes. Handler
bleiben immer erhalten. Ein Play, in dem nichts mehr ausgewaehlt ist, faellt
ganz weg - es sammelt dann auch keine Fakten.
"""

from __future__ import annotations

import hashlib
import io
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from ruamel.yaml import YAML

SECTIONS = ("pre_tasks", "roles", "tasks", "post_tasks")
SECTION_LABELS = {"pre_tasks": "pre_tasks", "roles": "Rollen", "tasks": "Tasks",
                  "post_tasks": "post_tasks"}
TEMP_PREFIX = ".aw-auswahl-"
KEY_RE = re.compile(r"^p(\d+)(?:/(pre_tasks|roles|tasks|post_tasks)/(\d+))?$")

# Schluessel eines Tasks, die kein Modul sind
TASK_KEYWORDS = {
    "name", "when", "register", "tags", "loop", "loop_control", "notify", "vars",
    "args", "become", "become_user", "become_method", "become_flags", "ignore_errors",
    "ignore_unreachable", "changed_when", "failed_when", "delegate_to", "delegate_facts",
    "run_once", "until", "retries", "delay", "environment", "no_log", "check_mode",
    "diff", "any_errors_fatal", "collections", "connection", "debugger",
    "module_defaults", "throttle", "timeout", "async", "poll", "local_action", "action",
    "listen", "port", "remote_user", "block", "rescue", "always",
}
INCLUDE_MODULES = {"include_tasks", "import_tasks", "include_role", "import_role", "include",
                   "ansible.builtin.include_tasks", "ansible.builtin.import_tasks",
                   "ansible.builtin.include_role", "ansible.builtin.import_role"}


class SelectionError(Exception):
    """Die Auswahl passt nicht (mehr) zum Playbook."""


def _yaml() -> YAML:
    rt = YAML()
    rt.preserve_quotes = True
    rt.width = 4096
    return rt


def text_sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _tags(entry: Any) -> List[str]:
    tags = entry.get("tags") if isinstance(entry, dict) else None
    if isinstance(tags, str):
        return [t.strip() for t in tags.split(",") if t.strip()]
    if isinstance(tags, list):
        return [str(t) for t in tags]
    return []


def _describe(entry: Any, section: str) -> Tuple[str, str]:
    """(Beschriftung, Art) eines Eintrags."""
    if section == "roles":
        if isinstance(entry, dict):
            role = entry.get("role") or entry.get("name") or "?"
        else:
            role = entry
        return "Rolle: %s" % role, "role"
    if not isinstance(entry, dict):
        return str(entry), "task"
    name = entry.get("name")
    if "block" in entry:
        return ("Block: %s" % name) if name else "Block", "block"
    module = next((str(k) for k in entry if str(k) not in TASK_KEYWORDS), None)
    if module in INCLUDE_MODULES:
        target = entry.get(module)
        if isinstance(target, dict):
            target = target.get("file") or target.get("name")
        return (str(name) if name else "%s: %s" % (module.split(".")[-1], target)), "include"
    if name:
        return str(name), "task"
    return module or "(ohne Namen)", "task"


def outline(text: str) -> Dict[str, Any]:
    """Was sich auswaehlen laesst - in der Reihenfolge des Playbooks."""
    try:
        document = _yaml().load(text)
    except Exception as exc:
        raise SelectionError("Das Playbook laesst sich nicht einlesen: %s" % exc)
    if not isinstance(document, list):
        raise SelectionError("Das ist kein Playbook (erwartet wird eine Liste von Plays).")
    plays: List[Dict[str, Any]] = []
    total = 0
    for index, play in enumerate(document):
        if not isinstance(play, dict):
            continue
        imported = play.get("import_playbook") or play.get("ansible.builtin.import_playbook")
        if imported:
            plays.append({"key": "p%d" % index, "name": "Playbook einbinden: %s" % imported,
                          "hosts": "", "kind": "import", "sections": []})
            total += 1
            continue
        sections = []
        for section in SECTIONS:
            items = play.get(section)
            if not isinstance(items, list) or not items:
                continue
            entries = []
            for position, entry in enumerate(items):
                label, kind = _describe(entry, section)
                entries.append({"key": "p%d/%s/%d" % (index, section, position),
                                "label": label, "kind": kind, "tags": _tags(entry)})
                total += 1
            sections.append({"section": section, "label": SECTION_LABELS[section],
                             "items": entries})
        hosts = play.get("hosts")
        if isinstance(hosts, list):
            hosts = ",".join(str(h) for h in hosts)
        plays.append({"key": "p%d" % index, "name": str(play.get("name") or hosts or "Play"),
                      "hosts": str(hosts or ""), "kind": "play", "sections": sections,
                      "handlers": len(play.get("handlers") or [])})
    return {"sha256": text_sha(text), "plays": plays, "total": total}


def filtered_playbook(text: str, keep: List[str]) -> Tuple[str, Dict[str, Any]]:
    """Baut die gefilterte Fassung und beschreibt, was laeuft und was nicht."""
    wanted: Set[str] = set()
    for key in keep:
        if not isinstance(key, str) or not KEY_RE.match(key):
            raise SelectionError("Ungueltiger Auswahlschluessel: %r" % key)
        wanted.add(key)
    rt = _yaml()
    document = rt.load(text)
    if not isinstance(document, list):
        raise SelectionError("Das ist kein Playbook.")
    info = outline(text)
    known = {play["key"] for play in info["plays"] if play["kind"] == "import"}
    known |= {item["key"] for play in info["plays"] for section in play["sections"]
              for item in section["items"]}
    unknown = wanted - known
    if unknown:
        raise SelectionError("Die Auswahl passt nicht zum Playbook: %s" % ", ".join(sorted(unknown)))

    result = type(document)()
    for index, play in enumerate(document):
        play_key = "p%d" % index
        if not isinstance(play, dict):
            result.append(play)
            continue
        if play.get("import_playbook") or play.get("ansible.builtin.import_playbook"):
            if play_key in wanted:
                result.append(play)
            continue
        selectable = 0
        remaining = 0
        for section in SECTIONS:
            items = play.get(section)
            if not isinstance(items, list) or not items:
                continue
            # rueckwaerts loeschen, damit die Positionen der uebrigen stimmen
            for position in range(len(items) - 1, -1, -1):
                selectable += 1
                if "%s/%s/%d" % (play_key, section, position) in wanted:
                    remaining += 1
                else:
                    del items[position]
            if not items:
                del play[section]
        if selectable and not remaining:
            continue        # nichts mehr ausgewaehlt: Play faellt ganz weg
        result.append(play)

    # Beschriftungen in Playbook-Reihenfolge
    kept_labels: List[str] = []
    skipped_labels: List[str] = []
    for play in info["plays"]:
        if play["kind"] == "import":
            (kept_labels if play["key"] in wanted else skipped_labels).append(play["name"])
            continue
        for section in play["sections"]:
            for item in section["items"]:
                (kept_labels if item["key"] in wanted else skipped_labels).append(item["label"])
    if not kept_labels:
        raise SelectionError("Es ist kein Schritt ausgewaehlt.")
    buffer = io.StringIO()
    rt.dump(result, buffer)
    summary = {"selected": len(kept_labels), "total": info["total"],
               "kept": kept_labels, "skipped": skipped_labels}
    return buffer.getvalue(), summary


def temp_path(playbook: Path, run_id: str) -> Path:
    return playbook.parent / ("%s%s%s" % (TEMP_PREFIX, run_id, playbook.suffix or ".yml"))


def cleanup_stale(root: Path) -> int:
    """Raeumt Kopien auf, die ein abgebrochener Dienst liegen gelassen hat."""
    removed = 0
    for path in root.rglob(TEMP_PREFIX + "*"):
        if ".git" in path.parts:
            continue
        try:
            path.unlink()
            removed += 1
        except OSError:
            continue
    return removed
