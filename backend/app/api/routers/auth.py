"""Authentication: registration, login, 2FA, refresh, logout, password reset.

The flow mirrors the school's policy:

    register  →  pending  →  admin approves  →  can sign in
    sign in   →  unknown device?  →  6-digit OTP  →  device trusted for 90 days
    5 wrong passwords  →  timed lockout (5 / 15 / 60 min)  →  permanent lock
"""
from __future__ import annotations

import uuid
import math
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Request, status
from sqlalchemy import case, func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import (
    _staff_from_token,
    get_current_user,
    get_user_from_refresh_token,
    limit_login,
    limit_otp,
    limit_password_reset,
    limit_register,
    require_account_access,
    require_temporary_password_session,
)
from app.core.config import settings
from app.core.security import (
    create_access_token,
    create_refresh_token,
    generate_otp,
    generate_reset_token,
    required_password_proof,
    async_get_password_hash,
    async_verify_password,
)
from app.db.session import get_db
from app.models.schools import SCHOOL_APPROVED, School
from app.models.staff import (
    ROLE_ADMIN,
    ROLE_TEACHER,
    STATUS_APPROVED,
    STATUS_PENDING,
    STATUS_REJECTED,
    OTPCode,
    PasswordReset,
    Staff,
    StaffDevice,
    StaffSession,
)
from app.schemas.staff import (
    ForgotPasswordRequest,
    OTPVerifyRequest,
    ResetPasswordRequest,
    StaffLoginRequest,
    StaffRegisterRequest,
    StaffResponse,
    SessionActivityRequest,
    TokenResponse,
    VerifyResetOTPRequest,
)
from app.services.audit import Action, client_ip, log_event
from app.services.applications import application_eligible, record_application_event
from app.services.email import EmailDeliveryError, log_otp_code, send_otp_email
from app.services.captcha import verify_captcha
from app.services.login_captcha import login_risk
from app.services.email_identity import canonical_email, lock_email_identity
from app.services.registration_email import check_proof, consume_proof
from app.services.contact_numbers import ensure_contact_available
from app.schemas.validation import format_school_name
from app.services.session_timeout import IDLE_TIMEOUT, idle_timeout_error, require_recent_activity, utcnow

router = APIRouter(tags=["Authentication"])


def _login_ip(request: Request) -> str:
    # Uvicorn accepts proxy headers only from the trusted local Caddy proxy.
    # Do not use arbitrary request headers as an anti-abuse identity.
    return request.client.host if request.client else "unknown"


def _needs_login_captcha(request: Request, staff: Staff | None) -> bool:
    return settings.CAPTCHA_ENABLED and (
        login_risk.requires_captcha(_login_ip(request), settings.CAPTCHA_LOGIN_THRESHOLD)
        or bool(staff and (
            (staff.login_attempts or 0) >= settings.CAPTCHA_LOGIN_THRESHOLD
            or (staff.lockout_count or 0) > 0
        ))
    )


def _login_failure(request, staff, message, status_code=401):
    detail = message
    if settings.CAPTCHA_ENABLED:
        detail = {"code": "invalid_credentials", "message": message,
                  "captcha_required": _needs_login_captcha(request, staff)}
    return HTTPException(status_code=status_code, detail=detail)


@router.get("/api/auth/captcha-config")
async def captcha_config():
    """Public widget settings; the private verification key is never returned."""
    if settings.CAPTCHA_ENABLED and not (
        settings.TURNSTILE_SITE_KEY.strip() and settings.TURNSTILE_SECRET_KEY.strip()
        and any(host.strip() for host in settings.TURNSTILE_ALLOWED_HOSTNAMES.split(","))
    ):
        raise HTTPException(status_code=503, detail="Security verification is unavailable. Please try again later.")
    return {"enabled": settings.CAPTCHA_ENABLED,
            "site_key": settings.TURNSTILE_SITE_KEY.strip() if settings.CAPTCHA_ENABLED else None}


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _aware(value: datetime | None) -> datetime | None:
    """SQLite gives back naive datetimes; normalise them to UTC."""
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


def _credential_snapshot(staff: Staff) -> tuple:
    """Reject work started before an email/password/account-state change."""
    return (staff.email, staff.password_hash, staff.role, staff.school_id,
            _aware(staff.updated_at))


