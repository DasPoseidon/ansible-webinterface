"""Dateien und Ordner verschieben - samt allem, was darauf verweist.

Ein Playbook ist selten allein: Cron-Jobs rufen es auf, andere Playbooks
binden es per import_playbook ein, und es selbst bindet womoeglich weitere
ein - relativ zu seinem eigenen Verzeichnis. Wer es nur verschiebt, laesst
all das ins Leere zeigen. Dieses Modul plant den Umzug deshalb vollstaendig,
zeigt vorher, was sich aendert, und fuehrt ihn transaktional aus:

    1. verschieben (os.rename, atomar)
    2. import_playbook-Verweise umschreiben
    3. alle betroffenen Playbooks mit --syntax-check pruefen
       -> schlaegt das fehl, wird alles zurueckgedreht
    4. verwaltete Cron-Jobs anpassen
    5. ein gemeinsamer Git-Commit

Unverwaltete crontab-Zeilen gehoeren dem Administrator; sie werden nur
gemeldet, nie veraendert.
"""

from __future__ import annotations

import asyncio
import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import yaml

from .config import Config
from .crontab import CronError, CrontabService
from .files import AccessDenied, FileError, FileService, safe_component
from .playbooks import PlaybookService

IMPORT_KEYS = ("import_playbook", "ansible.builtin.import_playbook", "include")

# Ordner, die Ansible relativ zum Playbook sucht - und woran man im Playbook
# erkennt, dass es sie ueberhaupt braucht. Gewarnt wird nur, wenn beides
# zutrifft: eine Warnung, die bei jedem Umzug kommt, liest niemand mehr.
ADJACENT_DIRS = {
    "roles": re.compile(r"^\s*roles\s*:|(?:import|include)_role\b", re.M),
    "files": re.compile(r"^\s*src\s*:", re.M),
    "templates": re.compile(r"^\s*src\s*:|\btemplate\b", re.M),
    "vars": re.compile(r"^\s*vars_files\s*:|include_vars\b", re.M),
    "tasks": re.compile(r"(?:import|include)_tasks\b", re.M),
    "handlers": re.compile(r"(?:import|include)_tasks\b|^\s*handlers\s*:", re.M),
    "library": None,
    "filter_plugins": None,
    "module_utils": None,
    # group_vars/host_vars neben dem Playbook: nur relevant, wenn sie nicht
    # zugleich neben dem Inventory liegen - siehe unten.
    "group_vars": None,
    "host_vars": None,
}


@dataclass
class ImportChange:
    file: str          # Playbook, das umgeschrieben wird (Pfad NACH dem Umzug)
    old_value: str
    new_value: str

    def to_dict(self) -> Dict[str, Any]:
        return {"file": self.file, "old": self.old_value, "new": self.new_value}


@dataclass
class MovePlan:
    source: str
    target: str
    is_dir: bool
    moved_files: int = 0
    moved_playbooks: List[Tuple[str, str]] = field(default_factory=list)
    cron_changes: List[Dict[str, str]] = field(default_factory=list)
    import_changes: List[ImportChange] = field(default_factory=list)
    unmanaged_cron: List[str] = field(default_factory=list)
    warnings: List[str] = field(default_factory=list)
    blocked: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        return {
            "source": self.source,
            "target": self.target,
            "is_dir": self.is_dir,
            "moved_files": self.moved_files,
            "moved_playbooks": [{"old": o, "new": n} for o, n in self.moved_playbooks],
            "cron_changes": self.cron_changes,
            "import_changes": [c.to_dict() for c in self.import_changes],
            "unmanaged_cron": self.unmanaged_cron,
            "warnings": self.warnings,
            "blocked": self.blocked,
        }


