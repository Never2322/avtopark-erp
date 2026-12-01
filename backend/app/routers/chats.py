# -*- coding: utf-8 -*-
"""Чаты: любой вошедший пользователь может написать любому другому активному пользователю.

Личный чат — на двоих, второй такой же не создаётся (открывается существующий). Общий чат — с названием, на несколько человек:
участник может добавить людей или выйти. Новые сообщения страница забирает сама раз в несколько секунд.
Читать и писать может только участник чата; чужой чат для остальных как будто не существует (404).
Свои сообщения автор может удалить: текст стирается, остаётся отметка «Сообщение удалено».
К сообщению можно приложить до 10 файлов: фото показываются прямо в переписке, документы скачиваются. Файл видит только участник чата.
"""
import re
import urllib.parse

from fastapi import APIRouter, Depends, File, Form, Response, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import Session

from app.common import fail, utcnow
from app.db import get_db
from app.deps import Principal, current
from app.models import (AppSetting, Chat, ChatAttachment, ChatContact, ChatMember, ChatMessage, ChatProfile, Employee, Role, StoredFile, User,
                        UserRole)
from app.permissions import CHAT_LIMITED_ROLES
from app.services import files as filesvc
from app.services import webpush
from app.services.people import user_names as base_names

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


# ---------------------------------------------------------------- профиль, ограничения, имена

PHONE_DIGITS = re.compile(r"\d")


def user_names(db: Session, ids) -> dict[int, str]:
    """Имена в чатах: как человек назвал себя в профиле чата, иначе имя из карточки сотрудника или пользователя."""
    ids = {i for i in ids if i}
    out = base_names(db, ids)
    if ids:
        for pr in db.scalars(select(ChatProfile).where(ChatProfile.user_id.in_(ids), ChatProfile.display_name != "")):
            out[pr.user_id] = pr.display_name
    return out


def profiles(db: Session, ids) -> dict[int, dict]:
    """Телефон и аватар: телефон из профиля чата, а если его нет — из карточки сотрудника."""
    ids = {i for i in ids if i}
    if not ids:
        return {}
    out = {u: {"phone": "", "avatar": False} for u in ids}
    for e in db.scalars(select(Employee).where(Employee.user_id.in_(ids))):
        if e.phone:
            out[e.user_id]["phone"] = e.phone
    for pr in db.scalars(select(ChatProfile).where(ChatProfile.user_id.in_(ids))):
        if pr.phone:
            out[pr.user_id]["phone"] = pr.phone
        out[pr.user_id]["avatar"] = pr.avatar_file_id is not None
    return out


def limited_users(db: Session, ids) -> set[int]:
    """Кто из людей пишет в чатах только тем, кого выбрал администратор (роль «Генеральный директор»)."""
    ids = {i for i in ids if i}
    if not ids:
        return set()
    return set(db.scalars(select(UserRole.user_id).join(Role, Role.id == UserRole.role_id)
                          .where(UserRole.user_id.in_(ids), Role.code.in_(CHAT_LIMITED_ROLES))))


def allowed_for(db: Session, uid: int) -> set[int]:
    return set(db.scalars(select(ChatContact.allowed_user_id).where(ChatContact.user_id == uid)))


def can_talk(db: Session, a: int, b: int) -> bool:
    """Можно ли этим двоим переписываться: если кто-то из них с ограничением, второй должен быть в его списке."""
    lim = limited_users(db, {a, b})
    return all(b in allowed_for(db, a) if x == a else a in allowed_for(db, b) for x in lim)


def check_send(db: Session, p: Principal, chat: Chat, field: str) -> None:
    """Перед отправкой: собеседник не отключён, человек с ограничением пишет только разрешённым, у отправителя есть телефон."""
    others = [u for u in members_of(db, [chat.id])[chat.id] if u != p.id]
    if not chat.is_group and not active_users(db, set(others)):
        raise fail(422, "inactive", "Этот пользователь отключён — написать ему нельзя", field)
    if p.id in limited_users(db, {p.id}):
        allowed = allowed_for(db, p.id)
        if any(u not in allowed for u in others):
            raise fail(403, "chat_limited", "Вам можно писать только тем, кого выбрал администратор", field)
    elif not chat.is_group and others and not can_talk(db, p.id, others[0]):
        raise fail(403, "chat_limited", "Этому человеку написать нельзя", field)
    if not profiles(db, {p.id}).get(p.id, {}).get("phone"):
        raise fail(422, "phone_required", "Укажите свой номер телефона в профиле чата — без него сообщения не отправляются", "phone")


