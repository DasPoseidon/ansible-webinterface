"""Das Inventory als Tabelle: Hosts als Zeilen, ihre Variablen als Spalten.

Zwei YAML-Bibliotheken, zwei Aufgaben:

* ruamel.yaml haelt die Datei zusammen. Was nicht angefasst wird, kommt
  byte-genau so zurueck, wie es war - Kommentare, Anfuehrungszeichen,
  Reihenfolge.
* PyYAML bestimmt die Bedeutung. Ansible liest YAML 1.1, ruamel 1.2; dort
  ist "yes" ein String und "0755" die Zahl 755, fuer Ansible aber True und
  493. Was ein Wert *bedeutet*, entscheidet deshalb immer PyYAML.

Vor jedem Speichern wird mit Ansibles Lesart verglichen: bei allen Hosts und
Variablen, die nicht bearbeitet wurden, muss alles gleich bleiben, und die
bearbeiteten muessen genau den gewollten Wert haben. Sonst wird nicht
gespeichert.
"""

from __future__ import annotations

import io
import re
from typing import Any, Dict, Iterator, List, Optional, Tuple

import yaml
from ruamel.yaml import YAML
from ruamel.yaml.comments import CommentedMap
from ruamel.yaml.scalarstring import DoubleQuotedScalarString, SingleQuotedScalarString


class TableError(Exception):
    """Das Inventory laesst sich nicht als Tabelle bearbeiten."""


# -- YAML-Werkzeuge --------------------------------------------------------


def _detect_indent(text: str) -> Tuple[int, int, int]:
    """Einrueckung der Datei erraten, damit beim Speichern nichts verrutscht."""
    mapping = None
    seq_offset = None
    lines = [l for l in text.splitlines() if l.strip() and not l.lstrip().startswith("#")]
    for current, following in zip(lines, lines[1:]):
        cur = len(current) - len(current.lstrip(" "))
        nxt = len(following) - len(following.lstrip(" "))
        stripped = following.lstrip(" ")
        if current.rstrip().endswith(":") and nxt > cur:
            if stripped.startswith("- "):
                if seq_offset is None:
                    seq_offset = nxt - cur
            elif mapping is None:
                mapping = nxt - cur
        if mapping is not None and seq_offset is not None:
            break
    mapping = mapping or 2
    offset = seq_offset if seq_offset is not None else 0
    return mapping, max(offset + 2, mapping), offset


def _round_trip(text: str) -> YAML:
    rt = YAML()
    rt.preserve_quotes = True
    rt.width = 4096
    mapping, sequence, offset = _detect_indent(text)
    rt.indent(mapping=mapping, sequence=sequence, offset=offset)
    return rt


def _dump(rt: YAML, data: Any) -> str:
    buffer = io.StringIO()
    rt.dump(data, buffer)
    return buffer.getvalue()