class Relocator:
    def __init__(self, cfg: Config, files: FileService, playbooks: PlaybookService,
                 cron: CrontabService) -> None:
        self.cfg = cfg
        self.files = files
        self.playbooks = playbooks
        self.cron = cron
        self.root = cfg.ansible_dir

    # -- Hilfen -----------------------------------------------------------

    def _rel(self, path: Path) -> str:
        return str(Path(os.path.normpath(str(path))).relative_to(self.root))

    @staticmethod
    def _remap(rel: str, source: str, target: str) -> str:
        """Wo landet 'rel', wenn 'source' nach 'target' umzieht?"""
        if rel == source:
            return target
        if rel.startswith(source + "/"):
            return target + rel[len(source):]
        return rel

    @staticmethod
    def _norm(value: str) -> str:
        return os.path.normpath(value.strip())

    # -- Planen -----------------------------------------------------------

    async def plan(self, source_rel: str, dest_dir_rel: str,
                   new_name: Optional[str] = None) -> MovePlan:
        try:
            source = self.files.resolve(source_rel)
            dest_dir = self.files.resolve(dest_dir_rel)
        except (FileError, AccessDenied) as exc:
            return MovePlan(source=source_rel, target="", is_dir=False, blocked=str(exc))

        is_dir = source.is_dir() and not source.is_symlink()
        plan = MovePlan(source=self._rel(source) if source != self.root else "",
                        target="", is_dir=is_dir)

        if source == self.root:
            plan.blocked = "Das Ansible-Verzeichnis selbst kann nicht verschoben werden."
            return plan
        if not dest_dir.is_dir():
            plan.blocked = "Das Ziel ist kein Ordner."
            return plan
        try:
            name = safe_component(new_name if new_name else source.name)
        except FileError as exc:
            plan.blocked = str(exc)
            return plan
        target = dest_dir / name
        plan.target = self._rel(target)

        if target == source:
            plan.blocked = "Quelle und Ziel sind identisch."
            return plan
        if target.exists() or target.is_symlink():
            plan.blocked = "Am Ziel gibt es schon einen Eintrag „%s“." % plan.target
            return plan
        if is_dir and (dest_dir == source or source in dest_dir.parents):
            plan.blocked = "Ein Ordner kann nicht in sich selbst verschoben werden."
            return plan

        # Was in der config.yaml steht, darf hier nicht unter den Fuessen
        # weggezogen werden - die Anwendung schreibt diese Datei nie.
        inventory = self.cfg.inventory
        for label, protected in (("Das Inventory", inventory),
                                 ("Der Daten-/Konfigordner", self.cfg.data_dir)):
            if protected == self.root:
                continue
            if protected == source or (is_dir and source in protected.parents):
                plan.blocked = ("%s ist in der config.yaml eingetragen und kann hier nicht "
                                "verschoben werden. Erst dort den Pfad aendern." % label)
                return plan

        # Betroffene Dateien
        if is_dir:
            members = [p for p in source.rglob("*") if p.is_file() or p.is_symlink()]
        else:
            members = [source]
        plan.moved_files = len(members)

        if is_dir and source.name in ("group_vars", "host_vars"):
            plan.warnings.append(
                "%s wird von Ansible neben dem Inventory bzw. neben den Playbooks gesucht. "
                "An anderer Stelle werden die Variablen darin nicht mehr geladen." % source.name)

        await self._plan_playbooks(plan, source)
        await self._plan_cron(plan)
        return plan

    async def _plan_playbooks(self, plan: MovePlan, source: Path) -> None:
        known = self.playbooks.discover(force=True)
        by_rel = {item["path"]: item for item in known}

        for rel in sorted(by_rel):
            new_rel = self._remap(rel, plan.source, plan.target)
            if new_rel != rel:
                plan.moved_playbooks.append((rel, new_rel))
                old_dir = (self.root / rel).parent
                new_dir = (self.root / new_rel).parent
                if old_dir != new_dir and not plan.is_dir:
                    # Ordner-Umzug nimmt Nachbarn mit; ein einzelnes Playbook nicht
                    try:
                        text = (self.root / rel).read_text(encoding="utf-8", errors="replace")
                    except OSError:
                        text = ""
                    inventory_dir = self.cfg.inventory.parent
                    nearby = []
                    for name, needed in ADJACENT_DIRS.items():
                        if not (old_dir / name).is_dir() or (new_dir / name).is_dir():
                            continue
                        if name in ("group_vars", "host_vars"):
                            # Liegen sie neben dem Inventory, laedt Ansible sie
                            # von dort - egal wo das Playbook liegt.
                            if old_dir == inventory_dir:
                                continue
                        elif needed is not None and not needed.search(text):
                            continue
                        nearby.append(name)
                    if nearby:
                        plan.warnings.append(
                            "%s liegt bisher neben %s. Ansible sucht diese Ordner relativ "
                            "zum Playbook - nach dem Umzug findet es sie dort nicht mehr. "
                            "Fehlende Rollen fallen bei der Syntaxpruefung auf, fehlende "
                            "Dateien (files/, templates/) erst beim Lauf."
                            % (rel, ", ".join(d + "/" for d in nearby)))

        # import_playbook-Verweise: in allen Playbooks, auch den verschobenen
        for rel in sorted(by_rel):
            path = self.root / rel
            try:
                document = yaml.safe_load(path.read_text(encoding="utf-8", errors="replace"))
            except (OSError, yaml.YAMLError):
                continue
            if not isinstance(document, list):
                continue
            new_rel = self._remap(rel, plan.source, plan.target)
            old_dir = path.parent
            new_dir = (self.root / new_rel).parent
            for entry in document:
                if not isinstance(entry, dict):
                    continue
                for key in IMPORT_KEYS:
                    value = entry.get(key)
                    if not isinstance(value, str):
                        continue
                    if "{{" in value:
                        if new_rel != rel:
                            plan.warnings.append(
                                "%s bindet per Variable ein (%s: %s) - das kann ich nicht "
                                "pruefen; bitte nach dem Umzug selbst ansehen." % (rel, key, value))
                        continue
                    absolute = os.path.isabs(value)
                    old_target = Path(os.path.normpath(value if absolute else old_dir / value))
                    try:
                        old_target_rel = self._rel(old_target)
                    except ValueError:
                        continue      # zeigt ausserhalb des Ansible-Verzeichnisses
                    new_target_rel = self._remap(old_target_rel, plan.source, plan.target)
                    if new_rel == rel and new_target_rel == old_target_rel:
                        continue      # weder Verweis noch Ziel bewegen sich
                    new_target = self.root / new_target_rel
                    new_value = (str(new_target) if absolute
                                 else os.path.relpath(new_target, new_dir))
                    if self._norm(new_value) != self._norm(value):
                        plan.import_changes.append(ImportChange(new_rel, value, new_value))

    async def _plan_cron(self, plan: MovePlan) -> None:
        try:
            data = await self.cron.list_jobs()
        except CronError:
            return
        for job in data.get("jobs", []):
            playbook = self._norm(job.get("playbook") or "")
            if playbook.startswith(str(self.root) + "/"):
                playbook = playbook[len(str(self.root)) + 1:]
            new = self._remap(playbook, plan.source, plan.target)
            if new != playbook:
                plan.cron_changes.append({"id": job["id"], "name": job.get("name") or job["id"],
                                          "old": job.get("playbook"), "new": new})
        # Eigene Zeilen des Administrators: nur melden
        needles = {old for old, _ in plan.moved_playbooks}
        needles |= {str(self.root / old) for old, _ in plan.moved_playbooks}
        if plan.is_dir:
            needles.add(plan.source + "/")
        for item in data.get("unmanaged", []):
            raw = item.get("raw") or ""
            if any(needle and needle in raw for needle in needles):
                plan.unmanaged_cron.append(raw)

    # -- Ausfuehren -------------------------------------------------------

    @staticmethod
    def _rewrite_import(text: str, old: str, new: str) -> Tuple[str, int]:
        pattern = re.compile(
            r"^(\s*-?\s*(?:ansible\.builtin\.)?(?:import_playbook|include)\s*:\s*)"
            r"([\"']?)" + re.escape(old) + r"\2(\s*(?:#.*)?)$", re.MULTILINE)
        return pattern.subn(lambda m: m.group(1) + m.group(2) + new + m.group(2) + m.group(3),
                            text)

    async def _syntax_check(self, rels: List[str]) -> List[Dict[str, str]]:
        semaphore = asyncio.Semaphore(4)

        async def one(rel: str) -> Optional[Dict[str, str]]:
            async with semaphore:
                result = await self.playbooks.syntax_check(rel)
            if result["ok"]:
                return None
            lines = [l for l in result["output"].splitlines() if l.strip()][:6]
            return {"playbook": rel, "output": "\n".join(lines)}

        results = await asyncio.gather(*(one(rel) for rel in rels))
        return [r for r in results if r]

    async def execute(self, source_rel: str, dest_dir_rel: str, new_name: Optional[str],
                      *, user: str, force: bool = False) -> Dict[str, Any]:
        plan = await self.plan(source_rel, dest_dir_rel, new_name)
        result: Dict[str, Any] = {"plan": plan.to_dict(), "moved": False}
        if plan.blocked:
            result["error"] = plan.blocked
            return result

        source = self.root / plan.source
        target = self.root / plan.target

        # 1) Verschieben
        try:
            os.rename(str(source), str(target))
        except OSError as exc:
            result["error"] = "Verschieben fehlgeschlagen: %s" % exc
            return result

        # 2) Verweise umschreiben, Originale fuer den Rueckweg merken
        originals: Dict[Path, str] = {}
        unresolved: List[str] = []
        by_file: Dict[str, List[ImportChange]] = {}
        for change in plan.import_changes:
            by_file.setdefault(change.file, []).append(change)
        try:
            for rel, changes in by_file.items():
                path = self.root / rel
                text = path.read_text(encoding="utf-8")
                originals[path] = text
                for change in changes:
                    text, count = self._rewrite_import(text, change.old_value, change.new_value)
                    if not count:
                        unresolved.append("%s: %s" % (rel, change.old_value))
                if text != originals[path]:
                    self.files._atomic_write(path, text)
        except (OSError, FileError) as exc:
            self._rollback(source, target, originals)
            result["error"] = "Verweise konnten nicht angepasst werden: %s" % exc
            return result

        # 3) Pruefen
        to_check = sorted({new for _, new in plan.moved_playbooks} | set(by_file))
        failures = await self._syntax_check(to_check) if to_check else []
        result["checked"] = to_check
        result["failures"] = failures
        if failures and not force:
            self._rollback(source, target, originals)
            result["rolled_back"] = True
            result["error"] = ("Nach dem Verschieben bestanden %d Playbook(s) die Syntaxpruefung "
                               "nicht. Es wurde nichts veraendert." % len(failures))
            return result

        # 4) Cron - zuletzt, damit ein Rueckweg vorher ohne crontab auskommt
        cron_done: List[Dict[str, str]] = []
        if plan.cron_changes:
            try:
                await self.cron.retarget_playbooks(
                    {c["id"]: c["new"] for c in plan.cron_changes}, user=user)
                cron_done = plan.cron_changes
            except CronError as exc:
                self._rollback(source, target, originals)
                result["rolled_back"] = True
                result["error"] = ("Die crontab liess sich nicht anpassen (%s). Der Umzug wurde "
                                   "rueckgaengig gemacht." % exc)
                return result

        # 5) Ein gemeinsamer Commit
        paths = [source, target] + list(originals)
        lines = ["Verschiebt %s nach %s" % (plan.source, plan.target), ""]
        if plan.import_changes:
            lines.append("Angepasste Verweise:")
            lines += ["  %s: %s -> %s" % (c.file, c.old_value, c.new_value)
                      for c in plan.import_changes]
        if cron_done:
            lines.append("Angepasste Cron-Jobs (crontab, nicht im Repository):")
            lines += ["  %s: %s -> %s" % (c["name"], c["old"], c["new"]) for c in cron_done]
        lines += ["", "Ueber das Ansible-Webinterface von %s." % user]
        git_result: Dict[str, Any] = {"committed": False}
        if self.files.git.enabled and self.cfg.git_cfg.get("auto_commit"):
            git_result = await self.files.git.commit_paths(paths, "\n".join(lines), user)

        self.playbooks.discover(force=True)
        result.update({"moved": True, "git": git_result, "cron_changed": cron_done,
                       "unresolved": unresolved, "forced": bool(failures)})
        return result

    def _rollback(self, source: Path, target: Path, originals: Dict[Path, str]) -> None:
        for path, text in originals.items():
            try:
                self.files._atomic_write(path, text)
            except FileError:
                pass
        try:
            os.rename(str(target), str(source))
        except OSError:
            pass
        # Pfade der Originale lagen ggf. im verschobenen Ordner - nach dem
        # Zurueckbenennen stimmen sie wieder, weil der Inhalt mitgewandert ist.
