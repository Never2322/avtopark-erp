"""driver map, fuel stations, driver tons

- водитель видит карту «Автонавикс» (весь парк своего юрлица): право tracking.view выдаётся роли «Водитель» в уже работающей базе
  (новым базам его выдаёт набор прав по умолчанию);
- АЗС в заправках теперь выбирается из двух: «Газпром» и «Опти». Старые записи приводим к этим названиям; если там была другая АЗС,
  её название переносим в заметку, чтобы ничего не пропало;
- в талоне весов тонны может вписать сам водитель (tons_source «driver»).

Revision ID: 0041
Revises: 0040
"""
import sqlalchemy as sa
from alembic import op

revision = '0041'
down_revision = '0040'
branch_labels = None
depends_on = None


def upgrade():
    conn = op.get_bind()
    # право «Карта» роли «Водитель» (если права уже есть в базе: в пустой базе их создаст запуск программы)
    conn.execute(sa.text(
        "INSERT INTO role_permissions (role_id, permission_id) "
        "SELECT r.id, p.id FROM roles r, permissions p WHERE r.code = 'driver' AND p.code = 'tracking.view' "
        "AND NOT EXISTS (SELECT 1 FROM role_permissions x WHERE x.role_id = r.id AND x.permission_id = p.id)"))

    # АЗС: Газпром(нефть) и Опти — к одному написанию, остальное — в заметку
    conn.execute(sa.text("UPDATE fuel_fills SET station = 'Газпром' WHERE station ILIKE '%газпром%' OR station ILIKE '%gazprom%' OR station ILIKE 'гпн%'"))
    conn.execute(sa.text("UPDATE fuel_fills SET station = 'Опти' WHERE station ILIKE '%опти%' OR station ILIKE '%opti%'"))
    conn.execute(sa.text(
        "UPDATE fuel_fills SET note = left(CASE WHEN note = '' THEN 'АЗС: ' || station ELSE note || ' · АЗС: ' || station END, 300), station = '' "
        "WHERE station <> '' AND station NOT IN ('Газпром', 'Опти')"))

    op.drop_constraint(op.f('ck_weigh_tickets_tons_source'), 'weigh_tickets', type_='check')
    op.create_check_constraint(op.f('ck_weigh_tickets_tons_source'), 'weigh_tickets', "tons_source IN ('', 'read', 'manual', 'driver')")


def downgrade():
    op.execute("UPDATE weigh_tickets SET tons_source = 'manual' WHERE tons_source = 'driver'")
    op.drop_constraint(op.f('ck_weigh_tickets_tons_source'), 'weigh_tickets', type_='check')
    op.create_check_constraint(op.f('ck_weigh_tickets_tons_source'), 'weigh_tickets', "tons_source IN ('', 'read', 'manual')")