async def _lock_auth_staff(db: AsyncSession, staff_id) -> Staff | None:
    # Other privileged flows lock schools before staff. Authentication only
    # reads school state, and must never acquire a school row lock afterwards.
    return await db.scalar(select(Staff).where(Staff.id == staff_id)
                           .with_for_update().execution_options(populate_existing=True))


async def _fresh_account_access(staff: Staff, db: AsyncSession) -> None:
    if staff.school_id is not None:
        await db.scalar(select(School).where(School.school_id == staff.school_id)
                        .execution_options(populate_existing=True))
    await require_account_access(staff, db)


def _check_login_lock(staff: Staff) -> None:
    if staff.permanent_lock:
        raise HTTPException(403, detail="This account is permanently locked after repeated failed sign-ins. Please contact your administrator.")
    locked_until = _aware(staff.locked_until)
    if locked_until and locked_until > _now():
        seconds = max(1, math.ceil((locked_until - _now()).total_seconds()))
        raise HTTPException(401, detail=f"Account temporarily locked. Try again in {math.ceil(seconds / 60)} minute(s).",
                            headers={"Retry-After": str(seconds)})


def _token_bundle(staff: Staff, session_id: uuid.UUID | None = None) -> tuple[str, str, datetime]:
    claims = {"sub": str(staff.id)}
    if session_id is not None:
        claims["sid"] = str(session_id)
    if staff.requires_password_change:
        claims["password_change_proof"] = required_password_proof(staff.id, staff.password_hash)
    access = create_access_token({**claims, "role": staff.role})
    refresh = create_refresh_token(claims)
    expires = _now() + timedelta(minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES)
    return access, refresh, expires


async def _issue_session(
    db: AsyncSession, staff: Staff, device: StaffDevice
) -> TokenResponse:
    session_id = uuid.uuid4()
    access, refresh, expires = _token_bundle(staff, session_id)
    db.add(
        StaffSession(
            id=session_id,
            staff_id=staff.id,
            device_id=device.id,
            access_token=access,
            refresh_token=refresh,
            expires_at=expires,
            last_activity=utcnow(),
        )
    )
    staff.last_login_at = _now()
    await db.commit()
    await db.refresh(staff)
    return TokenResponse(
        access_token=access,
        refresh_token=refresh,
        expires_in=settings.ACCESS_TOKEN_EXPIRE_MINUTES * 60,
        requires_password_change=staff.requires_password_change,
        user_id=str(staff.id),
        user=StaffResponse.model_validate(staff),
    )


# ══════════════════════════════════════════════════════════════════════════════
# Registration
# ══════════════════════════════════════════════════════════════════════════════
@router.post(
    "/api/auth/register",
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(limit_register)],
)
async def register(
    payload: StaffRegisterRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    """Create a teacher account inside an existing school.

    It stays *pending* until that school's own administrator approves it.

    There is no bootstrap here any more. This used to make the very first
    person to register an approved administrator, which was reasonable when the
    system served one school: somebody had to be able to approve everyone else.
    With many schools sharing one deployment it would have handed control of
    the whole system to whoever signed up first. The system operator is now
    created from the command line (`python seed.py --create-superadmin`), and a
    school's first administrator is created with the school itself at
    `POST /api/schools/register`.
    """
    email = canonical_email(payload.email)
    await check_proof(db, payload.email_verification_token, email=email, kind="teacher")
    await db.commit()
    # Verified applicants can wait for bcrypt without occupying a DB connection.
    password_hash = await async_get_password_hash(payload.password)
    await consume_proof(db, payload.email_verification_token, email=email, kind="teacher")
    await lock_email_identity(db, email)

    # The school must exist and be approved. A pending or suspended school
    # cannot take on staff, and an unapproved one is not visible in the
    # directory the sign-up form reads from in the first place.
    school = await db.scalar(select(School).where(
        School.school_id == payload.school_id,
    ).with_for_update())
    if school is None or school.status != SCHOOL_APPROVED:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Please choose a school from the list.",
        )

    if await db.scalar(select(Staff.id).where(func.lower(Staff.email) == email).limit(1)) is not None:
        raise HTTPException(409, detail="An account with that email address already exists.")

    await ensure_contact_available(db, payload.contact_number)

    staff = Staff(
        school_id=school.school_id,
        email=email,
        password_hash=password_hash,
        first_name=payload.first_name.strip(),
        middle_name=(payload.middle_name or "").strip() or None,
        last_name=payload.last_name.strip(),
        contact_number=payload.contact_number.strip(),
        role=ROLE_TEACHER,
        employee_no=payload.employee_no,
        department=payload.department,
        account_status=STATUS_PENDING,
        is_approved=False,
    )
    db.add(staff)
    try:
        await db.flush()
        await record_application_event(
            db, staff, "submitted", None, STATUS_PENDING, actor_id=None,
        )
        await log_event(
            db,
            Action.REGISTER,
            target_user_id=staff.id,
            detail=f"teacher at {school.name} (#{school.school_id})",
            request=request,
        )
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raise HTTPException(409, detail="That email or employee number is already in use. Please review your registration.") from None

    return {
        "message": (
            f"Registration received. An administrator at {school.name} will "
            "review your account shortly."
        ),
        "user_id": str(staff.id),
        "school_id": school.school_id,
        "school_name": format_school_name(school.name),
        "account_status": staff.account_status,
        "is_approved": staff.is_approved,
    }


