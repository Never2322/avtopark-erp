# -*- coding: utf-8 -*-
"""«Слежение»: машины на карте, трек за день, пробег и моточасы из системы мониторинга «Автонавикс» (Wialon).

Подключает администратор: адрес сайта мониторинга (по умолчанию ok.avtonavix.ru) и ключ доступа Wialon. Ключ программа
получает сама: администратор жмёт «Подключить», входит на сайте Автонавикс своим логином и разрешает доступ — Wialon возвращает
его обратно с ключом. Пароль от Автонавикс программа не видит и не хранит. Ключ даёт только просмотр.

Машины программы связываются с объектами Wialon: сами — по госномеру в названии объекта, либо вручную. Поправка к счётчику
нужна, если счётчик пробега в Wialon не совпадает со спидометром (например, трекер поставили не на новую машину).

Пробег и моточасы попадают в показания машины (источник «GPS») раз в день, вечером, и по кнопке «Загрузить сейчас».
Показание, которое меньше уже записанного, не пишется — оно попадает в отчёт о загрузке.
"""
from __future__ import annotations

import asyncio
import datetime as dt
import logging
import threading
import time
from decimal import Decimal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import audit
from app.common import fail, utcnow
from app.db import get_db, session_factory
from app.deps import Principal, current, entity_filter, require
from app.enums import HOURS_ONLY_TYPES
from app.models import AppSetting, Vehicle, VehicleReading
from app.registry import org_tz
from app.services import readings as rsvc
from app.services import wialon
from app.services.wialon import WialonError

log = logging.getLogger(__name__)
router = APIRouter(prefix="/tracking", tags=["Слежение"])

KEY = "tracking"
POSITIONS_TTL = 20                  # сек: места машин берём у Wialon не чаще, чем раз в 20 секунд на всю программу
OFFLINE_AFTER = 60 * 60             # нет новых точек дольше часа — «нет связи»
MOVING_SPEED = 3                    # км/ч: быстрее — «едет»
SYNC_HOUR = 21                      # с 21:00 по местному времени пишем дневные показания
SYNC_EVERY = 30 * 60


# ---------------------------------------------------------------- настройки

def settings(db: Session) -> dict:
    row = db.get(AppSetting, KEY)
    return dict(row.value) if row else {}


def save(db: Session, value: dict, who: Principal | None) -> None:
    row = db.get(AppSetting, KEY)
    if row:
        row.value = value
        row.updated_by_id = who.id if who else row.updated_by_id
    else:
        db.add(AppSetting(key=KEY, value=value, updated_by_id=who.id if who else None))


def connected(cfg: dict) -> bool:
    return bool(cfg.get("token"))


def session_of(cfg: dict) -> wialon.Session:
    if not connected(cfg):
        raise fail(409, "not_connected", "Слежение не подключено: администратор подключает его на этой странице")
    return wialon.session(cfg.get("server") or wialon.DEFAULT_SERVER, cfg["token"])


def wialon_fail(e: WialonError) -> HTTPException:
    return fail(502, "wialon", str(e))


def need_admin(p: Principal) -> None:
    if not p.is_global("users.manage"):
        raise fail(403, "forbidden", "Подключает и настраивает слежение администратор")


def links(cfg: dict) -> dict[int, dict]:
    return {int(k): v for k, v in (cfg.get("links") or {}).items()}


# ---------------------------------------------------------------- места машин (общий кэш)

_cache: dict = {"at": 0.0, "key": None, "units": []}
_cache_lock = threading.Lock()


def all_units(cfg: dict, fresh: bool = False) -> list[dict]:
    key = (cfg.get("server"), cfg.get("token"))
    with _cache_lock:
        if not fresh and _cache["key"] == key and time.monotonic() - _cache["at"] < POSITIONS_TTL:
            return _cache["units"]
    sess = session_of(cfg)
    units = wialon.units(sess)
    try:
        fuel = wialon.fuel_levels(sess, units)       # остаток топлива по датчикам: если не вышло, карта всё равно работает
    except WialonError:
        log.warning("Автонавикс: не удалось прочитать датчики топлива", exc_info=True)
        fuel = {}
    for u in units:
        u["fuel"] = fuel.get(u["unit_id"])
    with _cache_lock:
        _cache.update(at=time.monotonic(), key=key, units=units)
    return units


