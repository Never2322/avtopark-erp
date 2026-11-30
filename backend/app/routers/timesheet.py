# -*- coding: utf-8 -*-
"""Табель: сколько заработал каждый сотрудник в каждый день месяца. Деньги берутся из раздела «Часы работы и ремонта».

Отметок (явка, отпуск, больничный) в табеле нет: в клетке дня стоит сумма за этот день, справа итог по человеку, внизу итог за день по всем.
Табель ведётся отдельно по каждому юрлицу: в сетку попадают те, кто в этом месяце работает в выбранном юрлице (по записям «место работы»
в карточке сотрудника), и те, у кого в месяце есть часы или тонны в «Зарплате мусоровозов». Чтобы видеть суммы, нужны права «Табель: смотреть»
и «Часы работы и ремонта: смотреть».

Табель в тоннах (ИП Батрединов и любое юрлицо, где его включили): в клетке дня — тонны, вывезенные сотрудником (у грузчика — тонны его машины),
итог — зарплата за тонны ровно как в «Зарплате мусоровозов». Часы работы и ремонта в таком табеле не учитываются.
ИП Бадретдинов (в любом написании) — всегда в тоннах, без переключателя; в табель идут талоны юрлица и талоны его машин.
Остальные юрлица можно переключить кнопкой на странице табеля.
"""
import datetime as dt
import re

from fastapi import APIRouter, Depends, Response
from pydantic import BaseModel
from sqlalchemy import and_, or_, select
from sqlalchemy.orm import Session

from app import audit
from app.common import fail
from app.db import get_db
from app.exporting import check_format, table_response
from app.deps import Principal, current, require
from app.models import AppSetting, Employee, EmploymentAssignment, LegalEntity, Vehicle, WeighTicket, WorkLog
from app.registry import allowed_entities
from app.resources import job_today
from app.services import payroll as pay
from app.services import timesheet as ts

router = APIRouter(prefix="/timesheet", tags=["Табель"])
MODE_KEY = "timesheet_tons"


class ModeIn(BaseModel):
    legal_entity_id: int
    tons: bool


garbage_ip = ts.garbage_ip


def tons_mode(db: Session, ent: LegalEntity) -> bool:
    """Табель этого юрлица в тоннах? У ИП Бадретдинова — всегда (там вся зарплата за тонны). У остальных — как выбрали на странице."""
    if garbage_ip(ent):
        return True
    row = db.get(AppSetting, MODE_KEY)
    chosen = (row.value or {}) if row else {}
    if ent.id in chosen.get("on", []):
        return True
    if ent.id in chosen.get("off", []):
        return False
    return False


def _month(raw: str | None) -> dt.date:
    try:
        return ts.parse_month(raw, job_today())
    except ValueError as e:
        raise fail(422, "bad_month", str(e), "month") from None


def _entity(db: Session, p: Principal, code: str, legal_entity_id: int | None) -> LegalEntity:
    """Юрлицо табеля: выбранное, либо единственное из доступных. Чужое выглядит как «нет доступа»."""
    scope = p.scope(code)
    if not scope:
        raise fail(403, "forbidden", "Нет доступа к этому действию")
    if legal_entity_id is None:
        allowed = allowed_entities(db, p, code)
        if len(allowed) != 1:
            raise fail(422, "entity_required", "Выберите юридическое лицо: табель ведётся отдельно по каждому", "legal_entity_id")
        legal_entity_id = allowed[0]["id"]
    if not scope.allows(legal_entity_id):
        raise fail(403, "forbidden", "Нет доступа к этому юридическому лицу")
    ent = db.get(LegalEntity, legal_entity_id)
    if ent is None:
        raise fail(404, "not_found", "Юридическое лицо не найдено")
    if not p.can("worklog.view", ent.id):
        raise fail(403, "forbidden", "В табеле показаны деньги за часы работы и ремонта: нужно право смотреть часы работы и ремонта")
    return ent


