# -*- coding: utf-8 -*-
"""Путевой лист грузового автомобиля по форме № 4-С (ОКУД 0345004) в Excel.

Берём образец формы (app/forms/waybill_4c.xlsx — лицевая и оборотная сторона, как его прислала бухгалтерия) и вписываем в свободные
клетки то, что знает программа: номер листа, срок действия, организацию, машину, водителя с удостоверением из личного дела, выезд и
возвращение (дата, время, одометр), горючее и задание. Подписи, медосмотр и контроль техсостояния заполняются от руки на бумаге.
Клетки указаны по образцу: если образец поменяется, поправить нужно только таблицу адресов ниже.
"""
import datetime as dt
import io
from decimal import Decimal
from pathlib import Path

from openpyxl import load_workbook
from openpyxl.worksheet.properties import PageSetupProperties
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import DossierDoc, LegalEntity, VehicleSpecs, Waybill
from app.registry import org_tz

TEMPLATE = Path(__file__).resolve().parent.parent / "forms" / "waybill_4c.xlsx"
MONTHS_GEN = ("января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря")
SHIFTS = {"day": "дневная смена", "night": "ночная смена", "full": "сутки"}
FUEL_NAMES = {"diesel": "ДТ", "dt": "ДТ", "petrol": "АИ", "gasoline": "АИ", "gas": "Газ"}


def _fio(e) -> str:
    return " ".join(x for x in (e.last_name, e.first_name, e.middle_name) if x) if e is not None else ""


def _short(e) -> str:
    """Фамилия И. О. — для расшифровки подписи."""
    if e is None:
        return ""
    ini = "".join(f"{x[0]}." for x in (e.first_name, e.middle_name) if x)
    return f"{e.last_name} {ini}".strip()


def _n(v: Decimal | None):
    if v is None:
        return None
    f = float(v)
    return int(f) if f == int(f) else f


def _local(t: dt.datetime | None) -> dt.datetime | None:
    return t.astimezone(org_tz()) if t is not None else None


def _license(db: Session, employee_id: int) -> str:
    """«Удостоверение №, дата выдачи» из личного дела водителя (последнее действующее)."""
    doc = db.scalar(select(DossierDoc).where(DossierDoc.employee_id == employee_id, DossierDoc.kind == "driver_license",
                                             DossierDoc.archived_at.is_(None)).order_by(DossierDoc.issued_on.desc().nulls_last(), DossierDoc.id.desc()).limit(1))
    if doc is None:
        return ""
    parts = [doc.doc_number.strip()]
    if doc.issued_on:
        parts.append(f"от {doc.issued_on:%d.%m.%Y}")
    return " ".join(x for x in parts if x)


def _org(e: LegalEntity) -> str:
    parts = [e.name]
    if e.address:
        parts.append(e.address)
    if e.ogrn:
        parts.append(f"ОГРН {e.ogrn}")
    if e.inn:
        parts.append(f"ИНН {e.inn}")
    if e.phone:
        parts.append(f"тел. {e.phone}")
    return ", ".join(parts)


def _put_moment(ws, row: int, when: dt.datetime | dt.date | None, km) -> None:
    """Строка таблицы «Работа водителя и автомобиля»: число, месяц, год, часы, минуты и одометр."""
    if when is not None:
        ws[f"DK{row}"] = when.day
        ws[f"DQ{row}"] = when.month
        ws[f"DW{row}"] = when.year
        if isinstance(when, dt.datetime):
            ws[f"EC{row}"] = f"{when.hour:02d}"
            ws[f"EI{row}"] = f"{when.minute:02d}"
    if km is not None:
        ws[f"EO{row}"] = km


def build(db: Session, w: Waybill) -> bytes:
    wb = load_workbook(TEMPLATE)
    ws = wb.worksheets[0]
    v, d = w.vehicle, w.driver
    entity = db.get(LegalEntity, w.legal_entity_id)
    specs = db.get(VehicleSpecs, v.id)

    # шапка: номер и срок действия (ночная смена и «сутки» заканчиваются на следующий день)
    ws["CZ3"] = w.number
    ws["CE3"] = ""
    end = w.work_date + dt.timedelta(days=1) if w.shift in ("night", "full") else w.work_date
    ws["AV5"], ws["BF5"], ws["CB5"] = f"{w.work_date.day:02d}", MONTHS_GEN[w.work_date.month - 1], str(w.work_date.year)
    ws["CT5"], ws["DC5"], ws["DX5"] = f"{end.day:02d}", MONTHS_GEN[end.month - 1], str(end.year)
    if entity is not None:
        ws["J6"] = _org(entity)

    # машина и водитель
    kind = v.type.name if v.type is not None else ""
    ws["R8"] = ", ".join(x for x in (kind, f"{v.make} {v.model}".strip()) if x)
    ws["AE9"] = v.plate
    ws["CH9"] = v.internal_no or ""
    ws["H10"] = _fio(d)
    ws["CH11"] = SHIFTS.get(w.shift, "")
    if d is not None:
        ws["Y12"] = _license(db, d.id)

    # работа водителя и автомобиля: выпуск на линию и возвращение
    opened, closed = _local(w.opened_at), _local(w.closed_at)
    _put_moment(ws, 13, opened or w.work_date, _n(w.start_km))
    if closed is not None or w.end_km is not None:
        _put_moment(ws, 17, closed, _n(w.end_km))

    # движение горючего
    fuel = (specs.fuel_type or "").strip() if specs is not None else ""
    ws["CU25"] = FUEL_NAMES.get(fuel.lower(), fuel)
    ws["DO25"] = _n(w.fuel_added_l)
    ws["DY25"] = _n(w.fuel_start_l)
    ws["EH25"] = _n(w.fuel_end_l)
    if w.start_hours is not None and w.end_hours is not None:
        run = Decimal(w.end_hours) - Decimal(w.start_hours)
        h = int(run)
        ws["FW25"] = f"{h} ч {int(round((run - h) * 60)):02d} мин"

    # задание водителю: место работы (заказчик) и маршрут
    ws["A36"] = w.work_site or ""
    ws["AT36"] = w.route or ""
    if w.note:
        ws["DR36"] = w.note[:200]

    # выпуск на линию и расшифровки подписей водителя
    if opened is not None:
        ws["EJ45"] = f"{opened:%H:%M}"
        ws["EY45"] = f"{opened:%d.%m.%Y}"
    ws["EY48"] = _short(d)

    for sheet in wb.worksheets:
        sheet.page_setup.orientation = "landscape"
        sheet.page_setup.fitToWidth, sheet.page_setup.fitToHeight = 1, 1
        if sheet.sheet_properties.pageSetUpPr is None:
            sheet.sheet_properties.pageSetUpPr = PageSetupProperties()
        sheet.sheet_properties.pageSetUpPr.fitToPage = True
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()
