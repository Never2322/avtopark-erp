# -*- coding: utf-8 -*-
"""Загрузка файлов: тип определяется по содержимому (а не по имени и не по тому, что назвал браузер), размер ограничен,
у картинок делается маленькое превью для списков. Файлы хранятся в базе (см. StoredFile)."""
import hashlib
import io
import re
from dataclasses import dataclass

from PIL import Image, ImageOps

from app.common import fail

MAX_FILE_BYTES = 10 * 1024 * 1024         # один файл
MAX_FILES_PER_REQUEST = 10
MAX_PIXELS = 50_000_000                    # защита от «бомб»: маленький файл, который раскрывается в гигантскую картинку
THUMB_SIZE = (480, 480)
Image.MAX_IMAGE_PIXELS = MAX_PIXELS

IMAGE_TYPES = {"image/jpeg", "image/png", "image/webp"}
ALLOWED_TYPES = IMAGE_TYPES | {"application/pdf"}
TYPE_LABEL = {"image/jpeg": "JPEG", "image/png": "PNG", "image/webp": "WebP", "application/pdf": "PDF"}


@dataclass
class Prepared:
    data: bytes
    content_type: str
    sha256: str
    name: str
    width: int | None = None
    height: int | None = None
    thumb: bytes | None = None

    @property
    def is_image(self) -> bool:
        return self.content_type in IMAGE_TYPES


def sniff(data: bytes) -> str | None:
    """Тип по первым байтам. Всё, что не JPEG, PNG, WebP или PDF, отклоняется."""
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[:5] == b"%PDF-":
        return "application/pdf"
    return None


def clean_name(name: str | None) -> str:
    base = (name or "").replace("\\", "/").rsplit("/", 1)[-1]
    base = re.sub(r"[\x00-\x1f\x7f]", "", base).strip()
    return base[:200] or "файл"


def make_thumb(img: Image.Image) -> bytes:
    img = ImageOps.exif_transpose(img)
    if img.mode in ("RGBA", "LA", "P"):
        rgba = img.convert("RGBA")
        background = Image.new("RGB", rgba.size, (255, 255, 255))
        background.paste(rgba, mask=rgba.split()[-1])
        img = background
    elif img.mode != "RGB":
        img = img.convert("RGB")
    img.thumbnail(THUMB_SIZE)
    out = io.BytesIO()
    img.save(out, "JPEG", quality=80, optimize=True)
    return out.getvalue()


def prepare(filename: str | None, data: bytes, *, images_only: bool = False) -> Prepared:
    """Проверяет один файл и готовит его к записи. Понятная ошибка для человека, если файл не подходит."""
    name = clean_name(filename)
    if not data:
        raise fail(422, "empty_file", f"Файл «{name}» пустой", "files")
    if len(data) > MAX_FILE_BYTES:
        raise fail(422, "file_too_big", f"Файл «{name}» больше {MAX_FILE_BYTES // (1024 * 1024)} МБ: сожмите или уменьшите его", "files")
    content_type = sniff(data)
    if content_type is None or content_type not in ALLOWED_TYPES:
        raise fail(422, "bad_file_type", f"Файл «{name}» не подходит: нужны фото (JPEG, PNG, WebP) или PDF", "files")
    if images_only and content_type not in IMAGE_TYPES:
        raise fail(422, "photo_not_image", f"Для фото нужна картинка (JPEG, PNG или WebP), а «{name}» не картинка", "files")
    prepared = Prepared(data=data, content_type=content_type, sha256=hashlib.sha256(data).hexdigest(), name=name)
    if prepared.is_image:
        try:
            with Image.open(io.BytesIO(data)) as probe:
                probe.verify()                       # проверяет целостность, не раскрывая картинку целиком
            with Image.open(io.BytesIO(data)) as img:
                prepared.width, prepared.height = img.size
                if img.size[0] * img.size[1] > MAX_PIXELS:         # Pillow сам только предупреждает, поэтому проверяем сами
                    raise Image.DecompressionBombError("too many pixels")
                if img.format == "JPEG":
                    img.draft("RGB", THUMB_SIZE)                  # большое фото раскрываем сразу уменьшенным: быстро и без лишней памяти
                img.load()
                prepared.thumb = make_thumb(img)
        except Image.DecompressionBombError:
            raise fail(422, "image_too_large", f"Картинка «{name}» слишком большая по размеру в пикселях", "files") from None
        except Exception:                            # повреждённый или поддельный файл
            raise fail(422, "bad_image", f"Файл «{name}» повреждён или это не картинка", "files") from None
    return prepared


