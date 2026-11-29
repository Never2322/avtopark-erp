# -*- coding: utf-8 -*-
"""Разделы затрат с лимитами: спецтехника (запчасти, жидкости, расходники), топливо (заправки из журнала, страховка и ТО),
УДС (триммеры и их ТО, ручной инструмент и перчатки, мешки). Отчёты по ним за 1–12 месяцев. Грузчик, вписанный в экипаж на день."""
import datetime as dt
from decimal import Decimal

from app.db import session_factory
from app.models import DossierDoc, FuelFill, LoaderAssignment

from tests.test_expenses_overview import bill
from tests.test_loaders import make_loader
from tests.test_ton_pay import FIRST, MONTH, ticket, ton_driver


def put_budget(c, category, amount, month=MONTH):
    r = c.call("PUT", "/bills/budget", json={"month": month, "category": category, "amount": amount})
    assert r.status_code == 200, r.text
    return r.json()


def test_each_section_shows_only_its_bills_and_limits(make_client, world):
    d = make_client("dir_a")
    bill(d, "С-1", "10000", category="parts")
    bill(d, "С-2", "300")                                                          # без категории — в спецтехнике
    bill(d, "У-1", "2500", category="bags")
    bill(d, "У-2", "1200", category="tools")
    spec = d.get("/bills", params={"month": MONTH}).json()
    assert {x["number"] for x in spec["items"]} == {"С-1", "С-2"} and [b["code"] for b in spec["budget"]["items"]] == ["parts", "fluids", "consumables"]
    uds = d.get("/bills", params={"month": MONTH, "section": "uds"}).json()
    assert {x["number"] for x in uds["items"]} == {"У-1", "У-2"}
    put_budget(d, "bags", "2000")
    b = {x["code"]: x for x in d.get("/bills", params={"month": MONTH, "section": "uds"}).json()["budget"]["items"]}
    assert b["bags"]["spent"] == 2500 and b["bags"]["left"] == -500 and b["tools"]["spent"] == 1200 and b["trimmers"]["spent"] == 0
    assert d.get("/bills", params={"section": "nope"}).status_code == 422


def test_fuel_costs_take_fuel_journal_insurance_and_bills(make_client, world):
    d = make_client("dir_a")
    with session_factory()() as db:
        db.add(FuelFill(legal_entity_id=world.A, vehicle_id=world.va1, fill_date=FIRST, liters=Decimal("50"), amount=Decimal("3000")))
        db.add(DossierDoc(vehicle_id=world.va1, kind="osago", title="ОСАГО", issued_on=FIRST, cost=Decimal("7000")))
        db.commit()
    bill(d, "ТО-1", "4500", category="insurance_to")
    put_budget(d, "fuel", "10000")
    j = d.get("/costs/fuel", params={"month": MONTH}).json()
    b = {x["code"]: x for x in j["budget"]["items"]}
    assert b["fuel"]["spent"] == 3000 and b["fuel"]["left"] == 7000 and b["insurance_to"]["spent"] == 11500
    assert j["counts"] == {"fuel": 1, "insurance_to": 2} and j["total"] == 14500
    assert [x["cat"] for x in d.get("/costs/fuel", params={"month": MONTH, "category": "fuel"}).json()["items"]] == ["fuel"]
    assert make_client("emp_a").get("/costs/fuel").status_code == 403


def test_section_reports_for_one_to_twelve_months(make_client, world):
    d = make_client("dir_a")
    bill(d, "С-1", "10000", category="parts", vehicle_id=world.va1)
    bill(d, "С-2", "400", category="fluids")
    bill(d, "У-1", "900", category="trimmers")
    put_budget(d, "parts", "15000")
    j = d.get("/reports/spec_costs", params={"month": MONTH, "n": 3}).json()
    assert j["period"]["n"] == 3 and len(j["table"]["rows"]) == 3
    cols = [c["label"] for c in j["table"]["columns"]]
    last = dict(zip(cols, j["table"]["rows"][-1]))
    assert last["Запчасти, ₽"] == 10000 and last["Жидкости, ₽"] == 400 and last["Всего, ₽"] == 10400
    lim = next(e for e in j["extras"] if e["title"] == "Лимит и остаток по месяцам")
    row = dict(zip([c["label"] for c in lim["columns"]], lim["rows"][-1]))
    assert row["Запчасти: лимит, ₽"] == 15000 and row["Запчасти: осталось, ₽"] == 5000
    assert {e["title"] for e in j["extras"]} == {"Лимит и остаток по месяцам", "По машинам", "Все счета"}
    u = d.get("/reports/uds_costs", params={"month": MONTH, "n": 1}).json()
    ucols = [c["label"] for c in u["table"]["columns"]]
    assert dict(zip(ucols, u["table"]["rows"][0]))["Триммеры и их ТО, ₽"] == 900 and "Запчасти, ₽" not in ucols
    x = d.get("/reports/uds_costs/export.xlsx", params={"month": MONTH, "n": 12})
    assert x.status_code == 200 and len(x.content) > 1000


def test_loader_can_be_added_to_a_day_crew(make_client, world):
    d, _ = ton_driver(world, make_client, rate=600)
    first = make_loader(world)
    late = make_loader(world, "Поздний", "ldr2")
    with session_factory()() as db:
        db.add(LoaderAssignment(vehicle_id=world.va1, employee_id=first, started_on=FIRST))
        db.add(LoaderAssignment(vehicle_id=world.va1, employee_id=late, started_on=FIRST + dt.timedelta(days=20)))   # закрепили позже
        db.commit()
    ticket(world, world.d1, "10")
    day = d.get("/garbage-salary").json()["days"][0]
    assert [x["employee_id"] for x in day["people"] if x["role"] == "loader"] == [first]
    assert late in {x["id"] for x in d.get("/garbage-salary").json()["people"]}
    body = {"date": day["date"], "vehicle_id": day["vehicle_id"], "employee_id": late}
    r = d.post("/garbage-salary/crew", body)
    assert r.status_code == 200, r.text
    added = next(x for x in r.json()["days"][0]["people"] if x["employee_id"] == late)
    assert added["role"] == "loader" and added["manual"] is True and added["tons"] == 10
    assert d.post("/garbage-salary/crew", body).status_code == 409
    assert make_client("mech_a").post("/garbage-salary/crew", body).status_code == 403
    r = d.post("/garbage-salary/crew/remove", body)
    assert r.status_code == 200 and late not in {x["employee_id"] for x in r.json()["days"][0]["people"]}


def test_dashboard_total_payroll_includes_loaders(make_client, world):
    d, _ = ton_driver(world, make_client, rate=600)
    lid = make_loader(world)
    with session_factory()() as db:
        db.add(LoaderAssignment(vehicle_id=world.va1, employee_id=lid, started_on=FIRST))
        db.commit()
    ticket(world, world.d1, "10")
    day = d.get("/garbage-salary").json()["days"][0]
    d.put("/garbage-salary/rate", {"date": day["date"], "vehicle_id": day["vehicle_id"], "employee_id": lid, "rate": "200"})
    g = d.get("/dashboard").json()["garbage"]
    assert g["fot"] == 6000 + 2000 == d.get("/garbage-salary").json()["total"]
