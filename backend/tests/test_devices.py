"""Signed-in devices, and changing the email and username."""

import pytest

from models.auth import User, UserSession
from routers import auth as auth_router
from services.sessions import describe_device
from tests.conftest import app
from utils import auth as auth_utils
from fastapi.testclient import TestClient

IPHONE_APP = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148"
WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0 Safari/537.36"


def device(agent):
    browser = TestClient(app, headers={"user-agent": agent})
    assert browser.post("/auth/login", json={"identifier": "user1", "password": "Password123"}).status_code == 200
    return browser


@pytest.fixture
def phone(user):
    return device(IPHONE_APP)


@pytest.fixture
def laptop(user):
    return device(WINDOWS)


@pytest.mark.parametrize("agent, name", [
    (IPHONE_APP, "Fintrack app on iPhone"),
    (WINDOWS, "Chrome on Windows"),
    ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605 (KHTML, like Gecko) Version/26 Safari/605", "Safari on Mac"),
    ("Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537 Chrome/143 Safari/537 Edg/143", "Edge on Windows"),
    ("curl/8", "Unknown device"), (None, "Unknown device"),
])
def test_a_device_is_named_so_you_know_it(agent, name):
    assert describe_device(agent) == name


def test_signing_out_ends_this_device_only(phone, laptop):
    assert phone.post("/auth/logout").status_code == 200
    assert phone.get("/auth/me").status_code == 401
    assert laptop.get("/auth/me").status_code == 200
    assert laptop.post("/auth/refresh").status_code == 200


def test_a_copied_cookie_stops_working_when_its_device_signs_out(phone):
    stolen = dict(phone.cookies)
    phone.post("/auth/logout")
    thief = TestClient(app, cookies=stolen)
    assert thief.get("/auth/me").status_code == 401
    assert thief.post("/auth/refresh").status_code == 401


def test_the_list_names_devices_and_can_sign_one_out(phone, laptop):
    rows = laptop.get("/auth/sessions").json()
    assert {(r["device"], r["current"]) for r in rows} == {("Fintrack app on iPhone", False), ("Chrome on Windows", True)}
    other = next(r for r in rows if not r["current"])
    assert laptop.delete(f"/auth/sessions/{other['id']}").status_code == 204
    assert laptop.delete(f"/auth/sessions/{other['id']}").status_code == 404
    assert phone.get("/auth/me").status_code == 401 and laptop.get("/auth/me").status_code == 200


def test_nobody_can_sign_out_someone_elses_device(phone, db_session):
    other = User(email="b@example.com", username="b", hashed_password="x", is_verified=True)
    db_session.add(other)
    db_session.commit()
    headers = {"Authorization": f"Bearer {auth_utils.create_access_token({'sub': str(other.id)})}"}
    stranger = TestClient(app)
    session_id = phone.get("/auth/sessions").json()[0]["id"]
    assert stranger.get("/auth/sessions", headers=headers).json() == []
    assert stranger.delete(f"/auth/sessions/{session_id}", headers=headers).status_code == 404


def test_sign_out_everywhere_and_a_new_password_end_the_others(phone, laptop):
    assert laptop.post("/auth/change-password", json={"current_password": "Password123", "new_password": "Password456"}).status_code == 200
    assert phone.get("/auth/me").status_code == 401 and laptop.get("/auth/me").status_code == 200
    assert laptop.post("/auth/logout-everywhere").status_code == 200
    assert laptop.get("/auth/me").status_code == 401


def test_a_cookie_from_before_devices_existed_keeps_working_and_gets_one(user, db_session):
    old = {"sub": str(user.id), "sv": 0}
    browser = TestClient(app, cookies={
        "access_token": auth_utils.create_access_token(old), "refresh_token": auth_utils.create_refresh_token(old),
    }, headers={"user-agent": IPHONE_APP})
    assert browser.get("/auth/me").status_code == 200
    assert db_session.query(UserSession).count() == 0
    assert browser.post("/auth/refresh").status_code == 200
    assert browser.post("/auth/refresh").status_code == 200, "the second refresh keeps the same device"
    assert [r.device for r in db_session.query(UserSession).all()] == ["Fintrack app on iPhone"]


