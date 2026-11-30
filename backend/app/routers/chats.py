# -*- coding: utf-8 -*-
"""Чаты: любой вошедший пользователь может написать любому другому активному пользователю.

Личный чат — на двоих, второй такой же не создаётся (открывается существующий). Общий чат — с названием, на несколько человек:
участник может добавить людей или выйти. Новые сообщения страница забирает сама раз в несколько секунд.
Читать и писать может только участник чата; чужой чат для остальных как будто не существует (404).
Свои сообщения автор может удалить: текст стирается, остаётся отметка «Сообщение удалено».
К сообщению можно приложить до 10 файлов: фото показываются прямо в переписке, документы скачиваются. Файл видит только участник чата.
"""
import urllib.parse

from fastapi import APIRouter, Depends, File, Form, Response, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import Session

from app.common import fail, utcnow
from app.db import get_db
from app.deps import Principal, current
from app.models import Chat, ChatAttachment, ChatMember, ChatMessage, Employee, StoredFile, User
from app.services import files as filesvc
from app.services.people import user_names

router = APIRouter(prefix="/chats", tags=["Чаты"])

MESSAGE_MAX = 2000
TITLE_MAX = 80
PAGE = 50


class DirectIn(BaseModel):
    user_id: int


class GroupIn(BaseModel):
    title: str = ""
    user_ids: list[int] = Field(default_factory=list)


class MembersIn(BaseModel):
    user_ids: list[int] = Field(default_factory=list)


class MessageIn(BaseModel):
    text: str = ""


class ReadIn(BaseModel):
    last_id: int


# ---------------------------------------------------------------- общее

def active_users(db: Session, ids: set[int]) -> set[int]:
    if not ids:
        return set()
    return set(db.scalars(select(User.id).where(User.id.in_(ids), User.is_active.is_(True))))


def membership(db: Session, p: Principal, chat_id: int) -> tuple[Chat, ChatMember]:
    m = db.get(ChatMember, (chat_id, p.id))
    chat = db.get(Chat, chat_id) if m else None
    if not chat or m.left_at is not None:
        raise fail(404, "not_found", "Чат не найден")
    return chat, m


def members_of(db: Session, chat_ids: list[int]) -> dict[int, list[int]]:
    out: dict[int, list[int]] = {c: [] for c in chat_ids}
    if chat_ids:
        for cid, uid in db.execute(select(ChatMember.chat_id, ChatMember.user_id)
                                   .where(ChatMember.chat_id.in_(chat_ids), ChatMember.left_at.is_(None))
                                   .order_by(ChatMember.joined_at, ChatMember.user_id)):
            out[cid].append(uid)
    return out


def title_of(chat: Chat, members: list[int], me: int, names: dict[int, str]) -> str:
    if chat.is_group:
        return chat.title
    other = next((u for u in members if u != me), None)
    return names.get(other, "Пользователь удалён") if other else "Только вы"


def files_of(db: Session, message_ids) -> dict[int, list[dict]]:
    """Вложения сообщений: имя, размер, тип, картинка ли (у картинки есть превью)."""
    out: dict[int, list[dict]] = {}
    ids = [i for i in message_ids if i]
    if not ids:
        return out
    rows = db.execute(select(ChatAttachment.message_id, StoredFile.id, StoredFile.original_name, StoredFile.size_bytes, StoredFile.content_type,
                             StoredFile.width, StoredFile.height)
                      .join(StoredFile, StoredFile.id == ChatAttachment.file_id)
                      .where(ChatAttachment.message_id.in_(ids)).order_by(ChatAttachment.message_id, ChatAttachment.position))
    for mid, fid, name, size, ctype, w, h in rows:
        out.setdefault(mid, []).append({"id": fid, "name": name, "size": size, "type": ctype, "image": ctype in filesvc.IMAGE_TYPES,
                                        "width": w, "height": h})
    return out


def message_out(m: ChatMessage, me: int, names: dict[int, str], files: dict[int, list[dict]] | None = None) -> dict:
    deleted = m.deleted_at is not None
    return {"id": m.id, "author_id": m.author_id, "author": names.get(m.author_id, "") if m.author_id else "Удалённый пользователь",
            "mine": m.author_id == me, "text": "" if deleted else m.text, "deleted": deleted, "created_at": m.created_at.isoformat(),
            "files": [] if deleted else (files or {}).get(m.id, [])}


def clean(raw: str, limit: int, what: str, field: str) -> str:
    value = (raw or "").strip()
    if not value:
        raise fail(422, "required", f"Напишите {what}", field)
    if len(value) > limit:
        raise fail(422, "too_long", f"Не длиннее {limit} знаков", field)
    return value


