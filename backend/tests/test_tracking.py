# -*- coding: utf-8 -*-
"""Слежение «Автонавикс» (Wialon): подключение по ключу, связь машин с объектами по госномеру, места машин с учётом прав,
трек за день, пробег и моточасы в показания. Сервер Wialon подменяется: настоящий в проверках не нужен."""
import datetime as dt
import json

import pytest

from app.routers import tracking
from app.services import wialon

TOKEN = "good-token-1234567890"
NOW = wialon.now()


class FakeWialon:
    def __init__(self):
        self.calls = []
        self.sessions = 0
        self.expire_next = False
        self.units = [
            {"id": 11, "nm": "КАМАЗ A001AA 54", "pos": {"t": NOW - 30, "y": 55.03, "x": 82.92, "s": 47, "c": 90}, "cnm": 1500.4, "cneh": 0,
             "sens": {"1": {"id": 1, "n": "Бак 1", "t": "fuel level"}, "2": {"id": 2, "n": "Бак 2", "t": "fuel level"},
                      "3": {"id": 3, "n": "Зажигание", "t": "engine operation"}}},
            {"id": 12, "nm": "Самосвал А002АА154", "pos": {"t": NOW - 7200, "y": 55.1, "x": 83.0, "s": 0, "c": 0}, "cnm": 900, "cneh": 0},
            {"id": 13, "nm": "Прицеп без номера", "pos": None},
            {"id": 14, "nm": "В001ВВ 54", "pos": {"t": NOW - 60, "y": 54.9, "x": 82.8, "s": 0, "c": 0}, "cnm": 0, "cneh": 0},
        ]

    def __call__(self, url, form):
        assert url == "https://ok.avtonavix.ru/wialon/ajax.html"
        svc, params, sid = form["svc"], json.loads(form["params"]), form.get("sid")
        self.calls.append(svc)
        if svc == "token/login":
            if params["token"] != TOKEN:
                return {"error": 8}
            self.sessions += 1
            return {"eid": f"sid{self.sessions}", "user": {"nm": "prima"}}
        if sid != f"sid{self.sessions}":
            return {"error": 1}
        if self.expire_next:
            self.expire_next = False
            self.sessions += 1                                        # сервер закрыл сеанс — следующий вход даст новый
            return {"error": 1}
        if svc == "core/search_items":
            assert params["flags"] & 0x400 and params["flags"] & 0x2000
            return {"items": self.units, "totalItemsCount": len(self.units)}
        if svc == "messages/load_interval":
            assert params["itemId"] == 11
            base = params["timeFrom"]
            return {"count": 3, "messages": [{"t": base + 3600, "pos": {"y": 55.0, "x": 82.9, "s": 30}},
                                             {"t": base + 3700, "pos": {"y": 55.01, "x": 82.9, "s": 62}},
                                             {"t": base + 3800, "pos": None}]}
        if svc == "messages/unload":
            return {}
        if svc == "core/batch":
            assert [x["svc"] for x in params["params"]] == ["unit/calc_last_message"]       # датчики топлива только у КАМАЗа
            return [{"1": 120.44, "2": 80.0, "3": 1}]
        return {"error": 4}


@pytest.fixture
def fake(monkeypatch):
    f = FakeWialon()
    monkeypatch.setattr(wialon, "_post", f)
    wialon.forget()
    tracking._cache.update(at=0.0, key=None, units=[])
    yield f
    wialon.forget()


def connect(admin):
    r = admin.call("PUT", "/tracking/connect", json={"server": "ok.avtonavix.ru", "token": TOKEN})
    assert r.status_code == 200, r.text
    return r.json()


def test_plate_matching():
    assert wialon.plate_key("a 001 aa 54") == "А001АА54"
    assert wialon.match_plate("А001АА54", "КАМАЗ A001AA 54") == 2
    assert wialon.match_plate("А002АА54", "Самосвал А002АА154") == 1
    assert wialon.match_plate("А003АА54", "Прицеп") == 0
    assert wialon.clean_server("ok.avtonavix.ru/") == "https://ok.avtonavix.ru"
    with pytest.raises(wialon.WialonError):
        wialon.clean_server("http://ok.avtonavix.ru")
    assert "redirect_uri=https%3A%2F%2Fx.ru%2Ftracking" in wialon.login_url("ok.avtonavix.ru", "https://x.ru/tracking")


