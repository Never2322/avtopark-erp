# -*- coding: utf-8 -*-
"""Мобильное приложение: ключ Firebase загружает только администратор и наружу он не отдаётся, телефон регистрирует FCM-токен,
сообщение из чата уходит на телефон через Firebase (сеть подменена), «отозванный» телефон стирается, номер версии приложения."""
import json

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from app.services import fcm, webpush
from tests.test_chats import phone, uid

TOKEN = "fcm-token-" + "x" * 40


def service_key() -> bytes:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()).decode()
    return json.dumps({"type": "service_account", "project_id": "kontur-test", "private_key_id": "abc", "private_key": pem,
                       "client_email": "push@kontur-test.iam.gserviceaccount.com"}).encode()


@pytest.fixture()
def google(monkeypatch):
    """Подмена Google: токен доступа выдаётся, отправка записывается. Телефон с «gone» в токене — отозван."""
    calls = []

    def http(url, body, headers, timeout=15):
        if url == fcm.TOKEN_URL:
            assert b"jwt-bearer" in body
            return 200, {"access_token": "ya29.test", "expires_in": 3600}
        msg = json.loads(body)["message"]
        calls.append((url, headers["Authorization"], msg))
        return (404, {"error": {"status": "NOT_FOUND"}}) if "gone" in msg["token"] else (200, {"name": "projects/x/messages/1"})
    monkeypatch.setattr(fcm, "_http", http)
    monkeypatch.setattr(webpush, "RUN_INLINE", True)
    fcm._cache.clear()
    return calls


def test_firebase_key_only_admin_and_never_shown(world, make_client):
    admin, d = make_client("admin"), make_client("dir_a")
    files = {"file": ("key.json", service_key(), "application/json")}
    assert d.call("POST", "/push/firebase", files=files).status_code == 403
    assert admin.call("POST", "/push/firebase", files={"file": ("bad.json", b"{\"type\": \"x\"}", "application/json")}).status_code == 422
    r = admin.call("POST", "/push/firebase", files=files)
    assert r.status_code == 200 and r.json()["project_id"] == "kontur-test" and "private_key" not in r.text
    st = admin.get("/push/firebase").json()
    assert st["configured"] and "private_key" not in json.dumps(st)
    assert admin.call("DELETE", "/push/firebase").json()["configured"] is False


def test_jwt_is_signed_with_service_key():
    cred = json.loads(service_key())
    token = fcm.signed_jwt(cred, now=1_700_000_000)
    head, claims, sig = token.split(".")
    pad = lambda s: s + "=" * (-len(s) % 4)                     # noqa: E731
    import base64
    c = json.loads(base64.urlsafe_b64decode(pad(claims)))
    assert c["iss"] == cred["client_email"] and c["scope"] == fcm.SCOPE and c["exp"] - c["iat"] == 3600
    key = serialization.load_pem_private_key(cred["private_key"].encode(), password=None)
    key.public_key().verify(base64.urlsafe_b64decode(pad(sig)), f"{head}.{claims}".encode(), padding.PKCS1v15(), hashes.SHA256())


def test_chat_message_reaches_phone_via_firebase(world, make_client, google):
    admin, drv, boss = make_client("admin"), make_client("drv1"), make_client("dir_b")
    admin.call("POST", "/push/firebase", files={"file": ("key.json", service_key(), "application/json")})
    phone(drv, boss)
    assert boss.post("/push/fcm", {"token": TOKEN, "device": "Pixel"}).json()["firebase"] is True
    assert boss.post("/push/fcm", {"token": "short"}).status_code == 422
    cid = drv.post("/chats/direct", {"user_id": uid("dir_b")}).json()["id"]
    drv.post(f"/chats/{cid}/messages", {"text": "Выезжаю"})
    url, auth, msg = google[-1]
    assert url.endswith("/projects/kontur-test/messages:send") and auth == "Bearer ya29.test"
    assert msg["token"] == TOKEN and msg["notification"]["body"] == "Выезжаю" and msg["data"]["url"] == f"/chats/{cid}"
    # тот же телефон, вошёл другой человек — уведомления идут уже ему
    drv.post("/push/fcm", {"token": TOKEN})
    n = len(google)
    boss.post(f"/chats/{cid}/messages", {"text": "Ок"})
    assert len(google) == n + 1 and google[-1][2]["token"] == TOKEN


def test_unregistered_phone_is_forgotten(world, make_client, google):
    from app.db import session_factory
    from app.models import PushSubscription
    admin, d = make_client("admin"), make_client("dir_a")
    admin.call("POST", "/push/firebase", files={"file": ("key.json", service_key(), "application/json")})
    d.post("/push/fcm", {"token": "gone-" + "y" * 40})
    assert d.post("/push/test").status_code == 502                 # Firebase сказал «нет такого телефона»
    with session_factory()() as db:
        assert db.query(PushSubscription).count() == 0


def test_app_version_setting(world, make_client):
    admin, d = make_client("admin"), make_client("drv1")
    assert d.get("/push/app-version").json() == {"latest": "", "url": "", "note": ""}
    assert d.call("PUT", "/push/app-version", json={"latest": "1.0.5", "url": "https://x/a.apk"}).status_code == 403
    assert admin.call("PUT", "/push/app-version", json={"latest": "1.0", "url": ""}).status_code == 422
    assert admin.call("PUT", "/push/app-version", json={"latest": "1.0.5", "url": "http://x/a.apk"}).status_code == 422
    assert admin.call("PUT", "/push/app-version", json={"latest": "1.0.5", "url": "https://x/a.apk", "note": "Голосовые"}).status_code == 200
    assert d.get("/push/app-version").json()["latest"] == "1.0.5"


def test_app_login_cookie_and_cors(world, app):
    """Интерфейс приложения лежит на телефоне (http://tauri.localhost), данные — на сервере: cookie входа должна уходить
    и в запросах приложения (SameSite=None; Secure), а сервер — разрешать такие запросы только с адресов приложения."""
    from fastapi.testclient import TestClient
    from tests.helpers import PASSWORD
    c = TestClient(app, base_url="https://testserver")
    pre = c.options("/api/auth/login", headers={"Origin": "http://tauri.localhost", "Access-Control-Request-Method": "POST",
                                                "Access-Control-Request-Headers": "content-type,x-csrf-token"})
    assert pre.status_code == 200 and pre.headers["access-control-allow-origin"] == "http://tauri.localhost"
    assert pre.headers["access-control-allow-credentials"] == "true"
    evil = c.options("/api/auth/login", headers={"Origin": "https://evil.example", "Access-Control-Request-Method": "POST"})
    assert "access-control-allow-origin" not in evil.headers
    r = c.post("/api/auth/login", json={"login": "drv1", "password": PASSWORD}, headers={"Origin": "http://tauri.localhost"})
    assert r.status_code == 200
    cookie = r.headers["set-cookie"].lower()
    assert "samesite=none" in cookie and "secure" in cookie and "httponly" in cookie
    me = c.get("/api/auth/me", headers={"Origin": "http://tauri.localhost"})
    assert me.status_code == 200 and me.headers["access-control-allow-origin"] == "http://tauri.localhost"
    # вход с сайта — по-прежнему SameSite=Lax
    site = TestClient(app, base_url="https://testserver").post("/api/auth/login", json={"login": "drv1", "password": PASSWORD})
    assert "samesite=lax" in site.headers["set-cookie"].lower()
