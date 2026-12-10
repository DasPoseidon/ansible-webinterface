"""Playbooks, Inventory und Laeufe - inklusive Live-Uebertragung."""

from __future__ import annotations

import asyncio
import json
from typing import Any, Dict, List, Optional

from fastapi import (APIRouter, Depends, HTTPException, Query, Request, WebSocket,
                     WebSocketDisconnect, status)
from fastapi.responses import FileResponse, PlainTextResponse, StreamingResponse
from pydantic import BaseModel, Field

from .auth import Principal
from .deps import client_ip, get_services, require, websocket_principal
from .runner import RunRequest, RunError
from .files import AccessDenied, Conflict, FileError, sha256_text
# Die Tabelle braucht ruamel.yaml. Fehlt es (Update gezogen, aber setup.sh
# nicht erneut ausgefuehrt), soll nur sie ausfallen - nicht der ganze Dienst.
try:
    from .inventory_table import TableError, apply_changes, load_table
    TABLE_IMPORT_ERROR = None
except ImportError as _exc:                                 # pragma: no cover
    TABLE_IMPORT_ERROR = str(_exc)

    class TableError(Exception):
        pass

    def load_table(text):
        raise TableError(_missing_dependency())

    def apply_changes(text, changes):
        raise TableError(_missing_dependency())


def _missing_dependency() -> str:
    return ("Fuer die Tabelle fehlt das Paket ruamel.yaml. Auf dem Controller im "
            "Installationsverzeichnis './setup.sh --no-venv' ausfuehren und den Dienst "
            "neu starten.")

router = APIRouter(tags=["Laeufe"])


class RunBody(BaseModel):
    playbook: str = Field(min_length=1, max_length=1024)
    limit: str = Field(default="", max_length=4096)
    tags: List[str] = Field(default_factory=list, max_length=100)
    skip_tags: List[str] = Field(default_factory=list, max_length=100)
    check: bool = False
    diff: bool = False
    extra_vars: str = Field(default="", max_length=200_000)
    verbosity: int = Field(default=0, ge=0, le=4)
    forks: Optional[int] = Field(default=None, ge=1, le=500)
    source: str = Field(default="web", max_length=32)
    label: str = Field(default="", max_length=200)
    selection: Optional[Dict[str, Any]] = None


class BatchBody(BaseModel):
    """Mehrere Playbooks mit denselben Zielen und Optionen."""
    playbooks: List[str] = Field(min_length=1, max_length=50)
    mode: str = Field(default="sequential", pattern="^(sequential|parallel)$")
    stop_on_failure: bool = True
    limit: str = Field(default="", max_length=4096)
    check: bool = False
    diff: bool = False
    extra_vars: str = Field(default="", max_length=200_000)
    verbosity: int = Field(default=0, ge=0, le=4)
    forks: Optional[int] = Field(default=None, ge=1, le=500)
    label: str = Field(default="", max_length=200)


# -- Playbooks -------------------------------------------------------------


@router.get("/api/playbooks")
async def list_playbooks(refresh: bool = False,
                         found: Principal = Depends(require("runs.view"))) -> Dict[str, Any]:
    services = get_services()
    return {"playbooks": services.playbooks.discover(force=refresh),
            "ansible_dir": str(services.cfg.ansible_dir),
            "globs": services.cfg.discovery_cfg.get("playbook_globs") or [],
            "excluded": services.cfg.discovery_cfg.get("exclude_dirs") or [],
            "max_concurrent": services.cfg.max_concurrent}


@router.get("/api/playbooks/preview")
async def preview_playbook(playbook: str, limit: str = "", tags: str = "", skip_tags: str = "",
                           found: Principal = Depends(require("runs.view"))) -> Dict[str, Any]:
    """Zeigt vor dem Start, welche Hosts und Schritte betroffen waeren."""
    services = get_services()
    try:
        services.runs.resolve_playbook(playbook)
    except RunError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    tasks, hosts = await asyncio.gather(
        services.playbooks.list_tasks(
            playbook, limit=limit,
            tags=[t for t in tags.split(",") if t],
            skip_tags=[t for t in skip_tags.split(",") if t]),
        services.playbooks.list_hosts(playbook, limit=limit),
    )
    return {"tasks": tasks, "hosts": hosts}


@router.get("/api/playbooks/outline")
async def playbook_outline(playbook: str,
                           found: Principal = Depends(require("runs.view"))) -> Dict[str, Any]:
    """Die auswaehlbaren Schritte eines Playbooks."""
    services = get_services()
    try:
        path = services.runs.resolve_playbook(playbook)
        text = path.read_text(encoding="utf-8")
    except (RunError, OSError) as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    try:
        from .selection import SelectionError, outline
    except ImportError:
        return {"ok": False, "error": _missing_dependency()}
    try:
        data = outline(text)
    except SelectionError as exc:
        return {"ok": False, "error": str(exc)}
    data["ok"] = True
    return data


