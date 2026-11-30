# -*- coding: utf-8 -*-
"""Часы работы и ремонта: часы:минуты (в часе 60 минут), работа и ремонт в один день одной формой со своими тарифами,
табель из «Зарплаты мусоровозов», новый поставщик прямо из прихода на склад, УДС не входит в «Ремонты по месяцам»."""
import datetime as dt
from decimal import Decimal

from sqlalchemy import func, select

from app.db import session_factory
from app.models import Counterparty, LoaderAssignment, WorkLog
from app.services.payroll import hm_text, parse_hm

from tests.test_expenses_overview import bill
from tests.test_loaders import make_loader
from tests.test_ton_pay import FIRST, MONTH, TODAY, assign, mk_tariff, ticket, ton_driver


def test_hours_and_minutes_are_parsed_by_sixty():
    assert parse_hm("7:30") == Decimal("7.5") and parse_hm("7.30") == Decimal("7.5") and parse_hm("7,30") == Decimal("7.5")
    assert parse_hm("0:45") == Decimal("0.75") and parse_hm("8") == Decimal("8") and parse_hm("7 ч 20 мин") == Decimal("7.3333")
    assert parse_hm("7:60") is None and parse_hm("7,5") is None and parse_hm("абв") is None
    assert hm_text(Decimal("7.3333")) == "7:20" and hm_text(Decimal("0.75")) == "0:45"


def test_worklog_takes_minutes_and_pays_by_minutes(world, make_client):
    d = make_client("dir_a")
    t = mk_tariff(d, "Работа 600", "work", "hour", 600)
    r = d.post("/worklog", {"work_date": TODAY.isoformat(), "employee_id": world.d1, "kind": "work", "hours": "7:20", "tariff_id": t,
                            "legal_entity_id": world.A})
    assert r.status_code == 201, r.text
    row = d.get("/worklog").json()["items"][0]
    assert abs(row["hours"] - 7.3333) < 0.0001 and row["amount"] == 4400          # 7 ч 20 мин × 600 ₽ = ровно 4 400 ₽
    bad = d.post("/worklog", {"work_date": TODAY.isoformat(), "employee_id": world.d1, "kind": "work", "hours": "2,5", "tariff_id": t, "legal_entity_id": world.A})
    assert bad.status_code == 422


def test_work_and_repair_in_one_day_with_own_tariffs(world, make_client):
    d = make_client("dir_a")
    tw = mk_tariff(d, "Линия 500", "work", "hour", 500)
    tr = mk_tariff(d, "Ремонт 300", "repair", "hour", 300)
    body = {"employee_id": world.d1, "work_date": TODAY.isoformat(), "legal_entity_id": world.A,
            "work": {"hours": "6:30", "tariff_id": tw}, "repair": {"hours": "1:30", "tariff_id": tr}, "description": "меняли ремень"}
    r = d.post("/payroll/day", body)
    assert r.status_code == 201, r.text
    items = {x["kind"]: x for x in r.json()["items"]}
    assert items["work"]["hours"] == "6:30" and items["work"]["amount"] == 3250 and items["repair"]["amount"] == 450
    # ремонт без описания — не сохраняется ни одна часть
    with session_factory()() as db:
        before = db.scalar(select(func.count()).select_from(WorkLog))
    bad = d.post("/payroll/day", {**body, "description": ""})
    assert bad.status_code == 422 and "description" in bad.json()["fields"]
    # вместе больше суток — тоже нет
    over = d.post("/payroll/day", {**body, "work": {"hours": "14:00", "tariff_id": tw}, "repair": {"hours": "6:00", "tariff_id": tr}})
    assert over.status_code == 422
    with session_factory()() as db:
        assert db.scalar(select(func.count()).select_from(WorkLog)) == before
    assert make_client("drv1").post("/payroll/day", body).status_code == 403


def test_timesheet_takes_pay_from_garbage_salary(world, make_client):
    d, _ = ton_driver(world, make_client, rate=600)
    lid = make_loader(world)
    with session_factory()() as db:
        db.add(LoaderAssignment(vehicle_id=world.va1, employee_id=lid, started_on=FIRST))
        db.commit()
    ticket(world, world.d1, "10")
    day = d.get("/garbage-salary").json()["days"][0]
    d.put("/garbage-salary/rate", {"date": day["date"], "vehicle_id": day["vehicle_id"], "employee_id": lid, "rate": "200"})
    sheet = d.get("/timesheet", params={"month": MONTH, "legal_entity_id": world.A}).json()
    rows = {r["employee_id"]: r for r in sheet["rows"]}
    n = str(FIRST.day)
    assert rows[world.d1]["days"][n]["work"] == 6000 and rows[lid]["days"][n]["work"] == 2000      # грузчик тоже в табеле
    d.put("/garbage-salary/rate", {"date": day["date"], "vehicle_id": day["vehicle_id"], "employee_id": lid, "rate": "250"})
    sheet = d.get("/timesheet", params={"month": MONTH, "legal_entity_id": world.A}).json()
    assert {r["employee_id"]: r for r in sheet["rows"]}[lid]["days"][n]["work"] == 2500             # поменяли ставку — табель сразу


