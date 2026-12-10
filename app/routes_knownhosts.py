"""SSH-Hostschluessel (known_hosts) passend zum Inventory."""

from __future__ import annotations

from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field

from .auth import Principal
from .deps import client_ip, get_services, require
from .knownhosts import KnownHostsError

router = APIRouter(prefix="/api/known-hosts", tags=["Hostschluessel"])


class HostsBody(BaseModel):
    hosts: List[str] = Field(min_length=1, max_length=500)


class KeyItem(BaseModel):
    type: str = Field(max_length=64)
    key: str = Field(max_length=16384)


class AddItem(BaseModel):
    host: str = Field(max_length=512)
    keys: List[KeyItem] = Field(min_length=1, max_length=10)
    replace: bool = False


class AddBody(BaseModel):
    items: List[AddItem] = Field(min_length=1, max_length=500)


class RemoveTarget(BaseModel):
    host: str = Field(max_length=512)
    address: Optional[str] = Field(default=None, max_length=512)
    port: Optional[int] = Field(default=None, ge=1, le=65535)


class RemoveBody(BaseModel):
    targets: List[RemoveTarget] = Field(default_factory=list, max_length=500)
    entry_ids: List[str] = Field(default_factory=list, max_length=2000)
    dry_run: bool = False


def _fail(exc: Exception) -> HTTPException:
    return HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))


@router.get("")
async def overview(found: Principal = Depends(require("inventory.view"))) -> Dict[str, Any]:
    try:
        return await get_services().known_hosts.overview()
    except KnownHostsError as exc:
        return {"ok": False, "error": str(exc)}


@router.post("/scan")
async def scan(body: HostsBody, found: Principal = Depends(require("knownhosts.write"))) -> Dict[str, Any]:
    try:
        return {"results": await get_services().known_hosts.scan(body.hosts)}
    except KnownHostsError as exc:
        raise _fail(exc)


@router.post("/add")
async def add(body: AddBody, request: Request,
              found: Principal = Depends(require("knownhosts.write"))) -> Dict[str, Any]:
    services = get_services()
    items = [item.model_dump() for item in body.items]
    try:
        result = await services.known_hosts.add(items)
    except KnownHostsError as exc:
        raise _fail(exc)
    services.audit.write(found.name, "known_hosts.eingetragen", ", ".join(i["host"] for i in items),
                         detail={"hosts": [{"host": i["host"], "ersetzt": i["replace"],
                                            "schluessel": [k["type"] for k in i["keys"]]}
                                           for i in items],
                                 "neu": result["added"], "ersetzt": result["replaced"],
                                 "sicherung": result["backup"]},
                         ip=client_ip(request))
    return result


@router.post("/remove")
async def remove(body: RemoveBody, request: Request,
                 found: Principal = Depends(require("knownhosts.write"))) -> Dict[str, Any]:
    services = get_services()
    if not body.targets and not body.entry_ids:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Nichts zu entfernen")
    try:
        result = await services.known_hosts.remove([t.model_dump() for t in body.targets],
                                                   body.entry_ids, dry_run=body.dry_run)
    except KnownHostsError as exc:
        raise _fail(exc)
    if not body.dry_run and result["count"]:
        services.audit.write(found.name, "known_hosts.entfernt",
                             ", ".join(t.host for t in body.targets) or "%d Zeilen" % result["count"],
                             detail={"eintraege": result["count"], "sicherung": result["backup"]},
                             ip=client_ip(request))
    return result


@router.post("/test")
async def test(body: HostsBody, request: Request,
               found: Principal = Depends(require("runs.start"))) -> Dict[str, Any]:
    services = get_services()
    try:
        results = await services.known_hosts.test(body.hosts)
    except KnownHostsError as exc:
        raise _fail(exc)
    services.audit.write(found.name, "verbindung.getestet", ", ".join(body.hosts[:20]),
                         detail={"ok": sum(1 for r in results if r["ok"]), "hosts": len(results)},
                         ip=client_ip(request))
    return {"results": results}