@router.get("/api/playbooks/tags")
async def playbook_tags(playbook: str,
                        found: Principal = Depends(require("runs.view"))) -> Dict[str, Any]:
    services = get_services()
    return await services.playbooks.list_tags(playbook)


@router.post("/api/playbooks/syntax-check")
async def playbook_syntax(body: Dict[str, str],
                          found: Principal = Depends(require("runs.view"))) -> Dict[str, Any]:
    services = get_services()
    playbook = (body or {}).get("playbook", "")
    try:
        services.runs.resolve_playbook(playbook)
    except RunError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    return await services.playbooks.syntax_check(playbook)


# -- Inventory -------------------------------------------------------------


@router.get("/api/inventory")
async def inventory(refresh: bool = False,
                    found: Principal = Depends(require("inventory.view"))) -> Dict[str, Any]:
    services = get_services()
    return await services.inventory.get(force=refresh)


class TableBody(BaseModel):
    sha256: str = Field(min_length=10, max_length=128)
    changes: List[Dict[str, Any]] = Field(default_factory=list, max_length=5000)
    message: str = Field(default="", max_length=500)


def _inventory_text(services) -> str:
    path = services.cfg.inventory
    if not path.is_file():
        raise TableError("Das Inventory ist keine einzelne Datei (%s) - die Tabelle "
                         "funktioniert nur mit einer YAML-Datei." % path)
    try:
        return path.read_text(encoding="utf-8")
    except OSError as exc:
        raise TableError("Inventory nicht lesbar: %s" % exc)


@router.get("/api/inventory/table")
async def inventory_table(found: Principal = Depends(require("inventory.view"))) -> Dict[str, Any]:
    """Das Inventory als Tabelle: Hosts als Zeilen, Variablen als Spalten."""
    services = get_services()
    try:
        text = _inventory_text(services)
        table = load_table(text)
    except TableError as exc:
        return {"ok": False, "error": str(exc), "path": services.cfg.relative(services.cfg.inventory)}
    table.update({"ok": True, "error": None, "sha256": sha256_text(text),
                  "path": services.cfg.relative(services.cfg.inventory),
                  "optional_host_var": services.cfg.optional_host_var})
    return table


@router.post("/api/inventory/table")
async def save_inventory_table(body: TableBody, request: Request,
                               found: Principal = Depends(require("files.write"))) -> Dict[str, Any]:
    services = get_services()
    try:
        text = _inventory_text(services)
    except TableError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    if sha256_text(text) != body.sha256:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT,
                            detail="Das Inventory wurde zwischenzeitlich geaendert. Bitte neu "
                                   "laden und die Aenderungen erneut eintragen.")
    try:
        new_text, summary = apply_changes(text, body.changes)
    except TableError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    parts = ["%d %s" % (n, label) for key, label in (
        ("changed", "geaendert"), ("added", "neu"), ("deleted", "geloescht"),
        ("renamed", "umbenannt"), ("regrouped", "Gruppen geaendert")) if (n := summary.get(key))]
    message = body.message.strip() or "Inventory per Tabelle: " + (", ".join(parts) or "keine Aenderung")
    rel = services.cfg.relative(services.cfg.inventory)
    try:
        result = await services.files.save_file(rel, new_text, user=found.name,
                                                expected_sha=body.sha256, message=message)
    except Conflict as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc))
    except (FileError, AccessDenied) as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    result["summary"] = summary
    if result.get("saved"):
        services.inventory.invalidate()
    services.audit.write(found.name, "inventory.tabelle", rel, ok=bool(result.get("saved")),
                         detail={"aenderungen": summary,
                                 "commit": (result.get("git") or {}).get("commit")},
                         ip=client_ip(request))
    return result


@router.get("/api/inventory/resolve")
async def resolve_limit(limit: str = "",
                        found: Principal = Depends(require("inventory.view"))) -> Dict[str, Any]:
    services = get_services()
    return await services.inventory.resolve_limit(limit)


# -- Laeufe ----------------------------------------------------------------


@router.get("/api/runs")
async def list_runs(limit: int = Query(default=100, ge=1, le=1000),
                    status_filter: Optional[str] = Query(default=None, alias="status"),
                    playbook: Optional[str] = None, source: Optional[str] = None,
                    batch: Optional[str] = None,
                    found: Principal = Depends(require("runs.view"))) -> Dict[str, Any]:
    services = get_services()
    return {"runs": services.runs.list_runs(limit, status=status_filter,
                                            playbook=playbook, source=source, batch=batch),
            "active": len(services.runs.active_runs())}


