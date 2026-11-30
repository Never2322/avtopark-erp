# -*- coding: utf-8 -*-
"""Главная: окошки расходов за месяц по статьям (топливо, запчасти, жидкости, расходники, мешки, триммеры, ручной инструмент).
Перенос техники в другое юрлицо: история остаётся за прежним, незакрытые ТО и шины переезжают."""
from decimal import Decimal

from app.db import session_factory
from app.models import FuelFill, MaintenanceItem, Vehicle, VehicleTire

from tests.test_expenses_overview import FIRST, PREV, bill


def test_cost_tiles_on_dashboard(make_client, world):
    d = make_client("dir_a")
    with session_factory()() as db:
        db.add(FuelFill(legal_entity_id=world.A, vehicle_id=world.va1, fill_date=FIRST, liters=Decimal("50"), amount=Decimal("3000")))
        db.add(FuelFill(legal_entity_id=world.A, vehicle_id=world.va1, fill_date=PREV, liters=Decimal("20"), amount=Decimal("1500")))
        db.commit()
    bill(d, "З-1", "10000", category="parts")
    bill(d, "З-2", "500")                                    # без категории — запчасти
    bill(d, "З-0", "5000", category="parts", day=PREV)
    bill(d, "Ж-1", "800", category="fluids")
    bill(d, "М-1", "2500", category="bags")
    bill(d, "Т-1", "1200", category="trimmers")
    bill(d, "И-1", "700", category="tools")
    tiles = {t["code"]: t for t in d.get("/dashboard").json()["costs"]}
    assert list(tiles) == ["fuel", "parts", "fluids", "consumables", "bags", "trimmers", "tools"]
    assert tiles["fuel"]["month_total"] == 3000 and tiles["fuel"]["delta_pct"] == 100
    assert tiles["parts"]["month_total"] == 10500 and tiles["parts"]["delta_pct"] == 110
    assert tiles["fluids"]["month_total"] == 800 and tiles["fluids"]["delta_pct"] is None
    assert tiles["consumables"]["month_total"] == 0
    assert tiles["bags"]["month_total"] == 2500 and tiles["trimmers"]["month_total"] == 1200 and tiles["tools"]["month_total"] == 700
    assert tiles["bags"]["to"] == "/uds-costs?cat=bags"
    assert make_client("drv1").get("/dashboard").json()["costs"] is None          # водителю деньги компании не показываются


def test_move_vehicle_to_another_entity(make_client, world):
    admin = make_client("admin")
    with session_factory()() as db:
        db.add(MaintenanceItem(legal_entity_id=world.A, vehicle_id=world.va3, kind="to1", work="ТО-1", due_km=50000))
        db.add(VehicleTire(legal_entity_id=world.A, vehicle_id=world.va3, brand="Кама"))
        db.add(FuelFill(legal_entity_id=world.A, vehicle_id=world.va3, fill_date=FIRST, liters=Decimal("10"), amount=Decimal("600")))
        db.commit()
    # директору «Альфы» в «Бету» нельзя: там у него нет прав
    assert make_client("dir_a").post(f"/vehicles/{world.va3}/move", {"legal_entity_id": world.B}).status_code == 403
    assert admin.post(f"/vehicles/{world.va3}/move", {"legal_entity_id": world.A}).status_code == 422
    r = admin.post(f"/vehicles/{world.va3}/move", {"legal_entity_id": world.B, "reason": "передали"})
    assert r.status_code == 200, r.text
    assert r.json()["legal_entity_id"] == world.B
    with session_factory()() as db:
        assert db.get(Vehicle, world.va3).legal_entity_id == world.B
        assert db.query(MaintenanceItem).filter_by(vehicle_id=world.va3).one().legal_entity_id == world.B
        assert db.query(VehicleTire).filter_by(vehicle_id=world.va3).one().legal_entity_id == world.B
        assert db.query(FuelFill).filter_by(vehicle_id=world.va3).one().legal_entity_id == world.A     # история — за прежним юрлицом
    assert make_client("dir_b").get(f"/vehicles/{world.va3}").status_code == 200
    assert make_client("dir_a").get(f"/vehicles/{world.va3}").status_code == 404
    with session_factory()() as db:
        from app.models import AuditLog
        assert {r.legal_entity_id for r in db.query(AuditLog).filter_by(action="vehicle.move")} == {world.A, world.B}   # видно в журнале обоих юрлиц