def push_message(db: Session, p: Principal, chat: Chat, preview: str) -> None:
    """Уведомление браузера о новом сообщении всем участникам, кроме автора. Уходит после записи в базу."""
    members = [u for u in members_of(db, [chat.id])[chat.id] if u != p.id]
    if not members:
        return
    author = user_names(db, {p.id}).get(p.id, "")
    title = f"{chat.title}" if chat.is_group else author
    body = f"{author}: {preview}" if chat.is_group else preview
    webpush.send_later(db, members, title or "Новое сообщение", body, f"/chats/{chat.id}", tag=f"chat-{chat.id}", kind="message")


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
                             StoredFile.width, StoredFile.height, ChatAttachment.kind, ChatAttachment.duration_ms)
                      .join(StoredFile, StoredFile.id == ChatAttachment.file_id)
                      .where(ChatAttachment.message_id.in_(ids)).order_by(ChatAttachment.message_id, ChatAttachment.position))
    for mid, fid, name, size, ctype, w, h, kind, dur in rows:
        voice = kind == "voice"
        out.setdefault(mid, []).append({"id": fid, "name": name, "size": size, "type": ctype, "image": ctype in filesvc.IMAGE_TYPES and not voice,
                                        "width": w, "height": h, "voice": voice, "duration_ms": dur})
    return out


def with_avatar(db: Session, ids) -> set[int]:
    """У кого из людей есть аватар (чтобы страница не просила картинку, которой нет)."""
    return {u for u, info in profiles(db, ids).items() if info.get("avatar")}


