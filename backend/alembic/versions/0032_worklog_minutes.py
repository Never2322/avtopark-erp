"""worklog minutes

Часы работы и ремонта с точностью до минуты (в часе 60 минут): 7:20 хранится как 7,3333, а не округляется до десятых.

Revision ID: 0032
Revises: 0031
"""
import sqlalchemy as sa
from alembic import op

revision = '0032'
down_revision = '0031'
branch_labels = None
depends_on = None


def upgrade():
    op.alter_column('work_logs', 'hours', type_=sa.Numeric(7, 4), existing_type=sa.Numeric(4, 1), existing_nullable=False)


def downgrade():
    op.execute("UPDATE work_logs SET hours = round(hours, 1)")
    op.alter_column('work_logs', 'hours', type_=sa.Numeric(4, 1), existing_type=sa.Numeric(7, 4), existing_nullable=False)