def test_a_copy_of_an_old_cookie_ends_with_the_first_sign_out(user):
    old = {"sub": str(user.id), "sv": 0}
    cookies = {"access_token": auth_utils.create_access_token(old), "refresh_token": auth_utils.create_refresh_token(old)}
    mine = TestClient(app, cookies=cookies)
    assert mine.post("/auth/refresh").status_code == 200
    laptop = device(WINDOWS)
    # The copies differ from the new cookies only in naming no device.
    signed_in = laptop.get("/auth/sessions").json()
    ended = next(r for r in signed_in if not r["current"])
    assert laptop.delete(f"/auth/sessions/{ended['id']}").status_code == 204
    thief = TestClient(app, cookies=cookies)
    assert thief.get("/auth/me").status_code == 401
    assert thief.post("/auth/refresh").status_code == 401
    assert laptop.get("/auth/me").status_code == 200


@pytest.fixture
def mail(monkeypatch):
    sent = []
    monkeypatch.setattr(auth_router, "send_email_change", lambda to, token: sent.append((to, token)) or True)
    monkeypatch.setattr(auth_router, "send_email_changed_notice", lambda old, new: sent.append((old, new)))
    return sent


def ask(browser, email, password="Password123"):
    return browser.post("/auth/change-email", json={"new_email": email, "password": password})


def test_the_email_changes_when_the_link_is_opened_and_the_old_address_is_told(phone, mail):
    assert ask(phone, "New@Example.com").status_code == 200
    assert phone.get("/auth/me").json()["email"] == "user@example.com"
    to, token = mail[0]
    assert to == "new@example.com"
    assert phone.get("/auth/verify-email", params={"token": token}).status_code == 400, "only the button changes it"
    assert phone.get("/auth/me").json()["email"] == "user@example.com"
    assert phone.post("/auth/confirm-email", json={"token": token}).status_code == 200
    assert phone.get("/auth/me").json()["email"] == "new@example.com"
    assert mail[1] == ("user@example.com", "new@example.com")
    assert phone.post("/auth/confirm-email", json={"token": token}).status_code == 200, "opening it twice is harmless"


def test_an_older_email_link_cannot_undo_a_newer_one(phone, mail):
    ask(phone, "first@example.com")
    ask(phone, "second@example.com")
    assert phone.post("/auth/confirm-email", json={"token": mail[1][1]}).status_code == 200
    assert phone.post("/auth/confirm-email", json={"token": mail[0][1]}).status_code == 400
    assert phone.get("/auth/me").json()["email"] == "second@example.com"


def test_an_email_change_needs_the_password_a_free_address_and_working_mail(phone, mail, db_session, monkeypatch):
    db_session.add(User(email="taken@example.com", username="t", hashed_password="x"))
    db_session.commit()
    assert ask(phone, "new@example.com", "wrong").status_code == 400
    assert ask(phone, "TAKEN@example.com").status_code == 400
    assert ask(phone, "user@example.com").status_code == 400
    monkeypatch.setattr(auth_router, "send_email_change", lambda *a: False)
    assert ask(phone, "new@example.com").status_code == 503
    assert mail == []


def test_the_username_can_change_unless_taken(phone, db_session):
    db_session.add(User(email="t@example.com", username="taken", hashed_password="x"))
    db_session.commit()
    assert phone.patch("/auth/username", json={"username": " fresh "}).json()["username"] == "fresh"
    assert phone.patch("/auth/username", json={"username": "taken"}).status_code == 400
    assert phone.patch("/auth/username", json={"username": "a@b"}).status_code == 422
    assert phone.patch("/auth/username", json={"username": "  "}).status_code == 422