def state_of(u: dict, now: int) -> str:
    if not u.get("time") or u.get("lat") is None:
        return "no_data"
    if now - u["time"] > OFFLINE_AFTER:
        return "offline"
    return "moving" if (u.get("speed") or 0) >= MOVING_SPEED else "parked"


STATE_LABELS = {"moving": "Едет", "parked": "Стоит", "offline": "Нет связи", "no_data": "Нет данных"}


# ---------------------------------------------------------------- подключение (администратор)

class ConnectIn(BaseModel):
    server: str = Field(default="", max_length=200)
    token: str = Field(min_length=10, max_length=200)


@router.get("/config")
def config(p: Principal = Depends(current), db: Session = Depends(get_db)):
    if not (p.can("tracking.view") or p.is_global("users.manage")):
        raise fail(403, "forbidden", "Нет доступа к слежению")
    cfg = settings(db)
    return {"connected": connected(cfg), "server": cfg.get("server") or wialon.DEFAULT_SERVER, "account": cfg.get("account", ""),
            "can_manage": p.is_global("users.manage"), "linked": len(links(cfg)), "sync": cfg.get("sync") or None}


@router.get("/login-url")
def get_login_url(redirect: str, server: str = "", p: Principal = Depends(current)):
    """Адрес страницы входа Автонавикс (Wialon), откуда директор вернётся в программу с ключом доступа."""
    need_admin(p)
    try:
        return {"url": wialon.login_url(server or wialon.DEFAULT_SERVER, redirect)}
    except WialonError as e:
        raise fail(422, "server", str(e), "server") from e


@router.put("/connect")
def connect(body: ConnectIn, p: Principal = Depends(current), db: Session = Depends(get_db)):
    need_admin(p)
    try:
        server = wialon.clean_server(body.server)
        s = wialon.Session(server, body.token.strip())
        s.login()
        count = len(wialon.units(s))
    except WialonError as e:
        raise fail(422, "wialon", str(e), "token") from e
    wialon.forget()
    cfg = settings(db)
    cfg.update(server=server, token=body.token.strip(), account=s.user, connected_at=utcnow().isoformat())
    save(db, cfg, p)
    audit.log(db, p, "tracking.connect", "settings", None, None, server=server, account=s.user, units=count)
    db.commit()
    return {"ok": True, "account": s.user, "units": count}


@router.delete("/connect")
def disconnect(p: Principal = Depends(current), db: Session = Depends(get_db)):
    """Отключить: ключ стирается, связи машин с объектами остаются (пригодятся при новом подключении)."""
    need_admin(p)
    cfg = settings(db)
    cfg.pop("token", None)
    cfg.pop("account", None)
    save(db, cfg, p)
    wialon.forget()
    audit.log(db, p, "tracking.disconnect", "settings", None, None)
    db.commit()
    return {"ok": True}


# ---------------------------------------------------------------- связь машин с объектами Wialon

class LinkIn(BaseModel):
    vehicle_id: int
    unit_id: int
    km_offset: float = Field(default=0, ge=-9_999_999, le=9_999_999)
    hours_offset: float = Field(default=0, ge=-999_999, le=999_999)
    mileage: bool = True


class LinksIn(BaseModel):
    links: list[LinkIn] = Field(default_factory=list, max_length=2000)


def vehicle_rows(db: Session) -> list[Vehicle]:
    return list(db.scalars(select(Vehicle).where(Vehicle.archived_at.is_(None)).order_by(Vehicle.plate)))


def suggest(vehicles: list[Vehicle], units: list[dict], taken: set[int]) -> dict[int, int]:
    """Пары «машина → объект» по госномеру. Объект достаётся одной машине; сомнительные (два одинаково похожих) пропускаем."""
    out: dict[int, int] = {}
    used = set(taken)
    for v in vehicles:
        scored = [(wialon.match_plate(v.plate, u["name"]), u["unit_id"]) for u in units if u["unit_id"] not in used]
        best = max((s for s, _ in scored), default=0)
        if not best:
            continue
        cands = [uid for s, uid in scored if s == best]
        if len(cands) == 1:
            out[v.id] = cands[0]
            used.add(cands[0])
    return out