def _people(db: Session, ent_id: int, first: dt.date, last: dt.date, extra: set[int] | None = None) -> list[tuple[Employee, list[EmploymentAssignment]]]:
    """Кто в сетке: работает в юрлице в этом месяце, уже внёс часы в нём или есть в «Зарплате мусоровозов» юрлица (extra)."""
    has_hours = select(WorkLog.id).where(WorkLog.employee_id == Employee.id, WorkLog.legal_entity_id == ent_id, WorkLog.archived_at.is_(None),
                                         WorkLog.work_date >= first, WorkLog.work_date <= last).exists()
    works = select(EmploymentAssignment.id).where(
        EmploymentAssignment.employee_id == Employee.id, EmploymentAssignment.legal_entity_id == ent_id,
        or_(EmploymentAssignment.started_on.is_(None), EmploymentAssignment.started_on <= last),
        or_(EmploymentAssignment.ended_on.is_(None), EmploymentAssignment.ended_on >= first)).exists()
    emps = db.scalars(select(Employee).where(or_(and_(works, Employee.archived_at.is_(None),
                                                      or_(Employee.hired_on.is_(None), Employee.hired_on <= last),
                                                      or_(Employee.fired_on.is_(None), Employee.fired_on >= first)), has_hours,
                                                 Employee.id.in_(extra or [0])))
                      .order_by(Employee.last_name, Employee.first_name, Employee.id)).all()
    ids = [e.id for e in emps]
    assigns: dict[int, list[EmploymentAssignment]] = {}
    if ids:
        for a in db.scalars(select(EmploymentAssignment).where(EmploymentAssignment.employee_id.in_(ids), EmploymentAssignment.legal_entity_id == ent_id)):
            assigns.setdefault(a.employee_id, []).append(a)
    return [(e, assigns.get(e.id, [])) for e in emps]


def _name(e: Employee) -> str:
    return " ".join(x for x in (e.last_name, e.first_name, e.middle_name) if x)


def _tons_cells(garbage: dict) -> dict[int, dict[int, dict]]:
    """{сотрудник: {день: {tons, trips, total}}} из «Зарплаты мусоровозов» (за день может быть несколько машин — складываются)."""
    out: dict[int, dict[int, dict]] = {}
    for day in garbage["days"]:
        n = dt.date.fromisoformat(day["date"]).day
        for x in day["people"]:
            if not x["tons"] and not x["sum"]:
                continue
            c = out.setdefault(x["employee_id"], {}).setdefault(n, {"tons": 0.0, "trips": 0, "total": 0.0})
            c["tons"] = round(c["tons"] + x["tons"], 3)
            c["trips"] += x["trips"]
            c["total"] = round(c["total"] + x["sum"], 2)
    return out