def unread_by_chat(db: Session, me: int) -> dict[int, int]:
    q = (select(ChatMessage.chat_id, func.count())
         .join(ChatMember, and_(ChatMember.chat_id == ChatMessage.chat_id, ChatMember.user_id == me, ChatMember.left_at.is_(None)))
         .where(ChatMessage.id > ChatMember.last_read_id, or_(ChatMessage.author_id.is_(None), ChatMessage.author_id != me),
                ChatMessage.deleted_at.is_(None))
         .group_by(ChatMessage.chat_id))
    return {cid: n for cid, n in db.execute(q)}


# ---------------------------------------------------------------- список чатов и люди

@router.get("")
def my_chats(p: Principal = Depends(current), db: Session = Depends(get_db)):
    chats = list(db.scalars(select(Chat).join(ChatMember, ChatMember.chat_id == Chat.id)
                            .where(ChatMember.user_id == p.id, ChatMember.left_at.is_(None))
                            .order_by(func.coalesce(Chat.last_message_at, Chat.created_at).desc(), Chat.id.desc())))
    ids = [c.id for c in chats]
    members = members_of(db, ids)
    last: dict[int, ChatMessage] = {}
    if ids:
        top = select(func.max(ChatMessage.id)).where(ChatMessage.chat_id.in_(ids)).group_by(ChatMessage.chat_id)
        last = {m.chat_id: m for m in db.scalars(select(ChatMessage).where(ChatMessage.id.in_(top)))}
    names = user_names(db, {u for us in members.values() for u in us} | {m.author_id for m in last.values()})
    files = files_of(db, [m.id for m in last.values()])
    unread = unread_by_chat(db, p.id)
    items = []
    for c in chats:
        lm = last.get(c.id)
        items.append({"id": c.id, "is_group": c.is_group, "title": title_of(c, members[c.id], p.id, names),
                      "members": len(members[c.id]), "unread": unread.get(c.id, 0),
                      "last": message_out(lm, p.id, names, files) if lm else None,
                      "updated_at": (c.last_message_at or c.created_at).isoformat()})
    return {"items": items, "unread": sum(unread.values())}


@router.get("/unread")
def unread(p: Principal = Depends(current), db: Session = Depends(get_db)):
    u = unread_by_chat(db, p.id)
    return {"unread": sum(u.values()), "chats": len(u)}


@router.get("/people")
def people(q: str = "", p: Principal = Depends(current), db: Session = Depends(get_db)):
    """Кому можно написать: все активные пользователи, кроме себя."""
    ids = set(db.scalars(select(User.id).where(User.is_active.is_(True), User.id != p.id)))
    names = user_names(db, ids)
    position = {e.user_id: e.position for e in db.scalars(select(Employee).where(Employee.user_id.in_(ids), Employee.archived_at.is_(None)))} if ids else {}
    rows = [{"user_id": u, "name": names.get(u, ""), "position": position.get(u) or ""} for u in ids]
    needle = q.strip().lower()
    if needle:
        rows = [r for r in rows if needle in r["name"].lower() or needle in r["position"].lower()]
    rows.sort(key=lambda r: (r["name"].lower(), r["user_id"]))
    return {"items": rows}


# ---------------------------------------------------------------- создать чат

@router.post("/direct", status_code=201)
def open_direct(body: DirectIn, p: Principal = Depends(current), db: Session = Depends(get_db)):
    """Открыть личный чат с человеком: если он уже есть — вернуть его."""
    if body.user_id == p.id:
        raise fail(422, "self", "Нельзя написать самому себе", "user_id")
    if not active_users(db, {body.user_id}):
        raise fail(422, "no_user", "Такого пользователя нет или он отключён", "user_id")
    key = f"{min(p.id, body.user_id)}:{max(p.id, body.user_id)}"
    chat = db.scalar(select(Chat).where(Chat.direct_key == key))
    if not chat:
        chat = Chat(is_group=False, direct_key=key, created_by_id=p.id)
        db.add(chat)
        db.flush()
        db.add_all([ChatMember(chat_id=chat.id, user_id=p.id), ChatMember(chat_id=chat.id, user_id=body.user_id)])
        db.commit()
    return {"id": chat.id}