@router.get("/units")
def units_and_links(p: Principal = Depends(current), db: Session = Depends(get_db)):
    """Для настройки: все машины программы, объекты Wialon, текущие связи и подсказки по госномеру."""
    need_admin(p)
    cfg = settings(db)
    try:
        units = all_units(cfg, fresh=True)
    except WialonError as e:
        raise wialon_fail(e) from e
    vehicles = vehicle_rows(db)
    current_links = links(cfg)
    hints = suggest([v for v in vehicles if v.id not in current_links], units, {l["unit"] for l in current_links.values()})
    return {
        "units": [{"unit_id": u["unit_id"], "name": u["name"], "km": u["km"], "hours": u["hours"]} for u in units],
        "vehicles": [{"id": v.id, "plate": v.plate, "name": f"{v.make} {v.model}".strip(),
                      "current_km": float(v.current_km) if v.current_km is not None else None,
                      "current_hours": float(v.current_hours) if v.current_hours is not None else None,
                      "hours_only": bool(v.type and v.type.code in HOURS_ONLY_TYPES),
                      "link": current_links.get(v.id), "suggested_unit": hints.get(v.id)} for v in vehicles],
    }


@router.put("/links")
def save_links(body: LinksIn, p: Principal = Depends(current), db: Session = Depends(get_db)):
    need_admin(p)
    seen_v, seen_u = set(), set()
    for l in body.links:
        if l.vehicle_id in seen_v:
            raise fail(422, "duplicate", "Машина указана дважды", "links")
        if l.unit_id in seen_u:
            raise fail(422, "duplicate_unit", "Один объект Автонавикс привязан к двум машинам", "links")
        seen_v.add(l.vehicle_id)
        seen_u.add(l.unit_id)
    known = set(db.scalars(select(Vehicle.id).where(Vehicle.id.in_(seen_v)))) if seen_v else set()
    if known != seen_v:
        raise fail(422, "unknown_vehicle", "Такой машины нет", "links")
    cfg = settings(db)
    cfg["links"] = {str(l.vehicle_id): {"unit": l.unit_id, "km_offset": l.km_offset, "hours_offset": l.hours_offset, "mileage": l.mileage}
                    for l in body.links}
    save(db, cfg, p)
    audit.log(db, p, "tracking.links", "settings", None, None, linked=len(body.links))
    db.commit()
    return {"ok": True, "linked": len(body.links)}


# ---------------------------------------------------------------- карта: где машины

def visible_vehicles(db: Session, p: Principal, legal_entity_id: int | None) -> dict[int, Vehicle]:
    """Все машины юрлиц, где у человека есть право «Карта». Водитель видит на карте весь парк, а не только свою машину:
    так проще договориться, кто ближе, и подъехать на помощь."""
    scope = entity_filter(p, "tracking.view", legal_entity_id) if legal_entity_id is not None else p.scope("tracking.view")
    q = select(Vehicle).where(scope.cond(Vehicle.legal_entity_id), Vehicle.archived_at.is_(None))
    return {v.id: v for v in db.scalars(q)}


@router.get("/positions")
def positions(legal_entity_id: int | None = None, p: Principal = Depends(require("tracking.view")), db: Session = Depends(get_db)):
    cfg = settings(db)
    try:
        units = {u["unit_id"]: u for u in all_units(cfg)}
    except WialonError as e:
        raise wialon_fail(e) from e
    vehicles = visible_vehicles(db, p, legal_entity_id)
    now = wialon.now()
    items = []
    for vid, l in links(cfg).items():
        v, u = vehicles.get(vid), units.get(l.get("unit"))
        if not v or not u:
            continue
        st = state_of(u, now)
        items.append({"vehicle_id": v.id, "plate": v.plate, "name": f"{v.make} {v.model}".strip(), "unit": u["name"],
                      "lat": u["lat"], "lon": u["lon"], "speed": round(u["speed"] or 0), "course": u["course"],
                      "time": dt.datetime.fromtimestamp(u["time"], dt.timezone.utc).isoformat() if u["time"] else None,
                      "state": st, "state_label": STATE_LABELS[st], "fuel": u.get("fuel"), "fuel_sensor": bool(u.get("fuel_sensors"))})
    order = {"moving": 0, "parked": 1, "offline": 2, "no_data": 3}
    items.sort(key=lambda x: (order[x["state"]], x["plate"]))
    return {"items": items, "updated_at": utcnow().isoformat()}