def test_new_supplier_from_stock_receipt(world, make_client):
    d = make_client("dir_a")
    r = d.post("/stock/suppliers", {"name": "ООО  «Автодеталь»", "inn": "5401234567"})
    assert r.status_code == 201 and r.json()["existed"] is False
    again = d.post("/stock/suppliers", {"name": "ооо «автодеталь»"})
    assert again.json()["existed"] is True and again.json()["id"] == r.json()["id"]
    assert any(s["id"] == r.json()["id"] for s in d.get("/stock/options").json()["suppliers"])
    assert d.post("/stock/suppliers", {"name": "Х", "inn": "1"}).status_code == 422
    assert make_client("drv1").post("/stock/suppliers", {"name": "Чужой"}).status_code == 403


def test_uds_bills_are_not_in_repairs_report(world, make_client):
    d = make_client("dir_a")
    bill(d, "Р-1", "5000", category="parts", vehicle_id=world.va1)
    bill(d, "У-1", "900", category="bags", vehicle_id=world.va1)
    j = d.get("/reports/repairs", params={"month": MONTH}).json()
    by_v = next(e for e in j["extras"] if e["title"] == "На что потрачено по машинам")
    labels = [c["label"] for c in by_v["columns"]]
    assert "Мешки, ₽" not in labels and "Триммеры и их ТО, ₽" not in labels and "Ручной инструмент и перчатки, ₽" not in labels
    assert by_v["totals"][-1] == 5000


def test_timesheet_in_tons_for_batredinov(world, make_client):
    from app.models import Employee, LegalEntity
    d, _ = ton_driver(world, make_client, rate=600)
    with session_factory()() as db:
        # грузчик не оформлен в юрлице («места работы» нет), но ездит на мусоровозе — раньше в табель не попадал
        e = Employee(last_name="Носов", first_name="Иван", position="грузчик")
        db.add(e)
        db.flush()
        lid = e.id
        db.add(LoaderAssignment(vehicle_id=world.va1, employee_id=lid, started_on=FIRST))
        db.commit()
    ticket(world, world.d1, "10")
    ticket(world, world.d1, "2.5")
    day = d.get("/garbage-salary").json()["days"][0]
    d.put("/garbage-salary/rate", {"date": day["date"], "vehicle_id": day["vehicle_id"], "employee_id": lid, "rate": "200"})
    n = str(FIRST.day)
    sheet = d.get("/timesheet", params={"month": MONTH, "legal_entity_id": world.A}).json()
    assert sheet["mode"] == "hours"
    rows = {r["employee_id"]: r for r in sheet["rows"]}
    assert rows[lid]["days"][n]["work"] == 2500                                          # теперь и в обычном табеле
    with session_factory()() as db:
        db.get(LegalEntity, world.A).name = "ИП Бадретдинов С. А. Х."
        db.commit()
    sheet = d.get("/timesheet", params={"month": MONTH, "legal_entity_id": world.A}).json()
    assert sheet["mode"] == "tons" and sheet["can_mode"] is False                  # у ИП Бадретдинова только тонны, без переключателя
    rows = {r["employee_id"]: r for r in sheet["rows"]}
    assert rows[world.d1]["days"][n] == {"tons": 12.5, "trips": 2, "total": 7500.0}
    assert rows[lid]["days"][n]["tons"] == 12.5 and rows[lid]["totals"]["total"] == 2500
    # вывезено машиной 12,5 т: у водителя и грузчика они одни и те же — в итоге не удваиваются
    assert sheet["totals"]["tons"] == 12.5 and sheet["totals"]["trips"] == 2 and sheet["totals"]["total"] == 10000 == sheet["garbage_total"]
    assert sheet["day_tons"][n] == 12.5
    x = d.get("/timesheet/export.xlsx", params={"month": MONTH, "legal_entity_id": world.A})
    assert x.status_code == 200
    assert d.put("/timesheet/mode", {"legal_entity_id": world.A, "tons": False}).status_code == 422
    assert d.get("/timesheet", params={"month": MONTH, "legal_entity_id": world.A}).json()["mode"] == "tons"
    # талон, записанный по ошибке на другое юрлицо, но на машину ИП, тоже идёт в табель ИП
    ticket(world, world.d1, "4", entity=world.B)
    sheet = d.get("/timesheet", params={"month": MONTH, "legal_entity_id": world.A}).json()
    assert sheet["totals"]["tons"] == 16.5


def test_other_entities_switch_between_hours_and_tons(world, make_client):
    d = make_client("dir_a")
    assert d.get("/timesheet", params={"month": MONTH, "legal_entity_id": world.A}).json()["mode"] == "hours"
    assert make_client("drv1").put("/timesheet/mode", {"legal_entity_id": world.A, "tons": True}).status_code in (403, 404)
    assert d.put("/timesheet/mode", {"legal_entity_id": world.A, "tons": True}).status_code == 200
    assert d.get("/timesheet", params={"month": MONTH, "legal_entity_id": world.A}).json()["mode"] == "tons"
    assert d.put("/timesheet/mode", {"legal_entity_id": world.A, "tons": False}).status_code == 200
    assert d.get("/timesheet", params={"month": MONTH, "legal_entity_id": world.A}).json()["mode"] == "hours"
