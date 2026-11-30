# -*- coding: utf-8 -*-
"""Уведомления браузера (Web Push): приходят на телефон и компьютер, даже когда сайт закрыт.

Как устроено:
- человек на странице «Профиль» нажимает «Включить уведомления», браузер спрашивает разрешение и выдаёт адрес подписки — он хранится
  в `push_subscriptions` (у одного человека их может быть несколько: телефон, рабочий компьютер);
- ключи шифрования (VAPID) программа создаёт сама при первом обращении и хранит в `app_settings`: вписывать ничего не нужно;
- отправляет фоновый поток уже после того, как действие записано в базу (after_commit): сбой или долгий ответ службы уведомлений
  браузера не задерживает и не ломает само действие. Подписку, которую браузер отозвал (ответ 404 или 410), стираем.
"""
import base64
import json
import logging
from concurrent.futures import ThreadPoolExecutor

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from sqlalchemy import event, select
from sqlalchemy.orm import Session

from app.common import utcnow
from app.db import session_factory
from app.models import AppSetting, PushSubscription

log = logging.getLogger("erp.webpush")
KEY = "webpush_vapid"
SUBJECT = "mailto:noreply@kontur.local"          # обязательное поле для служб уведомлений; адрес не обязан существовать
TTL = 24 * 3600                                  # сколько служба уведомлений держит сообщение, если устройство выключено
RUN_INLINE = False                               # тесты: отправлять сразу, без фонового потока
_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="webpush")


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def keys(db: Session) -> dict:
    """{public, private}: открытый ключ для браузера (base64url) и закрытый (PEM). Создаются один раз."""
    row = db.get(AppSetting, KEY)
    if row and row.value.get("public") and row.value.get("private"):
        return row.value
    priv = ec.generate_private_key(ec.SECP256R1())
    pem = priv.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()).decode()
    pub = priv.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    value = {"public": _b64url(pub), "private": pem}
    if row:
        row.value = value
    else:
        db.add(AppSetting(key=KEY, value=value))
    db.commit()
    return value


def _post(sub: PushSubscription, payload: str, private_pem: str) -> int:
    """Отправка одной подписке. Возвращает код ответа службы уведомлений (201 — принято)."""
    from py_vapid import Vapid02
    from pywebpush import WebPushException, webpush
    try:
        r = webpush({"endpoint": sub.endpoint, "keys": {"p256dh": sub.p256dh, "auth": sub.auth}}, data=payload,
                    vapid_private_key=Vapid02.from_pem(private_pem.encode()), vapid_claims={"sub": SUBJECT}, ttl=TTL, timeout=10)
        return getattr(r, "status_code", 201)
    except WebPushException as e:
        return getattr(e.response, "status_code", 0) or 0


def fcm_post(cred: dict, token: str, message: dict) -> int:
    from app.services import fcm
    return fcm.send(cred, token, message)


def deliver(user_ids: list[int], message: dict) -> int:
    """Отправить всем устройствам этих людей. Возвращает, сколько отправлено."""
    if not user_ids:
        return 0
    sent = 0
    with session_factory()() as db:
        subs = list(db.scalars(select(PushSubscription).where(PushSubscription.user_id.in_(user_ids))))
        if not subs:
            return 0
        private = keys(db)["private"]
        payload = json.dumps(message, ensure_ascii=False)
        from app.services import fcm
        firebase = fcm.credentials(db) if any(s.endpoint.startswith("fcm:") for s in subs) else None
        for s in subs:
            try:
                if s.endpoint.startswith("fcm:"):            # телефон с приложением «Контур»: через Firebase
                    if not firebase:
                        continue
                    code = fcm_post(firebase, s.endpoint[4:], message)
                else:
                    code = _post(s, payload, private)
            except Exception:                                    # noqa: BLE001
                log.exception("Не удалось отправить уведомление браузера")
                continue
            if code in (404, 410):                               # браузер отозвал подписку
                db.delete(s)
            elif 200 <= code < 300:
                s.last_ok_at = utcnow()
                sent += 1
        db.commit()
    return sent


def send_later(db: Session, user_ids, title: str, body: str = "", url: str = "/", tag: str = "", kind: str = "notice") -> None:
    """Поставить отправку на момент, когда текущее действие запишется в базу. Если действие откатится — ничего не уйдёт."""
    ids = sorted({int(u) for u in user_ids if u})
    if not ids:
        return
    message = {"title": title[:120], "body": body[:240], "url": url or "/", "tag": tag or kind, "kind": kind}

    def go(_session=None):
        if RUN_INLINE:
            deliver(ids, message)
        else:
            _pool.submit(_safe_deliver, ids, message)

    if db.in_transaction():
        event.listen(db, "after_commit", go, once=True)
    else:
        go()


def _safe_deliver(ids, message):
    try:
        deliver(ids, message)
    except Exception:                                            # noqa: BLE001
        log.exception("Не удалось отправить уведомления браузера")