def _type_name(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "bool"
    if isinstance(value, int):
        return "int"
    if isinstance(value, float):
        return "float"
    if isinstance(value, list):
        return "list"
    if isinstance(value, dict):
        return "dict"
    return "str"


def _strip_comment(fragment: str) -> str:
    """Schneidet einen Zeilenkommentar ab - aber nicht ein # in Anfuehrungszeichen."""
    quote = None
    depth = 0
    for index, char in enumerate(fragment):
        if quote:
            if char == quote:
                quote = None
            continue
        if char in "'\"":
            quote = char
        elif char in "[{":
            depth += 1
        elif char in "]}":
            depth -= 1
        elif char == "#" and depth <= 0 and (index == 0 or fragment[index - 1] in " \t"):
            return fragment[:index].rstrip()
    return fragment.rstrip()


# -- Gruppen und Hosts durchlaufen ----------------------------------------
#
# Ein Host kann in mehreren Gruppen stehen. Ansible fuehrt alle Vorkommen
# zusammen; bei gleichen Variablen gewinnt das letzte in Dateireihenfolge.
# Die Reihenfolge folgt dabei den Schluesseln in der Datei: steht children:
# vor hosts:, werden erst die Untergruppen gelesen. Gegen ansible-inventory
# geprueft.


def _walk(document: Any) -> Iterator[Tuple[str, str, str, Any]]:
    """Liefert ("group", Ort, Name, Knoten) und ("hosts", Ort, Name, hosts) in Lesereihenfolge."""
    if not isinstance(document, dict):
        return

    def visit(name: str, node: Any, location: str) -> Iterator[Tuple[str, str, str, Any]]:
        yield "group", location, name, node
        if not isinstance(node, dict):
            return
        for key, value in node.items():
            if key == "hosts" and isinstance(value, dict):
                yield "hosts", location, name, value
            elif key == "children" and isinstance(value, dict):
                for child, sub in value.items():
                    yield from visit(str(child), sub, location + "/children/" + str(child))

    for name, node in document.items():
        yield from visit(str(name), node, str(name))


def _occurrences(document: Any) -> Dict[str, List[Tuple[str, str, Any]]]:
    """Host -> [(Ort, Gruppe, Variablen oder None)] in Lesereihenfolge."""
    out: Dict[str, List[Tuple[str, str, Any]]] = {}
    for kind, location, group, hosts in _walk(document):
        if kind != "hosts":
            continue
        for host, variables in hosts.items():
            out.setdefault(str(host), []).append((location, group, variables))
    return out


def _effective(document: Any) -> Dict[str, Dict[str, Any]]:
    """Was Ansible je Host als Host-Variablen sieht."""
    out: Dict[str, Dict[str, Any]] = {}
    for host, occs in _occurrences(document).items():
        merged: Dict[str, Any] = {}
        for _loc, _group, variables in occs:
            if isinstance(variables, dict):
                merged.update(variables)
        out[host] = merged
    return out


def _memberships(document: Any) -> Dict[str, List[str]]:
    out: Dict[str, List[str]] = {}
    for host, occs in _occurrences(document).items():
        groups: List[str] = []
        for _loc, group, _vars in occs:
            if group not in groups:
                groups.append(group)
        out[host] = groups
    return out


def _without_hosts(document: Any) -> Any:
    """Das Inventory ohne die hosts-Abschnitte - fuer den Vergleich des Rests."""
    if isinstance(document, dict):
        out = {k: _without_hosts(v) for k, v in document.items() if k != "hosts"}
        return out or None
    if isinstance(document, list):
        return [_without_hosts(v) for v in document]
    return document


# -- Laden -----------------------------------------------------------------


def load_table(text: str) -> Dict[str, Any]:
    if not text.strip():
        raise TableError("Das Inventory ist leer.")
    try:
        meaning = yaml.safe_load(text)
    except yaml.YAMLError as exc:
        raise TableError("Das Inventory ist kein gueltiges YAML: %s" % exc)
    if not isinstance(meaning, dict):
        raise TableError("Das ist kein Inventory im YAML-Format (INI-Inventories "
                         "lassen sich nur als Text bearbeiten).")
    rt = _round_trip(text)
    try:
        tree = rt.load(text)
    except Exception as exc:                              # pragma: no cover
        raise TableError("Das Inventory laesst sich nicht einlesen: %s" % exc)

    source_lines = text.splitlines()
    effective = _effective(meaning)
    meaning_occs = _occurrences(meaning)
    groups: List[Dict[str, str]] = []
    for kind, location, group, _node in _walk(tree):
        if kind == "group" and group not in {g["name"] for g in groups}:
            groups.append({"name": group, "location": location})

    rows: List[Dict[str, Any]] = []
    columns: List[str] = []
    for host, occs in _occurrences(tree).items():
        cells: Dict[str, Dict[str, Any]] = {}
        definers: Dict[str, List[int]] = {}
        for index, (_loc, _group, variables) in enumerate(occs):
            if isinstance(variables, dict):
                for key in variables:
                    definers.setdefault(str(key), []).append(index)
        for key, indexes in definers.items():
            if key not in columns:
                columns.append(key)
            value = effective[host].get(key)
            last = indexes[-1]
            variables = occs[last][2]
            raw_key = next(k for k in variables if str(k) == key)
            text_value, is_complex = _display(variables, raw_key, value, source_lines)
            cell = {"text": text_value, "type": _type_name(value), "complex": is_complex}
            differing = []
            for i in indexes:
                semantic_vars = meaning_occs[host][i][2] or {}
                if semantic_vars.get(key) != value:
                    differing.append(occs[i][1])
            if differing:
                cell["conflict"] = {
                    "used_from": occs[last][1],
                    "overridden": differing,
                }
            cells[key] = cell
        groups_of_host: List[str] = []
        for _loc, group, _vars in occs:
            if group not in groups_of_host:
                groups_of_host.append(group)
        rows.append({"key": host, "name": host, "groups": groups_of_host, "cells": cells})

    if "ansible_host" in columns:
        columns.remove("ansible_host")
        columns.insert(0, "ansible_host")
    preserved = _dump(rt, tree) == text
    return {"rows": rows, "columns": columns, "groups": groups,
            "format_preserved": preserved}


def _display(mapping: CommentedMap, key: Any, value: Any,
             lines: List[str]) -> Tuple[str, bool]:
    """Der Wert so, wie er in der Datei steht - nicht wie ihn eine Bibliothek deutet."""
    if value is None:
        return "", False
    try:
        line, col = mapping.lc.value(key)
    except (AttributeError, KeyError, TypeError):
        line, col = None, None
    if line is not None and 0 <= line < len(lines):
        fragment = _strip_comment(lines[line][col:])
        if fragment:
            try:
                if yaml.safe_load(fragment) == value:
                    return fragment, False
            except yaml.YAMLError:
                pass
    flat = yaml.safe_dump(value, default_flow_style=True, width=10 ** 9,
                          allow_unicode=True).strip()
    if flat.endswith("\n..."):
        flat = flat[:-4].strip()
    return flat, isinstance(value, (list, dict))


# -- Speichern -------------------------------------------------------------


def _node_from_text(raw: str, original: Any, original_node: Any) -> Tuple[Any, Any]:
    """Baut den neuen Wert fuer eine Zelle.

    Gibt (Knoten fuer ruamel, Bedeutung fuer Ansible) zurueck. Geschrieben wird
    der Text so, wie er getippt wurde - ein Tabellenfeld enthaelt YAML wie die
    Datei. Ausnahme: war der Wert vorher ein String und ist die Eingabe keine
    Liste und kein Mapping, bleibt er ein String. Aus Version "1.10" soll
    beim Aendern auf 1.20 nicht die Zahl 1.2 werden.
    """
    stripped = raw.strip()
    try:
        meaning = yaml.safe_load(stripped) if stripped else None
    except yaml.YAMLError as exc:
        raise TableError("„%s“ ist kein gueltiger Wert: %s" % (raw, str(exc).splitlines()[0]))
    if isinstance(original, str) and not stripped.startswith(("[", "{")):
        if meaning == stripped and not _needs_quotes(stripped):
            return stripped, stripped
        double = isinstance(original_node, DoubleQuotedScalarString)
        return ((DoubleQuotedScalarString if double else SingleQuotedScalarString)(stripped),
                stripped)
    rt = YAML()
    rt.preserve_quotes = True
    rt.width = 4096
    node = rt.load("v: " + stripped)["v"]
    return node, meaning


def _needs_quotes(text: str) -> bool:
    """Wuerde Ansible diesen Text ohne Anfuehrungszeichen anders lesen?"""
    try:
        return yaml.safe_load(text) != text
    except yaml.YAMLError:
        return True


HOSTNAME_RE = re.compile(r"^[A-Za-z0-9_.:\-\[\]]+$")
VARNAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


class _Tree:
    """Zugriff auf die Gruppen in der ruamel-Struktur."""

    def __init__(self, tree: Any) -> None:
        self.tree = tree

    def locations(self) -> Dict[str, str]:
        """Gruppe -> erster Ort, an dem sie definiert ist."""
        out: Dict[str, str] = {}
        for kind, location, group, _node in _walk(self.tree):
            if kind == "group":
                out.setdefault(group, location)
        return out

    def node(self, location: str) -> Any:
        parts = location.split("/")
        parent, key = self.tree, parts[0]
        index = 1
        while index < len(parts):
            parent = parent[key][parts[index]]
            key = parts[index + 1]
            index += 2
        if parent[key] is None:
            # "gruppe:" ohne Inhalt - fuer neue Hosts in ein Mapping verwandeln
            parent[key] = CommentedMap()
        return parent[key]

    def hosts(self, location: str, create: bool = False) -> Optional[CommentedMap]:
        node = self.node(location)
        hosts = node.get("hosts")
        if hosts is None and create:
            hosts = CommentedMap()
            node["hosts"] = hosts
        return hosts

    def occurrences(self, host: str) -> List[Tuple[str, str, CommentedMap]]:
        """[(Ort, Gruppe, hosts-Mapping)] fuer einen Host, in Lesereihenfolge."""
        out = []
        for kind, location, group, hosts in _walk(self.tree):
            if kind == "hosts" and host in hosts:
                out.append((location, group, hosts))
        return out


def _ensure_map(hosts: CommentedMap, host: str) -> CommentedMap:
    variables = hosts[host]
    if not isinstance(variables, dict):
        variables = CommentedMap()
        hosts[host] = variables
    elif getattr(variables, "fa", None) is not None and variables.fa.flow_style():
        variables.fa.set_block_style()
    return variables


def _rename_key(mapping: CommentedMap, old: str, new: str) -> None:
    position = list(mapping.keys()).index(old)
    value = mapping.pop(old)
    mapping.insert(position, new, value)


def apply_changes(text: str, changes: List[Dict[str, Any]]) -> Tuple[str, Dict[str, Any]]:
    """Wendet die Tabellenaenderungen an und prueft das Ergebnis mit Ansibles Lesart."""
    rt = _round_trip(text)
    tree = rt.load(text)
    before = yaml.safe_load(text)
    expected_vars = _effective(before)
    expected_groups = {h: set(g) for h, g in _memberships(before).items()}
    access = _Tree(tree)
    summary = {"changed": 0, "added": 0, "deleted": 0, "renamed": 0, "regrouped": 0}

    for change in changes:
        key = change.get("key")
        name = str(change.get("name") or "").strip()
        wanted = [str(g).strip() for g in (change.get("groups") or []) if str(g).strip()]
        locations = access.locations()

        if not change.get("deleted"):
            if not name or not HOSTNAME_RE.match(name):
                raise TableError("„%s“ ist kein gueltiger Hostname." % name)
            if not wanted:
                raise TableError("Host %s muss in mindestens einer Gruppe bleiben." % name)
            for group in wanted:
                if group not in locations:
                    raise TableError("Unbekannte Gruppe: %s" % group)

        if key:
            occs = access.occurrences(key)
            if not occs:
                raise TableError("Host %s steht nicht mehr im Inventory. Bitte neu laden." % key)
            if change.get("deleted"):
                for _loc, _group, hosts in occs:
                    del hosts[key]
                expected_vars.pop(key, None)
                expected_groups.pop(key, None)
                summary["deleted"] += 1
                continue
            semantic = dict(expected_vars.pop(key, {}))
            old_groups = []
            for _loc, group, _h in occs:
                if group not in old_groups:
                    old_groups.append(group)
            expected_groups.pop(key, None)
        else:
            if any(access.occurrences(name)) or name in expected_vars:
                raise TableError("Den Host %s gibt es schon." % name)
            first = access.hosts(locations[wanted[0]], create=True)
            first[name] = None
            key = name
            semantic = {}
            old_groups = [wanted[0]]
            summary["added"] += 1

        # 1) Gruppen: neue Mitgliedschaften als leere Eintraege anhaengen,
        #    weggefallene entfernen - deren Variablen ziehen um, falls sie galten
        added_groups = [g for g in wanted if g not in old_groups]
        removed_groups = [g for g in old_groups if g not in wanted]
        for group in added_groups:
            hosts = access.hosts(locations[group], create=True)
            if key not in hosts:
                hosts[key] = None
        orphaned: Dict[str, Any] = {}
        for location, group, hosts in access.occurrences(key):
            if group in removed_groups:
                variables = hosts[key]
                if isinstance(variables, dict):
                    for var, node in variables.items():
                        orphaned[str(var)] = node
                del hosts[key]
        if orphaned:
            # Nur was dort zuletzt galt, muss erhalten bleiben: nachrechnen,
            # welche Werte ohne das entfernte Vorkommen nicht mehr stimmen, und
            # diese beim letzten verbleibenden Vorkommen ablegen - danach kann
            # nichts mehr ueberschreiben.
            current = _effective(yaml.safe_load(_dump(rt, tree))).get(key, {})
            remaining = access.occurrences(key)
            target = None
            for var, node in orphaned.items():
                if var in semantic and (var not in current or current[var] != semantic[var]):
                    if target is None:
                        target = _ensure_map(remaining[-1][2], key)
                    target[var] = node
        if added_groups or removed_groups:
            summary["regrouped"] += 1 if change.get("key") else 0

        # 2) Variablen: dort aendern, wo der geltende Wert steht
        touched = False
        for column, raw in (change.get("set") or {}).items():
            column = str(column).strip()
            if not VARNAME_RE.match(column):
                raise TableError("„%s“ ist kein gueltiger Variablenname." % column)
            occs = access.occurrences(key)
            definers = [(loc, grp, hosts) for loc, grp, hosts in occs
                        if isinstance(hosts[key], dict) and column in hosts[key]]
            touched = True
            if raw is None or str(raw).strip() == "":
                for _l, _g, hosts in definers:
                    del hosts[key][column]
                semantic.pop(column, None)
                continue
            if definers:
                hosts = definers[-1][2]
            else:
                with_vars = [h for _l, _g, h in occs if isinstance(h[key], dict) and h[key]]
                hosts = with_vars[0] if with_vars else occs[0][2]
            variables = _ensure_map(hosts, key)
            node, meaning = _node_from_text(str(raw), semantic.get(column), variables.get(column))
            variables[column] = node
            semantic[column] = meaning
        if touched and change.get("key"):
            summary["changed"] += 1

        # Leere Mappings wieder zu "host:" machen
        for _l, _g, hosts in access.occurrences(key):
            if isinstance(hosts[key], dict) and not hosts[key]:
                hosts[key] = None

        # 3) Umbenennen - in allen Vorkommen
        if name != key:
            if access.occurrences(name):
                raise TableError("Den Host %s gibt es schon." % name)
            for _l, _g, hosts in access.occurrences(key):
                _rename_key(hosts, key, name)
            if change.get("key"):
                summary["renamed"] += 1

        expected_vars[name] = semantic
        expected_groups[name] = set(wanted)

    new_text = _dump(rt, tree)

    # Gegenprobe mit Ansibles Lesart
    after = yaml.safe_load(new_text)
    actual_vars = _effective(after)
    actual_groups = {h: set(g) for h, g in _memberships(after).items()}
    problems = []
    for host in sorted(set(expected_vars) | set(actual_vars)):
        if expected_vars.get(host) != actual_vars.get(host):
            problems.append("%s: Variablen erwartet %r, waeren %r" % (
                host, expected_vars.get(host), actual_vars.get(host)))
        if expected_groups.get(host) != actual_groups.get(host):
            problems.append("%s: Gruppen erwartet %s, waeren %s" % (
                host, sorted(expected_groups.get(host) or []),
                sorted(actual_groups.get(host) or [])))
    if _without_hosts(before) != _without_hosts(after):
        problems.append("ausserhalb der Hosts wuerde sich etwas aendern")
    if problems:
        raise TableError("Die Aenderung wuerde mehr veraendern als gewollt - es wurde nichts "
                         "gespeichert. " + "; ".join(problems[:5]))
    return new_text, summary

