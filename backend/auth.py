"""
Authentication: JWT tokens, password hashing, teacher/admin/student login.
"""
import logging
import os
import secrets
from datetime import datetime, timedelta, timezone
from typing import Optional

from jose import JWTError, jwt
from passlib.context import CryptContext

logger = logging.getLogger(__name__)

_RAW_SECRET_KEY = (os.getenv("SECRET_KEY") or "").strip()
if _RAW_SECRET_KEY:
    SECRET_KEY = _RAW_SECRET_KEY
else:
    logger.warning(
        "SECRET_KEY is not set; using an ephemeral secret key for this process."
    )
    SECRET_KEY = secrets.token_urlsafe(32)

ALGORITHM = "HS256"


def _parse_int_env(name: str, default: int, minimum: int = 1) -> int:
    raw = (os.getenv(name) or "").strip()
    if not raw:
        return default
    try:
        val = int(raw)
        return val if val >= minimum else default
    except ValueError:
        return default


ACCESS_TOKEN_EXPIRE_MINUTES = _parse_int_env("ACCESS_TOKEN_EXPIRE_MINUTES", 43200)  # 30 days
STUDENT_TOKEN_EXPIRE_MINUTES = _parse_int_env("STUDENT_TOKEN_EXPIRE_MINUTES", 10080)  # 7 days

pwd_context = CryptContext(schemes=["bcrypt"], deprecated="auto")


def verify_password(plain_password: str, hashed_password: str) -> bool:
    if not plain_password or not hashed_password:
        return False
    try:
        if len(plain_password.encode("utf-8")) > 72:
            return False
        return bool(pwd_context.verify(plain_password, hashed_password))
    except (ValueError, TypeError):
        return False


def get_password_hash(password: str) -> str:
    if not password or len(password.encode("utf-8")) > 72:
        raise ValueError("Password must be between 1 and 72 bytes.")
    return pwd_context.hash(password)


def create_access_token(data: dict, expires_delta: Optional[timedelta] = None) -> str:
    to_encode = data.copy()
    now = datetime.now(timezone.utc)
    if expires_delta:
        expire = now + expires_delta
    else:
        expire = now + timedelta(minutes=ACCESS_TOKEN_EXPIRE_MINUTES)
    to_encode.update({"iat": now, "exp": expire})
    return jwt.encode(to_encode, SECRET_KEY, algorithm=ALGORITHM)


def create_student_token(
    student_id: int,
    anonymous_id: str,
    class_id: int,
    expires_delta: Optional[timedelta] = None,
) -> str:
    delta = expires_delta or timedelta(minutes=STUDENT_TOKEN_EXPIRE_MINUTES)
    return create_access_token(
        {
            "role": "student",
            "type": "student",
            "student_id": int(student_id),
            "anonymous_id": str(anonymous_id),
            "class_id": int(class_id),
        },
        expires_delta=delta,
    )


def decode_token(token: str) -> Optional[dict]:
    if not token or not isinstance(token, str):
        return None
    try:
        payload = jwt.decode(
            token,
            SECRET_KEY,
            algorithms=[ALGORITHM],
            options={"require_exp": True},
        )
        return payload if isinstance(payload, dict) else None
    except (JWTError, ValueError, TypeError):
        return None