@router.post("/group", status_code=201)
def create_group(body: GroupIn, p: Principal = Depends(current), db: Session = Depends(get_db)):
    title = clean(body.title, TITLE_MAX, "название чата", "title")
    others = active_users(db, set(body.user_ids) - {p.id})
    if not others:
        raise fail(422, "no_members", "Выберите хотя бы одного участника", "user_ids")
    chat = Chat(is_group=True, title=title, created_by_id=p.id)
    db.add(chat)
    db.flush()
    db.add_all([ChatMember(chat_id=chat.id, user_id=u) for u in [p.id, *sorted(others)]])
    db.commit()
    return {"id": chat.id}


# ---------------------------------------------------------------- один чат

@router.get("/{chat_id}")
def chat_head(chat_id: int, p: Principal = Depends(current), db: Session = Depends(get_db)):
    chat, _ = membership(db, p, chat_id)
    members = members_of(db, [chat.id])[chat.id]
    names = user_names(db, set(members))
    return {"id": chat.id, "is_group": chat.is_group, "title": title_of(chat, members, p.id, names),
            "members": [{"user_id": u, "name": names.get(u, ""), "me": u == p.id} for u in members]}


@router.get("/{chat_id}/messages")
def messages(chat_id: int, after_id: int = 0, before_id: int | None = None, p: Principal = Depends(current), db: Session = Depends(get_db)):
    """Сообщения по порядку. after_id — только новые (для обновления), before_id — более ранние (листать вверх)."""
    chat, _ = membership(db, p, chat_id)
    q = select(ChatMessage).where(ChatMessage.chat_id == chat.id)
    if after_id:
        rows = list(db.scalars(q.where(ChatMessage.id > after_id).order_by(ChatMessage.id).limit(500)))
        more = False
    else:
        if before_id:
            q = q.where(ChatMessage.id < before_id)
        rows = list(db.scalars(q.order_by(ChatMessage.id.desc()).limit(PAGE + 1)))
        more = len(rows) > PAGE
        rows = list(reversed(rows[:PAGE]))
    names = user_names(db, {m.author_id for m in rows})
    # до какого сообщения дочитали остальные участники: у автора по нему ставится «прочитано»
    read = db.scalar(select(func.max(ChatMember.last_read_id)).where(ChatMember.chat_id == chat.id, ChatMember.user_id != p.id,
                                                                     ChatMember.left_at.is_(None))) or 0
    files = files_of(db, [m.id for m in rows])
    return {"items": [message_out(m, p.id, names, files) for m in rows], "has_more": more, "read_upto": int(read)}


@router.post("/{chat_id}/messages", status_code=201)
def send(chat_id: int, body: MessageIn, p: Principal = Depends(current), db: Session = Depends(get_db)):
    chat, me = membership(db, p, chat_id)
    text = clean(body.text, MESSAGE_MAX, "сообщение", "text")
    if not chat.is_group:
        others = [u for u in members_of(db, [chat.id])[chat.id] if u != p.id]
        if not active_users(db, set(others)):
            raise fail(422, "inactive", "Этот пользователь отключён — написать ему нельзя", "text")
    m = ChatMessage(chat_id=chat.id, author_id=p.id, text=text)
    db.add(m)
    db.flush()
    chat.last_message_at = utcnow()
    me.last_read_id = m.id
    db.commit()
    db.refresh(m)
    return message_out(m, p.id, user_names(db, {p.id}))


@router.post("/{chat_id}/messages/files", status_code=201)
def send_with_files(chat_id: int, text: str = Form(default=""), files: list[UploadFile] = File(default=[]),
                    p: Principal = Depends(current), db: Session = Depends(get_db)):
    """Сообщение с файлами (подпись можно не писать)."""
    chat, me = membership(db, p, chat_id)
    uploads = [u for u in files if u is not None and (u.filename or u.size)]
    if not uploads:
        raise fail(422, "no_file", "Выберите файл", "files")
    if len(uploads) > filesvc.CHAT_MAX_FILES:
        raise fail(422, "too_many_files", f"За один раз можно отправить не больше {filesvc.CHAT_MAX_FILES} файлов", "files")
    caption = (text or "").strip()
    if len(caption) > MESSAGE_MAX:
        raise fail(422, "too_long", f"Не длиннее {MESSAGE_MAX} знаков", "text")
    if not chat.is_group:
        others = [u for u in members_of(db, [chat.id])[chat.id] if u != p.id]
        if not active_users(db, set(others)):
            raise fail(422, "inactive", "Этот пользователь отключён — написать ему нельзя", "text")
    prepared = [filesvc.prepare_chat(u.filename, u.file.read(filesvc.MAX_FILE_BYTES + 1)) for u in uploads]
    if sum(len(f.data) for f in prepared) > filesvc.CHAT_MAX_TOTAL:
        raise fail(422, "files_too_big", f"Все файлы вместе больше {filesvc.CHAT_MAX_TOTAL // (1024 * 1024)} МБ: отправьте их в несколько сообщений", "files")
    m = ChatMessage(chat_id=chat.id, author_id=p.id, text=caption)
    db.add(m)
    db.flush()
    for i, f in enumerate(prepared):
        sf = StoredFile(sha256=f.sha256, size_bytes=len(f.data), content_type=f.content_type, original_name=f.name,
                        width=f.width, height=f.height, data=f.data, thumb=f.thumb, uploaded_by_id=p.id)
        db.add(sf)
        db.flush()
        db.add(ChatAttachment(message_id=m.id, file_id=sf.id, position=i))
    chat.last_message_at = utcnow()
    me.last_read_id = m.id
    db.commit()
    db.refresh(m)
    return message_out(m, p.id, user_names(db, {p.id}), files_of(db, [m.id]))