@router.get("/track")
def day_track(vehicle_id: int, date: dt.date, p: Principal = Depends(require("tracking.view")), db: Session = Depends(get_db)):
    """Где машина ездила за день (по местному времени): точки, пройдено км по треку, наибольшая скорость."""
    v = db.get(Vehicle, vehicle_id)
    if not v or not p.can("tracking.view", v.legal_entity_id):
        raise fail(404, "not_found", "Машина не найдена")
    cfg = settings(db)
    link = links(cfg).get(v.id)
    if not link:
        raise fail(404, "not_linked", "Эта машина не связана с объектом Автонавикс")
    tz = org_tz()
    start = dt.datetime.combine(date, dt.time.min, tz)
    end = start + dt.timedelta(days=1)
    if start > dt.datetime.now(tz):
        return {"points": [], "km": 0, "max_speed": 0}
    try:
        pts = wialon.track(session_of(cfg), link["unit"], int(start.timestamp()), int(end.timestamp()) - 1)
    except WialonError as e:
        raise wialon_fail(e) from e
    return {"points": [[x["lat"], x["lon"], x["t"], round(x["speed"])] for x in pts], "km": wialon.distance_km(pts),
            "max_speed": round(max((x["speed"] for x in pts), default=0))}


# ---------------------------------------------------------------- пробег и моточасы в показания

def local_now() -> dt.datetime:
    return dt.datetime.now(org_tz())


def has_gps_today(db: Session, vehicle_id: int, kind: str, today: dt.date) -> bool:
    tz = org_tz()
    start = dt.datetime.combine(today, dt.time.min, tz)
    return db.scalar(select(VehicleReading.id).where(VehicleReading.vehicle_id == vehicle_id, VehicleReading.kind == kind,
                                                     VehicleReading.source == "gps", VehicleReading.recorded_at >= start).limit(1)) is not None


def sync_mileage(db: Session, who: Principal | None = None, force: bool = False) -> dict:
    """Счётчики Wialon → показания машин. Без force пишет одно показание в день на машину и вид (после SYNC_HOUR)."""
    cfg = settings(db)
    if not connected(cfg):
        return {"added": 0, "skipped": [], "error": "Слежение не подключено"}
    try:
        units = {u["unit_id"]: u for u in all_units(cfg, fresh=True)}
    except WialonError as e:
        result = {"at": utcnow().isoformat(), "added": 0, "skipped": [], "error": str(e)}
        cfg["sync"] = result
        save(db, cfg, None)
        db.commit()
        return result
    today = local_now().date()
    added, skipped = 0, []
    for vid, l in links(cfg).items():
        if not l.get("mileage", True):
            continue
        v, u = db.get(Vehicle, vid), units.get(l.get("unit"))
        if not v or v.archived_at or not u:
            continue
        hours_only = bool(v.type and v.type.code in HOURS_ONLY_TYPES)
        for kind, raw, offset in (("km", u["km"], l.get("km_offset", 0)), ("engine_hours", u["hours"], l.get("hours_offset", 0))):
            if not raw or (kind == "km" and hours_only):
                continue                                         # счётчик в Wialon не ведётся
            value = Decimal(str(round(raw + float(offset or 0), 1)))
            if value <= 0:
                continue
            last = db.scalar(rsvc.effective(v.id, kind).order_by(VehicleReading.recorded_at.desc(), VehicleReading.id.desc()).limit(1))
            if last and value <= last.value:
                if value < last.value:
                    skipped.append({"plate": v.plate, "kind": kind, "wialon": float(value), "program": float(last.value)})
                continue
            if not force and has_gps_today(db, v.id, kind, today):
                continue
            try:
                with db.begin_nested():
                    rsvc.add_reading(db, who, v, kind, value, source="gps", note="Автонавикс")
                added += 1
            except HTTPException as e:
                skipped.append({"plate": v.plate, "kind": kind, "wialon": float(value), "message": (e.detail or {}).get("message", "")})
    result = {"at": utcnow().isoformat(), "added": added, "skipped": skipped[:100], "error": ""}
    cfg["sync"] = result
    save(db, cfg, who)
    db.commit()
    return result


@router.post("/sync")
def sync_now(p: Principal = Depends(current), db: Session = Depends(get_db)):
    need_admin(p)
    return sync_mileage(db, p, force=True)


def run_sync() -> None:
    if local_now().hour < SYNC_HOUR:
        return
    with session_factory()() as db:
        if connected(settings(db)):
            sync_mileage(db)


async def scheduler() -> None:
    await asyncio.sleep(60)
    while True:
        try:
            await asyncio.to_thread(run_sync)
        except Exception:                                        # noqa: BLE001
            log.exception("Загрузка пробега из Автонавикс не выполнена")
        await asyncio.sleep(SYNC_EVERY)
