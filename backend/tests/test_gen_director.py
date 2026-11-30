# -*- coding: utf-8 -*-
"""Генеральный директор: видит то же, что исполнительный, кроме «Настроек», ничего не меняет;
в чатах пишет только тем, кого выбрал администратор (и только они видят его)."""
from sqlalchemy import select

from app.db import session_factory
from app.models import Permission, Role, RolePermission, User, UserRole
from app.permissions import SETTINGS_VIEWS

from tests.helpers import _HASH
from tests.test_chats import phone, uid


def gen_director(world) -> int:
    with session_factory()() as db:
        u = User(login="gendir", display_name="Гендир", password_hash=_HASH)
        db.add(u)
        db.flush()
        db.add(UserRole(user_id=u.id, role_id=world.role_ids["gen_director"], legal_entity_id=None))
        db.commit()
        return u.id


def test_gen_director_role_is_read_only(world):
    with session_factory()() as db:
        def codes_of(code):
            role = db.scalar(select(Role).where(Role.code == code))
            return set(db.scalars(select(Permission.code).join(RolePermission, RolePermission.permission_id == Permission.id)
                                  .where(RolePermission.role_id == role.id)))
        gen, director = codes_of("gen_director"), codes_of("director")
    assert gen and gen <= director                                            # только то, что есть у исполнительного
    assert not any(c.split(".", 1)[1] in ("create", "edit", "void", "archive", "approve", "pay", "manage", "close", "correct", "transition", "cancel")
                   for c in gen)
    assert not (gen & SETTINGS_VIEWS) and "menu.manage" not in gen
    assert {"dashboard.view", "vehicles.view", "reports.view", "reports.money", "timesheet.view", "worklog.view", "bills.view"} <= gen


def test_gen_director_can_look_but_not_change(world, make_client):
    gen_director(world)
    g = make_client("gendir")
    assert g.get("/vehicles").status_code == 200 and g.get("/bills").status_code == 200
    assert g.get("/timesheet", params={"legal_entity_id": world.A}).status_code == 200
    assert g.post("/vehicles", {"legal_entity_id": world.A, "type_id": world.type_id, "plate": "Х000ХХ54"}).status_code == 403
    assert g.patch(f"/vehicles/{world.va1}", {"type_id": world.type_id, "plate": "А001АА54"}).status_code == 403
    assert g.get("/users").status_code == 403 and g.get("/audit").status_code == 403


def test_gen_director_writes_only_to_chosen(world, make_client):
    gid = gen_director(world)
    g, admin, drv, boss = make_client("gendir"), make_client("admin"), make_client("drv1"), make_client("dir_a")
    phone(g, drv, boss)
    assert g.get("/chats/people").json()["items"] == []                       # пока администратор никого не выбрал
    assert g.post("/chats/direct", {"user_id": uid("dir_a")}).status_code == 403
    assert boss.post("/chats/direct", {"user_id": gid}).status_code == 403      # и ему не написать
    assert gid not in [p["user_id"] for p in boss.get("/chats/people").json()["items"]]
    # выбирает только администратор
    assert boss.call("PUT", f"/chats/limits/{gid}", json={"user_ids": [uid("dir_a")]}).status_code == 403
    assert admin.call("PUT", f"/chats/limits/{gid}", json={"user_ids": [uid("dir_a")]}).json()["allowed"] == [uid("dir_a")]
    assert [p["user_id"] for p in g.get("/chats/people").json()["items"]] == [uid("dir_a")]
    cid = g.post("/chats/direct", {"user_id": uid("dir_a")}).json()["id"]
    assert g.post(f"/chats/{cid}/messages", {"text": "Добрый день"}).status_code == 201
    assert boss.post(f"/chats/{cid}/messages", {"text": "Здравствуйте"}).status_code == 201
    # общий чат только с разрешёнными
    assert g.post("/chats/group", {"title": "Совещание", "user_ids": [uid("dir_a"), uid("drv1")]}).status_code == 403
    # в общий чат его позвали другие — писать туда, где есть не разрешённые, он не может
    grp = boss.post("/chats/group", {"title": "Все", "user_ids": [gid, uid("drv1")]}).json()["id"]
    assert g.get(f"/chats/{grp}").json()["can_write"] is False
    assert g.post(f"/chats/{grp}/messages", {"text": "?"}).status_code == 403
    assert admin.get(f"/chats/limits/{gid}").json()["limited"] is True
