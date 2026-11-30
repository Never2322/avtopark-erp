# -*- coding: utf-8 -*-
"""Миграция 0034: грузчики мусоровозов переводятся в ИП Бадретдинов (место работы и роль грузчика в ИП), старые места работы закрываются."""
import subprocess
import sys

import pytest
from sqlalchemy import create_engine, text

from tests.conftest import ADMIN_URL, BACKEND

DB = "erp_mig34"
URL = ADMIN_URL.rsplit("/", 1)[0] + "/" + DB


def alembic(*args):
    done = subprocess.run([sys.executable, "-m", "alembic", "-x", f"url={URL}", *args], cwd=BACKEND, capture_output=True, text=True)
    assert done.returncode == 0, done.stderr[-1500:]


@pytest.fixture()
def db_0033():
    admin = create_engine(ADMIN_URL, isolation_level="AUTOCOMMIT")
    with admin.connect() as c:
        c.execute(text(f'DROP DATABASE IF EXISTS "{DB}" WITH (FORCE)'))
        c.execute(text(f'CREATE DATABASE "{DB}"'))
    alembic("upgrade", "0033")
    engine = create_engine(URL)
    yield engine
    engine.dispose()
    with admin.connect() as c:
        c.execute(text(f'DROP DATABASE IF EXISTS "{DB}" WITH (FORCE)'))
    admin.dispose()


def insert(c, table: str, **values) -> int:
    """Строка с нужными полями; обязательные поля без значения по умолчанию в базе заполняются пустыми значениями своего типа."""
    for name, kind in c.execute(text("SELECT column_name, data_type FROM information_schema.columns WHERE table_name = :t AND is_nullable = 'NO' "
                                     "AND column_default IS NULL AND column_name <> 'id'"), {"t": table}):
        if name not in values:
            values[name] = (False if kind == "boolean" else 0 if kind in ("integer", "bigint", "numeric", "smallint")
                            else "now()" if "timestamp" in kind else "")
    cols = ", ".join(values)
    marks = ", ".join("now()" if v == "now()" else f":{k}" for k, v in values.items())
    return c.execute(text(f"INSERT INTO {table} ({cols}) VALUES ({marks}) RETURNING id"), {k: v for k, v in values.items() if v != "now()"}).scalar()


def test_loaders_move_to_garbage_ip(db_0033):
    with db_0033.begin() as c:
        ooo = insert(c, "legal_entities", name="ООО «Основное»", short_name="Основное", inn="5400000001")
        ip = insert(c, "legal_entities", name="ИП Бадретдинов Самат", short_name="ИП Бадретдинов", inn="540000000002")
        vt = insert(c, "vehicle_types", code="truck_waste", name="Мусоровоз", category="truck", primary_reading="km")
        veh = insert(c, "vehicles", legal_entity_id=ooo, type_id=vt, plate="М001ММ54", status="in_work")
        uid = insert(c, "users", login="gruz", password_hash="x")
        if not c.execute(text("SELECT 1 FROM roles WHERE code = 'loader'")).first():
            insert(c, "roles", code="loader", name="Грузчик мусоровоза")
        c.execute(text("INSERT INTO user_roles (user_id, role_id, legal_entity_id) SELECT :u, id, :e FROM roles WHERE code = 'loader'"), {"u": uid, "e": ooo})
        loader = insert(c, "employees", last_name="Грузов", first_name="Пётр", user_id=uid)
        c.execute(text("INSERT INTO employment_assignments (employee_id, legal_entity_id, position, started_on) VALUES (:e, :o, 'грузчик', current_date - 300)"),
                  {"e": loader, "o": ooo})
        c.execute(text("INSERT INTO loader_assignments (vehicle_id, employee_id, started_on) VALUES (:v, :e, current_date - 30)"), {"v": veh, "e": loader})
        office = insert(c, "employees", last_name="Конторов", first_name="Иван")
        c.execute(text("INSERT INTO employment_assignments (employee_id, legal_entity_id, position, started_on) VALUES (:e, :o, 'бухгалтер', current_date - 300)"), {"e": office, "o": ooo})
    alembic("upgrade", "0034")
    with db_0033.connect() as c:
        rows = c.execute(text("SELECT legal_entity_id, ended_on IS NULL, position FROM employment_assignments WHERE employee_id = :e ORDER BY id"), {"e": loader}).all()
        assert rows[0][0] == ooo and rows[0][1] is False                     # в ООО закрыто вчерашним днём
        assert rows[1][0] == ip and rows[1][1] is True and rows[1][2] == "Грузчик"
        roles = {r[0] for r in c.execute(text("SELECT ur.legal_entity_id FROM user_roles ur JOIN roles r ON r.id = ur.role_id "
                                              "WHERE ur.user_id = :u AND r.code = 'loader'"), {"u": uid})}
        assert roles == {ooo, ip}
        # остальных сотрудников не трогаем
        assert c.execute(text("SELECT count(*) FROM employment_assignments WHERE employee_id = :e AND ended_on IS NULL AND legal_entity_id = :o"),
                         {"e": office, "o": ooo}).scalar() == 1
