# -*- coding: utf-8 -*-
"""Чаты: любой пользователь пишет любому, личный чат один на двоих, непрочитанные, «прочитано», общие чаты, чужой чат не виден."""
from sqlalchemy import select

from app.db import session_factory
from app.models import User


def phone(*clients):
    """Телефон в профиле чата обязателен для отправки: заполняем его участникам теста."""
    for i, c in enumerate(clients):
        assert c.call("PUT", "/chats/me/profile", json={"phone": f"+7 913 000-00-{10 + i:02d}"}).status_code == 200


def uid(login: str) -> int:
    with session_factory()() as db:
        return db.scalar(select(User.id).where(User.login == login))


def test_anyone_can_write_to_anyone(world, make_client):
    drv, boss = make_client("drv1"), make_client("dir_b")           # водитель одного юрлица и директор другого
    phone(drv, boss)
    names = [x["name"] for x in drv.get("/chats/people").json()["items"]]
    assert "Первый Тест" not in names and "Dir_b" in names           # себя в списке нет, людей другого юрлица видно
    r = drv.post("/chats/direct", {"user_id": uid("dir_b")})
    assert r.status_code == 201
    cid = r.json()["id"]
    assert drv.post("/chats/direct", {"user_id": uid("dir_b")}).json()["id"] == cid      # второй такой же не создаётся
    assert boss.post("/chats/direct", {"user_id": uid("drv1")}).json()["id"] == cid
    assert drv.post("/chats/direct", {"user_id": uid("drv1")}).status_code == 422        # самому себе нельзя

    m = drv.post(f"/chats/{cid}/messages", {"text": "  Машина готова  "})
    assert m.status_code == 201 and m.json()["text"] == "Машина готова" and m.json()["mine"]
    assert drv.post(f"/chats/{cid}/messages", {"text": "   "}).status_code == 422
    assert drv.post(f"/chats/{cid}/messages", {"text": "я" * 2001}).status_code == 422

    assert boss.get("/chats/unread").json() == {"unread": 1, "chats": 1}
    lst = boss.get("/chats").json()
    assert lst["items"][0]["title"] == "Первый Тест" and lst["items"][0]["unread"] == 1 and lst["items"][0]["last"]["text"] == "Машина готова"
    assert drv.get("/chats").json()["items"][0]["title"] == "Dir_b" and drv.get("/chats/unread").json()["unread"] == 0

    page = boss.get(f"/chats/{cid}/messages").json()
    assert [x["text"] for x in page["items"]] == ["Машина готова"] and page["items"][0]["mine"] is False
    assert drv.get(f"/chats/{cid}/messages").json()["read_upto"] == 0                    # ещё не прочитано
    boss.post(f"/chats/{cid}/read", {"last_id": page["items"][-1]["id"]})
    assert boss.get("/chats/unread").json()["unread"] == 0
    assert drv.get(f"/chats/{cid}/messages").json()["read_upto"] == page["items"][-1]["id"]   # у автора — «прочитано»

    ans = boss.post(f"/chats/{cid}/messages", {"text": "Принял"}).json()
    new = drv.get(f"/chats/{cid}/messages", params={"after_id": m.json()["id"]}).json()["items"]
    assert [x["text"] for x in new] == ["Принял"]

    # чужой чат не виден и в него не написать
    other = make_client("drv2")
    assert other.get(f"/chats/{cid}/messages").status_code == 404
    assert other.post(f"/chats/{cid}/messages", {"text": "привет"}).status_code == 404
    assert other.get("/chats").json()["items"] == []

    # удалить можно только своё
    assert drv.call("DELETE", f"/chats/{cid}/messages/{ans['id']}").status_code == 403
    assert boss.call("DELETE", f"/chats/{cid}/messages/{ans['id']}").status_code == 200
    gone = drv.get(f"/chats/{cid}/messages").json()["items"][-1]
    assert gone["deleted"] and gone["text"] == ""
    assert make_client().get("/chats").status_code == 401


def test_group_chat(world, make_client):
    d = make_client("dir_a")
    phone(d)
    assert d.post("/chats/group", {"title": "", "user_ids": [uid("drv1")]}).status_code == 422
    assert d.post("/chats/group", {"title": "Ремонт", "user_ids": []}).status_code == 422
    cid = d.post("/chats/group", {"title": "Ремонт", "user_ids": [uid("drv1"), uid("mech_a")]}).json()["id"]
    d.post(f"/chats/{cid}/messages", {"text": "Завтра всех на ТО"})
    drv, mech, disp = make_client("drv1"), make_client("mech_a"), make_client("disp_a")
    phone(drv, mech, disp)
    assert drv.get("/chats").json()["items"][0]["title"] == "Ремонт" and mech.get("/chats/unread").json()["unread"] == 1
    assert disp.get(f"/chats/{cid}").status_code == 404
    assert drv.post(f"/chats/{cid}/members", {"user_ids": [uid("disp_a")]}).json()["added"] == 1
    assert disp.get(f"/chats/{cid}").json()["title"] == "Ремонт" and len(disp.get(f"/chats/{cid}").json()["members"]) == 4
    assert disp.post(f"/chats/{cid}/leave").status_code == 200
    assert disp.get(f"/chats/{cid}/messages").status_code == 404
    direct = d.post("/chats/direct", {"user_id": uid("drv1")}).json()["id"]
    assert d.post(f"/chats/{direct}/members", {"user_ids": [uid("mech_a")]}).status_code == 422
    assert d.post(f"/chats/{direct}/leave").status_code == 422


