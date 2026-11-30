"""chats

Чаты между пользователями: личные (двое) и общие (несколько человек), сообщения и отметка «до какого сообщения прочитано».

Revision ID: 0033
Revises: 0032
"""
import sqlalchemy as sa
from alembic import op

revision = '0033'
down_revision = '0032'
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        'chats',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('is_group', sa.Boolean(), nullable=False, server_default=sa.text('false')),
        sa.Column('title', sa.String(80), nullable=False, server_default=''),
        sa.Column('direct_key', sa.String(40), nullable=True),
        sa.Column('created_by_id', sa.Integer(), sa.ForeignKey('users.id', ondelete='SET NULL'), nullable=True),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column('last_message_at', sa.DateTime(timezone=True), nullable=True),
        sa.UniqueConstraint('direct_key', name='chats_direct_key_key'),
    )
    op.create_table(
        'chat_members',
        sa.Column('chat_id', sa.Integer(), sa.ForeignKey('chats.id', ondelete='CASCADE'), primary_key=True),
        sa.Column('user_id', sa.Integer(), sa.ForeignKey('users.id', ondelete='CASCADE'), primary_key=True),
        sa.Column('last_read_id', sa.BigInteger(), nullable=False, server_default='0'),
        sa.Column('joined_at', sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column('left_at', sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index('ix_chat_members_user_id', 'chat_members', ['user_id'])
    op.create_table(
        'chat_messages',
        sa.Column('id', sa.BigInteger(), primary_key=True),
        sa.Column('chat_id', sa.Integer(), sa.ForeignKey('chats.id', ondelete='CASCADE'), nullable=False),
        sa.Column('author_id', sa.Integer(), sa.ForeignKey('users.id', ondelete='SET NULL'), nullable=True),
        sa.Column('text', sa.String(2000), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column('deleted_at', sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index('ix_chat_messages_chat', 'chat_messages', ['chat_id', 'id'])


def downgrade():
    op.drop_index('ix_chat_messages_chat', table_name='chat_messages')
    op.drop_table('chat_messages')
    op.drop_index('ix_chat_members_user_id', table_name='chat_members')
    op.drop_table('chat_members')
    op.drop_table('chats')
