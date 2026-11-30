# -*- coding: utf-8 -*-
"""Уведомления браузера: ключ создаётся сам, устройство подписывается и отписывается, новое сообщение в чате и новое уведомление
уходят на устройства получателей (не автору), отозванная браузером подписка стирается. Отправка в службу уведомлений подменена."""
import json

import pytest

from app.services import webpush
from tests.test_chats import phone, uid

SUB = {"endpoint": "https://push.example/abc", "keys": {"p256dh": "B" * 87, "auth": "a" * 22}}


@pytest.fixture()
def sent(monkeypatch):
    calls = []

    def fake(sub, payload, private_pem):
        calls.append((sub.user_id, json.loads(payload)))
        return 410 if "gone" in sub.endpoint else 201
    monkeypatch.setattr(webpush, "_post", fake)
    monkeypatch.setattr(webpush, "RUN_INLINE", True)
    return calls


def test_key_subscribe_and_test(world, make_client, sent):
    d = make_client("dir_a")
    k1 = d.get("/push/key").json()
    assert len(k1["key"]) > 80 and k1["devices"] == 0
    assert d.get("/push/key").json()["key"] == k1["key"]                       # ключ создаётся один раз
    assert d.post("/push/test").status_code == 422                              # нет устройств
    assert d.post("/push/subscribe", {**SUB, "device": "Chrome, Windows"}).status_code == 200
    assert d.post("/push/subscribe", SUB).status_code == 200                    # повтор не плодит устройства
    assert d.get("/push/key").json()["devices"] == 1
    assert d.post("/push/test").json()["sent"] == 1 and sent[-1][1]["kind"] == "test"
    assert d.post("/push/subscribe", {**SUB, "endpoint": "http://bad"}).status_code == 422
    assert d.post("/push/unsubscribe", {"endpoint": SUB["endpoint"]}).status_code == 200
    assert d.get("/push/key").json()["devices"] == 0
    assert make_client().get("/push/key").status_code == 401


def test_chat_message_goes_to_other_members_devices(world, make_client, sent):
    drv, boss = make_client("drv1"), make_client("dir_b")
    phone(drv, boss)
    boss.post("/push/subscribe", SUB)
    drv.post("/push/subscribe", {**SUB, "endpoint": "https://push.example/drv"})
    cid = drv.post("/chats/direct", {"user_id": uid("dir_b")}).json()["id"]
    assert drv.post(f"/chats/{cid}/messages", {"text": "Машина готова"}).status_code == 201
    to_boss = [m for u, m in sent if u == uid("dir_b")]
    assert to_boss and to_boss[-1]["body"] == "Машина готова" and to_boss[-1]["url"] == f"/chats/{cid}" and to_boss[-1]["kind"] == "message"
    assert not [m for u, m in sent if u == uid("drv1")]                         # автору — нет


def test_bell_notification_also_goes_to_browser_and_gone_devices_are_removed(world, make_client, sent):
    from app.db import session_factory
    from app.models import PushSubscription
    from app.services import notify
    d = make_client("dir_a")
    d.post("/push/subscribe", {**SUB, "endpoint": "https://push.example/gone"})
    with session_factory()() as db:
        assert notify.push(db, [uid("dir_a")], "info", "Новое обращение", "Течь масла", "/requests/1") == 1
        db.commit()
    assert sent and sent[-1][1]["title"] == "Новое обращение" and sent[-1][1]["url"] == "/requests/1"
    with session_factory()() as db:
        assert db.query(PushSubscription).count() == 0                         # служба ответила 410 — устройство стёрто
