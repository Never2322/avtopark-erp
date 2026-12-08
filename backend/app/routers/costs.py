# -*- coding: utf-8 -*-
"""«Затраты на топливо» — по образцу «Затрат на спецтехнику» (счета с лимитами): два окошка с лимитом на месяц.
1) Топливо — сумма заправок из журнала заправок; 2) Страховка и ТО — счета с этой категорией и стоимость полисов ОСАГО и КАСКО
из личных дел техники. Ниже — все эти траты за месяц одним списком. Каждый видит только то, на что у него есть право."""
import datetime as dt

from fastapi import APIRouter, Depends
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.common import fail
from app.db import get_db
from app.deps import Principal, current
from app.enums import BUDGET_CATEGORIES, INSURANCE_DOC_KINDS
from app.models import DossierDoc, FuelFill, RepairBill, Vehicle
from app.registry import _vehicle_label
from app.routers.bills import budgets, month_first, month_last, year_budgets
from app.services.reminders import local_today

router = APIRouter(prefix="/costs", tags=["Затраты"])
LIMIT = 500


@router.get("/fuel")
def fuel_costs(month: str | None = None, category: str = "", vehicle_id: int | None = None, legal_entity_id: int | None = None,
               p: Principal = Depends(current), db: Session = Depends(get_db)):
    fsc, bsc, isc = p.scope("fuel_fills.view"), p.scope("bills.view"), p.scope("vehicle_files.view")
    if not (fsc or bsc or isc):
        raise fail(403, "forbidden", "Нет доступа к затратам на топливо")
    if category not in ("", "fuel", "insurance_to"):
        raise fail(422, "bad_category", "Неизвестная категория", "category")
    if not month:
        t = local_today()
        month = f"{t.year:04d}-{t.month:02d}"
    first = month_first(month)
    if first is None:
        raise fail(422, "bad_month", "Месяц нужен в виде 2026-11", "month")
    last = month_last(first)
    items: list[dict] = []
    names: dict[int, str] = {}

    def veh(vid: int | None) -> str:
        if vid is None:
            return ""
        if vid not in names:
            v = db.get(Vehicle, vid)
            names[vid] = _vehicle_label(v) if v else ""
        return names[vid]

    def add(cat: str, day: dt.date, title: str, sub: str, amount, vid: int | None, link: str) -> None:
        items.append({"cat": cat, "cat_label": BUDGET_CATEGORIES[cat], "date": day.isoformat(), "title": title, "sub": sub or "",
                      "amount": round(float(amount or 0), 2), "vehicle_id": vid, "vehicle": veh(vid), "link": link})

    def ent(col):
        return [col == legal_entity_id] if legal_entity_id is not None else []

    if fsc and category in ("", "fuel"):
        q = select(FuelFill).where(fsc.cond(FuelFill.legal_entity_id), FuelFill.archived_at.is_(None), FuelFill.fill_date >= first,
                                   FuelFill.fill_date <= last, *ent(FuelFill.legal_entity_id))
        if vehicle_id:
            q = q.where(FuelFill.vehicle_id == vehicle_id)
        for x in db.scalars(q):
            add("fuel", x.fill_date, f"Заправка {float(x.liters):g} л".replace(".", ","), x.station, x.amount, x.vehicle_id, "/fuel-fills")
    if bsc and category in ("", "insurance_to"):
        q = select(RepairBill).where(bsc.cond(RepairBill.legal_entity_id), RepairBill.archived_at.is_(None), RepairBill.status != "cancelled",
                                     RepairBill.category == "insurance_to", RepairBill.bill_date >= first, RepairBill.bill_date <= last,
                                     *ent(RepairBill.legal_entity_id))
        if vehicle_id:
            q = q.where(RepairBill.vehicle_id == vehicle_id)
        for x in db.scalars(q):
            add("insurance_to", x.bill_date, f"Счёт № {x.number}", x.supplier_name or x.basis, x.total, x.vehicle_id, f"/bills/{x.id}")
    if isc and category in ("", "insurance_to"):
        day = func.coalesce(DossierDoc.issued_on, func.date(DossierDoc.created_at))
        q = (select(DossierDoc, day).join(Vehicle, Vehicle.id == DossierDoc.vehicle_id)
             .where(isc.cond(Vehicle.legal_entity_id), DossierDoc.kind.in_(INSURANCE_DOC_KINDS), DossierDoc.cost.is_not(None),
                    DossierDoc.archived_at.is_(None), day >= first, day <= last, *ent(Vehicle.legal_entity_id)))
        if vehicle_id:
            q = q.where(DossierDoc.vehicle_id == vehicle_id)
        for x, d in db.execute(q):
            add("insurance_to", d, x.title or x.kind.upper(), f"полис № {x.doc_number}" if x.doc_number else "полис", x.cost, x.vehicle_id,
                f"/dossier/vehicles/{x.vehicle_id}")
    items.sort(key=lambda r: (r["date"], r["amount"]), reverse=True)
    counts = {"fuel": sum(1 for r in items if r["cat"] == "fuel"), "insurance_to": sum(1 for r in items if r["cat"] == "insurance_to")}
    return {"month": month, "budget": budgets(db, p, month, legal_entity_id, "fuel"), "year_budget": year_budgets(db, p, month, legal_entity_id, "fuel"), "items": items[:LIMIT], "found": len(items), "counts": counts,
            "total": round(sum(r["amount"] for r in items), 2),
            "can": {"add_bill": bool(p.scope("bills.create")), "fuel_journal": bool(fsc)}}
