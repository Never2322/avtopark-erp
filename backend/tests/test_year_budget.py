# -*- coding: utf-8 -*-
"""Годовые лимиты (12 месяцев подряд с выбранного месяца) по категориям затрат и «Общий бюджет»: из него вычитаются зарплаты,
топливо и годовые лимиты на запчасти, жидкости и расходники (без лимита — потраченное)."""
from decimal import Decimal

from app.db import session_factory
from app.models import FuelFill
from app.routers.bills import add_months

from tests.test_driver_status_pay import mk_tariff, office_hours
from tests.test_expenses_overview import bill
from tests.test_ton_pay import FIRST, MONTH

START = add_months(FIRST, -2)                      # период начался два месяца назад: «год» не календарный
S = START.strftime("%Y-%m")


def put_year(c, category, start, amount, old_start=None, code=200):
    r = c.call("PUT", "/bills/budget/year", json={"category": category, "start": start, "amount": amount, "old_start": old_start})
    assert r.status_code == code, r.text
    return r.json()


def year_of(c, code, month=MONTH, section="spec"):
    return {x["code"]: x for x in c.get("/bills", params={"month": month, "section": section}).json()["year_budget"]["items"]}[code]


def test_year_limit_counts_twelve_months_from_start(make_client, world):
    d = make_client("dir_a")
    bill(d, "С-1", "10000", category="parts")
    bill(d, "С-2", "5000", day=START, category="parts")
    bill(d, "С-3", "7000", day=add_months(START, -1), category="parts")          # до начала периода — не считается
    assert year_of(d, "parts")["budget"] is None
    put_year(d, "parts", S, "100000")
    y = year_of(d, "parts")
    assert y["budget"] == 100000 and y["start"] == S and y["spent"] == 15000 and y["left"] == 85000 and " – " in y["period"]
    # тот же период виден из любого из его 12 месяцев, а за его пределами — нет
    assert year_of(d, "parts", month=add_months(START, 11).strftime("%Y-%m"))["budget"] == 100000
    assert year_of(d, "parts", month=add_months(START, 12).strftime("%Y-%m"))["budget"] is None
    # месячный лимит отдельно и не меняется
    assert {x["code"]: x for x in d.get("/bills", params={"month": MONTH}).json()["budget"]["items"]}["parts"]["budget"] is None
    # второй период внутри первого нельзя; перенос начала на месяц раньше — счёт С-3 попадает в период
    put_year(d, "parts", add_months(START, 3).strftime("%Y-%m"), "1", code=422)
    put_year(d, "parts", add_months(START, -1).strftime("%Y-%m"), "100000", old_start=S)
    assert year_of(d, "parts")["spent"] == 22000
    # новый период сразу после окончания — можно
    put_year(d, "parts", add_months(START, 11).strftime("%Y-%m"), "50000")
    # пустая сумма — лимит убран
    put_year(d, "parts", add_months(START, -1).strftime("%Y-%m"), "")
    assert year_of(d, "parts")["budget"] is None
    put_year(make_client("emp_a"), "parts", S, "1", code=403)


def test_fuel_section_has_year_limit_too(make_client, world):
    d = make_client("dir_a")
    with session_factory()() as db:
        db.add(FuelFill(legal_entity_id=world.A, vehicle_id=world.va1, fill_date=FIRST, liters=Decimal("50"), amount=Decimal("3000")))
        db.commit()
    put_year(d, "fuel", S, "40000")
    y = {x["code"]: x for x in d.get("/costs/fuel", params={"month": MONTH}).json()["year_budget"]["items"]}["fuel"]
    assert y["spent"] == 3000 and y["left"] == 37000


def test_general_budget_subtracts_salaries_fuel_and_category_limits(make_client, world):
    d, disp = make_client("dir_a"), make_client("disp_a")
    assert d.get("/budget/general").json()["budget"] is None
    work = mk_tariff(d, "Работа", "work", "hour", 450)
    assert d.put(f"/payroll/employees/{world.d1}/tariffs", {"work_tariff_id": work}).status_code == 200
    office_hours(disp, world, world.d1, "work", 8)                                 # 3600 ₽ зарплаты
    with session_factory()() as db:
        db.add(FuelFill(legal_entity_id=world.A, vehicle_id=world.va1, fill_date=FIRST, liters=Decimal("50"), amount=Decimal("3000")))
        db.commit()
    bill(d, "Ж-1", "2000", category="fluids")                                      # у жидкостей лимита нет — вычитается потраченное
    bill(d, "З-1", "9000", category="parts")
    put_year(d, "parts", S, "100000")                                              # у запчастей — их годовой лимит
    r = d.put("/budget/general", {"start": S, "amount": "1000000"})
    assert r.status_code == 200, r.text
    g = d.get("/budget/general", params={"month": MONTH}).json()
    lines = {x["code"]: x for x in g["lines"]}
    assert lines["salary"]["amount"] == 3600 and lines["fuel"]["amount"] == 3000
    assert lines["parts"]["amount"] == 100000 and lines["parts"]["spent"] == 9000
    assert lines["fluids"]["amount"] == 2000 and lines["consumables"]["amount"] == 0
    assert g["budget"] == 1000000 and g["used"] == 108600 and g["left"] == 891400 and g["start"] == S and g["incomplete"] is False
    assert make_client("drv1").get("/budget/general").status_code == 403
    assert make_client("drv1").put("/budget/general", {"start": S, "amount": "1"}).status_code == 403
