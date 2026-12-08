"""year budgets

Годовые лимиты: на категории затрат (запчасти, жидкости, расходники, топливо и т. д.) и «Общий бюджет» (total).
Год — это 12 месяцев подряд с выбранного месяца, а не календарный год.

Revision ID: 0043
Revises: 0042
"""
import sqlalchemy as sa
from alembic import op

revision = '0043'
down_revision = '0042'
branch_labels = None
depends_on = None

CATEGORIES = ('parts', 'fluids', 'consumables', 'fuel', 'insurance_to', 'trimmers', 'tools', 'bags', 'total')


def upgrade():
    op.create_table(
        'year_budgets',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('category', sa.String(12), nullable=False),
        sa.Column('start_month', sa.Date(), nullable=False),
        sa.Column('amount', sa.Numeric(14, 2), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column('updated_by_id', sa.Integer(), sa.ForeignKey('users.id', ondelete='SET NULL', name=op.f('fk_year_budgets_updated_by_id_users')), nullable=True),
        sa.UniqueConstraint('category', 'start_month', name='uq_year_budgets'),
        sa.CheckConstraint('amount >= 0', name=op.f('ck_year_budgets_amount')),
        sa.CheckConstraint("category IN (" + ", ".join(f"'{c}'" for c in CATEGORIES) + ")", name=op.f('ck_year_budgets_category')),
    )


def downgrade():
    op.drop_table('year_budgets')
