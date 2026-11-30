"""chat attachments

Файлы и фото в сообщениях чата. Тип файла в stored_files — до 120 знаков (у документов Word и PowerPoint он длинный).

Revision ID: 0035
Revises: 0034
"""
import sqlalchemy as sa
from alembic import op

revision = '0035'
down_revision = '0034'
branch_labels = None
depends_on = None


def upgrade():
    op.alter_column('stored_files', 'content_type', type_=sa.String(120), existing_type=sa.String(60), existing_nullable=False)
    op.create_table(
        'chat_attachments',
        sa.Column('id', sa.BigInteger(), primary_key=True),
        sa.Column('message_id', sa.BigInteger(), sa.ForeignKey('chat_messages.id', ondelete='CASCADE'), nullable=False),
        sa.Column('file_id', sa.BigInteger(), sa.ForeignKey('stored_files.id'), nullable=False),
        sa.Column('position', sa.Integer(), nullable=False, server_default='0'),
    )
    op.create_index('ix_chat_attachments_message_id', 'chat_attachments', ['message_id'])


def downgrade():
    op.drop_index('ix_chat_attachments_message_id', table_name='chat_attachments')
    op.drop_table('chat_attachments')
    op.execute("ALTER TABLE stored_files DISABLE TRIGGER stored_files_append_only")
    op.execute("UPDATE stored_files SET content_type = 'application/octet-stream' WHERE length(content_type) > 60")
    op.execute("ALTER TABLE stored_files ENABLE TRIGGER stored_files_append_only")
    op.alter_column('stored_files', 'content_type', type_=sa.String(60), existing_type=sa.String(120), existing_nullable=False)
