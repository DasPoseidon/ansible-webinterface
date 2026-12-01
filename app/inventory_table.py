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


def _walk(document: Any) -> Iterator[Tuple[str, str, Any]]:
    """Liefert (Ort, Gruppe, hosts-Mapping) fuer jede Gruppe im Inventory."""
    if not isinstance(document, dict):
        return

    def visit(name: str, node: Any, location: str) -> Iterator[Tuple[str, str, Any]]:
        if not isinstance(node, dict):
            yield location, name, None
            return
        yield location, name, node.get("hosts")
        children = node.get("children")
        if isinstance(children, dict):
            for child, sub in children.items():
                yield from visit(str(child), sub, location + "/children/" + str(child))

    for name, node in document.items():
        yield from visit(str(name), node, str(name))


def _host_definitions(document: Any) -> Dict[Tuple[str, str], Dict[str, Any]]:
    """(Ort, Host) -> direkt beim Host stehende Variablen."""
    out: Dict[Tuple[str, str], Dict[str, Any]] = {}
    for location, _group, hosts in _walk(document):
        if not isinstance(hosts, dict):
            continue
        for host, variables in hosts.items():
            out[(location, str(host))] = dict(variables) if isinstance(variables, dict) else {}
    return out


def _without_hosts(document: Any) -> Any:
    """Das Inventory ohne die hosts-Abschnitte - fuer den Vergleich des Rests."""
    if isinstance(document, dict):
        return {k: (None if k == "hosts" else _without_hosts(v)) for k, v in document.items()}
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
    meaning_defs = _host_definitions(meaning)
    groups: List[Dict[str, str]] = []
    seen_groups = set()
    rows: List[Dict[str, Any]] = []
    columns: List[str] = []

    for location, group, hosts in _walk(tree):
        if group not in seen_groups:
            seen_groups.add(group)
            groups.append({"name": group, "location": location})
        if not isinstance(hosts, dict):
            continue
        for host, variables in hosts.items():
            host = str(host)
            semantic = meaning_defs.get((location, host), {})
            cells: Dict[str, Dict[str, Any]] = {}
            if isinstance(variables, dict):
                for key in variables:
                    key_s = str(key)
                    if key_s not in columns:
                        columns.append(key_s)
                    value = semantic.get(key_s)
                    display = _display(variables, key, value, source_lines)
                    cells[key_s] = {"text": display[0], "type": _type_name(value),
                                    "complex": display[1]}
            rows.append({"key": location + "::" + host, "location": location,
                         "group": group, "name": host, "cells": cells})

    # ansible_host zuerst - das ist die Spalte, nach der man meist sucht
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
            # Nur einzeilige Werte; ein Block-Wert beginnt erst auf der naechsten Zeile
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


def apply_changes(text: str, changes: List[Dict[str, Any]]) -> Tuple[str, Dict[str, Any]]:
    """Wendet die Tabellenaenderungen an und prueft das Ergebnis."""
    rt = _round_trip(text)
    tree = rt.load(text)
    before = yaml.safe_load(text)
    expected = _host_definitions(before)

    locations: Dict[str, Any] = {}
    group_location: Dict[str, str] = {}
    for location, group, _hosts in _walk(tree):
        locations[location] = None
        group_location.setdefault(group, location)

    def group_node(location: str) -> CommentedMap:
        node = tree
        parts = location.split("/")
        node = tree[parts[0]]
        index = 1
        while index < len(parts):
            node = node[parts[index]][parts[index + 1]]
            index += 2
        if node is None:
            raise TableError("Die Gruppe an %s ist leer und kann keine Hosts aufnehmen." % location)
        return node

    def hosts_of(location: str, create: bool = False) -> Optional[CommentedMap]:
        node = group_node(location)
        hosts = node.get("hosts")
        if hosts is None and create:
            hosts = CommentedMap()
            node["hosts"] = hosts
        return hosts

    summary = {"changed": 0, "added": 0, "deleted": 0, "renamed": 0, "moved": 0}

    for change in changes:
        key = change.get("key")
        name = str(change.get("name") or "").strip()
        group = str(change.get("group") or "").strip()
        if key:
            location, _, old_name = key.partition("::")
            hosts = hosts_of(location)
            if hosts is None or old_name not in hosts:
                raise TableError("Host %s wurde inzwischen aus dem Inventory entfernt. "
                                 "Bitte neu laden." % old_name)
            old_key = (location, old_name)
            if change.get("deleted"):
                del hosts[old_name]
                expected.pop(old_key, None)
                summary["deleted"] += 1
                continue
            variables = hosts[old_name]
            semantic = dict(expected.pop(old_key, {}))
        else:
            if not name:
                raise TableError("Ein neuer Host braucht einen Namen.")
            location = group_location.get(group)
            if location is None:
                raise TableError("Unbekannte Gruppe: %s" % group)
            hosts = hosts_of(location, create=True)
            old_name = None
            variables = None
            semantic = {}
            summary["added"] += 1

        if not name or not re.match(r"^[A-Za-z0-9_.:\-\[\]]+$", name):
            raise TableError("„%s“ ist kein gueltiger Hostname." % name)

        # Variablen anpassen
        for column, raw in (change.get("set") or {}).items():
            column = str(column).strip()
            if not column or not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", column):
                raise TableError("„%s“ ist kein gueltiger Variablenname." % column)
            if raw is None or str(raw).strip() == "":
                if isinstance(variables, dict) and column in variables:
                    del variables[column]
                semantic.pop(column, None)
                continue
            if not isinstance(variables, dict):
                variables = CommentedMap()
            elif getattr(variables, "fa", None) is not None and variables.fa.flow_style():
                variables.fa.set_block_style()
            original_node = variables.get(column)
            node, meaning = _node_from_text(str(raw), semantic.get(column), original_node)
            variables[column] = node
            semantic[column] = meaning
        for column in change.get("unset") or []:
            if isinstance(variables, dict) and column in variables:
                del variables[column]
            semantic.pop(column, None)
        if (change.get("set") or change.get("unset")) and key:
            summary["changed"] += 1

        # Umbenennen und Gruppe wechseln
        target_location = group_location.get(group, location) if group else location
        if key and old_name is not None:
            position = list(hosts.keys()).index(old_name)
            del hosts[old_name]
            if target_location != location:
                summary["moved"] += 1
                hosts = hosts_of(target_location, create=True)
                position = len(hosts)
            elif name != old_name:
                summary["renamed"] += 1
        else:
            position = len(hosts)
        if name in hosts:
            raise TableError("In dieser Gruppe gibt es den Host %s schon." % name)
        if isinstance(variables, dict) and not variables:
            variables = None
        hosts.insert(position, name, variables)
        expected[(target_location, name)] = semantic

    new_text = _dump(rt, tree)

    # Gegenprobe mit Ansibles Lesart
    after = yaml.safe_load(new_text)
    actual = _host_definitions(after)
    problems = []
    for host_key in sorted(set(expected) | set(actual)):
        if expected.get(host_key) != actual.get(host_key):
            problems.append("%s: erwartet %r, waere %r" % (
                host_key[1], expected.get(host_key), actual.get(host_key)))
    if _without_hosts(before) != _without_hosts(after):
        problems.append("ausserhalb der Hosts wuerde sich etwas aendern")
    if problems:
        raise TableError("Die Aenderung wuerde mehr veraendern als gewollt - es wurde nichts "
                         "gespeichert. " + "; ".join(problems[:5]))
    return new_text, summary
