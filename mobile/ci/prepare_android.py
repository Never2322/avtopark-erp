# -*- coding: utf-8 -*-
"""Готовит Android-проект «Контура» к сборке. Запускается в GitHub Actions после `tauri android init --ci`.

- версия приложения: 1.<APP_MINOR>.<номер сборки> — у каждой сборки она больше, новый .apk ставится поверх старого;
- главный экран: mobile/android/MainActivity.kt вместо сгенерированного (cookie сервера, скачивание файлов);
- разрешения Android: уведомления (13+), микрофон (голосовые), камера (фото), загрузки;
- Firebase: если передан google-services.json (секрет GOOGLE_SERVICES_JSON) — кладёт его и подключает плагин Google Services;
- подпись: если переданы ключ и пароль (ANDROID_KEYSTORE_BASE64, ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_ALIAS) — подписывает
  выпускную сборку; без них сборщик соберёт отладочную.
Пишет в GITHUB_OUTPUT: version, signed=true|false, firebase=true|false.
"""
from __future__ import annotations

import base64
import json
import os
import re
import sys
from pathlib import Path

MOBILE = Path(__file__).resolve().parents[1]
TAURI = MOBILE / "src-tauri"
GEN = TAURI / "gen" / "android"
APP = GEN / "app"

PERMISSIONS = (
    "android.permission.POST_NOTIFICATIONS",
    "android.permission.RECORD_AUDIO",
    "android.permission.MODIFY_AUDIO_SETTINGS",
    "android.permission.CAMERA",
)

SIGNING = '''
    signingConfigs {
        create("release") {
            val keystoreProperties = Properties()
            keystoreProperties.load(FileInputStream(rootProject.file("keystore.properties")))
            keyAlias = keystoreProperties["keyAlias"] as String
            keyPassword = keystoreProperties["password"] as String
            storeFile = file(keystoreProperties["storeFile"] as String)
            storePassword = keystoreProperties["password"] as String
        }
    }
'''


class PrepareError(Exception):
    pass


def output(key: str, value: str) -> None:
    path = os.environ.get("GITHUB_OUTPUT")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(f"{key}={value}\n")
    print(f"{key}={value}")


def sub_once(pattern: str, repl: str, text: str, what: str) -> str:
    new, n = re.subn(pattern, repl, text, count=1)
    if not n:
        raise PrepareError(f"не нашёл, куда вставить: {what}")
    return new


def set_version() -> str:
    conf_path = TAURI / "tauri.conf.json"
    conf = json.loads(conf_path.read_text(encoding="utf-8"))
    conf["version"] = f"1.{os.environ.get('APP_MINOR', '0')}.{os.environ.get('GITHUB_RUN_NUMBER', '0')}"
    conf_path.write_text(json.dumps(conf, ensure_ascii=False, indent=2), encoding="utf-8")
    cargo = TAURI / "Cargo.toml"
    cargo.write_text(re.sub(r'(?m)^version = "[^"]+"', f'version = "{conf["version"]}"', cargo.read_text(encoding="utf-8"), count=1),
                     encoding="utf-8")
    return conf["version"]


def replace_main_activity() -> None:
    generated = list((APP / "src" / "main" / "java").rglob("MainActivity.kt"))
    if len(generated) != 1:
        raise PrepareError(f"ожидался один MainActivity.kt, найдено {len(generated)}")
    package = re.search(r"(?m)^package\s+([\w.]+)", generated[0].read_text(encoding="utf-8"))
    if not package:
        raise PrepareError("в MainActivity.kt нет строки package")
    template = (MOBILE / "android" / "MainActivity.kt").read_text(encoding="utf-8")
    generated[0].write_text(template.replace("__PACKAGE__", package.group(1)), encoding="utf-8")


def add_permissions() -> None:
    manifest = APP / "src" / "main" / "AndroidManifest.xml"
    text = manifest.read_text(encoding="utf-8")
    for perm in PERMISSIONS:
        if perm not in text:
            text = sub_once(r"(\s*)<application", rf'\1<uses-permission android:name="{perm}" />\1<application', text, "разрешения")
    manifest.write_text(text, encoding="utf-8")


KEEP_BRIDGE = "-keepclassmembers class * { @android.webkit.JavascriptInterface <methods>; }"


def keep_js_bridge() -> None:
    """Выпускная сборка ужимает код (R8): методы, которые зовёт интерфейс (window.KonturAndroid.*), должны уцелеть."""
    rules = APP / "proguard-rules.pro"
    text = rules.read_text(encoding="utf-8") if rules.exists() else ""
    if "JavascriptInterface" not in text:
        rules.write_text(f"{text.rstrip()}\n\n# мост для интерфейса: window.KonturAndroid\n{KEEP_BRIDGE}\n", encoding="utf-8")


def add_firebase() -> bool:
    raw = os.environ.get("GOOGLE_SERVICES_JSON", "").strip()
    if not raw:
        return False
    data = raw.encode() if raw.startswith("{") else base64.b64decode(raw)
    json.loads(data)                                           # это действительно JSON
    (APP / "google-services.json").write_bytes(data)
    root = GEN / "build.gradle.kts"
    text = root.read_text(encoding="utf-8")
    if "com.google.gms:google-services" not in text:
        text = sub_once(r'(classpath\("com\.android\.tools\.build:gradle:[^"]+"\))',
                        r'\1\n        classpath("com.google.gms:google-services:4.4.2")', text, "плагин Google Services")
        root.write_text(text, encoding="utf-8")
    app = APP / "build.gradle.kts"
    text = app.read_text(encoding="utf-8")
    if "com.google.gms.google-services" not in text:
        app.write_text(text.rstrip() + '\n\napply(plugin = "com.google.gms.google-services")\n', encoding="utf-8")
    return True


def add_signing() -> bool:
    keystore = os.environ.get("ANDROID_KEYSTORE_BASE64", "").strip()
    password = os.environ.get("ANDROID_KEYSTORE_PASSWORD", "")
    if not keystore or not password:
        return False
    alias = os.environ.get("ANDROID_KEY_ALIAS", "").strip() or "kontur"
    store = GEN / "kontur-release.jks"
    store.write_bytes(base64.b64decode(keystore))
    (GEN / "keystore.properties").write_text(f"password={password}\nkeyAlias={alias}\nstoreFile={store.as_posix()}\n", encoding="utf-8")
    app = APP / "build.gradle.kts"
    text = app.read_text(encoding="utf-8")
    # внутри android { } имя «java» — это настройка Gradle, а не библиотека Java: классы подключаем import-ом в начале файла
    for imp in ("import java.util.Properties", "import java.io.FileInputStream"):
        if not re.search(rf"(?m)^{re.escape(imp)}\s*$", text):
            text = f"{imp}\n{text}"
    if 'create("release")' not in text:
        text = sub_once(r"(\nandroid\s*\{\n)", lambda m: m.group(1) + SIGNING, text, "блок android { }")
        text = sub_once(r'(getByName\("release"\)\s*\{)', r'\1\n            signingConfig = signingConfigs.getByName("release")', text,
                        "buildTypes release")
        app.write_text(text, encoding="utf-8")
    return True


def main() -> int:
    try:
        output("version", set_version())
        if not GEN.exists():
            raise PrepareError("нет gen/android: сначала выполните `tauri android init --ci`")
        replace_main_activity()
        add_permissions()
        keep_js_bridge()
        output("firebase", "true" if add_firebase() else "false")
        output("signed", "true" if add_signing() else "false")
    except PrepareError as e:
        print(f"Ошибка подготовки Android-проекта: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
