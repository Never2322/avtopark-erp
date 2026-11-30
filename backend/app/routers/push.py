# -*- coding: utf-8 -*-
"""Уведомления браузера: открытый ключ, подписка устройства, отписка и проверка. Каждый управляет только своими устройствами."""
from fastapi import APIRouter, Depends, File, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.common import fail
from app.db import get_db
from app.deps import Principal, current
from app.models import AppSetting, PushSubscription
from app.services import fcm, webpush

router = APIRouter(prefix="/push", tags=["Уведомления браузера"])


class Keys(BaseModel):
    p256dh: str = Field(min_length=10, max_length=200)
    auth: str = Field(min_length=8, max_length=100)


class SubscribeIn(BaseModel):
    endpoint: str = Field(min_length=10, max_length=1000)
    keys: Keys
    device: str = Field(default="", max_length=200)


class EndpointIn(BaseModel):
    endpoint: str = Field(min_length=1, max_length=1000)


@router.get("/key")
def public_key(p: Principal = Depends(current), db: Session = Depends(get_db)):
    devices = db.scalar(select(func.count()).select_from(PushSubscription).where(PushSubscription.user_id == p.id)) or 0
    return {"key": webpush.keys(db)["public"], "devices": devices}


@router.post("/subscribe")
def subscribe(body: SubscribeIn, p: Principal = Depends(current), db: Session = Depends(get_db)):
    if not body.endpoint.startswith("https://"):
        raise fail(422, "bad_endpoint", "Браузер выдал неправильный адрес подписки", "endpoint")
    sub = db.scalar(select(PushSubscription).where(PushSubscription.endpoint == body.endpoint))
    if sub is None:
        sub = PushSubscription(endpoint=body.endpoint)
        db.add(sub)
    sub.user_id, sub.p256dh, sub.auth, sub.device = p.id, body.keys.p256dh, body.keys.auth, body.device.strip()[:200]
    db.commit()
    return {"ok": True}


@router.post("/unsubscribe")
def unsubscribe(body: EndpointIn, p: Principal = Depends(current), db: Session = Depends(get_db)):
    sub = db.scalar(select(PushSubscription).where(PushSubscription.endpoint == body.endpoint, PushSubscription.user_id == p.id))
    if sub:
        db.delete(sub)
        db.commit()
    return {"ok": True}


@router.post("/test")
def test(p: Principal = Depends(current), db: Session = Depends(get_db)):
    if not db.scalar(select(func.count()).select_from(PushSubscription).where(PushSubscription.user_id == p.id)):
        raise fail(422, "no_devices", "Сначала включите уведомления на этом устройстве")
    sent = webpush.deliver([p.id], {"title": "Контур", "body": "Уведомления работают 👍", "url": "/profile", "tag": "test", "kind": "test"})
    if not sent:
        raise fail(502, "not_sent", "Служба уведомлений браузера не приняла сообщение. Включите уведомления заново")
    return {"sent": sent}


# ---------------------------------------------------------------- мобильное приложение: FCM-токен телефона

class FcmIn(BaseModel):
    token: str = Field(min_length=20, max_length=400)
    device: str = Field(default="", max_length=200)


@router.post("/fcm")
def register_phone(body: FcmIn, p: Principal = Depends(current), db: Session = Depends(get_db)):
    """Приложение «Контур» на телефоне сообщает свой FCM-токен. Тот же телефон у другого человека (сменили вход) переходит к нему."""
    endpoint = "fcm:" + body.token.strip()
    sub = db.scalar(select(PushSubscription).where(PushSubscription.endpoint == endpoint))
    if sub is None:
        sub = PushSubscription(endpoint=endpoint, p256dh="-", auth="-")
        db.add(sub)
    sub.user_id, sub.device = p.id, (body.device.strip() or "Приложение «Контур»")[:200]
    db.commit()
    return {"ok": True, "firebase": fcm.credentials(db) is not None}


def need_admin(p: Principal) -> None:
    if not p.is_global("users.manage"):
        raise fail(403, "forbidden", "Это настраивает администратор")


@router.get("/firebase")
def firebase_status(p: Principal = Depends(current), db: Session = Depends(get_db)):
    need_admin(p)
    phones = db.scalar(select(func.count()).select_from(PushSubscription).where(PushSubscription.endpoint.like("fcm:%"))) or 0
    return {**fcm.public(fcm.credentials(db)), "phones": phones}


@router.post("/firebase")
def firebase_upload(file: UploadFile = File(...), p: Principal = Depends(current), db: Session = Depends(get_db)):
    """Служебный ключ Firebase (JSON). Закрытый ключ хранится на сервере и наружу не отдаётся."""
    need_admin(p)
    raw = file.file.read(64 * 1024 + 1)
    if len(raw) > 64 * 1024:
        raise fail(422, "too_big", "Файл ключа не может быть таким большим", "file")
    from app import audit
    info = fcm.save_credentials(db, raw, p.id)
    audit.log(db, p, "firebase.key", "settings", None, None, project=info["project_id"])
    db.commit()
    return info


@router.delete("/firebase")
def firebase_remove(p: Principal = Depends(current), db: Session = Depends(get_db)):
    need_admin(p)
    row = db.get(AppSetting, fcm.KEY)
    if row:
        db.delete(row)
        db.commit()
    return fcm.public(None)


# ---------------------------------------------------------------- версия приложения: сайт предлагает обновить оболочку

APP_KEY = "mobile_app"


class AppVersionIn(BaseModel):
    latest: str = Field(default="", max_length=20, pattern=r"^(\d+\.\d+\.\d+)?$")
    url: str = Field(default="", max_length=500)
    note: str = Field(default="", max_length=300)


@router.get("/app-version")
def app_version(p: Principal = Depends(current), db: Session = Depends(get_db)):
    row = db.get(AppSetting, APP_KEY)
    v = dict(row.value) if row else {}
    return {"latest": v.get("latest", ""), "url": v.get("url", ""), "note": v.get("note", "")}


@router.put("/app-version")
def set_app_version(body: AppVersionIn, p: Principal = Depends(current), db: Session = Depends(get_db)):
    need_admin(p)
    if body.url and not body.url.startswith("https://"):
        raise fail(422, "bad_url", "Ссылка на файл должна начинаться с https://", "url")
    value = {"latest": body.latest, "url": body.url.strip(), "note": body.note.strip()}
    row = db.get(AppSetting, APP_KEY)
    if row:
        row.value, row.updated_by_id = value, p.id
    else:
        db.add(AppSetting(key=APP_KEY, value=value, updated_by_id=p.id))
    db.commit()
    return value
