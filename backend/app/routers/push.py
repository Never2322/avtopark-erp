# -*- coding: utf-8 -*-
"""Уведомления браузера: открытый ключ, подписка устройства, отписка и проверка. Каждый управляет только своими устройствами."""
from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.common import fail
from app.db import get_db
from app.deps import Principal, current
from app.models import PushSubscription
from app.services import webpush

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
