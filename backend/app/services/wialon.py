# -*- coding: utf-8 -*-
"""Слежение «Автонавикс»: обращения к серверу мониторинга Wialon (Автонавикс работает на Wialon, вход — ok.avtonavix.ru).

Подключение — по ключу доступа (token) Wialon, а не по паролю: ключ выдаёт сам сайт мониторинга после входа, его можно
отозвать там же. С ключом открывается сеанс (sid); сеанс держим в памяти и открываем заново, если сервер его закрыл.

Что берём:
- список объектов (машин) с последним местом и скоростью и счётчиками пробега и моточасов;
- трек машины за промежуток времени (точки с координатами).

Все обращения — через `call`, ошибки превращаются в WialonError с понятным текстом. В проверках `_post` подменяется.
"""
from __future__ import annotations

import json
import logging
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

log = logging.getLogger(__name__)

DEFAULT_SERVER = "https://ok.avtonavix.ru"
TIMEOUT = 15

# флаги данных объекта Wialon (avl_unit): основное (имя, id) + датчики + последнее сообщение и место + счётчики пробега и моточасов
FLAG_BASE = 0x1
FLAG_SENSORS = 0x1000
FLAG_POSITION = 0x400
FLAG_COUNTERS = 0x2000
UNIT_FLAGS = FLAG_BASE | FLAG_SENSORS | FLAG_POSITION | FLAG_COUNTERS
# датчики уровня топлива в Wialon; у машины с двумя баками их два — остаток складываем
FUEL_SENSOR_TYPES = ("fuel level", "fuel level impulse sensor")
NO_VALUE = -348201.3876          # так Wialon отвечает, когда значение датчика посчитать нельзя

# права ключа доступа, которые просит программа: слежение онлайн (0x100) и просмотр данных (0x200, для треков и счётчиков).
# Менять что-либо в Wialon программа не может.
TOKEN_ACCESS = 0x100 | 0x200

ERRORS = {
    1: "Сеанс Wialon закрыт",
    4: "Сервер мониторинга не понял запрос",
    5: "Ошибка на сервере мониторинга",
    6: "Неизвестная ошибка на сервере мониторинга",
    7: "У ключа доступа нет прав на это: получите ключ заново",
    8: "Ключ доступа не подходит или отозван: получите его заново",
    1003: "Сервер мониторинга занят, повторите позже",
    1011: "Сеанс Wialon истёк",
}


class WialonError(Exception):
    def __init__(self, message: str, code: int | None = None):
        super().__init__(message)
        self.code = code


def clean_server(raw: str) -> str:
    """Адрес сайта мониторинга: https://ok.avtonavix.ru (без пути и косой черты в конце). Только https."""
    value = (raw or "").strip() or DEFAULT_SERVER
    if "://" not in value:
        value = "https://" + value
    parts = urllib.parse.urlsplit(value)
    if parts.scheme != "https" or not parts.hostname:
        raise WialonError("Адрес сервера мониторинга должен начинаться с https://")
    return f"https://{parts.netloc}"


def login_url(server: str, redirect: str) -> str:
    """Страница Wialon, где директор входит своим логином и разрешает программе доступ. Wialon вернёт на redirect с ?access_token=…"""
    q = urllib.parse.urlencode({"client_id": "Kontur", "access_type": TOKEN_ACCESS, "activation_time": 0, "duration": 0,
                                "lang": "ru", "flags": 0, "redirect_uri": redirect, "response_type": "token"})
    return f"{clean_server(server)}/login.html?{q}"


def _post(url: str, form: dict) -> object:
    """Один запрос к Wialon. Вынесено отдельно, чтобы в проверках подменять."""
    data = urllib.parse.urlencode(form).encode()
    req = urllib.request.Request(url, data=data, headers={"Accept": "application/json", "User-Agent": "kontur-erp",
                                                          "Content-Type": "application/x-www-form-urlencoded"})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:  # noqa: S310  (адрес — https сервера мониторинга)
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        raise WialonError(f"Сервер мониторинга ответил ошибкой {e.code}") from e
    except (urllib.error.URLError, OSError) as e:
        raise WialonError("Сервер мониторинга не отвечает: проверьте адрес и интернет") from e
    except ValueError as e:
        raise WialonError("Сервер мониторинга ответил не так, как Wialon: проверьте адрес") from e


def raw_call(server: str, svc: str, params: dict, sid: str | None = None) -> object:
    form = {"svc": svc, "params": json.dumps(params, separators=(",", ":"))}
    if sid:
        form["sid"] = sid
    res = _post(f"{clean_server(server)}/wialon/ajax.html", form)
    if isinstance(res, dict) and "error" in res and len(res) <= 2:
        code = res.get("error")
        raise WialonError(ERRORS.get(code, f"Ошибка Wialon № {code}"), code)
    return res


class Session:
    """Сеанс Wialon по ключу. Один на программу: открывается при первом обращении, при «сеанс закрыт» — заново."""

    def __init__(self, server: str, token: str):
        self.server = clean_server(server)
        self.token = token
        self.sid: str | None = None
        self.user = ""
        self.lock = threading.Lock()

    def login(self) -> dict:
        res = raw_call(self.server, "token/login", {"token": self.token, "fl": 1})
        if not isinstance(res, dict) or not res.get("eid"):
            raise WialonError("Сервер мониторинга не открыл сеанс")
        self.sid = res["eid"]
        self.user = ((res.get("user") or {}).get("nm") or res.get("au") or "")
        return res

    def call(self, svc: str, params: dict) -> object:
        with self.lock:
            if not self.sid:
                self.login()
            try:
                return raw_call(self.server, svc, params, self.sid)
            except WialonError as e:
                if e.code not in (1, 1011):
                    raise
                self.login()                                     # сеанс закрылся (давно не обращались) — открываем новый
                return raw_call(self.server, svc, params, self.sid)