def test_files_and_photos_in_chat(world, make_client):
    from tests.test_dossier import png
    drv, boss, other = make_client("drv1"), make_client("dir_b"), make_client("drv2")
    phone(drv, boss)
    cid = drv.post("/chats/direct", {"user_id": uid("dir_b")}).json()["id"]
    files = [("files", ("фото.png", png(), "image/png")), ("files", ("акт.docx", b"PK\x03\x04 docx", "application/octet-stream"))]
    r = drv.call("POST", f"/chats/{cid}/messages/files", data={"text": "Вот акт и фото"}, files=files)
    assert r.status_code == 201, r.text
    m = r.json()
    assert m["text"] == "Вот акт и фото" and [f["image"] for f in m["files"]] == [True, False]
    photo, doc = m["files"]
    # без подписи тоже можно
    assert drv.call("POST", f"/chats/{cid}/messages/files", files=[("files", ("2.png", png((0, 200, 0)), "image/png"))]).status_code == 201
    # собеседник видит файлы, превью и документ (документ — только скачиванием)
    got = boss.get(f"/chats/{cid}/messages").json()["items"][0]
    assert [f["name"] for f in got["files"]] == ["фото.png", "акт.docx"]
    assert boss.get(f"/chats/{cid}/files/{photo['id']}", params={"thumb": 1}).headers["content-type"] == "image/jpeg"
    d = boss.get(f"/chats/{cid}/files/{doc['id']}")
    assert d.status_code == 200 and d.content == b"PK\x03\x04 docx" and d.headers["content-type"] == "application/octet-stream"
    assert d.headers["content-disposition"].startswith("attachment")
    # в списке чатов — подпись вложения, если текста нет
    assert boss.get("/chats").json()["items"][0]["last"]["files"][0]["name"] == "2.png"
    # чужой не видит
    assert other.get(f"/chats/{cid}/files/{photo['id']}").status_code == 404
    # запрещённое и пустое
    bad = drv.call("POST", f"/chats/{cid}/messages/files", files=[("files", ("вирус.exe", b"MZ....", "application/octet-stream"))])
    assert bad.status_code == 422
    assert drv.call("POST", f"/chats/{cid}/messages/files", data={"text": "без файла"}).status_code == 422
    # удалили сообщение — файлы больше не отдаются
    assert drv.call("DELETE", f"/chats/{cid}/messages/{m['id']}").status_code == 200
    assert boss.get(f"/chats/{cid}/files/{photo['id']}").status_code == 404
    assert boss.get(f"/chats/{cid}/messages").json()["items"][0]["files"] == []


def test_voice_messages(world, make_client):
    drv, boss, other = make_client("drv1"), make_client("dir_b"), make_client("drv2")
    phone(drv, boss)
    cid = drv.post("/chats/direct", {"user_id": uid("dir_b")}).json()["id"]
    webm = b"\x1a\x45\xdf\xa3" + b"\x00" * 300                       # начало записи WebM из браузера
    r = drv.call("POST", f"/chats/{cid}/messages/voice", data={"duration_ms": "12400"}, files={"voice": ("voice.webm", webm, "audio/webm")})
    assert r.status_code == 201, r.text
    f = r.json()["files"][0]
    assert f["voice"] is True and f["image"] is False and f["duration_ms"] == 12400 and f["type"] == "audio/webm"
    # собеседник слушает прямо в браузере (не скачивание), чужой — нет
    a = boss.get(f"/chats/{cid}/files/{f['id']}")
    assert a.status_code == 200 and a.headers["content-type"] == "audio/webm" and a.headers["content-disposition"].startswith("inline")
    assert other.get(f"/chats/{cid}/files/{f['id']}").status_code == 404
    assert boss.get("/chats").json()["items"][0]["last"]["files"][0]["voice"] is True
    # не запись голоса — нельзя
    fake = drv.call("POST", f"/chats/{cid}/messages/voice", files={"voice": ("voice.webm", b"<html>hi</html>", "audio/webm")})
    assert fake.status_code == 422