# ══════════════════════════════════════════════════════════════════════════════
# Login
# ══════════════════════════════════════════════════════════════════════════════
@router.post(
    "/api/auth/login",
    response_model=TokenResponse,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(limit_login)],
)
async def login(
    payload: StaffLoginRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(
        select(Staff).where(Staff.email == str(payload.email).lower())
    )
    staff = result.scalar_one_or_none()
    captcha_required = _needs_login_captcha(request, staff) or bool(payload.captcha_token)
    staff_id = staff.id if staff is not None else None
    snapshot = _credential_snapshot(staff) if staff is not None else None
    password_hash = staff.password_hash if staff is not None else None
    # Neither Turnstile nor bcrypt should occupy a database pool connection.
    await db.commit()
    if captcha_required:
        await verify_captcha(payload.captcha_token, action="login")

    # Same message whether the email exists or not, so accounts cannot be
    # enumerated from the login form.
    if staff is None:
        if settings.CAPTCHA_ENABLED:
            login_risk.record_failure(_login_ip(request))
        raise _login_failure(request, staff, "Invalid email or password.")

    _check_login_lock(staff)
    password_valid = await async_verify_password(payload.password, password_hash)
    staff = await _lock_auth_staff(db, staff_id)
    if staff is None or _credential_snapshot(staff) != snapshot:
        raise _login_failure(request, staff, "Invalid email or password.")
    _check_login_lock(staff)

    # ── wrong password ────────────────────────────────────────────────────────
    if not password_valid:
        if settings.CAPTCHA_ENABLED:
            login_risk.record_failure(_login_ip(request))
        staff.login_attempts = (staff.login_attempts or 0) + 1

        if staff.login_attempts >= settings.MAX_LOGIN_ATTEMPTS:
            staff.lockout_count = (staff.lockout_count or 0) + 1
            staff.login_attempts = 0

            if staff.lockout_count >= settings.MAX_LOCKOUTS:
                staff.permanent_lock = True
                staff.locked_until = None
                await log_event(
                    db, Action.ACCOUNT_PERM_LOCK, target_user_id=staff.id, request=request
                )
                await db.commit()
                raise HTTPException(
                    status_code=403,
                    detail="This account is permanently locked after repeated failed "
                    "sign-ins. Please contact your administrator.",
                )

            ladder = settings.lockout_ladder
            minutes = ladder[min(staff.lockout_count - 1, len(ladder) - 1)]
            staff.locked_until = _now() + timedelta(minutes=minutes)
            await log_event(
                db,
                Action.ACCOUNT_LOCKED,
                target_user_id=staff.id,
                detail=f"minutes={minutes} tier={staff.lockout_count}",
                request=request,
            )
            await db.commit()
            raise HTTPException(
                status_code=401,
                detail=f"Too many failed attempts. Account locked for {minutes} minute(s) "
                f"(lockout {staff.lockout_count} of {settings.MAX_LOCKOUTS}).",
                headers={"Retry-After": str(minutes * 60)},
            )

        await log_event(
            db,
            Action.LOGIN_FAILED,
            target_user_id=staff.id,
            detail=f"attempts={staff.login_attempts}",
            request=request,
        )
        await db.commit()
        left = settings.MAX_LOGIN_ATTEMPTS - staff.login_attempts
        raise _login_failure(request, staff,
            "Invalid email or password." if settings.CAPTCHA_ENABLED else
            f"Invalid email or password. {left} attempt(s) left before lockout.")

    # ── correct password — clear the lockout ladder ───────────────────────────
    # Only disclose decisions/reasons after the password proves identity.
    try:
        await _fresh_account_access(staff, db)
    except HTTPException as denial:
        if denial.status_code == 403 and staff.account_status == STATUS_REJECTED:
            school = await db.get(School, staff.school_id) if staff.school_id is not None else None
            if application_eligible(staff, school):
                raise HTTPException(status_code=403, detail={
                    "code": "application_rejected", "message": denial.detail,
                    "can_resubmit": True,
                }) from None
        raise
    staff.login_attempts = 0
    staff.locked_until = None
    staff.lockout_count = 0

    # ── known device? ─────────────────────────────────────────────────────────
    device_result = await db.execute(
        select(StaffDevice).where(
            StaffDevice.staff_id == staff.id,
            StaffDevice.device_id == payload.device_id,
        )
    )
    device = device_result.scalar_one_or_none()

    requires_2fa = device is None or not device.is_trusted
    if device is not None and device.last_2fa_verified is not None:
        days = (_now() - _aware(device.last_2fa_verified)).days
        if days >= settings.TWO_FACTOR_DAYS_INTERVAL:
            requires_2fa = True

    if requires_2fa:
        code = generate_otp()
        # Release the read connection (and save successful-password counters)
        # before waiting on an external email service. A group signing in must
        # not occupy the whole database pool while OTP emails are delivered.
        await db.commit()
        snapshot = _credential_snapshot(staff)
        delivery_email = staff.email
        try:
            await send_otp_email(delivery_email, code, purpose="login")
        except EmailDeliveryError:
            # Nothing usable is issued when the provider rejects delivery.
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="We couldn't send your verification email. Please try again "
                       "later or contact your administrator.",
            ) from None
        staff = await _lock_auth_staff(db, staff_id)
        if staff is None or _credential_snapshot(staff) != snapshot:
            raise _login_failure(request, staff, "Account details changed. Please sign in again.")
        _check_login_lock(staff)
        await _fresh_account_access(staff, db)
        db.add(
            OTPCode(
                staff_id=staff.id,
                code=code,
                purpose="login",
                expires_at=_now() + timedelta(minutes=settings.OTP_EXPIRY_MINUTES),
            )
        )
        await log_event(
            db, Action.OTP_ISSUED, target_user_id=staff.id, detail="login", request=request
        )
        await db.commit()
        log_otp_code(staff.email, code, purpose="login")
        return TokenResponse(
            requires_2fa=True,
            user_id=str(staff.id),
            debug_otp=code if settings.DEBUG_OTP else None,
        )

    device.ip_address = client_ip(request)
    device.device_name = payload.device_name or device.device_name
    await log_event(
        db, Action.LOGIN_SUCCESS, actor_id=staff.id, detail="trusted device", request=request
    )
    return await _issue_session(db, staff, device)


