"""loaders to garbage ip

Грузчики мусоровозов переводятся в ИП Бадретдинов (на нём мусоровозы):
- грузчик — сотрудник, закреплённый за мусоровозом сейчас (закрепление не закрыто), или пользователь с ролью «Грузчик мусоровоза»;
- если он ещё не работает в ИП — появляется место работы в ИП с первого числа текущего месяца, должность «Грузчик»;
- его места работы в других юрлицах закрываются вчерашним днём (история до перевода остаётся там);
- роль «Грузчик мусоровоза» добавляется ему и в ИП (старая не убирается, чтобы ничего не пропало из его кабинета).
Если юрлица «ИП Бадретдинов» (в любом написании) нет или таких несколько — ничего не делается.

Revision ID: 0034
Revises: 0033
"""
import re

import sqlalchemy as sa
from alembic import op

revision = '0034'
down_revision = '0033'
branch_labels = None
depends_on = None

IP_RE = re.compile(r"ба[дт]р[еэ]?[дт]?[дт]?инов")


def upgrade():
    db = op.get_bind()
    ents = [r for r in db.execute(sa.text("SELECT id, name, coalesce(short_name, '') FROM legal_entities WHERE archived_at IS NULL"))
            if IP_RE.search(f"{r[1]} {r[2]}".lower().replace("ё", "е"))]
    if len(ents) != 1:
        return
    ip = ents[0][0]
    loaders = {r[0] for r in db.execute(sa.text(
        "SELECT DISTINCT employee_id FROM loader_assignments WHERE ended_on IS NULL OR ended_on >= current_date"))}
    loaders |= {r[0] for r in db.execute(sa.text(
        "SELECT e.id FROM employees e JOIN user_roles ur ON ur.user_id = e.user_id JOIN roles r ON r.id = ur.role_id "
        "WHERE r.code = 'loader' AND e.archived_at IS NULL"))}
    for emp in sorted(loaders):
        in_ip = db.execute(sa.text(
            "SELECT 1 FROM employment_assignments WHERE employee_id = :e AND legal_entity_id = :ip "
            "AND (ended_on IS NULL OR ended_on >= current_date)"), {"e": emp, "ip": ip}).first()
        if not in_ip:
            db.execute(sa.text(
                "INSERT INTO employment_assignments (employee_id, legal_entity_id, position, started_on) "
                "VALUES (:e, :ip, 'Грузчик', date_trunc('month', current_date)::date)"), {"e": emp, "ip": ip})
        db.execute(sa.text(
            "UPDATE employment_assignments SET ended_on = GREATEST(coalesce(started_on, current_date - 1), current_date - 1) "
            "WHERE employee_id = :e AND legal_entity_id <> :ip AND (ended_on IS NULL OR ended_on >= current_date)"), {"e": emp, "ip": ip})
        db.execute(sa.text(
            "INSERT INTO user_roles (user_id, role_id, legal_entity_id) "
            "SELECT e.user_id, r.id, :ip FROM employees e, roles r WHERE e.id = :e AND e.user_id IS NOT NULL AND r.code = 'loader' "
            "AND NOT EXISTS (SELECT 1 FROM user_roles x WHERE x.user_id = e.user_id AND x.role_id = r.id AND COALESCE(x.legal_entity_id, 0) IN (0, :ip))"),
            {"e": emp, "ip": ip})


def downgrade():
    pass        # перевод сотрудников — это данные; обратно переводят в карточке сотрудника