def message_out(m: ChatMessage, me: int, names: dict[int, str], files: dict[int, list[dict]] | None = None,
                avatars: set[int] | None = None) -> dict:
    deleted = m.deleted_at is not None
    return {"id": m.id, "author_id": m.author_id, "author": names.get(m.author_id, "") if m.author_id else "Удалённый пользователь",
            "author_avatar": bool(m.author_id and m.author_id in (avatars or set())),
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
    # закреплённые — сверху (в том порядке, в каком закрепляли), дальше по последнему сообщению
    rows = db.execute(select(Chat, ChatMember.pinned_at).join(ChatMember, ChatMember.chat_id == Chat.id)
                      .where(ChatMember.user_id == p.id, ChatMember.left_at.is_(None))
                      .order_by(ChatMember.pinned_at.is_(None), ChatMember.pinned_at,
                                func.coalesce(Chat.last_message_at, Chat.created_at).desc(), Chat.id.desc())).all()
    chats = [c for c, _ in rows]
    pinned = {c.id for c, at in rows if at is not None}
    ids = [c.id for c in chats]
    members = members_of(db, ids)
    last: dict[int, ChatMessage] = {}
    if ids:
        top = select(func.max(ChatMessage.id)).where(ChatMessage.chat_id.in_(ids)).group_by(ChatMessage.chat_id)
        last = {m.chat_id: m for m in db.scalars(select(ChatMessage).where(ChatMessage.id.in_(top)))}
    names = user_names(db, {u for us in members.values() for u in us} | {m.author_id for m in last.values()})
    files = files_of(db, [m.id for m in last.values()])
    unread = unread_by_chat(db, p.id)
    prof = profiles(db, {u for us in members.values() for u in us})
    other_of = {c.id: next((u for u in members[c.id] if u != p.id), None) for c in chats if not c.is_group}
    items = []
    for c in chats:
        lm = last.get(c.id)
        items.append({"id": c.id, "is_group": c.is_group, "title": title_of(c, members[c.id], p.id, names),
                      "members": len(members[c.id]), "unread": unread.get(c.id, 0),
                      "avatar_user_id": other_of.get(c.id) if other_of.get(c.id) and prof.get(other_of[c.id], {}).get("avatar") else None,
                      "group_avatar": c.avatar_file_id if c.is_group else None, "pinned": c.id in pinned,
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
    lim = limited_users(db, ids | {p.id})
    if p.id in lim:
        ids &= allowed_for(db, p.id)                      # с ограничением — только те, кого выбрал администратор
    else:
        ids = {u for u in ids if u not in lim or p.id in allowed_for(db, u)}
    names = user_names(db, ids)
    prof = profiles(db, ids)
    position = {e.user_id: e.position for e in db.scalars(select(Employee).where(Employee.user_id.in_(ids), Employee.archived_at.is_(None)))} if ids else {}
    rows = [{"user_id": u, "name": names.get(u, ""), "position": position.get(u) or "", "phone": prof.get(u, {}).get("phone", ""),
             "avatar": prof.get(u, {}).get("avatar", False)} for u in ids]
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
    if not can_talk(db, p.id, body.user_id):
        raise fail(403, "chat_limited", "Этому человеку написать нельзя", "user_id")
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
    if any(not can_talk(db, p.id, u) for u in others):
        raise fail(403, "chat_limited", "В чат можно позвать только тех, кому вам можно писать", "user_ids")
    chat = Chat(is_group=True, title=title, created_by_id=p.id)
    db.add(chat)
    db.flush()
    db.add_all([ChatMember(chat_id=chat.id, user_id=u) for u in [p.id, *sorted(others)]])
    db.commit()
    return {"id": chat.id}


# ---------------------------------------------------------------- профиль в чатах

class ProfileIn(BaseModel):
    display_name: str = ""
    phone: str = ""


def profile_out(db: Session, uid: int) -> dict:
    pr = db.get(ChatProfile, uid)
    base = base_names(db, {uid}).get(uid, "")
    info = profiles(db, {uid}).get(uid, {})
    return {"user_id": uid, "display_name": pr.display_name if pr else "", "default_name": base, "name": (pr.display_name if pr and pr.display_name else base),
            "phone": info.get("phone", ""), "avatar": info.get("avatar", False), "limited": uid in limited_users(db, {uid})}


@router.get("/me/profile")
def my_profile(p: Principal = Depends(current), db: Session = Depends(get_db)):
    return profile_out(db, p.id)


@router.put("/me/profile")
def save_profile(body: ProfileIn, p: Principal = Depends(current), db: Session = Depends(get_db)):
    """Имя в чатах (пусто — как в карточке) и телефон (обязателен: 10–15 цифр)."""
    name = " ".join((body.display_name or "").split())
    if name and len(name) < 2:
        raise fail(422, "too_short", "Имя — хотя бы 2 буквы", "display_name")
    if len(name) > 80:
        raise fail(422, "too_long", "Не длиннее 80 знаков", "display_name")
    phone = " ".join((body.phone or "").split())
    digits = len(PHONE_DIGITS.findall(phone))
    if not phone:
        raise fail(422, "required", "Укажите номер телефона", "phone")
    if digits < 10 or digits > 15 or not re.fullmatch(r"[\d\s()+\-]+", phone) or len(phone) > 40:
        raise fail(422, "bad_phone", "Номер телефона: 10–15 цифр, например +7 913 123-45-67", "phone")
    pr = db.get(ChatProfile, p.id) or ChatProfile(user_id=p.id)
    pr.display_name, pr.phone = name, phone
    db.add(pr)
    db.commit()
    return profile_out(db, p.id)


@router.post("/me/avatar")
def upload_avatar(file: UploadFile = File(...), p: Principal = Depends(current), db: Session = Depends(get_db)):
    f = filesvc.prepare(file.filename, file.file.read(filesvc.MAX_FILE_BYTES + 1), images_only=True)
    sf = StoredFile(sha256=f.sha256, size_bytes=len(f.data), content_type=f.content_type, original_name=f.name, width=f.width, height=f.height,
                    data=f.data, thumb=f.thumb, uploaded_by_id=p.id)
    db.add(sf)
    db.flush()
    pr = db.get(ChatProfile, p.id) or ChatProfile(user_id=p.id)
    pr.avatar_file_id = sf.id
    db.add(pr)
    db.commit()
    return profile_out(db, p.id)


@router.delete("/me/avatar")
def remove_avatar(p: Principal = Depends(current), db: Session = Depends(get_db)):
    pr = db.get(ChatProfile, p.id)
    if pr and pr.avatar_file_id:
        pr.avatar_file_id = None
        db.commit()
    return profile_out(db, p.id)


@router.get("/avatar/{user_id}")
def avatar(user_id: int, p: Principal = Depends(current), db: Session = Depends(get_db)):
    """Аватар человека (уменьшенный). Видят все, кто вошёл: это как фото в мессенджере."""
    pr = db.get(ChatProfile, user_id)
    sf = db.get(StoredFile, pr.avatar_file_id) if pr and pr.avatar_file_id else None
    if sf is None:
        raise fail(404, "not_found", "Аватара нет")
    return Response(content=sf.thumb or sf.data, media_type="image/jpeg" if sf.thumb else sf.content_type,
                    headers={"Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff"})


# ---------------------------------------------------------------- кому может писать человек с ограничением (выбирает администратор)

class ContactsIn(BaseModel):
    user_ids: list[int] = Field(default_factory=list)


def need_users_manage(p: Principal) -> None:
    if not p.is_global("users.manage"):
        raise fail(403, "forbidden", "Список выбирает администратор")


@router.get("/limits/{user_id}")
def get_limits(user_id: int, p: Principal = Depends(current), db: Session = Depends(get_db)):
    need_users_manage(p)
    ids = set(db.scalars(select(User.id).where(User.is_active.is_(True), User.id != user_id)))
    names = user_names(db, ids)
    allowed = allowed_for(db, user_id)
    return {"limited": user_id in limited_users(db, {user_id}), "allowed": sorted(allowed),
            "people": sorted(({"user_id": u, "name": names.get(u, "")} for u in ids), key=lambda r: r["name"].lower())}


@router.put("/limits/{user_id}")
def set_limits(user_id: int, body: ContactsIn, p: Principal = Depends(current), db: Session = Depends(get_db)):
    need_users_manage(p)
    if db.get(User, user_id) is None:
        raise fail(404, "not_found", "Пользователь не найден")
    want = active_users(db, set(body.user_ids) - {user_id})
    db.query(ChatContact).filter(ChatContact.user_id == user_id).delete()
    db.add_all(ChatContact(user_id=user_id, allowed_user_id=u) for u in sorted(want))
    from app import audit
    audit.log(db, p, "chat.limits", "user", user_id, None, allowed=sorted(want))
    db.commit()
    return {"allowed": sorted(want)}


# ---------------------------------------------------------------- быстрые действия на главной (у каждого свои)

QUICK_KEY = "quick:{}"


class QuickIn(BaseModel):
    items: list[str] = Field(default_factory=list, max_length=40)


@router.get("/me/quick-actions")
def get_quick(p: Principal = Depends(current), db: Session = Depends(get_db)):
    row = db.get(AppSetting, QUICK_KEY.format(p.id))
    return {"items": (row.value or {}).get("items") if row else None}


@router.put("/me/quick-actions")
def set_quick(body: QuickIn, p: Principal = Depends(current), db: Session = Depends(get_db)):
    items = [i[:40] for i in dict.fromkeys(body.items) if re.fullmatch(r"[a-z0-9_-]{1,40}", i)]
    row = db.get(AppSetting, QUICK_KEY.format(p.id))
    if row:
        row.value, row.updated_by_id = {"items": items}, p.id
    else:
        db.add(AppSetting(key=QUICK_KEY.format(p.id), value={"items": items}, updated_by_id=p.id))
    db.commit()
    return {"items": items}


# ---------------------------------------------------------------- один чат

def can_manage(chat: Chat, me: int, members: list[int]) -> bool:
    """Переименовать общий чат и убрать из него человека может создатель; если создатель вышел — любой участник."""
    return chat.is_group and (chat.created_by_id == me or chat.created_by_id not in members)


@router.get("/{chat_id}")
def chat_head(chat_id: int, p: Principal = Depends(current), db: Session = Depends(get_db)):
    chat, mine = membership(db, p, chat_id)
    members = members_of(db, [chat.id])[chat.id]
    names = user_names(db, set(members) | {chat.created_by_id})
    prof = profiles(db, set(members))
    others = [u for u in members if u != p.id]
    position = {e.user_id: e.position for e in db.scalars(select(Employee).where(Employee.user_id.in_(members), Employee.archived_at.is_(None)))}         if members else {}
    joined = dict(db.execute(select(ChatMember.user_id, ChatMember.joined_at).where(ChatMember.chat_id == chat.id)).all())
    can_write = True
    try:
        check_send(db, p, chat, "text")
    except Exception as e:                                # покажем странице, почему написать нельзя (кроме отсутствия телефона)
        can_write = getattr(e, "detail", {}).get("code") == "phone_required"
    rows = [{"user_id": u, "name": names.get(u, ""), "me": u == p.id, "phone": prof.get(u, {}).get("phone", ""),
             "avatar": prof.get(u, {}).get("avatar", False), "position": position.get(u) or "", "owner": chat.is_group and u == chat.created_by_id,
             "joined_at": joined[u].isoformat() if joined.get(u) else None} for u in members]
    rows.sort(key=lambda r: (not r["owner"], not r["me"], r["name"].lower()))   # создатель и вы — сверху, дальше по алфавиту
    return {"id": chat.id, "is_group": chat.is_group, "title": title_of(chat, members, p.id, names), "can_write": can_write,
            "can_manage": can_manage(chat, p.id, members), "pinned": mine.pinned_at is not None,
            "group_avatar": chat.avatar_file_id if chat.is_group else None,
            "created_at": chat.created_at.isoformat() if chat.created_at else None,
            "created_by": names.get(chat.created_by_id, "") if chat.created_by_id else "",
            "avatar_user_id": others[0] if not chat.is_group and others and prof.get(others[0], {}).get("avatar") else None,
            "phone": prof.get(others[0], {}).get("phone", "") if not chat.is_group and others else "",
            "position": position.get(others[0]) or "" if not chat.is_group and others else "",
            "members": rows}


class TitleIn(BaseModel):
    title: str = ""


@router.put("/{chat_id}")
def rename(chat_id: int, body: TitleIn, p: Principal = Depends(current), db: Session = Depends(get_db)):
    chat, _ = membership(db, p, chat_id)
    if not chat.is_group:
        raise fail(422, "direct", "Личный чат переименовать нельзя")
    if not can_manage(chat, p.id, members_of(db, [chat.id])[chat.id]):
        raise fail(403, "not_owner", "Переименовать чат может только его создатель")
    chat.title = clean(body.title, TITLE_MAX, "название чата", "title")
    db.commit()
    return {"ok": True, "title": chat.title}


PIN_MAX = 10


class PinIn(BaseModel):
    pinned: bool = True


@router.put("/{chat_id}/pin")
def pin(chat_id: int, body: PinIn, p: Principal = Depends(current), db: Session = Depends(get_db)):
    """Закрепить чат вверху своего списка (или открепить). У каждого участника — свои закреплённые, не больше 10."""
    _, me = membership(db, p, chat_id)
    if body.pinned and me.pinned_at is None:
        count = db.scalar(select(func.count()).select_from(ChatMember)
                          .where(ChatMember.user_id == p.id, ChatMember.left_at.is_(None), ChatMember.pinned_at.is_not(None))) or 0
        if count >= PIN_MAX:
            raise fail(422, "too_many_pins", f"Закрепить можно не больше {PIN_MAX} чатов: открепите какой-нибудь")
        me.pinned_at = utcnow()
    elif not body.pinned:
        me.pinned_at = None
    db.commit()
    return {"pinned": me.pinned_at is not None}


@router.post("/{chat_id}/avatar")
def upload_group_avatar(chat_id: int, file: UploadFile = File(...), p: Principal = Depends(current), db: Session = Depends(get_db)):
    """Фото общего чата. Ставит тот, кто может переименовать чат (создатель; если он вышел — любой участник)."""
    chat, _ = membership(db, p, chat_id)
    if not chat.is_group:
        raise fail(422, "direct", "У личного чата фото — это фото собеседника")
    if not can_manage(chat, p.id, members_of(db, [chat.id])[chat.id]):
        raise fail(403, "not_owner", "Сменить фото чата может только его создатель")
    f = filesvc.prepare(file.filename, file.file.read(filesvc.MAX_FILE_BYTES + 1), images_only=True)
    sf = StoredFile(sha256=f.sha256, size_bytes=len(f.data), content_type=f.content_type, original_name=f.name, width=f.width, height=f.height,
                    data=f.data, thumb=f.thumb, uploaded_by_id=p.id)
    db.add(sf)
    db.flush()
    chat.avatar_file_id = sf.id
    db.commit()
    return {"group_avatar": chat.avatar_file_id}


@router.delete("/{chat_id}/avatar")
def remove_group_avatar(chat_id: int, p: Principal = Depends(current), db: Session = Depends(get_db)):
    chat, _ = membership(db, p, chat_id)
    if not chat.is_group or not can_manage(chat, p.id, members_of(db, [chat.id])[chat.id]):
        raise fail(403, "not_owner", "Убрать фото чата может только его создатель")
    chat.avatar_file_id = None
    db.commit()
    return {"group_avatar": None}


@router.get("/{chat_id}/avatar")
def group_avatar(chat_id: int, p: Principal = Depends(current), db: Session = Depends(get_db)):
    """Фото общего чата — только участникам."""
    chat, _ = membership(db, p, chat_id)
    sf = db.get(StoredFile, chat.avatar_file_id) if chat.avatar_file_id else None
    if sf is None:
        raise fail(404, "not_found", "Фото нет")
    return Response(content=sf.thumb or sf.data, media_type="image/jpeg" if sf.thumb else sf.content_type,
                    headers={"Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff"})


MEDIA_KINDS = {"photo", "file", "voice"}


@router.get("/{chat_id}/media")
def media(chat_id: int, kind: str = "photo", p: Principal = Depends(current), db: Session = Depends(get_db)):
    """Вложения чата, как в «Информации о чате» в Telegram: фото, документы или голосовые — новые сверху, не больше 300."""
    chat, _ = membership(db, p, chat_id)
    if kind not in MEDIA_KINDS:
        raise fail(422, "kind", "Неизвестный вид вложений", "kind")
    q = (select(ChatMessage.id, ChatMessage.author_id, ChatMessage.created_at, StoredFile.id, StoredFile.original_name, StoredFile.size_bytes,
                StoredFile.content_type, StoredFile.width, StoredFile.height, ChatAttachment.duration_ms)
         .join(ChatAttachment, ChatAttachment.message_id == ChatMessage.id).join(StoredFile, StoredFile.id == ChatAttachment.file_id)
         .where(ChatMessage.chat_id == chat.id, ChatMessage.deleted_at.is_(None)))
    image_types = list(filesvc.IMAGE_TYPES)
    if kind == "voice":
        q = q.where(ChatAttachment.kind == "voice")
    elif kind == "photo":
        q = q.where(ChatAttachment.kind != "voice", StoredFile.content_type.in_(image_types))
    else:
        q = q.where(ChatAttachment.kind != "voice", StoredFile.content_type.not_in(image_types))
    rows = db.execute(q.order_by(ChatMessage.id.desc(), ChatAttachment.position).limit(300)).all()
    names = user_names(db, {r[1] for r in rows})
    return {"items": [{"message_id": mid, "author": names.get(aid, "") if aid else "Удалённый пользователь", "created_at": at.isoformat(),
                       "id": fid, "name": name, "size": size, "type": ctype, "image": kind == "photo", "width": w, "height": h,
                       "voice": kind == "voice", "duration_ms": dur}
                      for mid, aid, at, fid, name, size, ctype, w, h, dur in rows]}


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
    avatars = with_avatar(db, {m.author_id for m in rows})
    return {"items": [message_out(m, p.id, names, files, avatars) for m in rows], "has_more": more, "read_upto": int(read)}


@router.post("/{chat_id}/messages", status_code=201)
def send(chat_id: int, body: MessageIn, p: Principal = Depends(current), db: Session = Depends(get_db)):
    chat, me = membership(db, p, chat_id)
    text = clean(body.text, MESSAGE_MAX, "сообщение", "text")
    check_send(db, p, chat, "text")
    m = ChatMessage(chat_id=chat.id, author_id=p.id, text=text)
    db.add(m)
    db.flush()
    chat.last_message_at = utcnow()
    me.last_read_id = m.id
    push_message(db, p, chat, text)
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
    check_send(db, p, chat, "text")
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
    push_message(db, p, chat, caption or ("📷 Фото" if all(f.is_image for f in prepared) else f"📎 {prepared[0].name}" if len(prepared) == 1 else f"📎 Файлов: {len(prepared)}"))
    db.commit()
    db.refresh(m)
    return message_out(m, p.id, user_names(db, {p.id}), files_of(db, [m.id]))


@router.post("/{chat_id}/messages/voice", status_code=201)
def send_voice(chat_id: int, voice: UploadFile = File(...), duration_ms: int = Form(default=0),
               p: Principal = Depends(current), db: Session = Depends(get_db)):
    """Голосовое сообщение: запись с микрофона из браузера (WebM, Ogg или MP4), до 10 минут."""
    chat, me = membership(db, p, chat_id)
    check_send(db, p, chat, "voice")
    f = filesvc.prepare_voice(voice.file.read(filesvc.VOICE_MAX_BYTES + 1))
    dur = max(0, min(int(duration_ms or 0), filesvc.VOICE_MAX_SECONDS * 1000))
    m = ChatMessage(chat_id=chat.id, author_id=p.id, text="")
    db.add(m)
    db.flush()
    sf = StoredFile(sha256=f.sha256, size_bytes=len(f.data), content_type=f.content_type, original_name=f.name, data=f.data, uploaded_by_id=p.id)
    db.add(sf)
    db.flush()
    db.add(ChatAttachment(message_id=m.id, file_id=sf.id, position=0, kind="voice", duration_ms=dur or None))
    chat.last_message_at = utcnow()
    me.last_read_id = m.id
    push_message(db, p, chat, f"🎤 Голосовое {dur // 60000}:{dur // 1000 % 60:02d}")
    db.commit()
    db.refresh(m)
    return message_out(m, p.id, user_names(db, {p.id}), files_of(db, [m.id]))


@router.get("/{chat_id}/files/{file_id}")
def get_file(chat_id: int, file_id: int, thumb: bool = False, download: bool = False, p: Principal = Depends(current), db: Session = Depends(get_db)):
    """Файл из сообщения. Только участнику чата; файл удалённого сообщения не отдаётся. Документы — только на скачивание."""
    chat, _ = membership(db, p, chat_id)
    att = db.scalar(select(ChatAttachment).join(ChatMessage, ChatMessage.id == ChatAttachment.message_id)
                    .where(ChatAttachment.file_id == file_id, ChatMessage.chat_id == chat.id, ChatMessage.deleted_at.is_(None)))
    if not att:
        raise fail(404, "not_found", "Файл не найден")
    sf = db.get(StoredFile, file_id)
    # фото и PDF проверены по содержимому, голосовые — тоже: их можно открыть и проиграть в браузере; остальное — только скачать
    viewable = sf.content_type in filesvc.ALLOWED_TYPES or (att.kind == "voice" and sf.content_type in filesvc.VOICE_TYPES)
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


@router.delete("/{chat_id}/members/{user_id}")
def remove_member(chat_id: int, user_id: int, p: Principal = Depends(current), db: Session = Depends(get_db)):
    chat, _ = membership(db, p, chat_id)
    if not chat.is_group:
        raise fail(422, "direct", "Из личного чата никого убрать нельзя")
    if user_id == p.id:
        raise fail(422, "self", "Чтобы уйти самому, нажмите «Выйти из чата»")
    if not can_manage(chat, p.id, members_of(db, [chat.id])[chat.id]):
        raise fail(403, "not_owner", "Убрать участника может только создатель чата")
    m = db.get(ChatMember, (chat.id, user_id))
    if not m or m.left_at is not None:
        raise fail(404, "not_found", "Этого человека в чате нет")
    m.left_at = utcnow()
    db.commit()
    return {"ok": True}


@router.post("/{chat_id}/leave")
def leave(chat_id: int, p: Principal = Depends(current), db: Session = Depends(get_db)):
    chat, me = membership(db, p, chat_id)
    if not chat.is_group:
        raise fail(422, "direct", "Из личного чата выйти нельзя")
    me.left_at = utcnow()
    db.commit()
    return {"ok": True}