def test_profile_name_phone_avatar(world, make_client):
    from tests.test_dossier import png
    drv, boss = make_client("drv1"), make_client("dir_b")
    me = uid("drv1")
    cid = drv.post("/chats/direct", {"user_id": uid("dir_b")}).json()["id"]
    # без телефона не отправить
    r = drv.post(f"/chats/{cid}/messages", {"text": "привет"})
    assert r.status_code == 422 and r.json()["code"] == "phone_required"
    assert drv.call("PUT", "/chats/me/profile", json={"display_name": "Антон с КАМАЗа", "phone": ""}).status_code == 422
    assert drv.call("PUT", "/chats/me/profile", json={"display_name": "Антон", "phone": "12345"}).status_code == 422
    ok = drv.call("PUT", "/chats/me/profile", json={"display_name": "Антон с КАМАЗа", "phone": "+7 913 123-45-67"})
    assert ok.status_code == 200 and ok.json()["name"] == "Антон с КАМАЗа"
    assert drv.post(f"/chats/{cid}/messages", {"text": "привет"}).status_code == 201
    # собеседник видит новое имя и телефон
    assert boss.get("/chats").json()["items"][0]["title"] == "Антон с КАМАЗа"
    head = boss.get(f"/chats/{cid}").json()
    assert head["phone"] == "+7 913 123-45-67" and head["can_write"] is True
    # аватар
    a = drv.call("POST", "/chats/me/avatar", files={"file": ("me.png", png(), "image/png")})
    assert a.status_code == 200 and a.json()["avatar"] is True
    assert boss.get(f"/chats/avatar/{me}").status_code == 200
    assert boss.get("/chats").json()["items"][0]["avatar_user_id"] == me
    assert drv.call("DELETE", "/chats/me/avatar").json()["avatar"] is False
    assert boss.get(f"/chats/avatar/{me}").status_code == 404
    # телефон из карточки сотрудника засчитывается без профиля
    from app.models import Employee
    with session_factory()() as db:
        db.get(Employee, world.d2).phone = "+7 999 111-22-33"
        db.commit()
    assert make_client("drv2").get("/chats/me/profile").json()["phone"] == "+7 999 111-22-33"


def test_quick_actions_are_personal(world, make_client):
    d, m = make_client("dir_a"), make_client("mech_a")
    assert d.get("/chats/me/quick-actions").json()["items"] is None              # пока не выбирал — стоят кнопки по умолчанию
    assert d.call("PUT", "/chats/me/quick-actions", json={"items": ["chats", "bill", "chats", "BAD!"]}).json()["items"] == ["chats", "bill"]
    assert d.get("/chats/me/quick-actions").json()["items"] == ["chats", "bill"]
    assert m.get("/chats/me/quick-actions").json()["items"] is None


def test_group_info_members_media_and_owner_rights(world, make_client):
    """«Информация о чате», как в Telegram: участники с должностью и создателем, вложения по видам, создатель переименовывает и убирает людей."""
    from tests.test_dossier import png
    d, drv, mech = make_client("dir_a"), make_client("drv1"), make_client("mech_a")
    phone(d, drv, mech)
    cid = d.post("/chats/group", {"title": "Ремонт", "user_ids": [uid("drv1"), uid("mech_a")]}).json()["id"]
    h = drv.get(f"/chats/{cid}").json()
    assert h["created_by"] and h["created_at"] and h["can_manage"] is False
    assert h["members"][0]["user_id"] == uid("dir_a") and h["members"][0]["owner"] is True        # создатель первым
    assert h["members"][1]["me"] is True and all(m["joined_at"] for m in h["members"]) and all("position" in m for m in h["members"])
    assert d.get(f"/chats/{cid}").json()["can_manage"] is True

    files = [("files", ("фото.png", png(), "image/png")), ("files", ("акт.docx", b"PK\x03\x04 docx", "application/octet-stream"))]
    assert drv.call("POST", f"/chats/{cid}/messages/files", data={"text": "акт"}, files=files).status_code == 201
    webm = b"\x1a\x45\xdf\xa3" + b"\x00" * 300
    assert mech.call("POST", f"/chats/{cid}/messages/voice", data={"duration_ms": "3000"}, files={"voice": ("v.webm", webm, "audio/webm")}).status_code == 201
    assert [x["name"] for x in d.get(f"/chats/{cid}/media", params={"kind": "photo"}).json()["items"]] == ["фото.png"]
    assert [x["name"] for x in d.get(f"/chats/{cid}/media", params={"kind": "file"}).json()["items"]] == ["акт.docx"]
    voice = d.get(f"/chats/{cid}/media", params={"kind": "voice"}).json()["items"]
    assert len(voice) == 1 and voice[0]["duration_ms"] == 3000 and voice[0]["author"]
    assert d.get(f"/chats/{cid}/media", params={"kind": "x"}).status_code == 422
    assert make_client("drv2").get(f"/chats/{cid}/media").status_code == 404

    # переименовать и убрать участника — только создатель
    assert drv.call("PUT", f"/chats/{cid}", json={"title": "Моё"}).status_code == 403
    assert d.call("PUT", f"/chats/{cid}", json={"title": "  "}).status_code == 422
    assert d.call("PUT", f"/chats/{cid}", json={"title": "Ремонт КАМАЗов"}).json()["title"] == "Ремонт КАМАЗов"
    assert drv.call("DELETE", f"/chats/{cid}/members/{uid('mech_a')}").status_code == 403
    assert d.call("DELETE", f"/chats/{cid}/members/{uid('dir_a')}").status_code == 422
    assert d.call("DELETE", f"/chats/{cid}/members/{uid('mech_a')}").status_code == 200
    assert mech.get(f"/chats/{cid}").status_code == 404
    assert d.call("DELETE", f"/chats/{cid}/members/{uid('mech_a')}").status_code == 404
    # создатель вышел — управлять может любой оставшийся
    assert d.post(f"/chats/{cid}/leave").status_code == 200
    assert drv.get(f"/chats/{cid}").json()["can_manage"] is True

    direct = drv.post("/chats/direct", {"user_id": uid("dir_a")}).json()["id"]
    assert drv.call("PUT", f"/chats/{direct}", json={"title": "x"}).status_code == 422


