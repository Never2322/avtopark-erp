"""route vehicle

Закреплённый за маршрутом мусоровоз (подставляется в расписание маршрутов).

Revision ID: 0037
Revises: 0036
"""
import sqlalchemy as sa
from alembic import op

revision = '0037'
down_revision = '0036'
branch_labels = None
depends_on = None


def upgrade():
    op.add_column('garbage_routes', sa.Column('vehicle_id', sa.Integer(), sa.ForeignKey('vehicles.id'), nullable=True))
    op.create_index('ix_garbage_routes_vehicle_id', 'garbage_routes', ['vehicle_id'])


def downgrade():
    op.drop_index('ix_garbage_routes_vehicle_id', table_name='garbage_routes')
    op.drop_column('garbage_routes', 'vehicle_id')