@router.get("/{chat_id}/files/{file_id}")
def get_file(chat_id: int, file_id: int, thumb: bool = False, download: bool = False, p: Principal = Depends(current), db: Session = Depends(get_db)):
    """Файл из сообщения. Только участнику чата; файл удалённого сообщения не отдаётся. Документы — только на скачивание."""
    chat, _ = membership(db, p, chat_id)
    ok = db.scalar(select(ChatAttachment.id).join(ChatMessage, ChatMessage.id == ChatAttachment.message_id)
                   .where(ChatAttachment.file_id == file_id, ChatMessage.chat_id == chat.id, ChatMessage.deleted_at.is_(None)))
    if not ok:
        raise fail(404, "not_found", "Файл не найден")
    sf = db.get(StoredFile, file_id)
    viewable = sf.content_type in filesvc.ALLOWED_TYPES          # фото и PDF проверены по содержимому — их можно открыть в браузере
    if thumb and sf.thumb:
        data, ctype = sf.thumb, "image/jpeg"
    else:
        data, ctype = sf.data, sf.content_type if viewable else "application/octet-stream"
    name = urllib.parse.quote(sf.original_name or "file")
    disposition = ("inline" if viewable and not download else "attachment") + "; filename*=UTF-8''" + name
    return Response(content=data, media_type=ctype, headers={"Content-Disposition": disposition, "Cache-Control": "private, max-age=86400",
                                                              "X-Content-Type-Options": "nosniff"})


@router.post("/{chat_id}/read")
def mark_read(chat_id: int, body: ReadIn, p: Principal = Depends(current), db: Session = Depends(get_db)):
    chat, me = membership(db, p, chat_id)
    top = db.scalar(select(func.max(ChatMessage.id)).where(ChatMessage.chat_id == chat.id)) or 0
    me.last_read_id = max(me.last_read_id, min(body.last_id, top))
    db.commit()
    return {"last_read_id": me.last_read_id}


@router.delete("/{chat_id}/messages/{message_id}")
def delete_message(chat_id: int, message_id: int, p: Principal = Depends(current), db: Session = Depends(get_db)):
    chat, _ = membership(db, p, chat_id)
    m = db.get(ChatMessage, message_id)
    if not m or m.chat_id != chat.id:
        raise fail(404, "not_found", "Сообщение не найдено")
    if m.author_id != p.id:
        raise fail(403, "forbidden", "Удалить можно только своё сообщение")
    if m.deleted_at is None:
        m.deleted_at = utcnow()
        m.text = "—"
        db.commit()
    return {"ok": True}


@router.post("/{chat_id}/members")
def add_members(chat_id: int, body: MembersIn, p: Principal = Depends(current), db: Session = Depends(get_db)):
    chat, _ = membership(db, p, chat_id)
    if not chat.is_group:
        raise fail(422, "direct", "В личный чат нельзя добавить людей — создайте общий чат")
    added = 0
    for u in sorted(active_users(db, set(body.user_ids) - {p.id})):
        m = db.get(ChatMember, (chat.id, u))
        if m is None:
            db.add(ChatMember(chat_id=chat.id, user_id=u))
            added += 1
        elif m.left_at is not None:
            m.left_at = None
            added += 1
    db.commit()
    return {"added": added}


@router.post("/{chat_id}/leave")
def leave(chat_id: int, p: Principal = Depends(current), db: Session = Depends(get_db)):
    chat, me = membership(db, p, chat_id)
    if not chat.is_group:
        raise fail(422, "direct", "Из личного чата выйти нельзя")
    me.left_at = utcnow()
    db.commit()
    return {"ok": True}
