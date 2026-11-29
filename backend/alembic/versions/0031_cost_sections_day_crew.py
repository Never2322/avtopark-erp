"""cost sections, day crew

Новые категории счетов (страховка и ТО, триммеры, ручной инструмент и перчатки, мешки) и лимит на топливо;
грузчик, вписанный в экипаж мусоровоза на день вручную.

Revision ID: 0031
Revises: 0030
"""
import sqlalchemy as sa
from alembic import op

revision = '0031'
down_revision = '0030'
branch_labels = None
depends_on = None

BILL = "('parts', 'fluids', 'consumables', 'insurance_to', 'trimmers', 'tools', 'bags')"
BUDGET = "('parts', 'fluids', 'consumables', 'insurance_to', 'trimmers', 'tools', 'bags', 'fuel')"


def upgrade():
    op.drop_constraint('ck_repair_bills_category', 'repair_bills', type_='check')
    op.create_check_constraint('ck_repair_bills_category', 'repair_bills', f'category IS NULL OR category IN {BILL}')
    op.drop_constraint('ck_bill_budgets_category', 'bill_budgets', type_='check')
    op.create_check_constraint('ck_bill_budgets_category', 'bill_budgets', f'category IN {BUDGET}')
    op.create_table(
        'garbage_day_crew',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('legal_entity_id', sa.Integer(), sa.ForeignKey('legal_entities.id'), nullable=False, index=True),
        sa.Column('work_date', sa.Date(), nullable=False, index=True),
        sa.Column('vehicle_id', sa.Integer(), sa.ForeignKey('vehicles.id'), nullable=False),
        sa.Column('employee_id', sa.Integer(), sa.ForeignKey('employees.id'), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column('created_by_id', sa.Integer(), sa.ForeignKey('users.id', ondelete='SET NULL'), nullable=True),
        sa.UniqueConstraint('work_date', 'vehicle_id', 'employee_id', name='uq_garbage_day_crew'),
    )


def downgrade():
    op.drop_table('garbage_day_crew')
    op.execute("DELETE FROM bill_budgets WHERE category NOT IN ('parts', 'fluids', 'consumables')")
    op.execute("UPDATE repair_bills SET category = NULL WHERE category NOT IN ('parts', 'fluids', 'consumables')")
    op.drop_constraint('ck_bill_budgets_category', 'bill_budgets', type_='check')
    op.create_check_constraint('ck_bill_budgets_category', 'bill_budgets', "category IN ('parts', 'fluids', 'consumables')")
    op.drop_constraint('ck_repair_bills_category', 'repair_bills', type_='check')
    op.create_check_constraint('ck_repair_bills_category', 'repair_bills', "category IS NULL OR category IN ('parts', 'fluids', 'consumables')")