# ---------------------------------------------------------------- вложения в чате: картинки и обычные документы

# какие документы можно отправить в чат (по расширению); картинки и PDF проверяются по содержимому, как везде
CHAT_DOC_TYPES = {
    "pdf": "application/pdf", "doc": "application/msword", "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xls": "application/vnd.ms-excel", "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "ppt": "application/vnd.ms-powerpoint", "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "odt": "application/vnd.oasis.opendocument.text", "ods": "application/vnd.oasis.opendocument.spreadsheet",
    "rtf": "application/rtf", "txt": "text/plain", "csv": "text/csv", "zip": "application/zip", "rar": "application/vnd.rar",
    "7z": "application/x-7z-compressed", "gif": "image/gif", "heic": "image/heic", "mp4": "video/mp4", "mov": "video/quicktime",
    "mp3": "audio/mpeg", "ogg": "audio/ogg", "m4a": "audio/mp4", "xml": "application/xml",
}
CHAT_MAX_FILES = 10
CHAT_MAX_TOTAL = 50 * 1024 * 1024         # все файлы одного сообщения вместе (сервер принимает запрос до 60 МБ)


def prepare_chat(filename: str | None, data: bytes) -> Prepared:
    """Файл для чата: фото (JPEG, PNG, WebP) и PDF проверяются по содержимому и получают превью, остальное — документ из списка
    CHAT_DOC_TYPES по расширению. Документы сайт отдаёт только на скачивание, поэтому открыть их внутри сайта нельзя."""
    name = clean_name(filename)
    if not data:
        raise fail(422, "empty_file", f"Файл «{name}» пустой", "files")
    if len(data) > MAX_FILE_BYTES:
        raise fail(422, "file_too_big", f"Файл «{name}» больше {MAX_FILE_BYTES // (1024 * 1024)} МБ: сожмите или уменьшите его", "files")
    if sniff(data) in ALLOWED_TYPES:
        return prepare(name, data)
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if ext not in CHAT_DOC_TYPES or ext in ("pdf",):
        raise fail(422, "bad_file_type", f"Файл «{name}» не подходит. Можно фото, PDF, документы Word и Excel, презентации, текст, архивы, видео и аудио", "files")
    return Prepared(data=data, content_type=CHAT_DOC_TYPES[ext], sha256=hashlib.sha256(data).hexdigest(), name=name)


# ---------------------------------------------------------------- голосовые сообщения

VOICE_TYPES = {"audio/webm", "audio/ogg", "audio/mp4"}
VOICE_MAX_BYTES = 10 * 1024 * 1024
VOICE_MAX_SECONDS = 600


def sniff_audio(data: bytes) -> str | None:
    """Запись с микрофона из браузера: WebM (Chrome, Edge, Firefox), Ogg (Firefox) или MP4 (Safari, iPhone)."""
    if data[:4] == b"\x1a\x45\xdf\xa3":
        return "audio/webm"
    if data[:4] == b"OggS":
        return "audio/ogg"
    if data[4:8] == b"ftyp":
        return "audio/mp4"
    return None


def prepare_voice(data: bytes) -> Prepared:
    if not data:
        raise fail(422, "empty_file", "Запись пустая: попробуйте ещё раз", "voice")
    if len(data) > VOICE_MAX_BYTES:
        raise fail(422, "file_too_big", "Голосовое слишком длинное: запишите покороче", "voice")
    ctype = sniff_audio(data)
    if ctype is None:
        raise fail(422, "bad_file_type", "Это не запись голоса", "voice")
    ext = {"audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a"}[ctype]
    return Prepared(data=data, content_type=ctype, sha256=hashlib.sha256(data).hexdigest(), name=f"голосовое.{ext}")
