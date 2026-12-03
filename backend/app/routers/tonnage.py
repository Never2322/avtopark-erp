# -*- coding: utf-8 -*-
"""Вкладка «Тоннаж» у водителя: его талоны весов за месяц и итог.

Сам талон водитель вносит тем же запросом, что рейсы и заправки (POST /entries/mine/ticket, см. routers/entries.py): фото и заметка,
больше ничего. Здесь только то, что нужно странице: машины с галочкой «Вести тоннаж», закреплённые за ним, талоны за выбранный месяц
и итог (ходок, тонн, сколько талонов ещё без тоннажа). Журнал для сотрудников — раздел «weigh_tickets» (app/resources.py), отчёт по
машинам за месяц — «Отчёты → Тоннаж».
"""
from decimal import Decimal

from fastapi import APIRouter, Depends
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.common import fail
from app.db import get_db
from app.deps import Principal, current
from app.enums import ENTRY_DELETE_HOURS, ENTRY_MAX_PHOTOS
from app.models import Employee, Vehicle, WeighTicket
from app.registry import _vehicle_label
from app.resources import job_today
from app.routers.entries import KINDS, items_out, mine
from app.services import payroll as pay, weigh as weigh_svc
from app.services.reports import MONTHS_RU, month_bounds, month_period

router = APIRouter(prefix="/tonnage", tags=["Тоннаж"])
STAFF_HIDDEN = ("read_note",)         # служебная подсказка для сотрудника: водителю она не нужна


def my_vehicles(db: Session, p: Principal) -> list[Vehicle]:
    ids = weigh_svc.tonnage_vehicle_ids(db, mine(db, p))
    if not ids:
        return []
    return list(db.scalars(select(Vehicle).where(Vehicle.id.in_(ids)).order_by(Vehicle.plate)))


def pay_info(db: Session, p: Principal) -> dict | None:
    """Чем платят водителю за тонны: тариф словами. None — тарифа «за тонну» нет или водитель не видит своих денег."""
    if p.employee_id is None or not p.can("worklog.view_own") or not p.can("worklog.earned_own"):
        return None
    emp = db.get(Employee, p.employee_id)
    tar = pay.ton_tariff(db, emp) if emp is not None else None
    if tar is None:
        return {"rate_text": "", "rate": None}
    # у тарифа с порогом ставка зависит от тонн за день: заранее сумму не показываем, она появится в списке
    return {"rate_text": pay.tariff_text(tar), "rate": pay.num(tar.rate) if tar.unit == "ton" else None}


@router.get("/mine")
def my_tonnage(month: str | None = None, p: Principal = Depends(current), db: Session = Depends(get_db)):
    view = p.scope("weigh_tickets.view_own") | p.scope("weigh_tickets.view")
    if not view:
        raise fail(403, "forbidden", "Нет доступа к тоннажу")
    today = job_today()
    d_from, d_to = month_period(month, today)
    vehicles = my_vehicles(db, p)
    ids = [v.id for v in vehicles]
    items: list[dict] = []
    tons, trips, pending, earned = Decimal(0), 0, 0, Decimal(0)
    if ids:
        where = [WeighTicket.vehicle_id.in_(ids), WeighTicket.archived_at.is_(None), WeighTicket.ticket_date >= d_from,
                 WeighTicket.ticket_date <= d_to, view.cond(WeighTicket.legal_entity_id)]
        rows = list(db.scalars(select(WeighTicket).where(*where).order_by(WeighTicket.ticket_date.desc(), WeighTicket.id.desc()).limit(300)))
        items = items_out(db, p, KINDS["ticket"], rows)
        # заработок водителя: тонны его талонов × ставка за тонну из его тарифа (или ставка, проставленная на день)
        own = ([t for t in rows if t.driver_id is not None and t.driver_id == p.employee_id]
               if p.can("worklog.view_own") and p.can("worklog.earned_own") else [])
        paid = {r["ticket"].id: r for r in pay.ton_rows(db, own)}
        own_ids = {t.id for t in rows if t.driver_id is not None and t.driver_id == p.employee_id}
        for it in items:
            for key in STAFF_HIDDEN:
                it.pop(key, None)
            it["own"] = it["id"] in own_ids          # талон этого водителя (на машине бывают сменщики)
            r = paid.get(it["id"])
            it["earned"] = pay.num(r["amount"]) if r else None
            it["earned_rate"] = pay.num(r["rate"]) if r else None
        earned = sum((r["amount"] for r in paid.values()), Decimal(0))
        n, total, no_tons = db.execute(select(func.count(), func.coalesce(func.sum(WeighTicket.tons), 0),
                                              func.count().filter(WeighTicket.tons.is_(None))).where(*where)).one()
        trips, tons, pending = n, Decimal(total), no_tons
    prev = month_bounds(d_from.year - (d_from.month == 1), 12 if d_from.month == 1 else d_from.month - 1)[0]
    return {
        "vehicles": [{"id": v.id, "label": _vehicle_label(v), "legal_entity_id": v.legal_entity_id} for v in vehicles],
        "items": items, "today": today.isoformat(), "max_photos": ENTRY_MAX_PHOTOS, "delete_hours": ENTRY_DELETE_HOURS,
        "month": d_from.strftime("%Y-%m"), "month_label": f"{MONTHS_RU[d_from.month - 1]} {d_from.year}",
        "prev_month": prev.strftime("%Y-%m"), "is_current": d_from.strftime("%Y-%m") == today.strftime("%Y-%m"),
        "totals": {"trips": trips, "tons": float(tons), "pending": pending, "earned": pay.num(earned)},
        # тариф за тонну: без него тонны записываются, но сумма не считается
        "pay": pay_info(db, p),
        "can": {"create": bool(vehicles) and p.can("weigh_tickets.create_own") and p.employee_id is not None},
    }