def build(db: Session, p: Principal, ent: LegalEntity, first: dt.date, code: str = "timesheet.view") -> dict:
    from app.routers.garbage_pay import build_for
    last = first.replace(day=ts.month_days(first))
    tons = tons_mode(db, ent)
    # табель в тоннах: талоны юрлица и его машин; у ИП Бадретдинова — ещё и все талоны мусоровозов, на какое бы юрлицо их ни записали:
    # его табель — это «Зарплата мусоровозов» (водители и грузчики, тонны и ставки оттуда)
    if tons:
        parts = [WeighTicket.legal_entity_id == ent.id, WeighTicket.vehicle_id.in_(select(Vehicle.id).where(Vehicle.legal_entity_id == ent.id))]
        if garbage_ip(ent):
            from app.services.routes import waste_vehicle_select
            parts.append(WeighTicket.vehicle_id.in_(waste_vehicle_select()))
        cond = or_(*parts)
    else:
        cond = WeighTicket.legal_entity_id == ent.id
    garbage = build_for(db, cond, first, last)
    in_garbage = {m["employee_id"] for m in garbage["month"]}
    people = _people(db, ent.id, first, last, in_garbage)
    today = job_today()
    days = [{"n": d, "wd": ts.WEEKDAYS[dt.date(first.year, first.month, d).weekday()], "off": dt.date(first.year, first.month, d).weekday() >= 5,
             "today": dt.date(first.year, first.month, d) == today} for d in range(1, last.day + 1)]
    base = {
        "month": first.strftime("%Y-%m"), "title": f"{ts.MONTHS[first.month - 1]} {first.year}", "month_gen": ts.MONTHS_GEN[first.month - 1],
        "legal_entity": {"id": ent.id, "name": ent.short_name or ent.name, "full_name": ent.name},
        "entities": [x for x in allowed_entities(db, p, code) if p.can("worklog.view", x["id"])], "days": days,
        "can_export": p.can("timesheet.export", ent.id), "can_add": p.can("worklog.create", ent.id), "can_mode": p.can("worklog.edit", ent.id) and not garbage_ip(ent),
    }
    if tons:
        cells_by = _tons_cells(garbage)
        rows, day_tons, day_money = [], {}, {}
        grand = {"tons": 0.0, "trips": 0, "total": 0.0}
        # в табеле в тоннах — только те, у кого в месяце есть тонны, и оформленные в юрлице мусоровозчики (у остальных клетки пустые)
        for e, assigns in people:
            cells = cells_by.get(e.id, {})
            if not cells and e.id not in in_garbage and not e.is_driver:
                continue
            tot = {"tons": round(sum(c["tons"] for c in cells.values()), 3), "trips": sum(c["trips"] for c in cells.values()),
                   "total": round(sum(c["total"] for c in cells.values()), 2)}
            rows.append({"employee_id": e.id, "name": _name(e), "position": next((x.position for x in assigns if x.position), "") or e.position,
                         "archived": e.archived_at is not None, "days": {str(n): c for n, c in sorted(cells.items())},
                         "totals": {**tot, "work_h": 0, "repair_h": 0, "work": tot["total"], "repair": 0}, "worked_days": len(cells)})
            for n, c in cells.items():
                day_money[n] = day_money.get(n, 0.0) + c["total"]
            for k in grand:
                grand[k] += tot[k]
        # тонны и ходки за день и за месяц — по машинам: тонны машины есть и у водителя, и у грузчиков, складывать людей нельзя
        for d in garbage["days"]:
            n = dt.date.fromisoformat(d["date"]).day
            day_tons[n] = day_tons.get(n, 0.0) + d["tons"]
        grand["tons"], grand["trips"] = garbage["tons"], garbage["trips"]
        return {**base, "mode": "tons", "rows": rows,
                "day_totals": {str(n): round(v, 2) for n, v in sorted(day_money.items())},
                "day_tons": {str(n): round(v, 3) for n, v in sorted(day_tons.items())},
                "totals": {"tons": round(grand["tons"], 3), "trips": grand["trips"], "total": round(grand["total"], 2),
                           "work": round(grand["total"], 2), "repair": 0, "work_h": 0, "repair_h": 0},
                "garbage_total": garbage["total"]}
    paid = pay.month_pay(db, ent.id, first, last, [e.id for e, _ in people])
    day_sums: dict[int, float] = {}
    grand = {k: 0.0 for k in ("work_h", "repair_h", "work", "repair", "total")}
    rows = []
    for e, assigns in people:
        cells = paid.get(e.id, {})
        tot = pay.totals(cells)
        rows.append({
            "employee_id": e.id, "name": _name(e), "position": next((x.position for x in assigns if x.position), "") or e.position, "archived": e.archived_at is not None,
            "days": {str(n): {k: pay.num(v) for k, v in c.items()} for n, c in sorted(cells.items())},
            "totals": {k: pay.num(v) for k, v in tot.items()}, "worked_days": len(cells),
        })
        for n, c in cells.items():
            day_sums[n] = day_sums.get(n, 0.0) + pay.num(c["total"])
        for k in grand:
            grand[k] += pay.num(tot[k])
    return {**base, "mode": "hours", "rows": rows,
            "day_totals": {str(n): round(v, 2) for n, v in sorted(day_sums.items())}, "totals": {k: round(v, 2) for k, v in grand.items()}}


@router.get("")
def sheet(month: str = "", legal_entity_id: int | None = None, p: Principal = Depends(require("timesheet.view")), db: Session = Depends(get_db)):
    ent = _entity(db, p, "timesheet.view", legal_entity_id)
    return build(db, p, ent, _month(month))


