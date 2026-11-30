# -*- coding: utf-8 -*-
"""Уведомления в мобильное приложение через Firebase Cloud Messaging (HTTP v1).

Служебный ключ Firebase (JSON из консоли Firebase → Настройки проекта → Сервисные аккаунты → «Создать закрытый ключ»)
администратор загружает на странице «Telegram и почта»; он хранится в `app_settings` и наружу не отдаётся.
Вход в Google — по стандарту OAuth 2.0 для сервисных аккаунтов: подписанный ключом JWT меняется на токен доступа на час.
"""
import base64
import json
import logging
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding
from sqlalchemy.orm import Session

from app.common import fail
from app.models import AppSetting

log = logging.getLogger("erp.fcm")
KEY = "fcm_service_account"
SCOPE = "https://www.googleapis.com/auth/firebase.messaging"
TOKEN_URL = "https://oauth2.googleapis.com/token"
_lock = threading.Lock()
_cache: dict = {}


def credentials(db: Session) -> dict | None:
    row = db.get(AppSetting, KEY)
    return dict(row.value) if row and row.value.get("private_key") else None


def save_credentials(db: Session, raw: bytes, user_id: int | None) -> dict:
    """Проверяет и сохраняет служебный ключ. Возвращает, что показать на странице (без закрытого ключа)."""
    try:
        data = json.loads(raw.decode("utf-8-sig"))
    except Exception:
        raise fail(422, "bad_json", "Это не файл ключа Firebase: нужен JSON, скачанный в разделе «Сервисные аккаунты»", "file") from None
    need = ("type", "project_id", "private_key", "client_email")
    if not isinstance(data, dict) or data.get("type") != "service_account" or not all(data.get(k) for k in need):
        raise fail(422, "bad_key", "Это не служебный ключ Firebase: в файле нет project_id, client_email или private_key", "file")
    try:
        serialization.load_pem_private_key(data["private_key"].encode(), password=None)
    except Exception:
        raise fail(422, "bad_key", "Закрытый ключ в файле повреждён: скачайте ключ заново", "file") from None
    value = {k: data[k] for k in ("project_id", "client_email", "private_key", "private_key_id") if data.get(k)}
    row = db.get(AppSetting, KEY)
    if row:
        row.value, row.updated_by_id = value, user_id
    else:
        db.add(AppSetting(key=KEY, value=value, updated_by_id=user_id))
    with _lock:
        _cache.clear()
    db.commit()
    return public(value)


def public(value: dict | None) -> dict:
    return {"configured": bool(value), "project_id": (value or {}).get("project_id", ""), "client_email": (value or {}).get("client_email", "")}


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def signed_jwt(cred: dict, now: int | None = None) -> str:
    now = int(now or time.time())
    head = {"alg": "RS256", "typ": "JWT"}
    if cred.get("private_key_id"):
        head["kid"] = cred["private_key_id"]
    claims = {"iss": cred["client_email"], "scope": SCOPE, "aud": TOKEN_URL, "iat": now, "exp": now + 3600}
    unsigned = _b64(json.dumps(head, separators=(",", ":")).encode()) + "." + _b64(json.dumps(claims, separators=(",", ":")).encode())
    key = serialization.load_pem_private_key(cred["private_key"].encode(), password=None)
    sig = key.sign(unsigned.encode(), padding.PKCS1v15(), hashes.SHA256())
    return unsigned + "." + _b64(sig)


def _http(url: str, body: bytes, headers: dict, timeout: float = 15) -> tuple[int, dict]:
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except Exception:                                  # noqa: BLE001
            return e.code, {}


def access_token(cred: dict) -> str:
    with _lock:
        hit = _cache.get(cred["client_email"])
        if hit and hit[1] > time.time() + 120:
            return hit[0]
    body = urllib.parse.urlencode({"grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer", "assertion": signed_jwt(cred)}).encode()
    code, data = _http(TOKEN_URL, body, {"Content-Type": "application/x-www-form-urlencoded"})
    if code != 200 or not data.get("access_token"):
        raise RuntimeError(f"Google не выдал доступ к Firebase (код {code}): {data.get('error_description') or data.get('error') or ''}")
    with _lock:
        _cache[cred["client_email"]] = (data["access_token"], time.time() + int(data.get("expires_in", 3600)))
    return data["access_token"]


def send(cred: dict, token: str, message: dict) -> int:
    """Отправить одно уведомление на телефон. 200 — принято; 404/410 — телефон больше не зарегистрирован."""
    payload = {"message": {
        "token": token,
        "notification": {"title": message.get("title", "Контур"), "body": message.get("body", "")},
        "data": {"url": str(message.get("url", "/")), "kind": str(message.get("kind", "notice"))},
        "android": {"priority": "HIGH", "notification": {"tag": str(message.get("tag") or "kontur"), "sound": "default"}},
    }}
    code, data = _http(f"https://fcm.googleapis.com/v1/projects/{cred['project_id']}/messages:send", json.dumps(payload).encode(),
                       {"Authorization": "Bearer " + access_token(cred), "Content-Type": "application/json"})
    if code == 404 or "UNREGISTERED" in json.dumps(data):
        return 410
    if code >= 400:
        log.warning("Firebase не принял уведомление: %s %s", code, (data.get("error") or {}).get("message", ""))
    return code