# ---------------------------------------------------------------- загрузка журнала тоннажа из файла

from fastapi import File, Form, Response, UploadFile  # noqa: E402

from app.deps import require  # noqa: E402
from app.services import weigh_import  # noqa: E402


@router.post("/import")
def import_tickets(file: UploadFile = File(...), apply: str = Form("0"), legal_entity_id: int | None = Form(None),
                   p: Principal = Depends(require("weigh_tickets.create")), db: Session = Depends(get_db)):
    """Талоны весов из Excel или CSV: apply=0 — просмотр (ничего не записывается), apply=1 — загрузка."""
    data = file.file.read(weigh_import.MAX_BYTES + 1)
    if len(data) > weigh_import.MAX_BYTES:
        raise fail(413, "file_too_big", "Файл больше 3 МБ. Разбейте его на части.", "file")
    return weigh_import.run(db, p, file.filename or "", data, legal_entity_id=legal_entity_id, apply=apply == "1", today=job_today())


@router.get("/import/template.csv")
def import_template(p: Principal = Depends(require("weigh_tickets.create"))):
    return Response(("\ufeff" + weigh_import.TEMPLATE).encode("utf-8"), media_type="text/csv; charset=utf-8",
                    headers={"Content-Disposition": 'attachment; filename="tonnazh-obrazec.csv"'})


# ---------------------------------------------------------------- общая цена за тонну (вкладка «Журнал тоннажа»)

import datetime as dt  # noqa: E402

from pydantic import BaseModel, Field  # noqa: E402
from sqlalchemy import update  # noqa: E402

from app import audit  # noqa: E402


class PriceIn(BaseModel):
    price: Decimal | None = Field(default=None, ge=0, le=Decimal("1000000"))
    # поставить новую цену и уже внесённым талонам начиная с этого дня (например, цена поменялась с начала месяца)
    apply_from: dt.date | None = None


@router.get("/price")
def get_price(p: Principal = Depends(require("weigh_tickets.view")), db: Session = Depends(get_db)):
    c = weigh_svc.common_price(db)
    return {"price": float(c) if c is not None else None, "can_edit": p.can("weigh_tickets.edit")}


@router.put("/price")
def put_price(body: PriceIn, p: Principal = Depends(require("weigh_tickets.edit")), db: Session = Depends(get_db)):
    price = body.price.quantize(Decimal("0.01")) if body.price is not None else None
    before = weigh_svc.common_price(db)
    weigh_svc.set_common_price(db, price, p.id)
    changed = 0
    if body.apply_from is not None and price is not None:
        scope = p.scope("weigh_tickets.edit")
        res = db.execute(update(WeighTicket).where(WeighTicket.ticket_date >= body.apply_from, WeighTicket.archived_at.is_(None),
                                                   scope.cond(WeighTicket.legal_entity_id))
                         .values(price=price, updated_by_id=p.id).execution_options(synchronize_session=False))
        changed = res.rowcount or 0
    audit.log(db, p, "weigh_tickets.price", "settings", None, None, before=str(before) if before is not None else None,
              after=str(price) if price is not None else None, apply_from=body.apply_from.isoformat() if body.apply_from else None, changed=changed)
    db.commit()
    return {"price": float(price) if price is not None else None, "changed": changed}
