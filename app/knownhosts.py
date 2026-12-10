"""SSH-Hostschluessel (known_hosts) passend zum Inventory pflegen.

Ansible verbindet sich per SSH mit ``ansible_host`` (sonst dem Inventory-
Namen) und Port ``ansible_port``. Genau unter diesem Namen - bei anderem Port
als 22 in der Form ``[adresse]:port`` - sucht SSH den Schluessel in der
known_hosts-Datei. Dieses Modul

* liest die Datei (auch gehashte Eintraege, ``HashKnownHosts yes``) und ordnet
  die Eintraege den Inventory-Hosts zu,
* holt Schluessel mit ``ssh-keyscan`` und vergleicht sie mit den vorhandenen,
* traegt bestaetigte Schluessel ein und entfernt Eintraege - immer mit
  Sicherungskopie und atomarem Schreiben,
* testet die Verbindung mit ``ansible -m ping``.

Ein Schluessel wird nie ohne Bestaetigung uebernommen: die Oberflaeche zeigt
den Fingerabdruck, erst danach wird geschrieben.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import os
import re
import shutil
import time
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple

from .config import Config

KEY_TYPES = {
    "ssh-ed25519", "ssh-rsa", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384",
    "ecdsa-sha2-nistp521", "sk-ssh-ed25519@openssh.com",
    "sk-ecdsa-sha2-nistp256@openssh.com", "ssh-dss",
}
SSH_CONNECTIONS = {"ssh", "smart", "paramiko", "paramiko_ssh", "ansible.builtin.ssh",
                   "ansible.builtin.paramiko_ssh", "ansible.legacy.ssh"}
HOST_RE = re.compile(r"^[A-Za-z0-9_.:%\-\[\]]+$")
ONELINE_RE = re.compile(r"^(?P<host>\S+) \| (?P<state>[A-Z!]+)(?: \| rc=\d+)?\s*(?:=>|\|)\s*(?P<rest>.*)$")
DEFAULT_TYPES = ["ed25519", "ecdsa", "rsa"]


class KnownHostsError(Exception):
    """Etwas an known_hosts liess sich nicht lesen, schreiben oder pruefen."""


# -- Hilfsfunktionen ------------------------------------------------------


def lookup_name(address: str, port: int) -> str:
    """So steht ein Host in known_hosts."""
    return address if int(port) == 22 else "[%s]:%d" % (address, int(port))


def fingerprint(key_b64: str) -> str:
    try:
        blob = base64.b64decode(key_b64.encode("ascii"), validate=True)
    except (ValueError, UnicodeError):
        return "?"
    return "SHA256:" + base64.b64encode(hashlib.sha256(blob).digest()).decode().rstrip("=")


def _blob_type(key_b64: str) -> Optional[str]:
    """Der im Schluessel selbst eingetragene Typ (erste SSH-Zeichenkette)."""
    try:
        blob = base64.b64decode(key_b64.encode("ascii"), validate=True)
    except (ValueError, UnicodeError):
        return None
    if len(blob) < 4:
        return None
    length = int.from_bytes(blob[:4], "big")
    if length <= 0 or length > 64 or len(blob) < 4 + length:
        return None
    try:
        return blob[4:4 + length].decode("ascii")
    except UnicodeError:
        return None


def check_key(keytype: str, key_b64: str) -> None:
    if keytype not in KEY_TYPES:
        raise KnownHostsError("Unbekannter Schluesseltyp: %s" % keytype)
    if not re.fullmatch(r"[A-Za-z0-9+/]+={0,2}", key_b64 or "") or len(key_b64) > 16384:
        raise KnownHostsError("Der Schluessel ist kein gueltiges Base64")
    if _blob_type(key_b64) != keytype:
        raise KnownHostsError("Schluessel und Typ passen nicht zusammen (%s)" % keytype)


def _hash_name(name: str, salt: bytes) -> str:
    return base64.b64encode(hmac.new(salt, name.encode("utf-8"), hashlib.sha1).digest()).decode()


def hashed_host(name: str) -> str:
    salt = os.urandom(20)
    return "|1|%s|%s" % (base64.b64encode(salt).decode(), _hash_name(name, salt))


class Entry:
    """Eine Zeile der known_hosts-Datei."""

    def __init__(self, index: int, raw: str) -> None:
        self.index = index
        self.raw = raw
        self.marker = ""
        self.patterns: List[str] = []
        self.hashed: Optional[Tuple[bytes, str]] = None
        self.keytype = ""
        self.key = ""
        self.comment = ""
        self.valid = False
        text = raw.strip()
        if not text or text.startswith("#"):
            return
        parts = text.split()
        if parts[0].startswith("@"):
            self.marker = parts[0]
            parts = parts[1:]
        if len(parts) < 3:
            return
        hosts, self.keytype, self.key = parts[0], parts[1], parts[2]
        self.comment = " ".join(parts[3:])
        if hosts.startswith("|1|"):
            bits = hosts.split("|")
            if len(bits) == 4:
                try:
                    self.hashed = (base64.b64decode(bits[2]), bits[3])
                except ValueError:
                    return
        else:
            self.patterns = [p for p in hosts.split(",") if p]
        self.valid = True

    @property
    def id(self) -> str:
        return hashlib.sha1(("%d\0%s" % (self.index, self.raw)).encode("utf-8")).hexdigest()[:16]

    @property
    def is_comment(self) -> bool:
        return not self.valid

    def matches(self, name: str) -> bool:
        if not self.valid:
            return False
        if self.hashed is not None:
            salt, digest = self.hashed
            return hmac.compare_digest(_hash_name(name, salt), digest)
        lowered = name.lower()
        return any(p.lower() == lowered for p in self.patterns)

    def without(self, names: Set[str]) -> Optional[str]:
        """Die Zeile ohne die genannten Namen - None, wenn nichts uebrig bleibt."""
        if self.hashed is not None:
            return None if any(self.matches(n) for n in names) else self.raw
        lowered = {n.lower() for n in names}
        rest = [p for p in self.patterns if p.lower() not in lowered]
        if len(rest) == len(self.patterns):
            return self.raw
        if not rest:
            return None
        head = (self.marker + " ") if self.marker else ""
        tail = (" " + self.comment) if self.comment else ""
        return "%s%s %s %s%s" % (head, ",".join(rest), self.keytype, self.key, tail)

    def public(self) -> Dict[str, Any]:
        return {
            "id": self.id, "line": self.index + 1, "marker": self.marker,
            "hosts": None if self.hashed is not None else self.patterns,
            "hashed": self.hashed is not None, "type": self.keytype,
            "fingerprint": fingerprint(self.key), "comment": self.comment,
            "pattern": any(ch in p for p in self.patterns for ch in "*?!"),
        }


# -- Dienst ---------------------------------------------------------------


class KnownHostsService:
    def __init__(self, cfg: Config, inventory) -> None:
        self.cfg = cfg
        self.inventory = inventory
        section = cfg.section("ssh") if hasattr(cfg, "section") else {}
        section = section or {}
        configured = section.get("known_hosts") or "~/.ssh/known_hosts"
        self.path = Path(os.path.expanduser(str(configured)))
        self.keyscan = section.get("keyscan") or shutil.which("ssh-keyscan") or "ssh-keyscan"
        self.timeout = max(1, int(section.get("keyscan_timeout") or 5))
        self.types = [str(t) for t in (section.get("key_types") or DEFAULT_TYPES)]
        self.hash_mode = str(section.get("hash_hosts", "auto")).lower()
        ansible_bin = (cfg.raw.get("run") or {}).get("ansible")
        if not ansible_bin:
            sibling = Path(cfg.ansible_playbook).with_name("ansible")
            ansible_bin = str(sibling) if sibling.parent != Path(".") and sibling.exists() else (
                shutil.which("ansible") or "ansible")
        self.ansible_bin = ansible_bin
        self.backup_dir = cfg.state_dir / "backups" / "known_hosts"
        self._lock = asyncio.Lock()
        self._hkc_cache: Tuple[float, Optional[bool]] = (0.0, None)

    # -- Datei ------------------------------------------------------------

    def _read(self) -> List[Entry]:
        try:
            text = self.path.read_text(encoding="utf-8", errors="replace")
        except FileNotFoundError:
            return []
        except OSError as exc:
            raise KnownHostsError("known_hosts nicht lesbar: %s" % exc)
        return [Entry(i, line) for i, line in enumerate(text.splitlines())]

    def _write(self, lines: List[str]) -> Optional[str]:
        """Schreibt atomar, vorher eine Sicherung. Gibt den Sicherungsnamen zurueck."""
        backup_name = None
        directory = self.path.parent
        if not directory.exists():
            directory.mkdir(parents=True, mode=0o700)
        mode = 0o600
        if self.path.exists():
            mode = self.path.stat().st_mode & 0o777
            self.backup_dir.mkdir(parents=True, exist_ok=True)
            backup_name = time.strftime("%Y%m%d-%H%M%S") + "-%s" % os.urandom(2).hex()
            shutil.copy2(self.path, self.backup_dir / backup_name)
            self._prune_backups()
        tmp = directory / (".aw-known_hosts-%s.tmp" % os.urandom(5).hex())
        try:
            fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write("\n".join(lines) + ("\n" if lines else ""))
                handle.flush()
                os.fsync(handle.fileno())
            if self.path.exists():
                stat = self.path.stat()
                try:
                    os.chown(str(tmp), stat.st_uid, stat.st_gid)
                except OSError:
                    pass
            os.replace(str(tmp), str(self.path))
        except OSError as exc:
            try:
                tmp.unlink()
            except OSError:
                pass
            raise KnownHostsError("known_hosts konnte nicht geschrieben werden: %s" % exc)
        return backup_name

    def _prune_backups(self, keep: int = 30) -> None:
        try:
            items = sorted(self.backup_dir.iterdir())
        except OSError:
            return
        for old in items[:-keep]:
            try:
                old.unlink()
            except OSError:
                pass

    def _should_hash(self, entries: List[Entry]) -> bool:
        if self.hash_mode in ("true", "yes", "1", "on"):
            return True
        if self.hash_mode in ("false", "no", "0", "off"):
            return False
        valid = [e for e in entries if e.valid and not e.marker]
        if not valid:
            return False
        return sum(1 for e in valid if e.hashed is not None) * 2 > len(valid)

    # -- Inventory --------------------------------------------------------

    async def _targets(self) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
        data = await self.inventory.get()
        if not data.get("ok"):
            raise KnownHostsError("Inventory nicht lesbar: %s" % data.get("error"))
        targets = []
        for host in data.get("hosts") or []:
            targets.append(self.describe_host(host["name"], host.get("vars") or {}))
        return targets, data

    @staticmethod
    def describe_host(name: str, variables: Dict[str, Any]) -> Dict[str, Any]:
        address = variables.get("ansible_host") or variables.get("ansible_ssh_host") or name
        port = variables.get("ansible_port") or variables.get("ansible_ssh_port") or 22
        connection = str(variables.get("ansible_connection") or "ssh")
        templated = "{{" in str(address) or "{{" in str(port)
        try:
            port = int(port)
        except (TypeError, ValueError):
            templated = True
            port = 22
        address = str(address)
        return {
            "host": name, "address": address, "port": port,
            "connection": connection,
            "ssh": connection in SSH_CONNECTIONS,
            "templated": templated,
            "lookup": lookup_name(address, port),
            # alles, worunter der Host in known_hosts stehen koennte
            "names": sorted({lookup_name(address, port), lookup_name(name, port), address, name}),
        }

    # -- Uebersicht -------------------------------------------------------

    async def overview(self) -> Dict[str, Any]:
        targets, data = await self._targets()
        entries = self._read()
        valid = [e for e in entries if e.valid]
        claimed: Set[int] = set()
        hosts = []
        for target in targets:
            own = [e for e in valid if not e.marker and e.matches(target["lookup"])]
            claimed.update(e.index for e in own)
            # Eintraege unter dem Inventory-Namen o. a. zaehlen als zugehoerig,
            # sind fuer die Verbindung aber nicht entscheidend
            other = [e for e in valid if not e.marker and e.index not in {o.index for o in own}
                     and any(e.matches(n) for n in target["names"])]
            claimed.update(e.index for e in other)
            if not target["ssh"]:
                state = "no_ssh"
            elif target["templated"]:
                state = "templated"
            elif own:
                state = "known"
            else:
                state = "missing"
            hosts.append(dict(target, state=state,
                              keys=[e.public() for e in own],
                              other_keys=[e.public() for e in other]))
        orphans = [e.public() for e in valid if e.index not in claimed and not e.marker]
        special = [e.public() for e in valid if e.marker]
        return {
            "ok": True,
            "path": str(self.path),
            "exists": self.path.exists(),
            "entries": len(valid),
            "hashed": self._should_hash(entries),
            "host_key_checking": await self.host_key_checking(),
            "keyscan": self.keyscan,
            "vars_omitted": bool(data.get("vars_omitted")),
            "hosts": hosts,
            "orphans": orphans,
            "special": special,
        }

    async def host_key_checking(self) -> Optional[bool]:
        """Prueft Ansible ueberhaupt Hostschluessel? (None = unbekannt)"""
        stamp, value = self._hkc_cache
        if time.time() - stamp < 60:
            return value
        env_value = os.environ.get("ANSIBLE_HOST_KEY_CHECKING")
        value: Optional[bool] = None
        if env_value is not None:
            value = env_value.strip().lower() not in ("0", "false", "no", "off")
        else:
            binary = Path(self.cfg.ansible_playbook).with_name("ansible-config")
            command = str(binary) if binary.exists() else (shutil.which("ansible-config") or "")
            if command:
                try:
                    process = await asyncio.create_subprocess_exec(
                        command, "dump", "--only-changed", cwd=str(self.cfg.ansible_dir),
                        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                        stdin=asyncio.subprocess.DEVNULL,
                        env=dict(os.environ, ANSIBLE_NOCOLOR="1", ANSIBLE_FORCE_COLOR="0"))
                    out, _ = await asyncio.wait_for(process.communicate(), timeout=30)
                    match = re.search(r"^HOST_KEY_CHECKING\(.*?\)\s*=\s*(\S+)",
                                      out.decode("utf-8", "replace"), re.M)
                    value = True if not match else match.group(1).lower() not in ("false", "0", "no")
                except Exception:
                    value = None
        self._hkc_cache = (time.time(), value)
        return value

    # -- Schluessel holen -------------------------------------------------

    async def _scan_one(self, target: Dict[str, Any], entries: List[Entry]) -> Dict[str, Any]:
        result = {"host": target["host"], "address": target["address"], "port": target["port"],
                  "lookup": target["lookup"], "ok": False, "keys": [], "error": ""}
        if not target["ssh"]:
            result["error"] = "Verbindungsart %s nutzt kein SSH" % target["connection"]
            return result
        if target["templated"] or not HOST_RE.match(target["address"]):
            result["error"] = "Adresse nicht auswertbar: %s" % target["address"]
            return result
        argv = [self.keyscan, "-T", str(self.timeout), "-p", str(target["port"]),
                "-t", ",".join(self.types), "--", target["address"]]
        try:
            process = await asyncio.create_subprocess_exec(
                *argv, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                stdin=asyncio.subprocess.DEVNULL)
            out, err = await asyncio.wait_for(process.communicate(), timeout=self.timeout * 3 + 5)
        except FileNotFoundError:
            result["error"] = ("ssh-keyscan nicht gefunden (%s) - Paket openssh-client "
                               "installieren oder ssh.keyscan in der config.yaml setzen" % self.keyscan)
            return result
        except asyncio.TimeoutError:
            result["error"] = "Zeitueberschreitung"
            return result
        existing = [e for e in entries if e.valid and not e.marker and e.matches(target["lookup"])]
        seen = set()
        for line in out.decode("utf-8", "replace").splitlines():
            parts = line.strip().split()
            if len(parts) < 3 or parts[0].startswith("#"):
                continue
            keytype, key = parts[1], parts[2]
            try:
                check_key(keytype, key)
            except KnownHostsError:
                continue
            if (keytype, key) in seen:
                continue
            seen.add((keytype, key))
            same_type = [e for e in existing if e.keytype == keytype]
            if any(e.key == key for e in same_type):
                state = "same"
            elif same_type:
                state = "changed"
            else:
                state = "new"
            result["keys"].append({"type": keytype, "key": key, "fingerprint": fingerprint(key),
                                   "state": state,
                                   "old_fingerprints": [fingerprint(e.key) for e in same_type
                                                        if e.key != key]})
        if result["keys"]:
            result["ok"] = True
        else:
            message = err.decode("utf-8", "replace").strip().splitlines()
            message = [m for m in message if not m.startswith("#")]
            result["error"] = ("Keine Antwort von %s:%s%s" % (
                target["address"], target["port"], (" - " + message[-1]) if message else ""))
        result["changed"] = any(k["state"] == "changed" for k in result["keys"])
        # Schluessel, die in known_hosts stehen, aber nicht mehr angeboten werden
        offered = {k["key"] for k in result["keys"]}
        result["stale"] = [e.public() for e in existing if e.key not in offered] if result["ok"] else []
        return result

    async def scan(self, hosts: List[str]) -> List[Dict[str, Any]]:
        targets, _ = await self._targets()
        by_name = {t["host"]: t for t in targets}
        entries = self._read()
        semaphore = asyncio.Semaphore(16)

        async def one(name: str) -> Dict[str, Any]:
            target = by_name.get(name)
            if target is None:
                return {"host": name, "ok": False, "keys": [], "error": "Host steht nicht im Inventory"}
            async with semaphore:
                return await self._scan_one(target, entries)

        return await asyncio.gather(*(one(name) for name in hosts))

    # -- Eintragen --------------------------------------------------------

    async def add(self, items: List[Dict[str, Any]]) -> Dict[str, Any]:
        """items: [{host, keys: [{type, key}], replace: bool}]"""
        targets, _ = await self._targets()
        by_name = {t["host"]: t for t in targets}
        prepared = []
        for item in items:
            target = by_name.get(item.get("host"))
            if target is None:
                raise KnownHostsError("Host steht nicht im Inventory: %s" % item.get("host"))
            if target["templated"] or not HOST_RE.match(target["address"]):
                raise KnownHostsError("Adresse von %s nicht auswertbar" % target["host"])
            keys = item.get("keys") or []
            if not keys:
                raise KnownHostsError("Fuer %s wurde kein Schluessel uebergeben" % target["host"])
            for key in keys:
                check_key(str(key.get("type")), str(key.get("key")))
            prepared.append((target, keys, bool(item.get("replace"))))

        async with self._lock:
            entries = self._read()
            use_hash = self._should_hash(entries)
            lines = [e.raw for e in entries]
            added = replaced = 0
            for target, keys, replace in prepared:
                name = target["lookup"]
                current = [Entry(i, line) for i, line in enumerate(lines)]
                existing = [e for e in current if e.valid and not e.marker and e.matches(name)]
                new_types = {k["type"] for k in keys}
                conflicting = [e for e in existing if e.keytype in new_types
                               and not any(e.key == k["key"] for k in keys if k["type"] == e.keytype)]
                if conflicting and not replace:
                    raise KnownHostsError(
                        "%s hat bereits einen anderen %s-Schluessel. Nur nach Pruefung ersetzen."
                        % (target["host"], conflicting[0].keytype))
                if replace and existing:
                    drop = {e.index for e in existing}
                    rebuilt = []
                    for e in current:
                        if e.index in drop:
                            kept = e.without({name})
                            if kept is not None:
                                rebuilt.append(kept)
                            replaced += 1
                        else:
                            rebuilt.append(e.raw)
                    lines = rebuilt
                    existing = []
                for key in keys:
                    if any(e.keytype == key["type"] and e.key == key["key"] for e in existing):
                        continue
                    host_field = hashed_host(name) if use_hash else name
                    lines.append("%s %s %s" % (host_field, key["type"], key["key"]))
                    added += 1
            backup = self._write(lines) if (added or replaced) else None
        return {"ok": True, "added": added, "replaced": replaced, "backup": backup,
                "hashed": use_hash}

    # -- Entfernen --------------------------------------------------------

    async def remove(self, targets: List[Dict[str, Any]], entry_ids: Iterable[str] = (),
                     dry_run: bool = False) -> Dict[str, Any]:
        """Entfernt Eintraege zu Hosts (auch geloeschten) und/oder einzelne Zeilen.

        Namen, unter denen ein noch im Inventory stehender Host erreicht wird,
        bleiben stehen - etwa wenn ein geloeschter Host dieselbe Adresse hatte.
        """
        current_targets, _ = await self._targets()
        by_host = {t["host"]: t for t in current_targets}
        in_use: Dict[str, Set[str]] = {}
        for target in current_targets:
            for name in target["names"]:
                in_use.setdefault(name.lower(), set()).add(target["host"])

        names: Set[str] = set()
        protected: List[Dict[str, str]] = []
        for raw in targets:
            host = str(raw.get("host") or raw.get("name") or "").strip()
            if not host:
                continue
            if host in by_host and not raw.get("address"):
                described = by_host[host]
            else:
                variables = {}
                if raw.get("address"):
                    variables["ansible_host"] = str(raw["address"]).strip()
                if raw.get("port"):
                    variables["ansible_port"] = raw["port"]
                described = self.describe_host(host, variables)
            for name in described["names"]:
                others = sorted((in_use.get(name.lower()) or set()) - {host})
                if others:
                    protected.append({"name": name, "used_by": ", ".join(others)})
                else:
                    names.add(name)
        wanted_ids = set(entry_ids or [])

        async with self._lock:
            entries = self._read()
            lines: List[str] = []
            removed: List[Dict[str, Any]] = []
            for entry in entries:
                if entry.id in wanted_ids:
                    removed.append(entry.public())
                    continue
                if entry.valid and not entry.marker and names and any(entry.matches(n) for n in names):
                    kept = entry.without(names)
                    removed.append(entry.public())
                    if kept is not None:
                        lines.append(kept)
                    continue
                lines.append(entry.raw)
            unknown_ids = wanted_ids - {e.id for e in entries}
            if unknown_ids and not dry_run:
                raise KnownHostsError("Die Datei hat sich inzwischen geaendert - bitte neu laden.")
            backup = None
            if removed and not dry_run:
                backup = self._write(lines)
        return {"ok": True, "removed": removed, "count": len(removed), "protected": protected,
                "backup": backup, "dry_run": dry_run}

    # -- Verbindung testen ------------------------------------------------

    async def test(self, hosts: List[str], timeout: int = 20) -> List[Dict[str, Any]]:
        targets, _ = await self._targets()
        known = {t["host"] for t in targets}
        unknown = [h for h in hosts if h not in known]
        wanted = [h for h in hosts if h in known]
        results: Dict[str, Dict[str, Any]] = {
            h: {"host": h, "ok": False, "state": "unknown", "output": "Host steht nicht im Inventory"}
            for h in unknown}
        if wanted:
            argv = [self.ansible_bin, ",".join(wanted), "-i", str(self.cfg.inventory),
                    "-m", "ansible.builtin.ping", "-o", "-T", str(timeout),
                    "--forks", str(min(50, max(5, len(wanted))))]
            vault = (self.cfg.raw.get("run") or {}).get("vault_password_file")
            if vault:
                argv += ["--vault-password-file", str(vault)]
            env = dict(os.environ, ANSIBLE_NOCOLOR="1", ANSIBLE_FORCE_COLOR="0",
                       ANSIBLE_LOAD_CALLBACK_PLUGINS="0")
            for key, value in ((self.cfg.raw.get("run") or {}).get("extra_env") or {}).items():
                env[str(key)] = str(value)
            started = time.time()
            try:
                process = await asyncio.create_subprocess_exec(
                    *argv, cwd=str(self.cfg.ansible_dir), env=env,
                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
                    stdin=asyncio.subprocess.DEVNULL, start_new_session=True)
                out, _ = await asyncio.wait_for(process.communicate(), timeout=timeout * 3 + 30)
            except FileNotFoundError:
                raise KnownHostsError("ansible nicht gefunden: %s (run.ansible in der config.yaml)"
                                      % self.ansible_bin)
            except asyncio.TimeoutError:
                try:
                    process.kill()
                except Exception:
                    pass
                out = b""
            text = out.decode("utf-8", "replace")
            duration = round(time.time() - started, 1)
            for line in text.splitlines():
                match = ONELINE_RE.match(line.strip())
                if not match or match.group("host") not in wanted:
                    continue
                state = match.group("state").rstrip("!").lower()
                rest = match.group("rest")
                message = rest
                try:
                    payload = json.loads(rest)
                    message = payload.get("msg") or ("pong" if payload.get("ping") == "pong" else rest)
                except ValueError:
                    pass
                results[match.group("host")] = {
                    "host": match.group("host"), "ok": state == "success",
                    "state": state, "output": str(message)[:2000], "duration": duration}
            for host in wanted:
                if host not in results:
                    tail = "\n".join(text.strip().splitlines()[-6:])
                    results[host] = {"host": host, "ok": False, "state": "unknown",
                                     "output": tail or "Keine Antwort von Ansible", "duration": duration}
        return [results[h] for h in hosts]
