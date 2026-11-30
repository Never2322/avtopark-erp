"""chat voice

Голосовые сообщения в чате: вид вложения (файл или голосовое) и длительность записи.

Revision ID: 0036
Revises: 0035
"""
import sqlalchemy as sa
from alembic import op

revision = '0036'
down_revision = '0035'
branch_labels = None
depends_on = None


def upgrade():
    op.add_column('chat_attachments', sa.Column('kind', sa.String(10), nullable=False, server_default='file'))
    op.add_column('chat_attachments', sa.Column('duration_ms', sa.Integer(), nullable=True))


def downgrade():
    op.drop_column('chat_attachments', 'duration_ms')
    op.drop_column('chat_attachments', 'kind')