@router.post("/api/runs", status_code=status.HTTP_201_CREATED)
async def start_run(body: RunBody, request: Request,
                    found: Principal = Depends(require("runs.start"))) -> Dict[str, Any]:
    services = get_services()
    data = body.model_dump()
    data["user"] = found.name
    data["source"] = "cron" if found.kind == "token" and body.source == "cron" else (
        "api" if found.kind == "token" else "web")
    try:
        run = await services.runs.submit(RunRequest(**data))
    except RunError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    services.audit.write(found.name, "lauf.gestartet", run.request.playbook,
                         detail={"run_id": run.id, "limit": run.request.limit,
                                 "check": run.request.check, "tags": run.request.tags,
                                 "quelle": run.request.source,
                                 "auswahl": (run.selection_info or {}).get("selected")},
                         ip=client_ip(request))
    return {"id": run.id, "meta": run.meta()}


@router.post("/api/runs/batch", status_code=status.HTTP_201_CREATED)
async def start_batch(body: BatchBody, request: Request,
                      found: Principal = Depends(require("runs.start"))) -> Dict[str, Any]:
    services = get_services()
    if len(set(body.playbooks)) != len(body.playbooks):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST,
                            detail="Ein Playbook ist doppelt in der Liste")
    source = "api" if found.kind == "token" else "web"
    requests = [RunRequest(playbook=playbook, limit=body.limit, check=body.check, diff=body.diff,
                           extra_vars=body.extra_vars, verbosity=body.verbosity, forks=body.forks,
                           user=found.name, source=source, label=body.label)
                for playbook in body.playbooks]
    try:
        runs = await services.runs.submit_batch(requests, body.mode, body.stop_on_failure)
    except RunError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    services.audit.write(found.name, "serie.gestartet", ", ".join(r.request.playbook for r in runs),
                         detail={"serie": runs[0].request.batch_id, "modus": body.mode,
                                 "stopp_bei_fehler": body.stop_on_failure,
                                 "laeufe": [r.id for r in runs], "limit": body.limit,
                                 "check": body.check},
                         ip=client_ip(request))
    return {"batch_id": runs[0].request.batch_id,
            "runs": [{"id": r.id, "playbook": r.request.playbook} for r in runs]}


@router.post("/api/runs/batch/{batch_id}/cancel")
async def cancel_batch(batch_id: str, request: Request,
                       found: Principal = Depends(require("runs.cancel"))) -> Dict[str, Any]:
    services = get_services()
    if not services.runs.batch_runs(batch_id):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Serie nicht gefunden")
    count = await services.runs.cancel_batch(batch_id, by=found.name)
    services.audit.write(found.name, "serie.abgebrochen", batch_id,
                         detail={"laeufe": count}, ip=client_ip(request))
    return {"ok": True, "cancelled": count}


@router.get("/api/runs/{run_id}")
async def get_run(run_id: str,
                  found: Principal = Depends(require("runs.view"))) -> Dict[str, Any]:
    services = get_services()
    run = services.runs.get(run_id)
    if run is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Lauf nicht gefunden")
    return run.snapshot()


@router.post("/api/runs/{run_id}/cancel")
async def cancel_run(run_id: str, request: Request,
                     found: Principal = Depends(require("runs.cancel"))) -> Dict[str, Any]:
    services = get_services()
    run = services.runs.get(run_id)
    if run is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Lauf nicht gefunden")
    ok = await services.runs.cancel(run_id, by=found.name)
    if not ok:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT,
                            detail="Dieser Lauf ist nicht mehr aktiv")
    services.audit.write(found.name, "lauf.abgebrochen", run.request.playbook,
                         detail={"run_id": run_id}, ip=client_ip(request))
    return {"ok": True, "meta": run.meta()}


@router.delete("/api/runs/{run_id}")
async def delete_run(run_id: str, request: Request,
                     found: Principal = Depends(require("runs.cancel"))) -> Dict[str, Any]:
    services = get_services()
    if not services.runs.delete(run_id):
        raise HTTPException(status_code=status.HTTP_409_CONFLICT,
                            detail="Lauf nicht gefunden oder noch aktiv")
    services.audit.write(found.name, "lauf.geloescht", run_id, ip=client_ip(request))
    return {"ok": True}


