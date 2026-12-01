"""chat avatar and pin

Аватар общего чата и закреплённые чаты (у каждого участника свои).

Revision ID: 0040
Revises: 0039
"""
import sqlalchemy as sa
from alembic import op

revision = '0040'
down_revision = '0039'
branch_labels = None
depends_on = None


def upgrade():
    op.add_column('chats', sa.Column('avatar_file_id', sa.Integer(), sa.ForeignKey('stored_files.id'), nullable=True))
    op.add_column('chat_members', sa.Column('pinned_at', sa.DateTime(timezone=True), nullable=True))


def downgrade():
    op.drop_column('chat_members', 'pinned_at')
    op.drop_column('chats', 'avatar_file_id')
