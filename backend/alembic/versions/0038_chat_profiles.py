"""chat profiles

Профиль в чатах (имя, телефон, аватар) и список, кому может писать человек с ограничением (генеральный директор).

Revision ID: 0038
Revises: 0037
"""
import sqlalchemy as sa
from alembic import op

revision = '0038'
down_revision = '0037'
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        'chat_profiles',
        sa.Column('user_id', sa.Integer(), sa.ForeignKey('users.id', ondelete='CASCADE'), primary_key=True),
        sa.Column('display_name', sa.String(80), nullable=False, server_default=''),
        sa.Column('phone', sa.String(40), nullable=False, server_default=''),
        sa.Column('avatar_file_id', sa.BigInteger(), sa.ForeignKey('stored_files.id'), nullable=True),
        sa.Column('updated_at', sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
    )
    op.create_table(
        'chat_contacts',
        sa.Column('user_id', sa.Integer(), sa.ForeignKey('users.id', ondelete='CASCADE'), primary_key=True),
        sa.Column('allowed_user_id', sa.Integer(), sa.ForeignKey('users.id', ondelete='CASCADE'), primary_key=True),
    )


def downgrade():
    op.drop_table('chat_contacts')
    op.drop_table('chat_profiles')