_sessions: dict[tuple[str, str], Session] = {}
_sessions_lock = threading.Lock()


def session(server: str, token: str) -> Session:
    key = (clean_server(server), token)
    with _sessions_lock:
        s = _sessions.get(key)
        if s is None:
            _sessions.clear()                                    # ключ или адрес сменили — старый сеанс не нужен
            s = _sessions[key] = Session(*key)
        return s


def forget() -> None:
    with _sessions_lock:
        _sessions.clear()


# ---------------------------------------------------------------- данные

def _num(value) -> float | None:
    try:
        return float(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def unit_out(item: dict) -> dict:
    """Объект Wialon коротко: id, имя, место (широта, долгота), скорость, курс, время последней точки, пробег и моточасы."""
    pos = item.get("pos") or {}
    return {
        "unit_id": item.get("id"), "name": item.get("nm") or "",
        "lat": _num(pos.get("y")), "lon": _num(pos.get("x")), "speed": _num(pos.get("s")) or 0, "course": _num(pos.get("c")) or 0,
        "time": int(pos["t"]) if pos.get("t") else None,
        "km": _num(item.get("cnm")), "hours": _num(item.get("cneh")),
        "fuel_sensors": [int(x["id"]) for x in (item.get("sens") or {}).values()
                         if isinstance(x, dict) and x.get("id") is not None and str(x.get("t") or "").lower() in FUEL_SENSOR_TYPES],
        "fuel": None,
    }


def units(s: Session) -> list[dict]:
    res = s.call("core/search_items", {"spec": {"itemsType": "avl_unit", "propName": "sys_name", "propValueMask": "*", "sortType": "sys_name"},
                                       "force": 1, "flags": UNIT_FLAGS, "from": 0, "to": 0})
    items = res.get("items") if isinstance(res, dict) else None
    return [unit_out(i) for i in (items or []) if isinstance(i, dict) and i.get("id") is not None]


def fuel_levels(s: Session, unit_list: list[dict]) -> dict[int, float]:
    """Остаток топлива по датчикам уровня (литры), одним пакетным запросом на все машины с такими датчиками.
    Значение считается по последнему сообщению машины. Машины без датчиков или без значения в ответ не попадают."""
    asked = [u for u in unit_list if u.get("fuel_sensors")]
    if not asked:
        return {}
    res = s.call("core/batch", {"params": [{"svc": "unit/calc_last_message", "params": {"unitId": u["unit_id"], "sensors": [], "flags": 1}}
                                           for u in asked], "flags": 0})
    out: dict[int, float] = {}
    for u, r in zip(asked, res if isinstance(res, list) else []):
        if not isinstance(r, dict) or "error" in r:
            continue
        vals = [_num(r.get(str(sid))) for sid in u["fuel_sensors"]]
        vals = [v for v in vals if v is not None and v > NO_VALUE + 1 and v >= 0]
        if vals:
            out[u["unit_id"]] = round(sum(vals), 1)
    return out


def track(s: Session, unit_id: int, time_from: int, time_to: int, limit: int = 20000) -> list[dict]:
    """Точки трека за промежуток (секунды Unix). Только сообщения с координатами; не больше limit точек (прореживаем равномерно)."""
    res = s.call("messages/load_interval", {"itemId": unit_id, "timeFrom": time_from, "timeTo": time_to,
                                            "flags": 0x1, "flagsMask": 0xFF01, "loadCount": 0xFFFFFFFF})
    try:
        s.call("messages/unload", {})                             # не держать сообщения в памяти сеанса
    except WialonError:
        pass
    pts = []
    for m in (res.get("messages") if isinstance(res, dict) else None) or []:
        pos = (m or {}).get("pos") or {}
        lat, lon = _num(pos.get("y")), _num(pos.get("x"))
        if lat is None or lon is None or (lat == 0 and lon == 0):
            continue
        pts.append({"t": int(m.get("t") or 0), "lat": lat, "lon": lon, "speed": _num(pos.get("s")) or 0})
    if len(pts) > limit:
        step = len(pts) / limit
        pts = [pts[int(i * step)] for i in range(limit)] + [pts[-1]]
    return pts


# ---------------------------------------------------------------- госномер ↔ объект

_LATIN = str.maketrans("ABEKMHOPCTYX", "АВЕКМНОРСТУХ")


def plate_key(text: str) -> str:
    """Госномер для сравнения: заглавные, латиница-двойники → кириллица, без пробелов и знаков (А 123 ВС 54 → А123ВС54)."""
    return re.sub(r"[^0-9А-ЯЁ]", "", (text or "").upper().translate(_LATIN))


def match_plate(plate: str, name: str) -> int:
    """Насколько имя объекта Wialon похоже на госномер: 2 — номер с регионом целиком, 1 — номер без региона, 0 — нет."""
    p, n = plate_key(plate), plate_key(name)
    if len(p) < 4 or not n:
        return 0
    if p in n:
        return 2
    m = re.match(r"^([А-Я]\d{3}[А-Я]{2})\d{2,3}$", p)            # А123ВС154 → А123ВС
    if m and m.group(1) in n:
        return 1
    return 0


def distance_km(points: list[dict]) -> float:
    """Длина трека по точкам (по дуге большого круга), км."""
    import math
    total = 0.0
    for a, b in zip(points, points[1:]):
        la1, lo1, la2, lo2 = map(math.radians, (a["lat"], a["lon"], b["lat"], b["lon"]))
        h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
        total += 2 * 6371.0 * math.asin(min(1.0, math.sqrt(h)))
    return round(total, 1)


def now() -> int:
    return int(time.time())
