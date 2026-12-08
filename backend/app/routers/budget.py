# -*- coding: utf-8 -*-
"""«Общий бюджет» — годовой лимит на 12 месяцев подряд с выбранного месяца (не календарный год).

Из него вычитаются:
  - зарплаты: всё начисленное сотрудникам за эти 12 месяцев (как в отчёте «Зарплата за месяц»);
  - топливо: сумма заправок из журнала за эти 12 месяцев;
  - запчасти, жидкости и расходники: их годовые лимиты (деньги, выделенные на эти категории). Если годовой лимит категории
    не задан, вычитается то, что на неё уже потрачено.
Каждая строка видна только тому, у кого есть право на её раздел; без права строка не вычитается, и об этом написано.
"""
import datetime as dt
from decimal import Decimal

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.common import fail
from app.db import get_db
from app.deps import Principal, current, require
from app.enums import BUDGET_CATEGORIES, COST_SECTIONS
from app.routers.bills import (YearBudgetIn, money, month_first, period_label, save_year_budget, spent_by_code, this_month, year_end,
                               year_row)
from app.services import payroll as pay

router = APIRouter(prefix="/budget", tags=["Общий бюджет"])


def _line(code: str, label: str, amount, note: str, spent=None) -> dict:
    return {"code": code, "label": label, "amount": money(amount) if amount is not None else None, "note": note,
            "spent": money(spent) if spent is not None else None}


def _can_view(p: Principal) -> bool:
    return bool(p.scope("bills.view"))


@router.get("/general")
def general(month: str | None = None, p: Principal = Depends(current), db: Session = Depends(get_db)):
    if not _can_view(p):
        raise fail(403, "forbidden", "Нет доступа к общему бюджету")
    at = month_first(month or "") or this_month()
    row = year_row(db, "total", at)
    out = {"month": at.strftime("%Y-%m"), "budget": None, "start": None, "end": None, "period": "", "lines": [], "used": 0.0, "left": None,
           "incomplete": False, "can_edit": bool(p.scope("bills.edit"))}
    if row is None:
        return out
    start, end = row.start_month, year_end(row.start_month)
    lines = []
    wsc = p.scope("worklog.view")
    if wsc:
        lines.append(_line("salary", "Зарплаты", pay.period_salary(db, wsc.cond, start, end),
                           "начислено сотрудникам за период (часы и тонны по тарифам, до вычета налогов)"))
    else:
        lines.append(_line("salary", "Зарплаты", None, "нет права смотреть часы и зарплаты: не вычитается"))
    if p.scope("fuel_fills.view"):
        lines.append(_line("fuel", "Топливо", spent_by_code(db, p, ["fuel"], start, end, None).get("fuel") or 0, "заправки из журнала за период"))
    else:
        lines.append(_line("fuel", "Топливо", None, "нет права смотреть заправки: не вычитается"))
    for code in COST_SECTIONS["spec"]:
        spent = spent_by_code(db, p, [code], start, end, None).get(code) or 0 if p.scope("bills.view") else None
        cat = year_row(db, code, start) or year_row(db, code, at)
        if cat is not None:
            lines.append(_line(code, BUDGET_CATEGORIES[code], cat.amount, f"годовой лимит категории ({period_label(cat.start_month)})", spent))
        else:
            lines.append(_line(code, BUDGET_CATEGORIES[code], spent, "годовой лимит не задан: вычтено потраченное за период", spent))
    used = sum((Decimal(str(x["amount"])) for x in lines if x["amount"] is not None), Decimal(0))
    out.update(budget=money(row.amount), start=start.strftime("%Y-%m"), end=end.isoformat(), period=period_label(start), lines=lines,
               used=money(used), left=money(row.amount - used), incomplete=any(x["amount"] is None for x in lines))
    return out


class GeneralIn(BaseModel):
    start: str = Field(min_length=7, max_length=7)
    old_start: str | None = Field(default=None, min_length=7, max_length=7)
    amount: str | int | float | None = None


@router.put("/general")
def set_general(body: GeneralIn, p: Principal = Depends(require("bills.edit")), db: Session = Depends(get_db)):
    """Общий бюджет: сумма на 12 месяцев и первый месяц периода. Пустая сумма — бюджет убран."""
    save_year_budget(db, p, YearBudgetIn(category="total", start=body.start, old_start=body.old_start, amount=body.amount))
    return {"ok": True}