# ══════════════════════════════════════════════════════════════════════════════
# 2FA verification
# ══════════════════════════════════════════════════════════════════════════════
@router.post(
    "/api/auth/verify-otp",
    response_model=TokenResponse,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(limit_otp)],
)
async def verify_otp(
    payload: OTPVerifyRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    staff = await _lock_auth_staff(db, payload.user_id)
    if staff is None:
        raise HTTPException(status_code=404, detail="Account not found.")

    otp = (
        await db.execute(
            select(OTPCode)
            .where(
                OTPCode.staff_id == payload.user_id,
                OTPCode.purpose == "login",
                OTPCode.is_used.is_(False),
            )
            .order_by(OTPCode.created_at.desc())
            .with_for_update().execution_options(populate_existing=True)
        )
    ).scalars().first()

    if otp is None:
        raise HTTPException(
            status_code=400, detail="No active code. Please sign in again to get a new one."
        )
    if _aware(otp.expires_at) <= _now():
        raise HTTPException(
            status_code=400, detail="That code has expired. Please request a new one."
        )
    if otp.attempts >= settings.OTP_MAX_ATTEMPTS:
        otp.is_used = True
        await db.commit()
        raise HTTPException(
            status_code=429, detail="Too many incorrect codes. Please sign in again."
        )

    if otp.code != payload.code:
        otp.attempts += 1
        await log_event(
            db, Action.OTP_FAILED, target_user_id=staff.id, request=request
        )
        await db.commit()
        left = settings.OTP_MAX_ATTEMPTS - otp.attempts
        raise HTTPException(
            status_code=400, detail=f"Incorrect code. {left} attempt(s) remaining."
        )

    # A decision may have changed after this code was issued.
    await _fresh_account_access(staff, db)
    _check_login_lock(staff)
    otp.is_used = True

    device = (
        await db.execute(
            select(StaffDevice).where(
                StaffDevice.staff_id == staff.id,
                StaffDevice.device_id == payload.device_id,
            )
        )
    ).scalar_one_or_none()

    if device is None:
        device = StaffDevice(
            staff_id=staff.id,
            device_id=payload.device_id,
            device_name=payload.device_name,
            ip_address=client_ip(request),
            user_agent=request.headers.get("user-agent"),
            is_trusted=True,
            last_2fa_verified=_now(),
        )
        db.add(device)
        await db.flush()
    else:
        device.is_trusted = True
        device.last_2fa_verified = _now()
        device.ip_address = client_ip(request)

    await log_event(db, Action.OTP_VERIFIED, actor_id=staff.id, request=request)
    await log_event(db, Action.LOGIN_SUCCESS, actor_id=staff.id, detail="after 2FA")
    return await _issue_session(db, staff, device)


# ══════════════════════════════════════════════════════════════════════════════
# Refresh / logout
# ══════════════════════════════════════════════════════════════════════════════
@router.post("/api/auth/refresh", response_model=TokenResponse)
async def refresh_session(
    request: Request,
    staff: Staff = Depends(get_user_from_refresh_token),
    db: AsyncSession = Depends(get_db),
):
    staff = await _lock_auth_staff(db, staff.id)
    if staff is None:
        raise HTTPException(401, detail="Account no longer exists.")
    token = request.headers.get("authorization", "").partition(" ")[2]
    await _staff_from_token(token, db, "refresh")
    await _fresh_account_access(staff, db)
    require_temporary_password_session(staff, token)
    session = (
        await db.execute(
            select(StaffSession)
            .where(StaffSession.staff_id == staff.id, StaffSession.refresh_token == token,
                   StaffSession.is_active.is_(True))
            .with_for_update().execution_options(populate_existing=True)
        )
    ).scalars().first()
    if session is None:
        raise HTTPException(401, detail="This session has ended. Please sign in again.")
    require_recent_activity(session.last_activity or session.created_at)
    access, refresh, expires = _token_bundle(staff, session.id)
    session.access_token = access
    session.refresh_token = refresh
    session.expires_at = expires
    await db.commit()
    return TokenResponse(
        access_token=access,
        refresh_token=refresh,
        expires_in=settings.ACCESS_TOKEN_EXPIRE_MINUTES * 60,
        user_id=str(staff.id),
        user=StaffResponse.model_validate(staff),
    )


@router.post("/api/auth/activity", status_code=status.HTTP_204_NO_CONTENT)
async def record_session_activity(
    request: Request,
    payload: SessionActivityRequest | None = None,
    staff: Staff = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    """Renew a live session after browser input; never revive an expired one."""
    token = request.headers.get("authorization", "").partition(" ")[2]
    now = utcnow()
    activity_at = now - timedelta(milliseconds=payload.idle_for_ms if payload else 0)
    result = await db.execute(
        update(StaffSession)
        .where(
            StaffSession.staff_id == staff.id,
            StaffSession.access_token == token,
            StaffSession.is_active.is_(True),
            StaffSession.last_activity > now - IDLE_TIMEOUT,
        )
        .values(last_activity=case(
            (StaffSession.last_activity < activity_at, activity_at),
            else_=StaffSession.last_activity,
        ))
        .execution_options(synchronize_session=False)
    )
    if result.rowcount != 1:
        raise idle_timeout_error()
    await db.commit()


@router.post("/api/auth/logout", status_code=status.HTTP_204_NO_CONTENT)
async def logout(
    request: Request,
    staff: Staff = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    staff = await _lock_auth_staff(db, staff.id)
    if staff is None:
        raise HTTPException(401, detail="Account no longer exists.")
    token = request.headers.get("authorization", "").partition(" ")[2]
    await _staff_from_token(token, db, "access")
    sessions = (
        await db.execute(
            select(StaffSession).where(
                StaffSession.staff_id == staff.id, StaffSession.is_active.is_(True)
            )
        )
    ).scalars().all()
    for session in sessions:
        session.is_active = False
    await log_event(db, Action.LOGOUT, actor_id=staff.id, request=request)
    await db.commit()


# ══════════════════════════════════════════════════════════════════════════════
# Password reset
# ══════════════════════════════════════════════════════════════════════════════
@router.post(
    "/api/auth/forgot-password",
    status_code=status.HTTP_202_ACCEPTED,
    dependencies=[Depends(limit_password_reset)],
)
async def forgot_password(
    payload: ForgotPasswordRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    """Send a reset code. The reply never reveals whether the email exists."""
    generic = {
        "message": "If that email is registered, a 6-digit reset code has been sent to it."
    }

    staff = (
        await db.execute(select(Staff).where(Staff.email == str(payload.email).lower()))
    ).scalar_one_or_none()
    if staff is None:
        return generic
    staff_id = staff.id
    staff = await _lock_auth_staff(db, staff_id)
    if staff is None or staff.email != str(payload.email).lower():
        return generic
    snapshot = _credential_snapshot(staff)
    record = (
        await db.execute(
            select(PasswordReset)
            .where(PasswordReset.staff_id == staff.id)
            .order_by(PasswordReset.created_at.desc())
            .with_for_update().execution_options(populate_existing=True)
        )
    ).scalars().first()

    now = _now()
    if record is not None and _aware(record.window_start) > now - timedelta(hours=1):
        if record.request_count >= settings.RESET_MAX_REQUESTS_PER_HOUR:
            raise HTTPException(
                status_code=429,
                detail="Too many reset requests. Please try again in an hour.",
            )
    code = generate_otp()
    delivery_email = staff.email
    # Nothing usable is persisted until delivery succeeds. Release staff locks
    # and the connection while the mail provider is processing the message.
    await db.commit()
    try:
        await send_otp_email(delivery_email, code, purpose="password-reset")
    except EmailDeliveryError:
        # Preserve the same public response for known and unknown addresses,
        # including during a provider outage. The email helper logs a safe
        # diagnostic for the operator; the failed OTP is not committed.
        await db.rollback()
        return generic
    staff = await _lock_auth_staff(db, staff_id)
    if staff is None or _credential_snapshot(staff) != snapshot:
        return generic
    record = await db.scalar(select(PasswordReset).where(PasswordReset.staff_id == staff_id)
                             .order_by(PasswordReset.created_at.desc()).limit(1)
                             .with_for_update().execution_options(populate_existing=True))
    now = _now()
    if record is not None and _aware(record.window_start) > now - timedelta(hours=1):
        if record.request_count >= settings.RESET_MAX_REQUESTS_PER_HOUR:
            raise HTTPException(429, detail="Too many reset requests. Please try again in an hour.")
        record.request_count += 1
    else:
        db.add(PasswordReset(staff_id=staff_id, request_count=1, window_start=now))
    db.add(OTPCode(staff_id=staff_id, code=code, purpose="password-reset",
                   expires_at=now + timedelta(minutes=settings.OTP_EXPIRY_MINUTES)))
    await log_event(db, Action.PASSWORD_RESET_REQUESTED, target_user_id=staff_id, request=request)
    await db.commit()
    log_otp_code(staff.email, code, purpose="password-reset")

    response = dict(generic)
    if settings.DEBUG_OTP:
        response["debug_otp"] = code
    return response


@router.post("/api/auth/verify-reset-otp", dependencies=[Depends(limit_otp)])
async def verify_reset_otp(
    payload: VerifyResetOTPRequest, db: AsyncSession = Depends(get_db)
):
    """Exchange a valid reset code for a short-lived reset token."""
    staff = (
        await db.execute(select(Staff).where(Staff.email == str(payload.email).lower()))
    ).scalar_one_or_none()
    if staff is None:
        raise HTTPException(status_code=400, detail="Invalid or expired code.")
    staff = await _lock_auth_staff(db, staff.id)
    if staff is None or staff.email != str(payload.email).lower():
        raise HTTPException(status_code=400, detail="Invalid or expired code.")

    otp = (
        await db.execute(
            select(OTPCode)
            .where(
                OTPCode.staff_id == staff.id,
                OTPCode.purpose == "password-reset",
                OTPCode.is_used.is_(False),
            )
            .order_by(OTPCode.created_at.desc())
            .with_for_update().execution_options(populate_existing=True)
        )
    ).scalars().first()

    if otp is None or _aware(otp.expires_at) <= _now():
        raise HTTPException(status_code=400, detail="Invalid or expired code.")
    if otp.attempts >= settings.OTP_MAX_ATTEMPTS:
        otp.is_used = True
        await db.commit()
        raise HTTPException(status_code=400, detail="Invalid or expired code.")
    if otp.code != payload.code:
        otp.attempts += 1
        if otp.attempts >= settings.OTP_MAX_ATTEMPTS:
            otp.is_used = True
        await db.commit()
        raise HTTPException(status_code=400, detail="Invalid or expired code.")

    otp.is_used = True
    token = generate_reset_token()
    record = PasswordReset(
        staff_id=staff.id,
        reset_token=token,
        token_expires=_now() + timedelta(minutes=settings.RESET_TOKEN_EXPIRE_MINUTES),
    )
    db.add(record)
    await db.commit()
    return {
        "token": token,
        "expires_in": settings.RESET_TOKEN_EXPIRE_MINUTES * 60,
        "message": "Code verified. You may now set a new password.",
    }


@router.post("/api/auth/reset-password")
async def reset_password(
    payload: ResetPasswordRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    record = (
        await db.execute(
            select(PasswordReset).where(PasswordReset.reset_token == payload.token)
        )
    ).scalar_one_or_none()

    if (
        record is None
        or record.used_at is not None
        or record.token_expires is None
        or _aware(record.token_expires) < _now()
    ):
        raise HTTPException(
            status_code=400,
            detail="This reset link has expired. Please start the reset again.",
        )

    staff = (
        await db.execute(select(Staff).where(Staff.id == record.staff_id))
    ).scalar_one_or_none()
    if staff is None:
        raise HTTPException(status_code=404, detail="Account not found.")
    staff_id, reset_id = staff.id, record.id
    snapshot = _credential_snapshot(staff)
    password_hash = staff.password_hash
    await db.commit()
    if await async_verify_password(payload.new_password, password_hash):
        raise HTTPException(
            status_code=400,
            detail="Your new password must be different from the current one.",
        )

    new_password_hash = await async_get_password_hash(payload.new_password)
    staff = await _lock_auth_staff(db, staff_id)
    record = await db.scalar(select(PasswordReset).where(PasswordReset.id == reset_id)
                             .with_for_update().execution_options(populate_existing=True))
    if (staff is None or _credential_snapshot(staff) != snapshot or record is None
            or record.used_at is not None or record.reset_token != payload.token
            or record.token_expires is None or _aware(record.token_expires) <= _now()):
        raise HTTPException(400, detail="This reset link has expired. Please start the reset again.")
    staff.password_hash = new_password_hash
    staff.requires_password_change = False
    staff.login_attempts = 0
    staff.locked_until = None
    staff.lockout_count = 0
    staff.permanent_lock = False
    record.used_at = _now()
    record.reset_token = None

    await log_event(
        db, Action.PASSWORD_RESET_COMPLETED, target_user_id=staff.id, request=request
    )
    await db.commit()
    return {"message": "Password updated. You can now sign in with your new password."}


# ══════════════════════════════════════════════════════════════════════════════
# Convenience
# ══════════════════════════════════════════════════════════════════════════════
@router.get("/api/auth/me", response_model=StaffResponse)
async def whoami(staff: Staff = Depends(get_current_user)):
    return StaffResponse.model_validate(staff)