@router.put("/mode")
def set_mode(body: ModeIn, p: Principal = Depends(require("timesheet.view")), db: Session = Depends(get_db)):
    """Табель юрлица в тоннах или в часах. Менять может тот, кто правит часы работы в этом юрлице."""
    ent = db.get(LegalEntity, body.legal_entity_id)
    if ent is None or not p.can("timesheet.view", ent.id):
        raise fail(404, "not_found", "Юридическое лицо не найдено")
    if not p.can("worklog.edit", ent.id):
        raise fail(403, "forbidden", "Переключать табель может тот, кто правит часы работы в этом юрлице")
    if garbage_ip(ent) and not body.tons:
        raise fail(422, "tons_only", "У ИП Бадретдинова табель всегда в тоннах: на нём мусоровозы")
    row = db.get(AppSetting, MODE_KEY)
    value = dict(row.value or {}) if row else {}
    on = [x for x in value.get("on", []) if x != ent.id]
    off = [x for x in value.get("off", []) if x != ent.id]
    (on if body.tons else off).append(ent.id)
    value = {"on": on, "off": off}
    if row:
        row.value = value
        row.updated_by_id = p.user.id
    else:
        db.add(AppSetting(key=MODE_KEY, value=value, updated_by_id=p.user.id))
    audit.log(db, p, "timesheet.mode", "legal_entity", ent.id, ent.id, tons=body.tons)
    db.commit()
    return {"tons": body.tons}


@router.get("/export.{fmt}")
def export(fmt: str, month: str = "", legal_entity_id: int | None = None, p: Principal = Depends(current), db: Session = Depends(get_db)):
    check_format(fmt)
    ent = _entity(db, p, "timesheet.export", legal_entity_id)
    first = _month(month)
    data = build(db, p, ent, first, "timesheet.export")
    n = len(data["days"])
    if data["mode"] == "tons":
        tday = lambda cell: round(cell["tons"], 3) if cell else None
        rows = [["№", "ФИО", "Должность"] + list(range(1, n + 1)) + ["Дней", "Ходок", "Тонн", "Начислено за тонны, ₽"]]
        for i, r in enumerate(data["rows"], 1):
            t = r["totals"]
            rows.append([i, r["name"], r["position"] or None] + [tday(r["days"].get(str(d))) for d in range(1, n + 1)]
                        + [r["worked_days"], t["trips"], t["tons"], round(t["total"], 2)])
        t = data["totals"]
        rows.append([None, "Итого за день, т", None] + [data["day_tons"].get(str(d)) for d in range(1, n + 1)]
                    + [None, t["trips"], t["tons"], round(t["total"], 2)])
        audit.log(db, p, "timesheet.export", "timesheet", None, ent.id, month=data["month"], rows=len(data["rows"]))
        db.commit()
        kinds = ["num", None, None] + ["num"] * n + ["num", "num", "num", "money"]
        colors = [7, 0, 4] + [1] * n + [2, 3, 5, 0]
        return table_response(fmt, f"timesheet-{data['month']}", "Табель (тонны)", rows, kinds, {"colors": colors, "freeze": 2})
    day = lambda cell: round(cell["total"], 2) if cell else None
    rows: list[list] = [["№", "ФИО", "Должность"] + list(range(1, n + 1)) + ["Часов работы", "Часов ремонта", "Работа, ₽", "Ремонт, ₽", "Итого, ₽"]]
    for i, r in enumerate(data["rows"], 1):
        t = r["totals"]
        rows.append([i, r["name"], r["position"] or None] + [day(r["days"].get(str(d))) for d in range(1, n + 1)]
                    + [t["work_h"], t["repair_h"], round(t["work"], 2), round(t["repair"], 2), round(t["total"], 2)])
    t = data["totals"]
    rows.append([None, "Итого за день", None] + [round(data["day_totals"][str(d)], 2) if data["day_totals"].get(str(d)) else None for d in range(1, n + 1)]
                + [t["work_h"], t["repair_h"], round(t["work"], 2), round(t["repair"], 2), round(t["total"], 2)])
    audit.log(db, p, "timesheet.export", "timesheet", None, ent.id, month=data["month"], rows=len(data["rows"]))
    db.commit()
    kinds = ["num", None, None] + ["money"] * n + ["num", "num", "money", "money", "money"]
    colors = [7, 0, 4] + [1] * n + [2, 3, 5, 6, 0]
    return table_response(fmt, f"timesheet-{data['month']}", "Табель", rows, kinds, {"colors": colors, "freeze": 2})