def test_author_avatar_group_photo_and_pins(world, make_client):
    """Кто пишет (есть ли аватар у автора), фото общего чата (ставит создатель, видят участники), закреплённые чаты — у каждого свои."""
    from tests.test_dossier import png
    d, drv, mech = make_client("dir_a"), make_client("drv1"), make_client("mech_a")
    phone(d, drv, mech)
    assert drv.call("POST", "/chats/me/avatar", files={"file": ("me.png", png(), "image/png")}).status_code == 200
    cid = d.post("/chats/group", {"title": "Ремонт", "user_ids": [uid("drv1"), uid("mech_a")]}).json()["id"]
    drv.post(f"/chats/{cid}/messages", {"text": "Машина готова"})
    mech.post(f"/chats/{cid}/messages", {"text": "Принял"})
    got = {m["text"]: m["author_avatar"] for m in d.get(f"/chats/{cid}/messages").json()["items"]}
    assert got == {"Машина готова": True, "Принял": False}

    # фото чата: участник без прав не ставит, создатель ставит, чужой не видит
    pic = {"file": ("g.png", png((0, 120, 200)), "image/png")}
    assert drv.call("POST", f"/chats/{cid}/avatar", files=pic).status_code == 403
    fid = d.call("POST", f"/chats/{cid}/avatar", files=pic).json()["group_avatar"]
    assert fid and drv.get(f"/chats/{cid}").json()["group_avatar"] == fid
    assert drv.get("/chats").json()["items"][0]["group_avatar"] == fid
    assert drv.call("GET", f"/chats/{cid}/avatar").status_code == 200
    assert make_client("drv2").call("GET", f"/chats/{cid}/avatar").status_code == 404
    assert d.call("POST", f"/chats/{cid}/avatar", files={"file": ("x.txt", b"hello", "text/plain")}).status_code == 422
    assert d.call("DELETE", f"/chats/{cid}/avatar").json()["group_avatar"] is None
    assert drv.call("GET", f"/chats/{cid}/avatar").status_code == 404
    direct = drv.post("/chats/direct", {"user_id": uid("dir_a")}).json()["id"]
    assert drv.call("POST", f"/chats/{direct}/avatar", files=pic).status_code == 422

    # закрепление: закреплённый чат сверху, даже если в другом написали позже; у второго участника порядок свой
    drv.post(f"/chats/{direct}/messages", {"text": "позже"})
    assert [c["id"] for c in drv.get("/chats").json()["items"]][:2] == [direct, cid]
    assert drv.call("PUT", f"/chats/{cid}/pin", json={"pinned": True}).json() == {"pinned": True}
    items = drv.get("/chats").json()["items"]
    assert [c["id"] for c in items][:2] == [cid, direct] and items[0]["pinned"] is True and items[1]["pinned"] is False
    assert drv.get(f"/chats/{cid}").json()["pinned"] is True
    assert d.get(f"/chats/{cid}").json()["pinned"] is False
    assert [c["id"] for c in d.get("/chats").json()["items"]][0] == direct
    assert drv.call("PUT", f"/chats/{cid}/pin", json={"pinned": False}).json() == {"pinned": False}
    assert [c["id"] for c in drv.get("/chats").json()["items"]][:2] == [direct, cid]
    assert make_client("drv2").call("PUT", f"/chats/{cid}/pin", json={"pinned": True}).status_code == 404