def test_connect_link_positions_track_and_mileage(world, make_client, fake):
    admin, dir_a, drv = make_client("admin"), make_client("dir_a"), make_client("drv1")
    # подключает только администратор; неверный ключ не сохраняется
    assert dir_a.call("PUT", "/tracking/connect", json={"token": TOKEN}).status_code == 403
    bad = admin.call("PUT", "/tracking/connect", json={"server": "ok.avtonavix.ru", "token": "wrong-token-000"})
    assert bad.status_code == 422 and "Ключ" in bad.json()["message"]
    assert dir_a.get("/tracking/config").json()["connected"] is False
    assert connect(admin) == {"ok": True, "account": "prima", "units": 4}
    cfg = dir_a.get("/tracking/config").json()
    assert cfg["connected"] and cfg["account"] == "prima" and cfg["can_manage"] is False and "token" not in cfg

    # подсказки по госномеру: А001АА54 ↔ 11 (латиница в названии), А002АА54 ↔ 12 (без региона), А003АА54 — нет
    u = admin.get("/tracking/units").json()
    hints = {v["plate"]: v["suggested_unit"] for v in u["vehicles"]}
    assert hints["А001АА54"] == 11 and hints["А002АА54"] == 12 and hints["А003АА54"] is None and hints["В001ВВ54"] == 14
    assert dir_a.get("/tracking/units").status_code == 403
    links = [{"vehicle_id": world.va1, "unit_id": 11}, {"vehicle_id": world.va2, "unit_id": 12, "km_offset": 200},
             {"vehicle_id": world.vb1, "unit_id": 14}]
    assert admin.call("PUT", "/tracking/links", json={"links": links + [{"vehicle_id": world.va3, "unit_id": 11}]}).status_code == 422
    assert admin.call("PUT", "/tracking/links", json={"links": links}).json()["linked"] == 3

    # места: директор юрлица А видит только свои машины; едет / нет связи (последняя точка 2 часа назад)
    pos = dir_a.get("/tracking/positions").json()["items"]
    assert [(x["plate"], x["state"]) for x in pos] == [("А001АА54", "moving"), ("А002АА54", "offline")]
    assert pos[0]["speed"] == 47 and pos[0]["lat"] == 55.03
    # водитель видит на карте весь парк своего юрлица, а не только закреплённую за ним машину
    assert [x["plate"] for x in drv.get("/tracking/positions").json()["items"]] == ["А001АА54", "А002АА54"]
    # остаток топлива: два бака КАМАЗа складываются, у второй машины датчиков нет
    fuel = {x["plate"]: (x["fuel"], x["fuel_sensor"]) for x in pos}
    assert fuel == {"А001АА54": (200.4, True), "А002АА54": (None, False)}
    assert {x["plate"] for x in make_client("dir_b").get("/tracking/positions").json()["items"]} == {"В001ВВ54"}

    # сеанс Wialon закрылся — программа сама входит заново
    tracking._cache.update(at=0.0)
    fake.expire_next = True
    assert len(dir_a.get("/tracking/positions").json()["items"]) == 2

    # трек за день: точки без координат отброшены, км и наибольшая скорость
    day = dt.date.today().isoformat()
    t = dir_a.get("/tracking/track", params={"vehicle_id": world.va1, "date": day}).json()
    assert len(t["points"]) == 2 and t["max_speed"] == 62 and t["km"] > 0
    assert dir_a.get("/tracking/track", params={"vehicle_id": world.va3, "date": day}).status_code == 404
    assert dir_a.get("/tracking/track", params={"vehicle_id": world.vb1, "date": day}).status_code == 404   # чужое юрлицо

    # пробег: 1500.4 у первой (было 1000) пишется как GPS; у второй 900 + 200 = 1100 > 1000 тоже; у В001 счётчик 0 — пропуск
    r = admin.post("/tracking/sync").json()
    assert r["added"] == 2 and r["error"] == "" and r["skipped"] == []
    km1 = dir_a.get(f"/vehicles/{world.va1}/readings", params={"kind": "km"}).json()["items"][0]
    assert km1["value"] == 1500.4 and km1["source"] == "gps"
    # повтор: значения не выросли — ничего не пишется; счётчик меньше показаний — в отчёт
    assert admin.post("/tracking/sync").json()["added"] == 0
    fake.units[1]["cnm"] = 500
    tracking._cache.update(at=0.0)
    again = admin.post("/tracking/sync").json()
    assert again["added"] == 0 and again["skipped"][0]["plate"] == "А002АА54" and again["skipped"][0]["program"] == 1100
    assert admin.get("/tracking/config").json()["sync"]["skipped"]

    # отключение: ключ стирается, связи остаются
    assert admin.call("DELETE", "/tracking/connect").status_code == 200
    assert dir_a.get("/tracking/positions").status_code == 409
    assert admin.get("/tracking/config").json()["linked"] == 3


def test_daily_sync_writes_once_a_day(world, make_client, fake, monkeypatch):
    admin = make_client("admin")
    connect(admin)
    admin.call("PUT", "/tracking/links", json={"links": [{"vehicle_id": world.va1, "unit_id": 11}]})
    from app.db import session_factory
    with session_factory()() as db:
        assert tracking.sync_mileage(db)["added"] == 1
    fake.units[0]["cnm"] = 1600
    tracking._cache.update(at=0.0)
    with session_factory()() as db:
        assert tracking.sync_mileage(db)["added"] == 0            # сегодня уже записано
        assert tracking.sync_mileage(db, force=True)["added"] == 1  # «Загрузить сейчас» — пишет
