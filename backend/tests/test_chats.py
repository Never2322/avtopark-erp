# -*- coding: utf-8 -*-
"""Чаты: любой пользователь пишет любому, личный чат один на двоих, непрочитанные, «прочитано», общие чаты, чужой чат не виден."""
from sqlalchemy import select

from app.db import session_factory
from app.models import User


def uid(login: str) -> int:
    with session_factory()() as db:
        return db.scalar(select(User.id).where(User.login == login))


def test_anyone_can_write_to_anyone(world, make_client):
    drv, boss = make_client("drv1"), make_client("dir_b")           # водитель одного юрлица и директор другого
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
    assert d.post("/chats/group", {"title": "", "user_ids": [uid("drv1")]}).status_code == 422
    assert d.post("/chats/group", {"title": "Ремонт", "user_ids": []}).status_code == 422
    cid = d.post("/chats/group", {"title": "Ремонт", "user_ids": [uid("drv1"), uid("mech_a")]}).json()["id"]
    d.post(f"/chats/{cid}/messages", {"text": "Завтра всех на ТО"})
    drv, mech, disp = make_client("drv1"), make_client("mech_a"), make_client("disp_a")
    assert drv.get("/chats").json()["items"][0]["title"] == "Ремонт" and mech.get("/chats/unread").json()["unread"] == 1
    assert disp.get(f"/chats/{cid}").status_code == 404
    assert drv.post(f"/chats/{cid}/members", {"user_ids": [uid("disp_a")]}).json()["added"] == 1
    assert disp.get(f"/chats/{cid}").json()["title"] == "Ремонт" and len(disp.get(f"/chats/{cid}").json()["members"]) == 4
    assert disp.post(f"/chats/{cid}/leave").status_code == 200
    assert disp.get(f"/chats/{cid}/messages").status_code == 404
    direct = d.post("/chats/direct", {"user_id": uid("drv1")}).json()["id"]
    assert d.post(f"/chats/{direct}/members", {"user_ids": [uid("mech_a")]}).status_code == 422
    assert d.post(f"/chats/{direct}/leave").status_code == 422
