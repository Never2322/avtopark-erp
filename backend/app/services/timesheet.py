# -*- coding: utf-8 -*-
"""Табель: названия месяцев и дней недели, разбор месяца «2026-11», число дней в месяце."""
import calendar
import datetime as dt
import re

from sqlalchemy import select
from sqlalchemy.orm import Session

WEEKDAYS = ["пн", "вт", "ср", "чт", "пт", "сб", "вс"]
MONTHS = ["январь", "февраль", "март", "апрель", "май", "июнь", "июль", "август", "сентябрь", "октябрь", "ноябрь", "декабрь"]
MONTHS_GEN = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"]
MONTH_RE = re.compile(r"^(\d{4})-(\d{2})$")


def hours_text(h) -> str:
    """Часы для табеля: целые — «8», с минутами — «7:30» (в часе 60 минут)."""
    from app.services.payroll import hm_text, minutes_of
    m = minutes_of(h)
    return str(m // 60) if m % 60 == 0 else hm_text(h)


def parse_month(raw: str | None, default: dt.date) -> dt.date:
    """Первый день месяца из «2026-11»; пусто — месяц по умолчанию."""
    if not raw:
        return default.replace(day=1)
    m = MONTH_RE.match(raw.strip())
    if not m or not 1 <= int(m.group(2)) <= 12 or not 2000 <= int(m.group(1)) <= 2100:
        raise ValueError("Месяц в формате ГГГГ-ММ, например 2026-11")
    return dt.date(int(m.group(1)), int(m.group(2)), 1)


def month_days(first: dt.date) -> int:
    return calendar.monthrange(first.year, first.month)[1]


# «ИП Бадретдинов» в любом написании (Бадретдинов, Батрединов, Бадрединов, Батретдинов): на нём мусоровозы, табель только в тоннах
GARBAGE_IP_RE = re.compile(r"ба[дт]р[еэ]?[дт]?[дт]?инов")


def garbage_ip(ent) -> bool:
    return bool(GARBAGE_IP_RE.search(f"{ent.name} {ent.short_name or ''}".lower().replace("ё", "е")))


def garbage_ip_id(db: Session) -> int | None:
    """id юрлица ИП Бадретдинова, если оно одно такое (не в архиве); иначе None."""
    from app.models import LegalEntity
    found = [e.id for e in db.scalars(select(LegalEntity).where(LegalEntity.archived_at.is_(None))) if garbage_ip(e)]
    return found[0] if len(found) == 1 else None