@router.get("/api/runs/{run_id}/log")
async def run_log(run_id: str, download: bool = False,
                  found: Principal = Depends(require("runs.view"))):
    services = get_services()
    run = services.runs.get(run_id)
    if run is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Lauf nicht gefunden")
    if not run.log_file.is_file():
        return PlainTextResponse("", media_type="text/plain; charset=utf-8")
    if download:
        return FileResponse(str(run.log_file), media_type="text/plain; charset=utf-8",
                            filename="ansible-%s.log" % run_id)
    return FileResponse(str(run.log_file), media_type="text/plain; charset=utf-8")


@router.get("/api/runs/{run_id}/events")
async def run_events(run_id: str, task: Optional[str] = None, host: Optional[str] = None,
                     limit: int = Query(default=2000, ge=1, le=100000),
                     found: Principal = Depends(require("runs.view"))) -> Dict[str, Any]:
    """Rohereignisse eines Laufs, optional nach Task oder Host gefiltert."""
    services = get_services()
    run = services.runs.get(run_id)
    if run is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Lauf nicht gefunden")
    events: List[Dict[str, Any]] = []
    try:
        with run.event_file.open("r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                if task and event.get("task_uuid") != task:
                    continue
                if host and event.get("host") != host:
                    continue
                events.append(event)
                if len(events) >= limit:
                    break
    except OSError:
        pass
    return {"events": events, "count": len(events)}


@router.get("/api/runs/{run_id}/follow")
async def follow_run(run_id: str, found: Principal = Depends(require("runs.view"))):
    """Textstrom der Logausgabe bis zum Ende des Laufs (fuer den Cron-Client)."""
    services = get_services()
    run = services.runs.get(run_id)
    if run is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Lauf nicht gefunden")

    async def generate():
        topic = "run:%s" % run_id
        queue = services.bus.subscribe(topic)
        try:
            for line in list(run.log_tail):
                yield (line + "\n").encode("utf-8")
            if not run.is_active:
                return
            while True:
                try:
                    message = await asyncio.wait_for(queue.get(), timeout=30)
                except asyncio.TimeoutError:
                    if not run.is_active:
                        return
                    continue
                kind = message.get("type")
                if kind == "log":
                    for line in message.get("lines", []):
                        yield (line + "\n").encode("utf-8")
                elif kind == "status":
                    if (message.get("meta") or {}).get("status") not in ("queued", "running"):
                        return
                elif kind == "closed":
                    return
        finally:
            services.bus.unsubscribe(topic, queue)

    return StreamingResponse(generate(), media_type="text/plain; charset=utf-8",
                             headers={"Cache-Control": "no-store",
                                      "X-Accel-Buffering": "no"})


# -- Live-Verbindungen -----------------------------------------------------


async def _pump(websocket: WebSocket, queue: asyncio.Queue) -> None:
    """Schickt Nachrichten an den Client und erkennt dabei Verbindungsabbruch."""
    receiver = asyncio.create_task(websocket.receive_text())
    sender: Optional[asyncio.Task] = None
    try:
        while True:
            if sender is None:
                sender = asyncio.create_task(queue.get())
            done, _ = await asyncio.wait({receiver, sender},
                                         return_when=asyncio.FIRST_COMPLETED)
            if receiver in done:
                return
            if sender in done:
                message = sender.result()
                sender = None
                await websocket.send_text(json.dumps(message, ensure_ascii=False, default=str))
    except (WebSocketDisconnect, RuntimeError, asyncio.CancelledError):
        return
    finally:
        for task in (receiver, sender):
            if task is not None and not task.done():
                task.cancel()


@router.websocket("/ws/runs")
async def websocket_runs(websocket: WebSocket) -> None:
    found = await websocket_principal(websocket, "runs.view")
    if found is None:
        return
    services = get_services()
    await websocket.accept()
    queue = services.bus.subscribe("runs")
    try:
        await websocket.send_text(json.dumps({
            "type": "init",
            "runs": services.runs.list_runs(100),
        }, ensure_ascii=False, default=str))
        await _pump(websocket, queue)
    finally:
        services.bus.unsubscribe("runs", queue)


@router.websocket("/ws/runs/{run_id}")
async def websocket_run(websocket: WebSocket, run_id: str) -> None:
    found = await websocket_principal(websocket, "runs.view")
    if found is None:
        return
    services = get_services()
    run = services.runs.get(run_id)
    await websocket.accept()
    if run is None:
        await websocket.send_text(json.dumps({"type": "error",
                                              "message": "Lauf nicht gefunden"}))
        await websocket.close()
        return
    topic = "run:%s" % run_id
    queue = services.bus.subscribe(topic)
    try:
        snapshot = run.snapshot()
        snapshot["type"] = "init"
        await websocket.send_text(json.dumps(snapshot, ensure_ascii=False, default=str))
        await _pump(websocket, queue)
    finally:
        services.bus.unsubscribe(topic, queue)
