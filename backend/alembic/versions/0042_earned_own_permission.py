"""earned own permission

Отдельная галочка «Видеть, сколько заработал сам» (worklog.earned_own). Раньше заработок показывался всем, у кого есть право видеть
свои часы (worklog.view_own). Чтобы после обновления ничего не пропало, новое право получают все роли, у которых это право уже есть
(водитель, грузчик и роли, созданные вручную). Потом его можно снять в «Ролях и правах».
В пустой базе права создаёт запуск программы, там миграция ничего не делает.

Revision ID: 0042
Revises: 0041
"""
import sqlalchemy as sa
from alembic import op

revision = '0042'
down_revision = '0041'
branch_labels = None
depends_on = None


def upgrade():
    conn = op.get_bind()
    conn.execute(sa.text(
        "INSERT INTO permissions (code, module, description) "
        "SELECT 'worklog.earned_own', 'Табель', 'Видеть, сколько заработал сам' "
        "WHERE EXISTS (SELECT 1 FROM permissions WHERE code = 'worklog.view_own') "
        "AND NOT EXISTS (SELECT 1 FROM permissions WHERE code = 'worklog.earned_own')"))
    conn.execute(sa.text(
        "INSERT INTO role_permissions (role_id, permission_id) "
        "SELECT rp.role_id, n.id FROM role_permissions rp "
        "JOIN permissions o ON o.id = rp.permission_id AND o.code = 'worklog.view_own' "
        "JOIN permissions n ON n.code = 'worklog.earned_own' "
        "WHERE NOT EXISTS (SELECT 1 FROM role_permissions x WHERE x.role_id = rp.role_id AND x.permission_id = n.id)"))


def downgrade():
    conn = op.get_bind()
    conn.execute(sa.text("DELETE FROM role_permissions WHERE permission_id IN (SELECT id FROM permissions WHERE code = 'worklog.earned_own')"))
    conn.execute(sa.text("DELETE FROM permissions WHERE code = 'worklog.earned_own'"))
