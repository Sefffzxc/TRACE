"""Idle-session regressions using synthetic staff and an isolated database.

Run from backend: python -m unittest discover -s tests -p test_session_timeout.py
"""
from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch
from uuid import uuid4

os.environ["DATABASE_URL"] = "sqlite+aiosqlite:///:memory:"
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from fastapi import FastAPI
import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

import app.models
from app.api.routers import auth
from app.core.security import decode_token
from app.db.session import Base, get_db
from app.models.staff import Staff, StaffDevice, StaffSession
from app.services import session_timeout


class SessionTimeoutTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.now = datetime.now(timezone.utc)
        for target in (session_timeout, auth):
            clock = patch.object(target, "utcnow", side_effect=lambda: self.now)
            clock.start()
            self.addCleanup(clock.stop)
        self.engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False, autoflush=False)
        async with self.engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with self.sessions() as db:
            person = Staff(
                id=uuid4(), role="super_admin", email="idle@example.com",
                first_name="Synthetic", last_name="Operator", password_hash="synthetic",
                contact_number="09123456789", is_active=True, is_approved=True,
                account_status="approved",
            )
            db.add(person)
            await db.flush()
            device = StaffDevice(staff_id=person.id, device_id="synthetic-browser")
            db.add(device)
            await db.flush()
            self.bundle = await auth._issue_session(db, person, device)

        async def isolated_db():
            async with self.sessions() as db:
                try:
                    yield db
                except Exception:
                    await db.rollback()
                    raise

        application = FastAPI()
        application.include_router(auth.router)
        application.dependency_overrides[get_db] = isolated_db
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=application), base_url="http://testserver")

    async def asyncTearDown(self):
        await self.client.aclose()
        await self.engine.dispose()

    def headers(self, refresh=False):
        token = self.bundle.refresh_token if refresh else self.bundle.access_token
        return {"Authorization": f"Bearer {token}"}

    async def stored_session(self):
        async with self.sessions() as db:
            return (await db.execute(select(StaffSession))).scalar_one()

    def assert_idle(self, response):
        self.assertEqual(response.status_code, 401, response.text)
        self.assertEqual(response.json()["detail"]["code"], "session_idle_timeout")

    async def test_signin_records_activity_and_binds_tokens_to_session(self):
        session = await self.stored_session()
        self.assertEqual(session_timeout.aware(session.last_activity), self.now)
        self.assertEqual(decode_token(self.bundle.access_token)["sid"], str(session.id))
        self.assertEqual(decode_token(self.bundle.refresh_token)["sid"], str(session.id))

    async def test_access_expires_at_exactly_ten_minutes_and_cannot_resume(self):
        self.now += timedelta(seconds=599)
        self.assertEqual((await self.client.get("/api/auth/me", headers=self.headers())).status_code, 200)
        self.now += timedelta(seconds=1)
        self.assert_idle(await self.client.get("/api/auth/me", headers=self.headers()))
        self.assert_idle(await self.client.post("/api/auth/activity", headers=self.headers()))

    async def test_background_requests_do_not_extend_deadline(self):
        initial = (await self.stored_session()).last_activity
        for _ in range(5):
            self.now += timedelta(seconds=100)
            self.assertEqual((await self.client.get("/api/auth/me", headers=self.headers())).status_code, 200)
        self.assertEqual((await self.stored_session()).last_activity, initial)
        self.now += timedelta(seconds=100)
        self.assert_idle(await self.client.get("/api/auth/me", headers=self.headers()))

    async def test_activity_renews_deadline_including_temporary_password_screen(self):
        async with self.sessions() as db:
            person = (await db.execute(select(Staff))).scalar_one()
            person.requires_password_change = True
            await db.commit()
        self.now += timedelta(seconds=599)
        response = await self.client.post("/api/auth/activity", headers=self.headers())
        self.assertEqual(response.status_code, 204, response.text)
        self.assertEqual(session_timeout.aware((await self.stored_session()).last_activity), self.now)
        self.now += timedelta(seconds=599)
        self.assertEqual((await self.client.get("/api/auth/me", headers=self.headers())).status_code, 200)
        self.now += timedelta(seconds=1)
        self.assert_idle(await self.client.get("/api/auth/me", headers=self.headers()))

    async def test_refresh_rotates_tokens_without_extending_inactivity(self):
        initial = (await self.stored_session()).last_activity
        self.now += timedelta(seconds=599)
        response = await self.client.post("/api/auth/refresh", headers=self.headers(refresh=True))
        self.assertEqual(response.status_code, 200, response.text)
        self.assertNotEqual(response.json()["access_token"], self.bundle.access_token)
        self.assertEqual((await self.stored_session()).last_activity, initial)
        # Old tokens cannot fall through the legacy-token compatibility path.
        self.assertEqual((await self.client.get("/api/auth/me", headers=self.headers())).status_code, 401)
        self.now += timedelta(seconds=1)
        headers = {"Authorization": f"Bearer {response.json()['refresh_token']}"}
        self.assert_idle(await self.client.post("/api/auth/refresh", headers=headers))

    async def test_trailing_heartbeat_records_input_time_and_never_moves_backwards(self):
        self.now += timedelta(seconds=100)
        response = await self.client.post("/api/auth/activity", headers=self.headers(), json={"idle_for_ms": 30000})
        self.assertEqual(response.status_code, 204, response.text)
        activity = (await self.stored_session()).last_activity
        self.assertEqual(session_timeout.aware(activity), self.now - timedelta(seconds=30))
        response = await self.client.post("/api/auth/activity", headers=self.headers(), json={"idle_for_ms": 40000})
        self.assertEqual(response.status_code, 204, response.text)
        self.assertEqual((await self.stored_session()).last_activity, activity)
        self.now += timedelta(seconds=570)
        self.assert_idle(await self.client.get("/api/auth/me", headers=self.headers()))

    async def test_expired_refresh_does_not_issue_new_tokens(self):
        self.now += timedelta(minutes=10)
        self.assert_idle(await self.client.post("/api/auth/refresh", headers=self.headers(refresh=True)))
        self.assertEqual((await self.stored_session()).refresh_token, self.bundle.refresh_token)

    async def test_heartbeat_cannot_revive_session_expiring_during_request(self):
        with patch.object(auth, "utcnow", return_value=self.now + timedelta(minutes=10)):
            self.assert_idle(await self.client.post("/api/auth/activity", headers=self.headers()))
        self.assertEqual(session_timeout.aware((await self.stored_session()).last_activity), self.now)

    async def test_logout_revokes_tokens_and_activity_cannot_restore_them(self):
        response = await self.client.post("/api/auth/logout", headers=self.headers())
        self.assertEqual(response.status_code, 204, response.text)
        self.assertFalse((await self.stored_session()).is_active)
        self.assertEqual((await self.client.post("/api/auth/activity", headers=self.headers())).status_code, 401)
        self.assertEqual((await self.client.post("/api/auth/refresh", headers=self.headers(refresh=True))).status_code, 401)


if __name__ == "__main__":
    unittest.main()
