"""The idle limit is separate from JWT expiry and trusted-device lifetime."""
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException

IDLE_TIMEOUT = timedelta(minutes=10)


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def aware(value: datetime) -> datetime:
    # SQLite returns naive values even for timezone-aware model columns.
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


def require_recent_activity(last_activity: datetime | None) -> None:
    if last_activity is None or aware(last_activity) <= utcnow() - IDLE_TIMEOUT:
        raise idle_timeout_error()


def idle_timeout_error() -> HTTPException:
    return HTTPException(
        status_code=401,
        detail={
            "code": "session_idle_timeout",
            "message": "You were logged out after 10 minutes of inactivity. Please sign in again.",
        },
        headers={"WWW-Authenticate": "Bearer"},
    )
