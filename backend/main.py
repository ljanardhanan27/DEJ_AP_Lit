from collections import defaultdict, deque
from datetime import datetime, timezone
import asyncio
import csv
import io
import json
import logging
import os
import random
import re
import threading
import time
import uuid
from typing import Any, Deque, Dict, List, Optional, Tuple

from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, UploadFile, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pypdf import PdfReader
from sqlalchemy import inspect, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ai_providers import (
    evaluate_reading_check,
    generate_question_bank,
    generate_socratic_followup,
    verify_quote_in_passage,
    check_substantive_response,
)
from pdf_utils import extract_text_from_upload, MAX_PDF_RAW_BYTES
from auth import (
    create_access_token,
    create_student_token,
    decode_token,
    get_password_hash,
    verify_password,
)
from database import Base, SessionLocal, engine
from encryption import DecryptionError, decrypt_value, encrypt_value
from models import Assignment, Class, Dispute, ReadingText, Student, Submission, Teacher

logger = logging.getLogger(__name__)

# Constants / limits
MAX_TEXT_BYTES = 500 * 1024  # 500 KB
MAX_ROSTER_BYTES = 2 * 1024 * 1024  # 2 MB
MAX_ROSTER_RAW_ROWS = 2000
MAX_ROSTER_STUDENTS = 500
MAX_QUESTIONS_PER_TYPE = 20
MAX_ANSWERS = 20
MAX_STUDENT_TURNS = 4
MAX_ANNOTATIONS = 200
MAX_QUOTES = 200
ALLOWED_TEXT_EXTENSIONS = {".txt", ".md", ".text", ".csv", ".html", ".pdf"}

USERNAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")
UNIT_ID_RE = re.compile(r"^[A-Za-z0-9._\- ]+$")
CONTROL_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")

DEFAULT_LOCAL_ORIGINS = [
    "http://localhost:3000",
    "http://localhost:5173",
    "http://localhost:8000",
    "http://localhost:8001",
    "http://localhost:8080",
    "http://localhost:8081",
    "http://127.0.0.1:3000",
    "http://127.0.0.1:5173",
    "http://127.0.0.1:8000",
    "http://127.0.0.1:8001",
    "http://127.0.0.1:8080",
    "http://127.0.0.1:8081",
]

# Create database tables
Base.metadata.create_all(bind=engine)


# --- Migration: add missing columns safely on SQLite and PostgreSQL ---
def run_migrations():
    try:
        inspector = inspect(engine)
        existing_tables = set(inspector.get_table_names())
        with engine.begin() as conn:
            if "teachers" in existing_tables:
                teacher_cols = {c["name"] for c in inspector.get_columns("teachers")}
                if "role" not in teacher_cols:
                    conn.execute(text("ALTER TABLE teachers ADD COLUMN role VARCHAR(20) DEFAULT 'teacher'"))
            if "texts" in existing_tables:
                text_cols = {c["name"] for c in inspector.get_columns("texts")}
                for col in ("reading_check_questions", "socratic_questions"):
                    if col not in text_cols:
                        conn.execute(text(f"ALTER TABLE texts ADD COLUMN {col} TEXT"))
    except Exception as exc:
        logger.warning("Startup migration check failed (%s)", type(exc).__name__)


run_migrations()


# --- CORS configuration ---
def _parse_cors_config(raw_origins: Optional[str]) -> Tuple[List[str], bool]:
    """
    Safely parse CORS_ORIGINS.
    - Empty/unset: fall back to localhost dev origins with credentials enabled.
    - Explicit '*': allow '*' with allow_credentials=False (never combine '*' + credentials).
    - Comma-separated origins: normalize trailing slashes, strip '*' if explicit origins exist.
    """
    raw = (raw_origins or "").strip()
    if not raw:
        return list(DEFAULT_LOCAL_ORIGINS), True

    parsed = [o.strip().rstrip("/") for o in raw.split(",") if o.strip()]
    if not parsed:
        return list(DEFAULT_LOCAL_ORIGINS), True

    has_wildcard = "*" in parsed
    explicit = [o for o in parsed if o != "*"]
    if explicit:
        return explicit, True
    if has_wildcard:
        return ["*"], False
    return list(DEFAULT_LOCAL_ORIGINS), True


cors_origins, cors_allow_credentials = _parse_cors_config(os.getenv("CORS_ORIGINS"))


# --- Lightweight single-worker in-memory rate limiter ---
class RateLimiter:
    """Bounded sliding-window in-memory rate limiter safe for single-worker Render Free."""

    def __init__(self, max_keys: int = 5000):
        self._lock = threading.Lock()
        self._hits: Dict[str, Deque[float]] = defaultdict(deque)
        self._max_keys = max_keys

    def reset(self) -> None:
        with self._lock:
            self._hits.clear()

    def check(self, bucket: str, client_key: str, limit: int, window_seconds: int) -> None:
        now = time.monotonic()
        cutoff = now - window_seconds
        full_key = f"{bucket}:{client_key}"

        with self._lock:
            if len(self._hits) > self._max_keys:
                stale_keys = [k for k, dq in self._hits.items() if not dq or dq[-1] < cutoff]
                for k in stale_keys:
                    del self._hits[k]
                if len(self._hits) > self._max_keys:
                    # Drop oldest arbitrary entries if still over bound
                    for k in list(self._hits.keys())[: len(self._hits) - self._max_keys]:
                        del self._hits[k]

            dq = self._hits[full_key]
            while dq and dq[0] <= cutoff:
                dq.popleft()
            if len(dq) >= limit:
                retry_after = max(1, int(window_seconds - (now - dq[0])) + 1)
                raise HTTPException(
                    status_code=429,
                    detail="Too many requests. Please try again shortly.",
                    headers={"Retry-After": str(retry_after)},
                )
            dq.append(now)


_rate_limiter = RateLimiter()


def _client_ip(request: Request) -> str:
    forwarded = (request.headers.get("x-forwarded-for") or "").strip()
    if forwarded:
        first_ip = forwarded.split(",")[0].strip()
        if first_ip and len(first_ip) <= 64:
            return first_ip
    if request.client and request.client.host:
        return str(request.client.host)[:64]
    return "unknown"


app = FastAPI(title="DEJ AP Lit Journal API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=cors_origins,
    allow_credentials=cors_allow_credentials,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
)


@app.middleware("http")
async def add_security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=(), payment=(), usb=()"
    if request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    return response


@app.exception_handler(DecryptionError)
async def decryption_error_handler(request: Request, exc: DecryptionError):
    logger.error("DecryptionError on path %s", request.url.path)
    return JSONResponse(
        status_code=500,
        content={"detail": "Unable to decrypt stored data. Check server encryption configuration."},
    )


@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception):
    logger.error("Unhandled %s on path %s", type(exc).__name__, request.url.path)
    return JSONResponse(
        status_code=500,
        content={"detail": "Internal server error"},
    )


security = HTTPBearer(auto_error=False)


# --- Database & Validation Helpers ---

def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def _validate_username(username: str) -> str:
    clean = (username or "").strip()
    if not clean or len(clean) > 50 or not USERNAME_RE.match(clean):
        raise HTTPException(
            status_code=400,
            detail="Username must be 1-50 characters and contain only letters, numbers, '.', '_', or '-'",
        )
    return clean


def _validate_password(password: str, min_len: int = 8) -> str:
    if not password or len(password) < min_len:
        raise HTTPException(status_code=400, detail=f"Password must be at least {min_len} characters")
    if len(password.encode("utf-8")) > 72:
        raise HTTPException(status_code=400, detail="Password must be 72 bytes or fewer")
    return password


def _validate_non_empty_str(value: str, field_name: str, max_len: int) -> str:
    if value is None:
        raise HTTPException(status_code=400, detail=f"{field_name} is required")
    clean = CONTROL_CHARS_RE.sub("", str(value)).strip()
    if not clean:
        raise HTTPException(status_code=400, detail=f"{field_name} cannot be empty")
    if len(clean) > max_len:
        raise HTTPException(status_code=400, detail=f"{field_name} must be {max_len} characters or fewer")
    return clean


def _validate_unit_id(unit_id: str) -> str:
    clean = (unit_id or "").strip()
    if not clean or len(clean) > 50 or not UNIT_ID_RE.match(clean):
        raise HTTPException(
            status_code=400,
            detail="unit_id must be 1-50 characters (letters, numbers, spaces, '.', '_', '-')",
        )
    return clean


def _safe_json_loads(raw: Optional[str], default: Any = None) -> Any:
    if not raw:
        return default
    try:
        return json.loads(raw)
    except (json.JSONDecodeError, ValueError, TypeError):
        return default


def _parse_json_field(raw: str, field_name: str) -> Any:
    if raw is None or not str(raw).strip():
        raise HTTPException(status_code=400, detail=f"{field_name} is required")
    if len(raw) > 200_000:
        raise HTTPException(status_code=400, detail=f"{field_name} payload is too large")
    try:
        return json.loads(raw)
    except (json.JSONDecodeError, ValueError, TypeError):
        raise HTTPException(status_code=400, detail=f"Invalid JSON for {field_name}")


def _clean_option(value: Any, field_name: str, opt_index: int) -> str:
    if not isinstance(value, str):
        raise HTTPException(status_code=400, detail=f"Each MCQ option in {field_name} must be a string")
    clean = CONTROL_CHARS_RE.sub("", value).strip()
    if not clean:
        raise HTTPException(status_code=400, detail=f"Each MCQ option in {field_name} must be non-empty")
    if len(clean) > 300:
        raise HTTPException(status_code=400, detail=f"MCQ option {opt_index + 1} in {field_name} must be 300 characters or fewer")
    return clean


def _parse_and_validate_questions(raw: str, field_name: str) -> str:
    data = _parse_json_field(raw if raw is not None else "[]", field_name)
    if not isinstance(data, list):
        raise HTTPException(status_code=400, detail=f"{field_name} must be a JSON array")
    if len(data) > MAX_QUESTIONS_PER_TYPE:
        raise HTTPException(status_code=400, detail=f"{field_name} cannot have more than {MAX_QUESTIONS_PER_TYPE} items")
    normalized = []
    for idx, item in enumerate(data, start=1):
        if not isinstance(item, dict):
            raise HTTPException(status_code=400, detail=f"Each item in {field_name} must be an object")
        q_text = item.get("question")
        if not isinstance(q_text, str) or not q_text.strip():
            raise HTTPException(status_code=400, detail=f"Each item in {field_name} must have a non-empty 'question' string")
        q_clean = CONTROL_CHARS_RE.sub("", q_text).strip()
        if len(q_clean) > 1000:
            raise HTTPException(status_code=400, detail=f"Question in {field_name} must be 1000 characters or fewer")
        q_id = item.get("id")
        if isinstance(q_id, bool) or not isinstance(q_id, int):
            q_id = idx
        options = item.get("options")
        if options is not None:
            # New MCQ schema: {id, question, options[4], correct_index, feedback}
            if not isinstance(options, list) or len(options) != 4:
                raise HTTPException(status_code=400, detail=f"Each MCQ in {field_name} must have exactly 4 options")
            clean_options = [_clean_option(o, field_name, i) for i, o in enumerate(options)]
            correct_index = item.get("correct_index")
            if isinstance(correct_index, bool) or not isinstance(correct_index, int):
                raise HTTPException(status_code=400, detail=f"Each MCQ in {field_name} must have an integer correct_index (0-3)")
            if not (0 <= correct_index <= 3):
                raise HTTPException(status_code=400, detail=f"correct_index in {field_name} must be between 0 and 3")
            feedback = item.get("feedback", "")
            if not isinstance(feedback, str):
                raise HTTPException(status_code=400, detail=f"Each MCQ in {field_name} must have a string feedback")
            f_clean = CONTROL_CHARS_RE.sub("", feedback).strip()
            if len(f_clean) > 500:
                raise HTTPException(status_code=400, detail=f"Feedback in {field_name} must be 500 characters or fewer")
            normalized.append({
                "id": q_id,
                "question": q_clean,
                "options": clean_options,
                "correct_index": correct_index,
                "feedback": f_clean,
            })
        else:
            # Legacy format: {id, question}
            normalized.append({"id": q_id, "question": q_clean})
    return json.dumps(normalized)


def _parse_and_validate_answers(raw: str) -> List[Dict[str, str]]:
    data = _parse_json_field(raw, "answers")
    if not isinstance(data, list) or len(data) == 0:
        raise HTTPException(status_code=400, detail="answers must be a non-empty JSON array")
    if len(data) > MAX_ANSWERS:
        raise HTTPException(status_code=400, detail=f"Maximum {MAX_ANSWERS} reading check answers allowed")
    normalized: List[Dict[str, str]] = []
    for item in data:
        if not isinstance(item, dict):
            raise HTTPException(status_code=400, detail="Each answer must be an object")
        q = item.get("question", "")
        a = item.get("answer", "")
        if not isinstance(q, str) or not isinstance(a, str):
            raise HTTPException(status_code=400, detail="Answer 'question' and 'answer' must be strings")
        q_clean = CONTROL_CHARS_RE.sub("", q).strip()
        a_clean = CONTROL_CHARS_RE.sub("", a).strip()
        if len(q_clean) > 1000:
            raise HTTPException(status_code=400, detail="Question text must be 1000 characters or fewer")
        if len(a_clean) > 5000:
            raise HTTPException(status_code=400, detail="Answer text must be 5000 characters or fewer")
        normalized.append({"question": q_clean, "answer": a_clean})
    return normalized


def _parse_and_validate_annotation(raw: str) -> Dict[str, Any]:
    data = _parse_json_field(raw, "annotation")
    if not isinstance(data, dict):
        raise HTTPException(status_code=400, detail="annotation must be a JSON object")
    ann_text = data.get("annotation", "")
    quote_text = data.get("quote", "")
    page_val = data.get("page", "")
    if ann_text is None:
        ann_text = ""
    if quote_text is None:
        quote_text = ""
    if page_val is None:
        page_val = ""
    if not isinstance(ann_text, str) or not isinstance(quote_text, str):
        raise HTTPException(status_code=400, detail="Annotation 'annotation' and 'quote' must be strings")
    if not isinstance(page_val, (str, int)) or isinstance(page_val, bool):
        raise HTTPException(status_code=400, detail="Annotation 'page' must be a string or integer")
    ann_clean = CONTROL_CHARS_RE.sub("", ann_text).strip()
    quote_clean = CONTROL_CHARS_RE.sub("", quote_text).strip()
    page_clean = CONTROL_CHARS_RE.sub("", str(page_val)).strip()
    if len(ann_clean) > 5000:
        raise HTTPException(status_code=400, detail="Annotation text must be 5000 characters or fewer")
    if len(quote_clean) > 3000:
        raise HTTPException(status_code=400, detail="Quote text must be 3000 characters or fewer")
    if len(page_clean) > 50:
        raise HTTPException(status_code=400, detail="Page reference must be 50 characters or fewer")
    if not ann_clean and not quote_clean:
        raise HTTPException(status_code=400, detail="Annotation or quote text is required")
    return {
        "type": "annotation",
        "annotation": ann_clean,
        "quote": quote_clean,
        "page": page_clean,
        "timestamp": int(datetime.now(timezone.utc).timestamp() * 1000),
    }


def _parse_and_validate_quote(raw: str) -> Dict[str, Any]:
    data = _parse_json_field(raw, "quote")
    if not isinstance(data, dict):
        raise HTTPException(status_code=400, detail="quote must be a JSON object")
    quote_text = data.get("quote", "")
    page_val = data.get("page", "")
    author_val = data.get("author", "")
    if page_val is None:
        page_val = ""
    if author_val is None:
        author_val = ""
    if not isinstance(quote_text, str) or not isinstance(author_val, str):
        raise HTTPException(status_code=400, detail="Quote 'quote' and 'author' must be strings")
    if not isinstance(page_val, (str, int)) or isinstance(page_val, bool):
        raise HTTPException(status_code=400, detail="Quote 'page' must be a string or integer")
    quote_clean = CONTROL_CHARS_RE.sub("", quote_text).strip()
    page_clean = CONTROL_CHARS_RE.sub("", str(page_val)).strip()
    author_clean = CONTROL_CHARS_RE.sub("", author_val).strip()
    if not quote_clean:
        raise HTTPException(status_code=400, detail="Quote text cannot be empty")
    if len(quote_clean) > 3000:
        raise HTTPException(status_code=400, detail="Quote text must be 3000 characters or fewer")
    if len(page_clean) > 50:
        raise HTTPException(status_code=400, detail="Page reference must be 50 characters or fewer")
    if len(author_clean) > 200:
        raise HTTPException(status_code=400, detail="Author must be 200 characters or fewer")
    return {
        "type": "quote",
        "quote": quote_clean,
        "page": page_clean,
        "author": author_clean,
        "timestamp": int(datetime.now(timezone.utc).timestamp() * 1000),
    }


def _csv_safe(value: Any) -> str:
    """Neutralize spreadsheet formula injection for exported CSV values."""
    if value is None:
        return ""
    s = str(value)
    if s and s[0] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + s
    return s


def _strip_answer_key(questions: Any) -> List[Dict[str, Any]]:
    """Return questions with correct_index removed so the answer key never leaks to students."""
    cleaned: List[Dict[str, Any]] = []
    for q in (questions or []):
        if not isinstance(q, dict):
            cleaned.append(q)
            continue
        cq = dict(q)
        cq.pop("correct_index", None)
        cleaned.append(cq)
    return cleaned


# --- DEJ formulatic scoring helpers (no AI calls) ---

def _voice_ann_dict(submission: Submission) -> dict:
    """Return the decrypted voice_annotations dict for a submission, or {}."""
    if not submission.voice_annotations:
        return {}
    try:
        val = json.loads(decrypt_value(submission.voice_annotations))
        return val if isinstance(val, dict) else {}
    except Exception:
        return {}


def _json_list_field(submission: Submission, field: str) -> list:
    """Return a decrypted JSON list field from a submission, or []."""
    raw = getattr(submission, field, None)
    if not raw:
        return []
    try:
        val = json.loads(decrypt_value(raw))
        return val if isinstance(val, list) else []
    except Exception:
        return []


def _compute_dej_breakdown(submission: Submission, passage_text: str) -> dict:
    """Formulatic DEJ score (0..9) and accountability signals.

    - DEJ annotations + quotes: up to 6 pts
        * verified/book-ref quotes (substring check via verify_quote_in_passage): up to 3
        * annotations with substantive text: up to 3
    - DEJ reflection quality: up to 3 pts
        * substantive student dialogue turns (check_substantive_response): up to 3
    """
    quotes = _json_list_field(submission, "quotes")
    annotations = _json_list_field(submission, "annotations")
    dialogue = _json_list_field(submission, "dialogue_turns")

    verified_quote_count = 0
    book_quote_count = 0
    for q in quotes:
        if not isinstance(q, dict):
            continue
        res = verify_quote_in_passage(str(q.get("quote", "")), passage_text, str(q.get("page", "")))
        status = res.get("status")
        if status == "verified":
            verified_quote_count += 1
        elif status == "book_ref":
            book_quote_count += 1

    annotation_substance = 0
    for a in annotations:
        if isinstance(a, dict) and str(a.get("annotation", "")).strip():
            annotation_substance += 1

    voice_turn_count = 0
    substantive_turns = 0
    for t in dialogue:
        if not isinstance(t, dict) or t.get("speaker") != "student":
            continue
        voice_turn_count += 1
        ok, _ = check_substantive_response(str(t.get("response", "")), str(t.get("question", "")))
        if ok:
            substantive_turns += 1

    quote_score = min(3, verified_quote_count + book_quote_count)
    annotation_score = min(3, annotation_substance)
    reflection_score = min(3, substantive_turns)
    dej_score = quote_score + annotation_score + reflection_score  # 0..9

    return {
        "dej_score": dej_score,
        "quote_score": quote_score,
        "annotation_score": annotation_score,
        "reflection_score": reflection_score,
        "verified_quote_count": verified_quote_count,
        "book_quote_count": book_quote_count,
        "annotation_count": len(annotations),
        "voice_turn_count": voice_turn_count,
        "substantive_turns": substantive_turns,
    }


def _compute_flags(submission: Submission) -> dict:
    """Paste/edit accountability flags (heuristic, no AI).

    paste: any single student-entered text block (dialogue response, annotation, quote)
           exceeds 2000 characters (suggests pasted content).
    edit: the student took 2 or more dialogue turns (evidence of revision across turns).
    """
    dialogue = _json_list_field(submission, "dialogue_turns")
    annotations = _json_list_field(submission, "annotations")
    quotes = _json_list_field(submission, "quotes")

    texts: list[str] = []
    for t in dialogue:
        if isinstance(t, dict) and t.get("speaker") == "student":
            texts.append(str(t.get("response", "")))
    for a in annotations:
        if isinstance(a, dict):
            texts.append(str(a.get("annotation", "")))
    for q in quotes:
        if isinstance(q, dict):
            texts.append(str(q.get("quote", "")))

    paste = any(len(t) > 2000 for t in texts)
    student_turns = sum(1 for t in dialogue if isinstance(t, dict) and t.get("speaker") == "student")
    edit = student_turns >= 2
    return {"paste": paste, "edit": edit}


def _aware_utc(dt: Optional[datetime]) -> Optional[datetime]:
    """Normalize a stored datetime to timezone-aware UTC (SQLite stores naive datetimes)."""
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt


# --- Auth Dependencies (Strict Role Separation) ---

def get_current_user(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security),
    db: Session = Depends(get_db),
) -> Teacher:
    if not credentials or credentials.scheme.lower() != "bearer":
        raise HTTPException(status_code=401, detail="Authentication required")
    payload = decode_token(credentials.credentials)
    if not payload:
        raise HTTPException(status_code=401, detail="Invalid or expired token")
    # Explicitly reject student tokens from teacher/admin endpoints
    if payload.get("role") == "student" or payload.get("type") == "student":
        raise HTTPException(status_code=403, detail="Teacher or admin access required")
    if payload.get("role") not in ("teacher", "admin"):
        raise HTTPException(status_code=403, detail="Teacher or admin access required")
    teacher_id = payload.get("teacher_id")
    if isinstance(teacher_id, bool) or not isinstance(teacher_id, int):
        raise HTTPException(status_code=401, detail="Invalid token payload")
    user = db.query(Teacher).filter(Teacher.id == teacher_id).first()
    if not user:
        raise HTTPException(status_code=401, detail="User not found")
    return user


def require_teacher(user: Teacher = Depends(get_current_user)) -> Teacher:
    """Require teacher role (or admin can also access teacher routes)."""
    if user.role not in ("teacher", "admin"):
        raise HTTPException(status_code=403, detail="Teacher access required")
    return user


def require_admin(user: Teacher = Depends(get_current_user)) -> Teacher:
    """Require admin role only."""
    if user.role != "admin":
        raise HTTPException(status_code=403, detail="Admin access required")
    return user


def get_current_student(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security),
    db: Session = Depends(get_db),
) -> Student:
    if not credentials or credentials.scheme.lower() != "bearer":
        raise HTTPException(status_code=401, detail="Student authentication required")
    payload = decode_token(credentials.credentials)
    if not payload:
        raise HTTPException(status_code=401, detail="Invalid or expired student token")
    if payload.get("role") != "student" or payload.get("type") != "student":
        raise HTTPException(status_code=403, detail="Student access required")
    student_id = payload.get("student_id")
    anonymous_id = payload.get("anonymous_id")
    class_id = payload.get("class_id")
    if (
        isinstance(student_id, bool)
        or not isinstance(student_id, int)
        or isinstance(class_id, bool)
        or not isinstance(class_id, int)
        or not isinstance(anonymous_id, str)
        or not anonymous_id.strip()
    ):
        raise HTTPException(status_code=401, detail="Invalid student token payload")
    student = db.query(Student).filter(Student.id == student_id).first()
    if not student or student.anonymous_id != anonymous_id or student.class_id != class_id:
        raise HTTPException(status_code=401, detail="Student session is no longer valid")
    return student


def _verify_optional_anonymous_id(student: Student, anonymous_id: Optional[str]) -> None:
    if anonymous_id is not None and anonymous_id.strip() and anonymous_id.strip() != student.anonymous_id:
        raise HTTPException(status_code=403, detail="Anonymous ID does not match authenticated student")


def _generate_unique_anon_id(db: Session) -> str:
    for _ in range(10):
        candidate = f"student_{uuid.uuid4().hex[:8]}"
        if not db.query(Student.id).filter(Student.anonymous_id == candidate).first():
            return candidate
    return f"student_{uuid.uuid4().hex[:12]}"


def _generate_unique_class_code(db: Session) -> str:
    for _ in range(10):
        candidate = uuid.uuid4().hex[:8].upper()
        if not db.query(Class.id).filter(Class.class_code == candidate).first():
            return candidate
    return uuid.uuid4().hex[:12].upper()


# --- Auth ---

@app.post("/api/auth/register")
def register_teacher(
    request: Request,
    username: str = Form(...),
    password: str = Form(...),
    db: Session = Depends(get_db),
):
    """Public registration — only creates teacher accounts. Any role param is ignored."""
    _rate_limiter.check("auth_register", _client_ip(request), limit=10, window_seconds=60)
    clean_username = _validate_username(username)
    clean_password = _validate_password(password, min_len=8)
    if db.query(Teacher).filter(Teacher.username == clean_username).first():
        raise HTTPException(status_code=400, detail="Username already exists")
    teacher = Teacher(
        username=clean_username,
        password_hash=get_password_hash(clean_password),
        role="teacher",
    )
    db.add(teacher)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(status_code=400, detail="Username already exists")
    db.refresh(teacher)
    return {"id": teacher.id, "username": teacher.username, "role": teacher.role}


@app.post("/api/auth/login")
def login(
    request: Request,
    username: str = Form(...),
    password: str = Form(...),
    db: Session = Depends(get_db),
):
    _rate_limiter.check("auth_login", _client_ip(request), limit=30, window_seconds=60)
    clean_username = (username or "").strip()
    if not clean_username or not password:
        raise HTTPException(status_code=401, detail="Invalid credentials")
    user = db.query(Teacher).filter(Teacher.username == clean_username).first()
    if not user or not verify_password(password, user.password_hash):
        raise HTTPException(status_code=401, detail="Invalid credentials")
    token = create_access_token({"teacher_id": user.id, "username": user.username, "role": user.role})
    return {"access_token": token, "token_type": "bearer", "role": user.role, "user_id": user.id}


# --- Teacher: Classes ---

@app.post("/api/teacher/classes")
def create_class(
    name: str = Form(...),
    db: Session = Depends(get_db),
    teacher: Teacher = Depends(require_teacher),
):
    clean_name = _validate_non_empty_str(name, "Class name", 100)
    class_code = _generate_unique_class_code(db)
    cls = Class(name=clean_name, class_code=class_code, teacher_id=teacher.id)
    db.add(cls)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(status_code=409, detail="Could not generate a unique class code, please retry")
    db.refresh(cls)
    return {"id": cls.id, "name": cls.name, "class_code": cls.class_code}


@app.get("/api/teacher/classes")
def list_classes(db: Session = Depends(get_db), teacher: Teacher = Depends(require_teacher)):
    if teacher.role == "admin":
        classes = db.query(Class).all()
    else:
        classes = db.query(Class).filter(Class.teacher_id == teacher.id).all()
    result = []
    for c in classes:
        student_count = db.query(Student).filter(Student.class_id == c.id).count()
        result.append({
            "id": c.id,
            "name": c.name,
            "class_code": c.class_code,
            "teacher_id": c.teacher_id,
            "student_count": student_count,
        })
    return result


def _extract_roster_labels(filename: str, raw_bytes: bytes) -> List[str]:
    """Parse student labels/IDs in memory from .csv or .xlsx. Never writes to disk."""
    lower = (filename or "").lower()
    rows: List[List[str]] = []

    if lower.endswith(".csv"):
        try:
            text_data = raw_bytes.decode("utf-8-sig")
        except UnicodeDecodeError:
            text_data = raw_bytes.decode("latin-1")
        reader = csv.reader(io.StringIO(text_data))
        for r in reader:
            rows.append([str(cell).strip() if cell is not None else "" for cell in r])
            if len(rows) > MAX_ROSTER_RAW_ROWS:
                raise HTTPException(status_code=400, detail=f"Uploaded file exceeds maximum {MAX_ROSTER_RAW_ROWS} rows")
    elif lower.endswith(".xlsx"):
        from openpyxl import load_workbook

        wb = load_workbook(io.BytesIO(raw_bytes), read_only=True, data_only=True)
        try:
            ws = wb.active
            if ws is None:
                raise HTTPException(status_code=400, detail="Uploaded workbook has no active sheet")
            for r in ws.iter_rows(values_only=True):
                rows.append([str(cell).strip() if cell is not None else "" for cell in r])
                if len(rows) > MAX_ROSTER_RAW_ROWS:
                    raise HTTPException(status_code=400, detail=f"Uploaded file exceeds maximum {MAX_ROSTER_RAW_ROWS} rows")
        finally:
            wb.close()
    else:
        raise HTTPException(status_code=400, detail="Only .csv and .xlsx files are supported")

    # Drop completely blank rows
    rows = [r for r in rows if any(cell for cell in r)]
    if not rows:
        raise HTTPException(status_code=400, detail="Uploaded file is empty")

    # Choose column by recognized header or fall back to first non-empty column
    recognized_headers = {
        "name", "student", "student name", "student_name",
        "full name", "full_name", "anonymous_id", "anonymous id", "id", "code", "label",
    }
    col_idx = 0
    start_row = 0
    first_row_lower = [c.lower().strip() for c in rows[0]]
    matched_idx = next((i for i, h in enumerate(first_row_lower) if h in recognized_headers), None)
    if matched_idx is not None:
        col_idx = matched_idx
        start_row = 1
    else:
        first_non_empty = next((i for i, c in enumerate(rows[0]) if c), 0)
        col_idx = first_non_empty

    labels = []
    for r in rows[start_row:]:
        if col_idx < len(r) and r[col_idx]:
            labels.append(r[col_idx])

    if not labels:
        raise HTTPException(status_code=400, detail="No student rows found in uploaded file")
    if len(labels) > MAX_ROSTER_STUDENTS:
        raise HTTPException(status_code=400, detail=f"Maximum {MAX_ROSTER_STUDENTS} students per upload")
    return labels


@app.get("/api/teacher/classes/{class_id}/students")
def list_class_students(class_id: int, db: Session = Depends(get_db), teacher: Teacher = Depends(require_teacher)):
    if teacher.role == "admin":
        cls = db.query(Class).filter(Class.id == class_id).first()
    else:
        cls = db.query(Class).filter(Class.id == class_id, Class.teacher_id == teacher.id).first()
    if not cls:
        raise HTTPException(status_code=404, detail="Class not found")
    students = db.query(Student).filter(Student.class_id == cls.id).all()
    return [
        {
            "id": s.id,
            "anonymous_id": s.anonymous_id,
            "created_at": s.created_at.isoformat() if s.created_at else None,
        }
        for s in students
    ]


@app.post("/api/teacher/classes/{class_id}/import-students")
def import_students(
    request: Request,
    class_id: int,
    file: UploadFile = File(...),
    mode: str = Form("auto"),
    db: Session = Depends(get_db),
    teacher: Teacher = Depends(require_teacher),
):
    """
    Bulk-import students from .csv or .xlsx into a class.
    mode='auto': generate anonymous IDs; roster labels are NEVER stored in the DB.
    mode='existing_ids': use cell values directly as anonymous_id.
    """
    _rate_limiter.check("upload", _client_ip(request), limit=30, window_seconds=60)
    if mode not in ("auto", "existing_ids"):
        raise HTTPException(status_code=400, detail="Invalid mode; use 'auto' or 'existing_ids'")

    if teacher.role == "admin":
        cls = db.query(Class).filter(Class.id == class_id).first()
    else:
        cls = db.query(Class).filter(Class.id == class_id, Class.teacher_id == teacher.id).first()
    if not cls:
        raise HTTPException(status_code=404, detail="Class not found")

    raw_bytes = file.file.read(MAX_ROSTER_BYTES + 1)
    if len(raw_bytes) > MAX_ROSTER_BYTES:
        raise HTTPException(status_code=400, detail="File too large (max 2 MB)")

    try:
        labels = _extract_roster_labels(file.filename or "", raw_bytes)
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=400, detail="Could not read uploaded file")

    existing_ids = {row[0] for row in db.query(Student.anonymous_id).all()}
    created_rows: List[dict] = []
    skipped_rows: List[dict] = []

    for label in labels:
        if mode == "auto":
            anon_id = f"student_{uuid.uuid4().hex[:8]}"
            while anon_id in existing_ids:
                anon_id = f"student_{uuid.uuid4().hex[:8]}"
            existing_ids.add(anon_id)
            db.add(Student(anonymous_id=anon_id, class_id=cls.id))
            created_rows.append({"label": label, "anonymous_id": anon_id})
        else:
            anon_id = CONTROL_CHARS_RE.sub("", label).strip()
            if not anon_id or len(anon_id) > 50:
                skipped_rows.append({"label": label, "reason": "ID must be 1-50 characters"})
                continue
            if anon_id in existing_ids:
                skipped_rows.append({"label": label, "reason": "ID already exists"})
                continue
            existing_ids.add(anon_id)
            db.add(Student(anonymous_id=anon_id, class_id=cls.id))
            created_rows.append({"label": label, "anonymous_id": anon_id})

    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(status_code=409, detail="One or more student IDs already exist")

    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(["Label", "Anonymous ID", "Class Code"])
    for row in created_rows:
        writer.writerow([
            _csv_safe(row["label"]),
            _csv_safe(row["anonymous_id"]),
            _csv_safe(cls.class_code),
        ])

    return {
        "class_id": cls.id,
        "class_name": cls.name,
        "class_code": cls.class_code,
        "mode": mode,
        "created_count": len(created_rows),
        "skipped_count": len(skipped_rows),
        "skipped": skipped_rows,
        "students": created_rows,
        "csv": output.getvalue(),
    }


# --- Teacher: Texts ---

@app.post("/api/teacher/texts")
def upload_text(
    request: Request,
    title: str = Form(...),
    author: Optional[str] = Form(None),
    file: UploadFile = File(None),
    content: Optional[str] = Form(None),
    db: Session = Depends(get_db),
    teacher: Teacher = Depends(require_teacher),
):
    _rate_limiter.check("upload", _client_ip(request), limit=30, window_seconds=60)
    clean_title = _validate_non_empty_str(title, "Title", 200)
    clean_author = None
    if author is not None and author.strip():
        clean_author = _validate_non_empty_str(author, "Author", 100)

    text_content = ""
    has_file_data = False
    source_format: Optional[str] = None
    page_count: Optional[int] = None
    if file is not None:
        filename = (file.filename or "").strip()
        _, ext = os.path.splitext(filename.lower())
        max_raw = MAX_PDF_RAW_BYTES if ext == ".pdf" else MAX_TEXT_BYTES
        raw_bytes = file.file.read(max_raw + 1)
        if raw_bytes:
            has_file_data = True
            if ext and ext not in ALLOWED_TEXT_EXTENSIONS:
                raise HTTPException(
                    status_code=400,
                    detail="Only .txt, .md, .text, .csv, .html, and .pdf files are supported",
                )
            if len(raw_bytes) > max_raw:
                if max_raw > MAX_TEXT_BYTES:
                    size = max_raw // (1024 * 1024)
                    unit = "MB"
                else:
                    size = max_raw // 1024
                    unit = "KB"
                raise HTTPException(status_code=400, detail=f"{'PDF' if ext == '.pdf' else 'Text'} file too large (max {size} {unit})")
            try:
                if ext == ".pdf":
                    text_content, source_format = extract_text_from_upload(filename, raw_bytes)
                    try:
                        page_count = len(PdfReader(io.BytesIO(raw_bytes)).pages)
                    except Exception:
                        page_count = None
                else:
                    text_content = raw_bytes.decode("utf-8-sig")
                    source_format = "md" if ext == ".md" else "txt"
                    page_count = 1
            except HTTPException:
                raise
            except UnicodeDecodeError:
                raise HTTPException(status_code=400, detail="Uploaded file must be valid UTF-8 text")
            except Exception:
                raise HTTPException(status_code=400, detail="Could not read uploaded file")
        elif filename:
            _, ext = os.path.splitext(filename.lower())
            if ext and ext not in ALLOWED_TEXT_EXTENSIONS:
                raise HTTPException(
                    status_code=400,
                    detail="Only .txt, .md, .text, .csv, .html, and .pdf files are supported",
                )

    if not has_file_data and content is not None:
        if len(content.encode("utf-8")) > MAX_TEXT_BYTES:
            raise HTTPException(status_code=400, detail="Text content too large (max 500 KB)")
        text_content = content
        source_format = "txt"
        page_count = 1

    if "\x00" in text_content:
        raise HTTPException(status_code=400, detail="Text content contains invalid binary bytes")
    if not text_content.strip():
        raise HTTPException(status_code=400, detail="Text content cannot be empty")

    text_obj = ReadingText(title=clean_title, author=clean_author, teacher_id=teacher.id)
    text_obj.set_content(text_content)
    db.add(text_obj)
    db.commit()
    db.refresh(text_obj)
    return {
        "id": text_obj.id,
        "title": text_obj.title,
        "author": text_obj.author,
        "format": source_format,
        "char_count": len(text_content),
        "page_count": page_count,
    }


@app.get("/api/teacher/texts")
def list_texts(db: Session = Depends(get_db), teacher: Teacher = Depends(require_teacher)):
    if teacher.role == "admin":
        texts = db.query(ReadingText).all()
    else:
        texts = db.query(ReadingText).filter(ReadingText.teacher_id == teacher.id).all()
    return [{"id": t.id, "title": t.title, "author": t.author, "teacher_id": t.teacher_id} for t in texts]


# --- Teacher: Generate Socratic questions ---

@app.post("/api/teacher/texts/{text_id}/generate-questions")
def generate_questions(
    request: Request,
    text_id: int,
    db: Session = Depends(get_db),
    teacher: Teacher = Depends(require_teacher),
):
    _rate_limiter.check("ai_endpoint", _client_ip(request), limit=40, window_seconds=60)
    _rate_limiter.check("ai_teacher", str(teacher.id), limit=20, window_seconds=60)
    if teacher.role == "admin":
        text_obj = db.query(ReadingText).filter(ReadingText.id == text_id).first()
    else:
        text_obj = db.query(ReadingText).filter(ReadingText.id == text_id, ReadingText.teacher_id == teacher.id).first()
    if not text_obj:
        raise HTTPException(status_code=404, detail="Text not found")

    # Idempotent: generate the bank once per text. If already stored, return it
    # without any (further) AI call.
    stored_rc = _safe_json_loads(text_obj.reading_check_questions, None)
    stored_soc = _safe_json_loads(text_obj.socratic_questions, None)
    if isinstance(stored_rc, list) and isinstance(stored_soc, list) and stored_rc and stored_soc:
        return {
            "reading_check_questions": stored_rc,
            "socratic_questions": stored_soc,
            "source": "stored",
        }

    content = text_obj.get_content() or ""
    try:
        bank = asyncio.run(generate_question_bank(content))
    except Exception:
        bank = None
    mcqs = bank.get("mcqs", []) if isinstance(bank, dict) else []
    opens = bank.get("open_questions", []) if isinstance(bank, dict) else []
    if not isinstance(mcqs, list):
        mcqs = []
    if not isinstance(opens, list):
        opens = []

    raw_source = bank.get("source", "ai") if isinstance(bank, dict) else "fallback"
    if len(mcqs) < 20 or len(opens) < 10:
        source = "partial" if (mcqs or opens) else "fallback"
    else:
        source = raw_source

    text_obj.reading_check_questions = json.dumps(mcqs)
    text_obj.socratic_questions = json.dumps(opens)
    db.commit()
    return {
        "reading_check_questions": mcqs,
        "socratic_questions": opens,
        "mcq_count": len(mcqs),
        "open_count": len(opens),
        "source": source,
    }


# --- Teacher: Assignments ---

@app.post("/api/teacher/assignments")
def create_assignment(
    title: str = Form(...),
    text_id: int = Form(...),
    class_id: int = Form(...),
    socratic_questions: str = Form("[]"),
    reading_check_questions: str = Form("[]"),
    unit_id: Optional[str] = Form(None),
    db: Session = Depends(get_db),
    teacher: Teacher = Depends(require_teacher),
):
    clean_title = _validate_non_empty_str(title, "Title", 200)

    # Verify BOTH class_id and text_id exist and belong to teacher (unless admin)
    if teacher.role == "admin":
        cls = db.query(Class).filter(Class.id == class_id).first()
        text_obj = db.query(ReadingText).filter(ReadingText.id == text_id).first()
    else:
        cls = db.query(Class).filter(Class.id == class_id, Class.teacher_id == teacher.id).first()
        text_obj = db.query(ReadingText).filter(ReadingText.id == text_id, ReadingText.teacher_id == teacher.id).first()

    if not cls:
        raise HTTPException(status_code=404, detail="Class not found")
    if not text_obj:
        raise HTTPException(status_code=404, detail="Text not found")

    clean_socratic = _parse_and_validate_questions(socratic_questions, "socratic_questions")
    clean_reading = _parse_and_validate_questions(reading_check_questions, "reading_check_questions")

    raw_unit_id = (unit_id or "").strip()
    clean_unit_id = _validate_unit_id(raw_unit_id) if raw_unit_id else uuid.uuid4().hex[:8]

    assignment = Assignment(
        title=clean_title,
        text_id=text_obj.id,
        class_id=cls.id,
        teacher_id=cls.teacher_id,
        socratic_questions=clean_socratic,
        reading_check_questions=clean_reading,
        unit_id=clean_unit_id,
    )
    db.add(assignment)
    db.commit()
    db.refresh(assignment)
    return {"id": assignment.id, "title": assignment.title, "unit_id": assignment.unit_id}


@app.get("/api/teacher/assignments")
def list_assignments(db: Session = Depends(get_db), teacher: Teacher = Depends(require_teacher)):
    if teacher.role == "admin":
        assignments = db.query(Assignment).all()
    else:
        assignments = db.query(Assignment).filter(Assignment.teacher_id == teacher.id).all()
    result = []
    for a in assignments:
        cls = db.query(Class).filter(Class.id == a.class_id).first()
        text_obj = db.query(ReadingText).filter(ReadingText.id == a.text_id).first()
        submissions = db.query(Submission).filter(Submission.assignment_id == a.id).all()
        completed = [s for s in submissions if s.status == "completed"]
        result.append({
            "id": a.id,
            "title": a.title,
            "class_name": cls.name if cls else "",
            "text_title": text_obj.title if text_obj else "",
            "unit_id": a.unit_id,
            "is_active": a.is_active,
            "total_students": len(submissions),
            "completed_count": len(completed),
            "created_at": a.created_at.isoformat() if a.created_at else None,
            "teacher_id": a.teacher_id,
        })
    return result


@app.get("/api/teacher/assignments/{assignment_id}/submissions")
def get_submissions(assignment_id: int, db: Session = Depends(get_db), teacher: Teacher = Depends(require_teacher)):
    if teacher.role == "admin":
        assignment = db.query(Assignment).filter(Assignment.id == assignment_id).first()
    else:
        assignment = db.query(Assignment).filter(Assignment.id == assignment_id, Assignment.teacher_id == teacher.id).first()
    if not assignment:
        raise HTTPException(status_code=404, detail="Assignment not found")

    submissions = db.query(Submission).filter(Submission.assignment_id == assignment_id).all()
    result = []
    for s in submissions:
        student = db.query(Student).filter(Student.id == s.student_id).first()
        voice_ann = _voice_ann_dict(s)
        assignment_obj = db.query(Assignment).filter(Assignment.id == s.assignment_id).first()
        text_obj = db.query(ReadingText).filter(ReadingText.id == assignment_obj.text_id).first() if assignment_obj else None
        passage_text = text_obj.get_content() if text_obj else ""
        breakdown = _compute_dej_breakdown(s, passage_text)
        flags = _compute_flags(s)
        quiz_info = voice_ann.get("quiz")
        mcq_score = int(quiz_info.get("points_awarded", 0)) if isinstance(quiz_info, dict) else 0
        submitted_info = voice_ann.get("submitted")
        started_at = _aware_utc(s.created_at)
        finished_at = _aware_utc(s.completed_at)
        elapsed_seconds = int((finished_at - started_at).total_seconds()) if (started_at and finished_at) else 0
        result.append({
            "id": s.id,
            "student_anonymous_id": student.anonymous_id if student else "",
            "status": s.status,
            "ai_confidence_score": s.ai_confidence_score,
            "final_grade": s.final_grade,
            "created_at": s.created_at.isoformat() if s.created_at else None,
            "dispute_message": s.dispute_message,
            "dispute_resolved": s.dispute_resolved,
            # Accountability fields (Task 5)
            "chosen_path": voice_ann.get("chosen_path"),
            "mcq_score": mcq_score,
            "verified_quote_count": breakdown["verified_quote_count"],
            "book_quote_count": breakdown["book_quote_count"],
            "voice_turn_count": breakdown["voice_turn_count"],
            "elapsed_seconds": elapsed_seconds,
            "flags": flags,
            "seminar_question": voice_ann.get("seminar_question"),
            "submitted_at": submitted_info.get("at") if isinstance(submitted_info, dict) else None,
        })
    return result


@app.get("/api/teacher/assignments/{assignment_id}/export-csv")
def export_csv(assignment_id: int, db: Session = Depends(get_db), teacher: Teacher = Depends(require_teacher)):
    if teacher.role == "admin":
        assignment = db.query(Assignment).filter(Assignment.id == assignment_id).first()
    else:
        assignment = db.query(Assignment).filter(Assignment.id == assignment_id, Assignment.teacher_id == teacher.id).first()
    if not assignment:
        raise HTTPException(status_code=404, detail="Assignment not found")

    submissions = db.query(Submission).filter(Submission.assignment_id == assignment_id).all()
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow([
        "Student ID", "Status", "Final Grade", "DEJ Score", "MCQ Score",
        "Verified Quotes", "Book Ref Quotes", "Voice Turns", "Elapsed Seconds",
        "Flags", "Seminar Question", "Completed At",
    ])
    for s in submissions:
        student = db.query(Student).filter(Student.id == s.student_id).first()
        voice_ann = _voice_ann_dict(s)
        assignment_obj = db.query(Assignment).filter(Assignment.id == s.assignment_id).first()
        text_obj = db.query(ReadingText).filter(ReadingText.id == assignment_obj.text_id).first() if assignment_obj else None
        passage_text = text_obj.get_content() if text_obj else ""
        breakdown = _compute_dej_breakdown(s, passage_text)
        flags = _compute_flags(s)
        quiz_info = voice_ann.get("quiz")
        mcq_score = int(quiz_info.get("points_awarded", 0)) if isinstance(quiz_info, dict) else 0
        started_at = _aware_utc(s.created_at)
        finished_at = _aware_utc(s.completed_at)
        elapsed_seconds = int((finished_at - started_at).total_seconds()) if (started_at and finished_at) else 0
        writer.writerow([
            _csv_safe(student.anonymous_id if student else ""),
            _csv_safe(s.status),
            _csv_safe("" if s.final_grade is None else s.final_grade),
            _csv_safe(breakdown["dej_score"]),
            _csv_safe(mcq_score),
            _csv_safe(breakdown["verified_quote_count"]),
            _csv_safe(breakdown["book_quote_count"]),
            _csv_safe(breakdown["voice_turn_count"]),
            _csv_safe(elapsed_seconds),
            _csv_safe(json.dumps(flags)),
            _csv_safe(voice_ann.get("seminar_question", "")),
            _csv_safe(s.completed_at.isoformat() if s.completed_at else ""),
        ])

    return {"csv": output.getvalue()}


# --- Teacher: submission DEJ detail (paired DEJ + MCQ + accountability) ---

def _teacher_owns_submission(db: Session, teacher: Teacher, submission: Submission) -> Optional[Assignment]:
    """Return the assignment if the teacher (or admin) owns the submission's class, else None."""
    assignment = db.query(Assignment).filter(Assignment.id == submission.assignment_id).first()
    if not assignment:
        return None
    if teacher.role == "admin":
        return assignment
    cls = db.query(Class).filter(Class.id == assignment.class_id, Class.teacher_id == teacher.id).first()
    if not cls:
        return None
    return assignment


@app.get("/api/teacher/submissions/{submission_id}/dej")
def get_submission_dej(
    submission_id: int,
    db: Session = Depends(get_db),
    teacher: Teacher = Depends(require_teacher),
):
    """Inline paired DEJ content + MCQ score + accountability signals for one submission.
    Teacher-only, IDOR-protected by class ownership."""
    submission = db.query(Submission).filter(Submission.id == submission_id).first()
    if not submission:
        raise HTTPException(status_code=404, detail="Submission not found")
    assignment = _teacher_owns_submission(db, teacher, submission)
    if not assignment:
        raise HTTPException(status_code=404, detail="Submission not found")

    text_obj = db.query(ReadingText).filter(ReadingText.id == assignment.text_id).first()
    passage_text = text_obj.get_content() if text_obj else ""
    breakdown = _compute_dej_breakdown(submission, passage_text)
    flags = _compute_flags(submission)
    voice_ann = _voice_ann_dict(submission)
    student = db.query(Student).filter(Student.id == submission.student_id).first()
    quiz_info = voice_ann.get("quiz")
    submitted_info = voice_ann.get("submitted")
    started_at = _aware_utc(submission.created_at)
    finished_at = _aware_utc(submission.completed_at)
    elapsed_seconds = int((finished_at - started_at).total_seconds()) if (started_at and finished_at) else 0

    return {
        "id": submission.id,
        "student_anonymous_id": student.anonymous_id if student else "",
        "assignment_id": submission.assignment_id,
        "status": submission.status,
        "final_grade": submission.final_grade,
        "chosen_path": voice_ann.get("chosen_path"),
        "mcq_score": int(quiz_info.get("points_awarded", 0)) if isinstance(quiz_info, dict) else 0,
        "verified_quote_count": breakdown["verified_quote_count"],
        "book_quote_count": breakdown["book_quote_count"],
        "voice_turn_count": breakdown["voice_turn_count"],
        "elapsed_seconds": elapsed_seconds,
        "flags": flags,
        "seminar_question": voice_ann.get("seminar_question"),
        "submitted_at": submitted_info.get("at") if isinstance(submitted_info, dict) else None,
        "dej": {
            "reading_check_answers": _json_list_field(submission, "reading_check_answers"),
            "annotations": _json_list_field(submission, "annotations"),
            "quotes": _json_list_field(submission, "quotes"),
            "dialogue_turns": _json_list_field(submission, "dialogue_turns"),
        },
        "breakdown": breakdown,
        "quiz": quiz_info if isinstance(quiz_info, dict) else None,
    }


# --- Teacher: grade override (1..10) ---

@app.post("/api/teacher/submissions/{submission_id}/grade")
def override_grade(
    submission_id: int,
    grade: Optional[str] = Form(None),
    db: Session = Depends(get_db),
    teacher: Teacher = Depends(require_teacher),
):
    """Teacher overrides the final grade to an integer in 1..10. IDOR-protected."""
    submission = db.query(Submission).filter(Submission.id == submission_id).first()
    if not submission:
        raise HTTPException(status_code=404, detail="Submission not found")
    assignment = _teacher_owns_submission(db, teacher, submission)
    if not assignment:
        raise HTTPException(status_code=404, detail="Submission not found")

    if grade is None or not str(grade).strip():
        raise HTTPException(status_code=400, detail="Grade is required")
    try:
        grade_int = int(str(grade).strip())
    except (ValueError, TypeError):
        raise HTTPException(status_code=400, detail="Grade must be an integer between 1 and 10")
    if not (1 <= grade_int <= 10):
        raise HTTPException(status_code=400, detail="Grade must be an integer between 1 and 10")

    now = datetime.now(timezone.utc)
    voice_ann = _voice_ann_dict(submission)
    voice_ann["grade_override"] = {
        "by": "teacher",
        "grade": grade_int,
        "at": int(now.timestamp() * 1000),
    }
    submission.voice_annotations = encrypt_value(json.dumps(voice_ann))
    submission.final_grade = grade_int
    if not submission.completed_at:
        submission.completed_at = now
    db.commit()

    return {
        "id": submission.id,
        "final_grade": grade_int,
        "overridden": True,
    }


# --- Teacher: seminar sheet (aggregated anonymous student seminar questions + themes) ---

_STOPWORDS = {
    "the", "a", "an", "and", "or", "but", "if", "then", "else", "when", "at", "from",
    "by", "of", "in", "on", "for", "with", "about", "into", "through", "during",
    "is", "are", "was", "were", "be", "been", "being", "have", "has", "had", "do",
    "does", "did", "will", "would", "could", "should", "may", "might", "must", "can",
    "this", "that", "these", "those", "it", "its", "they", "them", "their", "what",
    "how", "why", "who", "whom", "which", "where", "when", "does", "students",
}


def _theme_words(text: str) -> list[str]:
    """Formulatic theme keywords (no AI): lowercase words longer than 3 chars, not stopwords."""
    words = [w.strip(".,!?;:\"'()[]{}").lower() for w in str(text).split()]
    words = [w for w in words if len(w) > 3 and w not in _STOPWORDS]
    return words


@app.get("/api/teacher/assignments/{assignment_id}/seminar-sheet")
def seminar_sheet(
    assignment_id: int,
    db: Session = Depends(get_db),
    teacher: Teacher = Depends(require_teacher),
):
    """Aggregated anonymous student seminar questions and formulatic themes."""
    if teacher.role == "admin":
        assignment = db.query(Assignment).filter(Assignment.id == assignment_id).first()
    else:
        assignment = (
            db.query(Assignment)
            .filter(Assignment.id == assignment_id, Assignment.teacher_id == teacher.id)
            .first()
        )
    if not assignment:
        raise HTTPException(status_code=404, detail="Assignment not found")

    submissions = db.query(Submission).filter(Submission.assignment_id == assignment_id).all()
    students = []
    theme_counts: dict[str, int] = {}
    for s in submissions:
        student = db.query(Student).filter(Student.id == s.student_id).first()
        voice_ann = _voice_ann_dict(s)
        sq = voice_ann.get("seminar_question")
        if not sq or not str(sq).strip():
            continue
        sq_clean = str(sq).strip()
        students.append({
            "anonymous_id": student.anonymous_id if student else "",
            "seminar_question": sq_clean,
            "final_grade": s.final_grade,
            "chosen_path": voice_ann.get("chosen_path"),
        })
        for word in _theme_words(sq_clean):
            theme_counts[word] = theme_counts.get(word, 0) + 1

    themes = [
        {"theme": word, "count": count}
        for word, count in sorted(theme_counts.items(), key=lambda kv: (-kv[1], kv[0]))
    ][:10]

    return {
        "assignment_id": assignment_id,
        "student_count": len(students),
        "students": students,
        "themes": themes,
    }


# --- Teacher: Disputes ---

def _purge_assignments(db: Session, assignments: List[Assignment], unit_id: str) -> dict:
    """Delete disputes -> submissions -> assignments for a unit and commit transactionally."""
    purged_assignments = 0
    purged_submissions = 0
    purged_disputes = 0
    try:
        for a in assignments:
            sub_ids = [row[0] for row in db.query(Submission.id).filter(Submission.assignment_id == a.id).all()]
            if sub_ids:
                purged_disputes += (
                    db.query(Dispute)
                    .filter(Dispute.submission_id.in_(sub_ids))
                    .delete(synchronize_session=False)
                )
                purged_submissions += (
                    db.query(Submission)
                    .filter(Submission.id.in_(sub_ids))
                    .delete(synchronize_session=False)
                )
            db.delete(a)
            purged_assignments += 1
        db.commit()
    except Exception:
        db.rollback()
        raise
    return {
        "purged_unit": unit_id,
        "purged_assignments": purged_assignments,
        "purged_submissions": purged_submissions,
        "purged_disputes": purged_disputes,
    }


@app.get("/api/teacher/disputes")
def list_disputes(db: Session = Depends(get_db), teacher: Teacher = Depends(require_teacher)):
    if teacher.role == "admin":
        disputes = db.query(Dispute).filter(Dispute.status == "open").all()
    else:
        disputes = (
            db.query(Dispute)
            .join(Submission, Dispute.submission_id == Submission.id)
            .join(Assignment, Submission.assignment_id == Assignment.id)
            .join(Class, Assignment.class_id == Class.id)
            .filter(
                Dispute.status == "open",
                Class.teacher_id == teacher.id,
                Assignment.teacher_id == teacher.id,
            )
            .all()
        )
    result = []
    for d in disputes:
        student = db.query(Student).filter(Student.id == d.student_id).first()
        result.append({
            "id": d.id,
            "student_anonymous_id": student.anonymous_id if student else "",
            "message": d.message,
            "status": d.status,
            "created_at": d.created_at.isoformat() if d.created_at else None,
        })
    return result


@app.post("/api/teacher/disputes/{dispute_id}/resolve")
def resolve_dispute(
    dispute_id: int,
    response: str = Form(...),
    db: Session = Depends(get_db),
    teacher: Teacher = Depends(require_teacher),
):
    clean_response = _validate_non_empty_str(response, "Response", 2000)
    if teacher.role == "admin":
        dispute = db.query(Dispute).filter(Dispute.id == dispute_id).first()
    else:
        dispute = (
            db.query(Dispute)
            .join(Submission, Dispute.submission_id == Submission.id)
            .join(Assignment, Submission.assignment_id == Assignment.id)
            .join(Class, Assignment.class_id == Class.id)
            .filter(
                Dispute.id == dispute_id,
                Class.teacher_id == teacher.id,
                Assignment.teacher_id == teacher.id,
            )
            .first()
        )
    if not dispute:
        raise HTTPException(status_code=404, detail="Dispute not found")
    dispute.teacher_response = clean_response
    dispute.status = "resolved"
    dispute.resolved_at = datetime.now(timezone.utc)
    submission = db.query(Submission).filter(Submission.id == dispute.submission_id).first()
    if submission:
        submission.dispute_resolved = True
        submission.dispute_teacher_response = clean_response
    db.commit()
    return {"status": "resolved"}


# --- Teacher: Purge unit data ---

@app.post("/api/teacher/units/{unit_id}/purge")
def purge_unit(unit_id: str, db: Session = Depends(get_db), teacher: Teacher = Depends(require_teacher)):
    clean_unit_id = _validate_unit_id(unit_id)
    if teacher.role == "admin":
        assignments = db.query(Assignment).filter(Assignment.unit_id == clean_unit_id).all()
    else:
        assignments = db.query(Assignment).filter(
            Assignment.unit_id == clean_unit_id,
            Assignment.teacher_id == teacher.id,
        ).all()
    return _purge_assignments(db, assignments, clean_unit_id)


# --- Student: Join / Sign in to class ---

@app.post("/api/student/join")
def student_join(
    request: Request,
    class_code: str = Form(...),
    anonymous_id: Optional[str] = Form(None),
    db: Session = Depends(get_db),
):
    _rate_limiter.check("student_join", _client_ip(request), limit=60, window_seconds=60)
    clean_code = (class_code or "").strip().upper()
    if not clean_code or len(clean_code) > 20:
        raise HTTPException(status_code=400, detail="Invalid class code")

    cls = db.query(Class).filter(Class.class_code == clean_code).first()
    if not cls:
        raise HTTPException(status_code=404, detail="Invalid class code")

    clean_id = (anonymous_id or "").strip()
    if clean_id:
        if len(clean_id) > 50:
            raise HTTPException(status_code=400, detail="Anonymous ID must be 50 characters or fewer")
        student = db.query(Student).filter(
            Student.anonymous_id == clean_id,
            Student.class_id == cls.id,
        ).first()
        if not student:
            raise HTTPException(status_code=404, detail="Anonymous ID not found in this class")
        token = create_student_token(student.id, student.anonymous_id, cls.id)
        return {
            "anonymous_id": student.anonymous_id,
            "student_id": student.id,
            "class_id": cls.id,
            "class_name": cls.name,
            "existing": True,
            "student_token": token,
            "token_type": "bearer",
        }

    # Generate unique anonymous ID with retry loop for collisions
    student = None
    for _ in range(5):
        new_anon_id = _generate_unique_anon_id(db)
        candidate = Student(anonymous_id=new_anon_id, class_id=cls.id)
        db.add(candidate)
        try:
            db.commit()
            db.refresh(candidate)
            student = candidate
            break
        except IntegrityError:
            db.rollback()
            continue

    if not student:
        raise HTTPException(status_code=500, detail="Could not create student ID, please try again")

    token = create_student_token(student.id, student.anonymous_id, cls.id)
    return {
        "anonymous_id": student.anonymous_id,
        "student_id": student.id,
        "class_id": cls.id,
        "class_name": cls.name,
        "existing": False,
        "student_token": token,
        "token_type": "bearer",
    }


# --- Student: List active assignments in student's class ---

@app.get("/api/student/assignments")
def list_student_assignments(
    anonymous_id: Optional[str] = None,
    student: Student = Depends(get_current_student),
    db: Session = Depends(get_db),
):
    _verify_optional_anonymous_id(student, anonymous_id)
    assignments = (
        db.query(Assignment)
        .filter(Assignment.class_id == student.class_id, Assignment.is_active == True)  # noqa: E712
        .all()
    )
    result = []
    for a in assignments:
        text_obj = db.query(ReadingText).filter(ReadingText.id == a.text_id).first()
        sub = (
            db.query(Submission)
            .filter(Submission.student_id == student.id, Submission.assignment_id == a.id)
            .first()
        )
        result.append({
            "id": a.id,
            "title": a.title,
            "text_title": text_obj.title if text_obj else "",
            "text_author": text_obj.author if text_obj else "",
            "unit_id": a.unit_id,
            "submission_id": sub.id if sub else None,
            "submission_status": sub.status if sub else None,
            "ai_confidence_score": sub.ai_confidence_score if sub else None,
            "final_grade": sub.final_grade if sub else None,
        })
    return result


# --- Student: Get assignment ---

@app.get("/api/student/assignments/{assignment_id}")
def get_student_assignment(
    assignment_id: int,
    anonymous_id: Optional[str] = None,
    student: Student = Depends(get_current_student),
    db: Session = Depends(get_db),
):
    _verify_optional_anonymous_id(student, anonymous_id)

    assignment = db.query(Assignment).filter(Assignment.id == assignment_id).first()
    if not assignment or not assignment.is_active:
        raise HTTPException(status_code=404, detail="Assignment not found")

    if student.class_id != assignment.class_id:
        raise HTTPException(status_code=403, detail="Not in this class")

    text_obj = db.query(ReadingText).filter(ReadingText.id == assignment.text_id).first()

    submission = db.query(Submission).filter(
        Submission.student_id == student.id,
        Submission.assignment_id == assignment_id,
    ).first()

    reading_check_qs = _safe_json_loads(assignment.reading_check_questions, [])
    socratic_qs = _safe_json_loads(assignment.socratic_questions, [])

    # Chosen path + assigned subset are stored (encrypted) on the submission's
    # voice_annotations once the student locks a path. Empty until chosen.
    chosen_path: Optional[str] = None
    assigned_subset: List[Dict[str, Any]] = []
    assigned_open: List[Dict[str, Any]] = []
    assigned_mcqs: List[Dict[str, Any]] = []
    saved_themes: Optional[str] = None
    saved_seminar_q: Optional[str] = None
    if submission and submission.voice_annotations:
        try:
            voice_ann = json.loads(decrypt_value(submission.voice_annotations))
            if isinstance(voice_ann, dict):
                chosen_path = voice_ann.get("chosen_path")
                saved_themes = voice_ann.get("themes")
                saved_seminar_q = voice_ann.get("seminar_question")
                subset = voice_ann.get("subset")
                if isinstance(subset, dict):
                    assigned_open = _strip_answer_key(subset.get("open", []))
                    assigned_mcqs = _strip_answer_key(subset.get("mcqs", []))
                    assigned_subset = assigned_open + assigned_mcqs
        except Exception:
            chosen_path = None
            assigned_subset = []
            assigned_open = []
            assigned_mcqs = []

    return {
        "assignment": {
            "id": assignment.id,
            "title": assignment.title,
            "text_title": text_obj.title if text_obj else "",
            "text_author": text_obj.author if text_obj else "",
            "text_content": text_obj.get_content() if text_obj else "",
            "reading_check_questions": _strip_answer_key(reading_check_qs) if isinstance(reading_check_qs, list) else [],
            "socratic_questions": socratic_qs if isinstance(socratic_qs, list) else [],
        },
        "available_paths": ["voice_2", "mix_1_3", "mcq_6"],
        "chosen_path": chosen_path,
        "assigned_subset": assigned_subset,
        "assigned_questions": {"open": assigned_open, "mcqs": assigned_mcqs},
        "seminar_question": saved_seminar_q,
        "themes": saved_themes,
        "submission": {
            "id": submission.id if submission else None,
            "status": submission.status if submission else None,
            "reading_check_answers": _safe_json_loads(decrypt_value(submission.reading_check_answers), None) if submission and submission.reading_check_answers else None,
            "dialogue_turns": _safe_json_loads(decrypt_value(submission.dialogue_turns), None) if submission and submission.dialogue_turns else None,
            "annotations": _safe_json_loads(decrypt_value(submission.annotations), None) if submission and submission.annotations else None,
            "quotes": _safe_json_loads(decrypt_value(submission.quotes), None) if submission and submission.quotes else None,
            "ai_confidence_score": submission.ai_confidence_score if submission else None,
            "final_grade": submission.final_grade if submission else None,
            "dispute_message": submission.dispute_message if submission else None,
            "dispute_resolved": submission.dispute_resolved if submission else False,
            "dispute_teacher_response": submission.dispute_teacher_response if submission else None,
        },
    }


# --- Student: Start assignment (idempotent submission creation) ---

@app.post("/api/student/assignments/{assignment_id}/start")
def start_student_assignment(
    assignment_id: int,
    anonymous_id: Optional[str] = Form(None),
    student: Student = Depends(get_current_student),
    db: Session = Depends(get_db),
):
    _verify_optional_anonymous_id(student, anonymous_id)

    assignment = db.query(Assignment).filter(Assignment.id == assignment_id).first()
    if not assignment or not assignment.is_active:
        raise HTTPException(status_code=404, detail="Assignment not found")

    if student.class_id != assignment.class_id:
        raise HTTPException(status_code=403, detail="Not in this class")

    submission = db.query(Submission).filter(
        Submission.student_id == student.id,
        Submission.assignment_id == assignment.id,
    ).first()

    if not submission:
        submission = Submission(
            student_id=student.id,
            assignment_id=assignment.id,
            status="started",
            ai_confidence_score=None,
            final_grade=None,
            dispute_resolved=False,
        )
        db.add(submission)
        try:
            db.commit()
            db.refresh(submission)
        except IntegrityError:
            db.rollback()
            submission = db.query(Submission).filter(
                Submission.student_id == student.id,
                Submission.assignment_id == assignment.id,
            ).first()
            if not submission:
                raise HTTPException(status_code=500, detail="Could not start assignment")

    return {
        "id": submission.id,
        "submission_id": submission.id,
        "assignment_id": assignment.id,
        "status": submission.status,
    }


# --- Student: Submit reading check ---

@app.post("/api/student/submissions/{submission_id}/reading-check")
def submit_reading_check(
    request: Request,
    submission_id: int,
    answers: str = Form(...),
    anonymous_id: Optional[str] = Form(None),
    student: Student = Depends(get_current_student),
    db: Session = Depends(get_db),
):
    _rate_limiter.check("ai_endpoint", _client_ip(request), limit=40, window_seconds=60)
    _rate_limiter.check("ai_student", str(student.id), limit=15, window_seconds=60)
    _verify_optional_anonymous_id(student, anonymous_id)

    submission = db.query(Submission).filter(
        Submission.id == submission_id,
        Submission.student_id == student.id,
    ).first()
    if not submission:
        raise HTTPException(status_code=404, detail="Submission not found")

    if submission.status != "started":
        raise HTTPException(status_code=409, detail="Reading check has already been submitted")

    answers_list = _parse_and_validate_answers(answers)
    submission.reading_check_answers = encrypt_value(json.dumps(answers_list))
    submission.status = "reading_check"
    db.commit()

    # Evaluate with AI (always clamped server-side to int 1..10)
    eval_result = asyncio.run(evaluate_reading_check(answers_list))
    raw_score = eval_result.get("confidence_score", 1)
    try:
        clamped_score = min(10, max(1, int(raw_score)))
    except (ValueError, TypeError):
        clamped_score = 1
    weak_points = eval_result.get("weak_points", [])
    if not isinstance(weak_points, list):
        weak_points = []
    weak_points = [str(wp)[:300] for wp in weak_points[:10]]
    eval_note = str(eval_result.get("reading_check_eval", ""))[:1000]

    submission.ai_confidence_score = clamped_score
    submission.ai_weak_points = encrypt_value(json.dumps(weak_points))
    submission.ai_reading_check_eval = encrypt_value(json.dumps(eval_note))
    submission.status = "dialogue"
    db.commit()

    return {
        "confidence_score": submission.ai_confidence_score,
        "weak_points": weak_points,
        "status": submission.status,
    }


# --- Student: Save dialogue turn (server-enforced turns + AI reply) ---

@app.post("/api/student/submissions/{submission_id}/dialogue")
def save_dialogue_turn(
    request: Request,
    submission_id: int,
    turn: str = Form(...),
    anonymous_id: Optional[str] = Form(None),
    student: Student = Depends(get_current_student),
    db: Session = Depends(get_db),
):
    _rate_limiter.check("ai_endpoint", _client_ip(request), limit=40, window_seconds=60)
    _rate_limiter.check("ai_student", str(student.id), limit=20, window_seconds=60)
    _verify_optional_anonymous_id(student, anonymous_id)

    submission = db.query(Submission).filter(
        Submission.id == submission_id,
        Submission.student_id == student.id,
    ).first()
    if not submission:
        raise HTTPException(status_code=404, detail="Submission not found")

    if submission.status in ("started", "reading_check"):
        raise HTTPException(
            status_code=409,
            detail="Complete the reading check before submitting dialogue turns",
        )
    if submission.status == "completed":
        raise HTTPException(
            status_code=409,
            detail="Dialogue is already complete (maximum 4 turns reached)",
        )
    if submission.status != "dialogue":
        raise HTTPException(status_code=409, detail="Dialogue is not active for this submission")

    turn_data = _parse_json_field(turn, "turn")
    if not isinstance(turn_data, dict):
        raise HTTPException(status_code=400, detail="turn must be a JSON object")

    # Never trust client-supplied speaker, turn_count, status, final_grade, or ai_confidence_score
    raw_response = turn_data.get("response")
    if not isinstance(raw_response, str):
        raise HTTPException(status_code=400, detail="turn.response must be a non-empty string")
    clean_response = CONTROL_CHARS_RE.sub("", raw_response).strip()
    if not clean_response:
        raise HTTPException(status_code=400, detail="Dialogue response cannot be empty")
    if len(clean_response) > 4000:
        raise HTTPException(status_code=400, detail="Dialogue response must be 4000 characters or fewer")

    existing = _safe_json_loads(decrypt_value(submission.dialogue_turns), []) if submission.dialogue_turns else []
    if not isinstance(existing, list):
        existing = []

    student_turns_before = [t for t in existing if isinstance(t, dict) and t.get("speaker") == "student"]
    if len(student_turns_before) >= MAX_STUDENT_TURNS:
        submission.status = "completed"
        if not submission.completed_at:
            submission.completed_at = datetime.now(timezone.utc)
        if submission.final_grade is None:
            submission.final_grade = min(10, 3 + MAX_STUDENT_TURNS)
        db.commit()
        raise HTTPException(status_code=409, detail="Dialogue is already complete (maximum 4 turns reached)")

    now_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
    existing.append({
        "speaker": "student",
        "response": clean_response,
        "timestamp": now_ms,
    })

    turn_count = len(student_turns_before) + 1
    ai_reply: Optional[str] = None

    if turn_count >= MAX_STUDENT_TURNS:
        submission.status = "completed"
        submission.completed_at = datetime.now(timezone.utc)
        submission.final_grade = min(10, 3 + turn_count)
    else:
        # Find previous AI question and excerpt for grounded Socratic follow-up
        prev_ai_q = ""
        for t in reversed(existing[:-1]):
            if isinstance(t, dict) and t.get("speaker") == "ai" and isinstance(t.get("question"), str):
                prev_ai_q = t["question"]
                break
        assignment = db.query(Assignment).filter(Assignment.id == submission.assignment_id).first()
        if not prev_ai_q and assignment:
            socratic_qs = _safe_json_loads(assignment.socratic_questions, [])
            if isinstance(socratic_qs, list) and socratic_qs and isinstance(socratic_qs[0], dict):
                prev_ai_q = str(socratic_qs[0].get("question", ""))
        text_excerpt = ""
        if assignment:
            text_obj = db.query(ReadingText).filter(ReadingText.id == assignment.text_id).first()
            if text_obj:
                text_excerpt = (text_obj.get_content() or "")[:1500]
        ai_reply = asyncio.run(generate_socratic_followup(clean_response, prev_ai_q, text_excerpt))
        existing.append({
            "speaker": "ai",
            "question": ai_reply,
            "timestamp": int(datetime.now(timezone.utc).timestamp() * 1000),
        })

    submission.dialogue_turns = encrypt_value(json.dumps(existing))
    db.commit()
    return {
        "status": submission.status,
        "turn_count": turn_count,
        "final_grade": submission.final_grade,
        "ai_reply": ai_reply,
    }


# --- Student: Save annotation ---

@app.post("/api/student/submissions/{submission_id}/annotation")
def save_annotation(
    submission_id: int,
    annotation: str = Form(...),
    anonymous_id: Optional[str] = Form(None),
    student: Student = Depends(get_current_student),
    db: Session = Depends(get_db),
):
    _verify_optional_anonymous_id(student, anonymous_id)

    submission = db.query(Submission).filter(
        Submission.id == submission_id,
        Submission.student_id == student.id,
    ).first()
    if not submission:
        raise HTTPException(status_code=404, detail="Submission not found")

    ann = _parse_and_validate_annotation(annotation)
    existing = _safe_json_loads(decrypt_value(submission.annotations), []) if submission.annotations else []
    if not isinstance(existing, list):
        existing = []
    if len(existing) >= MAX_ANNOTATIONS:
        raise HTTPException(status_code=400, detail=f"Maximum {MAX_ANNOTATIONS} annotations per submission")
    existing.append(ann)
    submission.annotations = encrypt_value(json.dumps(existing))
    db.commit()
    return {"saved": True}


# --- Student: Save quote ---

@app.post("/api/student/submissions/{submission_id}/quote")
def save_quote(
    submission_id: int,
    quote: str = Form(...),
    anonymous_id: Optional[str] = Form(None),
    student: Student = Depends(get_current_student),
    db: Session = Depends(get_db),
):
    _verify_optional_anonymous_id(student, anonymous_id)

    submission = db.query(Submission).filter(
        Submission.id == submission_id,
        Submission.student_id == student.id,
    ).first()
    if not submission:
        raise HTTPException(status_code=404, detail="Submission not found")

    q = _parse_and_validate_quote(quote)
    existing = _safe_json_loads(decrypt_value(submission.quotes), []) if submission.quotes else []
    if not isinstance(existing, list):
        existing = []
    if len(existing) >= MAX_QUOTES:
        raise HTTPException(status_code=400, detail=f"Maximum {MAX_QUOTES} quotes per submission")
    existing.append(q)
    submission.quotes = encrypt_value(json.dumps(existing))
    db.commit()
    return {"saved": True}


# --- Student: Choose response path (locked once per submission) ---

@app.post("/api/student/submissions/{submission_id}/choose-path")
def choose_student_path(
    submission_id: int,
    path: Optional[str] = Form(None),
    anonymous_id: Optional[str] = Form(None),
    student: Student = Depends(get_current_student),
    db: Session = Depends(get_db),
):
    _verify_optional_anonymous_id(student, anonymous_id)

    submission = db.query(Submission).filter(
        Submission.id == submission_id,
        Submission.student_id == student.id,
    ).first()
    if not submission:
        raise HTTPException(status_code=404, detail="Submission not found")

    assignment = db.query(Assignment).filter(Assignment.id == submission.assignment_id).first()
    if not assignment:
        raise HTTPException(status_code=404, detail="Assignment not found")
    if student.class_id != assignment.class_id:
        raise HTTPException(status_code=403, detail="Not in this class")

    clean_path = (path or "").strip()
    if clean_path not in ("voice_2", "mix_1_3", "mcq_6", "typed"):
        raise HTTPException(status_code=400, detail="path must be 'voice_2', 'mix_1_3', 'mcq_6', or 'typed'")

    # Lock once: a path can only be chosen per submission (no re-roll/switch).
    existing_va = {}
    if submission.voice_annotations:
        try:
            existing_va = json.loads(decrypt_value(submission.voice_annotations)) or {}
        except Exception:
            existing_va = {}
    if not isinstance(existing_va, dict):
        existing_va = {}
    if existing_va.get("chosen_path"):
        raise HTTPException(status_code=409, detail="Path already locked; cannot re-roll or switch")

    socratic_qs = _safe_json_loads(assignment.socratic_questions, [])
    reading_qs = _safe_json_loads(assignment.reading_check_questions, [])
    if not isinstance(socratic_qs, list):
        socratic_qs = []
    if not isinstance(reading_qs, list):
        reading_qs = []

    mcq_count_needed = 0
    if clean_path == "voice_2":
        open_qs = random.sample(socratic_qs, min(2, len(socratic_qs))) if socratic_qs else []
    elif clean_path == "mcq_6":
        open_qs = []
        mcq_count_needed = 6
    else:
        # mix_1_3 (and legacy alias 'typed'): 1 open-ended + 3 MCQs
        open_qs = random.sample(socratic_qs, min(1, len(socratic_qs))) if socratic_qs else []
        mcq_count_needed = 3

    mcq_pool = [q for q in reading_qs if isinstance(q, dict) and "options" in q]
    subset_mcqs = []
    if mcq_count_needed > 0 and mcq_pool:
        for mcq in random.sample(mcq_pool, min(mcq_count_needed, len(mcq_pool))):
            options = list(mcq.get("options", []))
            correct_index = mcq.get("correct_index")
            if isinstance(correct_index, bool) or not isinstance(correct_index, int) or not (0 <= correct_index <= 3):
                raise HTTPException(status_code=400, detail="Each MCQ must have a valid correct_index (0-3)")
            correct_option = options[correct_index]
            random.shuffle(options)
            display_index = options.index(correct_option)
            subset_mcqs.append({
                "id": mcq["id"],
                "question": mcq["question"],
                "options": options,
                "feedback": mcq.get("feedback", ""),
                "correct_display_index": display_index,
            })

    subset = {
        "open": [{"id": q["id"], "question": q["question"]} for q in open_qs if isinstance(q, dict)],
        "mcqs": subset_mcqs,
    }
    voice_ann = {
        "chosen_path": clean_path,
        "path_locked_at": int(datetime.now(timezone.utc).timestamp() * 1000),
        "subset": subset,
    }
    submission.voice_annotations = encrypt_value(json.dumps(voice_ann))
    db.commit()

    # Return clean questions: zero correct_index, never correct_display_index.
    clean_mcqs = [
        {"id": m["id"], "question": m["question"], "options": m["options"], "feedback": m.get("feedback", "")}
        for m in subset_mcqs
    ]
    return {
        "chosen_path": clean_path,
        "available_paths": ["voice_2", "mix_1_3", "mcq_6"],
        "questions": {
            "open": subset["open"],
            "mcqs": clean_mcqs,
        },
    }


# --- Student: Quiz (pass/fail, max 1 pt, only after DEJ submitted) ---

@app.post("/api/student/submissions/{submission_id}/quiz")
def submit_quiz(
    submission_id: int,
    answers: Optional[str] = Form(None),
    anonymous_id: Optional[str] = Form(None),
    student: Student = Depends(get_current_student),
    db: Session = Depends(get_db),
):
    _verify_optional_anonymous_id(student, anonymous_id)

    submission = db.query(Submission).filter(
        Submission.id == submission_id,
        Submission.student_id == student.id,
    ).first()
    if not submission:
        raise HTTPException(status_code=404, detail="Submission not found")

    assignment = db.query(Assignment).filter(Assignment.id == submission.assignment_id).first()
    if not assignment:
        raise HTTPException(status_code=404, detail="Assignment not found")
    if student.class_id != assignment.class_id:
        raise HTTPException(status_code=403, detail="Not in this class")

    # DEJ must be submitted (dialogue complete) before the quiz.
    if submission.status != "completed":
        raise HTTPException(status_code=409, detail="DEJ must be submitted before taking the quiz")

    voice_ann = {}
    if submission.voice_annotations:
        try:
            voice_ann = json.loads(decrypt_value(submission.voice_annotations)) or {}
        except Exception:
            voice_ann = {}
    if not isinstance(voice_ann, dict):
        voice_ann = {}

    chosen_path = voice_ann.get("chosen_path")
    if not chosen_path:
        raise HTTPException(status_code=400, detail="Choose a path before taking the quiz")

    # Quiz is only meaningful on the typed path (voice_2 stores 0 MCQs).
    if chosen_path != "typed":
        raise HTTPException(status_code=400, detail="Quiz is only available on the typed path")

    # Idempotent: a submitted quiz is not re-graded and cannot award points twice.
    prev_quiz = voice_ann.get("quiz")
    if isinstance(prev_quiz, dict):
        return {
            "passed": bool(prev_quiz.get("passed", False)),
            "points_awarded": int(prev_quiz.get("points_awarded", 0)),
            "final_grade": submission.final_grade,
            "quiz_taken": True,
        }

    answers_data = _safe_json_loads(answers if answers is not None else "[]", "answers")
    if not isinstance(answers_data, list):
        raise HTTPException(status_code=400, detail="answers must be a JSON array")

    subset = voice_ann.get("subset")
    mcqs = subset.get("mcqs", []) if isinstance(subset, dict) else []
    correct_by_id = {}
    for m in mcqs:
        if isinstance(m, dict) and "id" in m and "correct_display_index" in m:
            correct_by_id[m["id"]] = m["correct_display_index"]

    total = len(correct_by_id)
    correct_count = 0
    for ans in answers_data:
        if not isinstance(ans, dict):
            continue
        qid = ans.get("id")
        idx = ans.get("answer_index", ans.get("answer"))
        if isinstance(idx, bool):
            continue
        if qid in correct_by_id and idx == correct_by_id[qid]:
            correct_count += 1

    # Pass/fail only: pass requires every MCQ correct. Max 1 pt impact.
    passed = total > 0 and correct_count == total
    points = 1 if passed else 0
    new_grade = submission.final_grade if isinstance(submission.final_grade, int) else 0
    if passed:
        new_grade = min(10, new_grade + points)
    submission.final_grade = new_grade

    voice_ann["quiz"] = {
        "passed": passed,
        "points_awarded": points,
        "taken_at": int(datetime.now(timezone.utc).timestamp() * 1000),
    }
    submission.voice_annotations = encrypt_value(json.dumps(voice_ann))
    db.commit()

    # No per-question feedback: only pass/fail and points.
    return {
        "passed": passed,
        "points_awarded": points,
        "final_grade": submission.final_grade,
        "quiz_taken": True,
    }


# --- Student: Final submit — lock DEJ + quiz into a formulatic grade ---

@app.post("/api/student/submissions/{submission_id}/submit")
def submit_submission(
    submission_id: int,
    seminar_question: Optional[str] = Form(None),
    themes: Optional[str] = Form(None),
    quote: Optional[str] = Form(None),
    page: Optional[str] = Form(None),
    open_responses: Optional[str] = Form(None),
    mcq_answers: Optional[str] = Form(None),
    anonymous_id: Optional[str] = Form(None),
    student: Student = Depends(get_current_student),
    db: Session = Depends(get_db),
):
    """Finalize a submission across all paths, persisting Review modal edits,
    quotes, themes, and seminar question; grading MCQs strictly server-side;
    and locking idempotently so teacher grade overrides are preserved."""
    _verify_optional_anonymous_id(student, anonymous_id)

    submission = db.query(Submission).filter(
        Submission.id == submission_id,
        Submission.student_id == student.id,
    ).first()
    if not submission:
        raise HTTPException(status_code=404, detail="Submission not found")

    assignment = db.query(Assignment).filter(Assignment.id == submission.assignment_id).first()
    if not assignment:
        raise HTTPException(status_code=404, detail="Assignment not found")
    if student.class_id != assignment.class_id:
        raise HTTPException(status_code=403, detail="Not in this class")

    voice_ann = _voice_ann_dict(submission)
    chosen_path = voice_ann.get("chosen_path")
    if not chosen_path:
        raise HTTPException(status_code=400, detail="Choose a path before submitting")

    # Once locked, re-submit returns the stored grade without recomputing,
    # preserving teacher grade_override / final_grade.
    submitted_info = voice_ann.get("submitted")
    if isinstance(submitted_info, dict):
        return {
            "status": "completed",
            "final_grade": submission.final_grade,
            "dej_score": int(submitted_info.get("dej_score", 0)),
            "quiz_points": int(submitted_info.get("quiz_points", 0)),
            "mcq_correct": submitted_info.get("mcq_correct"),
            "mcq_total": submitted_info.get("mcq_total"),
            "elapsed_seconds": int(submitted_info.get("elapsed_seconds", 0)),
            "flags": submitted_info.get("flags", {}),
            "breakdown": {},
            "chosen_path": chosen_path,
            "themes": voice_ann.get("themes"),
            "seminar_question": voice_ann.get("seminar_question"),
        }

    # Legacy 'typed' path preserves existing contract (requires completed DEJ first).
    if chosen_path == "typed" and submission.status != "completed":
        raise HTTPException(status_code=409, detail="DEJ must be submitted before final submission")

    text_obj = db.query(ReadingText).filter(ReadingText.id == assignment.text_id).first()
    passage_text = text_obj.get_content() if text_obj else ""
    now = datetime.now(timezone.utc)
    now_ms = int(now.timestamp() * 1000)

    # Persist optional quote + page added in Review modal (deduplicated)
    clean_quote = CONTROL_CHARS_RE.sub("", str(quote or "")).strip()[:450]
    clean_page = CONTROL_CHARS_RE.sub("", str(page or "")).strip()[:30]
    if clean_quote:
        existing_quotes = _json_list_field(submission, "quotes")
        if not any(isinstance(q, dict) and str(q.get("quote", "")).strip() == clean_quote for q in existing_quotes):
            q_check = verify_quote_in_passage(clean_quote, passage_text, clean_page)
            existing_quotes.append({
                "type": "quote",
                "quote": clean_quote,
                "page": clean_page,
                "line_hint": q_check.get("line"),
                "quote_status": q_check.get("status"),
                "timestamp": now_ms,
            })
            submission.quotes = encrypt_value(json.dumps(existing_quotes))

    # Persist optional open-ended responses / typo fixes (student-authored only)
    subset = voice_ann.get("subset") if isinstance(voice_ann.get("subset"), dict) else {}
    assigned_open_map = {
        str(q.get("id")): str(q.get("question", ""))
        for q in (subset.get("open") or [])
        if isinstance(q, dict) and "id" in q
    }
    if open_responses is not None and str(open_responses).strip():
        parsed_open = _parse_json_field(open_responses, "open_responses")
        existing_turns = _json_list_field(submission, "dialogue_turns")
        if isinstance(parsed_open, dict):
            for qid, resp in parsed_open.items():
                if not isinstance(resp, str):
                    continue
                clean_resp = CONTROL_CHARS_RE.sub("", resp).strip()[:4000]
                if not clean_resp:
                    continue
                q_key = str(qid)
                updated = False
                for t in existing_turns:
                    if isinstance(t, dict) and t.get("speaker") == "student" and str(t.get("question_id", "")) == q_key:
                        t["response"] = clean_resp
                        updated = True
                        break
                if not updated and q_key in assigned_open_map:
                    existing_turns.append({
                        "speaker": "student",
                        "question_id": q_key,
                        "question": assigned_open_map[q_key],
                        "response": clean_resp,
                        "timestamp": now_ms,
                    })
            submission.dialogue_turns = encrypt_value(json.dumps(existing_turns))

    if seminar_question and str(seminar_question).strip():
        voice_ann["seminar_question"] = CONTROL_CHARS_RE.sub("", str(seminar_question)).strip()[:1000]
    if themes and str(themes).strip():
        voice_ann["themes"] = CONTROL_CHARS_RE.sub("", str(themes)).strip()[:300]

    # Server-side MCQ grading for mix_1_3 / mcq_6 (never leaks answer key)
    mcq_correct: Optional[int] = None
    mcq_total: Optional[int] = None
    if chosen_path in ("mix_1_3", "mcq_6"):
        assigned_mcqs = [m for m in (subset.get("mcqs") or []) if isinstance(m, dict) and "correct_display_index" in m]
        correct_by_id = {str(m["id"]): m["correct_display_index"] for m in assigned_mcqs}
        mcq_total = len(correct_by_id)
        parsed_mcqs = _parse_json_field(mcq_answers, "mcq_answers") if mcq_answers else []
        if not isinstance(parsed_mcqs, list):
            raise HTTPException(status_code=400, detail="mcq_answers must be a JSON array")
        ans_map = {}
        for item in parsed_mcqs:
            if not isinstance(item, dict):
                continue
            qid = str(item.get("id", ""))
            idx = item.get("answer_index", item.get("answer"))
            if not isinstance(idx, bool) and isinstance(idx, int) and 0 <= idx <= 3:
                ans_map[qid] = idx
        mcq_correct = sum(1 for qid, corr in correct_by_id.items() if ans_map.get(qid) == corr)
        voice_ann["quiz"] = {
            "correct": mcq_correct,
            "total": mcq_total,
            "passed": mcq_total > 0 and mcq_correct == mcq_total,
            "points_awarded": mcq_correct,
            "taken_at": now_ms,
        }

    breakdown = _compute_dej_breakdown(submission, passage_text)
    flags = _compute_flags(submission)

    has_seminar_prep = bool(voice_ann.get("seminar_question") or voice_ann.get("themes"))
    prep_pt = 1 if has_seminar_prep else 0
    quote_evidence_count = breakdown["verified_quote_count"] + breakdown["book_quote_count"]

    if chosen_path == "typed":
        quiz_info = voice_ann.get("quiz")
        quiz_points = 1 if (isinstance(quiz_info, dict) and bool(quiz_info.get("passed"))) else 0
        dej_score = int(breakdown["dej_score"])
        total = min(10, dej_score + quiz_points)
    elif chosen_path == "voice_2":
        # 2 substantive open turns (5 pts) + verified/book quotes (4 pts) + seminar Q/themes (1 pt) = 10
        open_pts = min(5, 3 if breakdown["substantive_turns"] == 1 else (5 if breakdown["substantive_turns"] >= 2 else 0))
        quote_pts = min(4, breakdown["verified_quote_count"] * 2 + breakdown["book_quote_count"] * 2)
        if breakdown["verified_quote_count"] == 1 and quote_pts < 3:
            quote_pts = 3
        dej_score = open_pts + quote_pts
        quiz_points = 0
        total = min(10, dej_score + prep_pt)
    elif chosen_path == "mix_1_3":
        # 1 substantive open turn (3 pts) + 3 MCQs (3 pts) + quote (3 pts) + seminar Q/themes (1 pt) = 10
        open_pts = 3 if breakdown["substantive_turns"] >= 1 else 0
        mcq_pts = min(3, mcq_correct or 0)
        quote_pts = 3 if breakdown["verified_quote_count"] >= 1 else (2 if breakdown["book_quote_count"] >= 1 else 0)
        dej_score = open_pts + quote_pts
        quiz_points = mcq_pts
        total = min(10, open_pts + mcq_pts + quote_pts + prep_pt)
    else:  # mcq_6
        # 6 MCQs (6 pts) + quote (3 pts) + seminar Q/themes (1 pt) = 10
        mcq_pts = min(6, mcq_correct or 0)
        quote_pts = 3 if breakdown["verified_quote_count"] >= 1 else (2 if breakdown["book_quote_count"] >= 1 else 0)
        dej_score = quote_pts
        quiz_points = mcq_pts
        total = min(10, mcq_pts + quote_pts + prep_pt)

    # Lock status='completed' on first submit across all paths
    submission.status = "completed"
    started_at = _aware_utc(submission.created_at)
    if not submission.completed_at:
        submission.completed_at = now
    finished_at = _aware_utc(submission.completed_at)
    elapsed_seconds = int((finished_at - started_at).total_seconds()) if (started_at and finished_at) else 0

    voice_ann["submitted"] = {
        "at": now_ms,
        "grade": total,
        "dej_score": dej_score,
        "quiz_points": quiz_points,
        "mcq_correct": mcq_correct,
        "mcq_total": mcq_total,
        "elapsed_seconds": elapsed_seconds,
        "flags": flags,
    }
    submission.voice_annotations = encrypt_value(json.dumps(voice_ann))
    submission.final_grade = total
    db.commit()

    return {
        "status": "completed",
        "final_grade": total,
        "dej_score": dej_score,
        "quiz_points": quiz_points,
        "mcq_correct": mcq_correct,
        "mcq_total": mcq_total,
        "elapsed_seconds": elapsed_seconds,
        "flags": flags,
        "breakdown": breakdown,
        "chosen_path": chosen_path,
        "themes": voice_ann.get("themes"),
        "seminar_question": voice_ann.get("seminar_question"),
        "quote_evidence_count": quote_evidence_count,
    }


# --- Student: Submit dispute ---

@app.post("/api/student/submissions/{submission_id}/dispute")
def submit_dispute(
    submission_id: int,
    message: str = Form(...),
    anonymous_id: Optional[str] = Form(None),
    student: Student = Depends(get_current_student),
    db: Session = Depends(get_db),
):
    _verify_optional_anonymous_id(student, anonymous_id)

    submission = db.query(Submission).filter(
        Submission.id == submission_id,
        Submission.student_id == student.id,
    ).first()
    if not submission:
        raise HTTPException(status_code=404, detail="Submission not found")

    clean_message = _validate_non_empty_str(message, "Dispute message", 2000)

    # Max 1 open dispute per submission: a second open dispute conflicts (409).
    existing_open = (
        db.query(Dispute)
        .filter(Dispute.submission_id == submission.id, Dispute.status == "open")
        .first()
    )
    if existing_open:
        raise HTTPException(status_code=409, detail="Only one open dispute is allowed per submission")

    # Students cannot alter final_grade, ai_confidence_score, status, or dispute_resolved
    submission.dispute_message = clean_message
    dispute = Dispute(submission_id=submission.id, student_id=student.id, message=clean_message)
    db.add(dispute)
    db.commit()
    return {"status": "dispute_submitted"}


# ============================================================
# ADMIN ROUTES — Metadata only, no decrypted student content
# ============================================================

@app.get("/api/admin/health")
def admin_health(user: Teacher = Depends(require_admin)):
    """System health and configuration flags (booleans only, never secret values)."""
    keys = {
        "openrouter": bool((os.getenv("OPENROUTER_API_KEY") or "").strip()),
        "groq": bool((os.getenv("GROQ_API_KEY") or "").strip()),
        "gemini": bool((os.getenv("GEMINI_API_KEY") or "").strip()),
        "huggingface": bool((os.getenv("HUGGINGFACE_API_KEY") or "").strip()),
    }
    return {
        "status": "ok",
        "database": engine.dialect.name,
        "ai_keys_configured": keys,
        "secret_key_configured": bool((os.getenv("SECRET_KEY") or "").strip()),
        "encryption_key_configured": bool((os.getenv("ENCRYPTION_KEY") or "").strip()),
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


@app.get("/api/admin/teachers")
def admin_list_teachers(user: Teacher = Depends(require_admin), db: Session = Depends(get_db)):
    teachers = db.query(Teacher).all()
    return [
        {
            "id": t.id,
            "username": t.username,
            "role": t.role,
            "email": t.email,
            "created_at": t.created_at.isoformat() if t.created_at else None,
        }
        for t in teachers
    ]


@app.post("/api/admin/teachers")
def admin_create_teacher(
    username: str = Form(...),
    password: str = Form(...),
    email: Optional[str] = Form(None),
    user: Teacher = Depends(require_admin),
    db: Session = Depends(get_db),
):
    """Admin-only endpoint to create a teacher account."""
    clean_username = _validate_username(username)
    clean_password = _validate_password(password, min_len=6)
    if db.query(Teacher).filter(Teacher.username == clean_username).first():
        raise HTTPException(status_code=400, detail="Username already exists")

    clean_email = (email or "").strip() or None
    if clean_email and len(clean_email) > 100:
        raise HTTPException(status_code=400, detail="Email must be 100 characters or fewer")

    teacher = Teacher(
        username=clean_username,
        password_hash=get_password_hash(clean_password),
        email=clean_email,
        role="teacher",
    )
    db.add(teacher)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(status_code=400, detail="Username already exists")
    db.refresh(teacher)
    return {
        "id": teacher.id,
        "username": teacher.username,
        "role": teacher.role,
        "email": teacher.email,
        "created_at": teacher.created_at.isoformat() if teacher.created_at else None,
    }


@app.get("/api/admin/students")
def admin_list_students(user: Teacher = Depends(require_admin), db: Session = Depends(get_db)):
    students = db.query(Student).all()
    result = []
    for s in students:
        cls = db.query(Class).filter(Class.id == s.class_id).first()
        teacher = db.query(Teacher).filter(Teacher.id == cls.teacher_id).first() if cls else None
        submissions = db.query(Submission).filter(Submission.student_id == s.id).all()
        completed = [sub for sub in submissions if sub.status == "completed"]
        result.append({
            "id": s.id,
            "anonymous_id": s.anonymous_id,
            "class_name": cls.name if cls else "",
            "class_code": cls.class_code if cls else "",
            "teacher_name": teacher.username if teacher else "",
            "total_submissions": len(submissions),
            "completed_submissions": len(completed),
            "created_at": s.created_at.isoformat() if s.created_at else None,
        })
    return result


@app.get("/api/admin/submissions")
def admin_list_submissions(user: Teacher = Depends(require_admin), db: Session = Depends(get_db)):
    """Metadata-only view of all submissions — no decrypted student content."""
    submissions = db.query(Submission).all()
    result = []
    for s in submissions:
        student = db.query(Student).filter(Student.id == s.student_id).first()
        assignment = db.query(Assignment).filter(Assignment.id == s.assignment_id).first()
        cls = db.query(Class).filter(Class.id == assignment.class_id).first() if assignment else None
        teacher = db.query(Teacher).filter(Teacher.id == cls.teacher_id).first() if cls else None
        result.append({
            "id": s.id,
            "student_anonymous_id": student.anonymous_id if student else "",
            "assignment_title": assignment.title if assignment else "",
            "class_name": cls.name if cls else "",
            "teacher_name": teacher.username if teacher else "",
            "status": s.status,
            "ai_confidence_score": s.ai_confidence_score,
            "final_grade": s.final_grade,
            "created_at": s.created_at.isoformat() if s.created_at else None,
            "dispute_message": s.dispute_message,
            "dispute_resolved": s.dispute_resolved,
        })
    return result


@app.get("/api/admin/students/{student_id}/submissions")
def admin_student_submissions(student_id: int, user: Teacher = Depends(require_admin), db: Session = Depends(get_db)):
    """Metadata for one student's submissions — no decrypted content."""
    student = db.query(Student).filter(Student.id == student_id).first()
    if not student:
        raise HTTPException(status_code=404, detail="Student not found")

    submissions = db.query(Submission).filter(Submission.student_id == student_id).all()
    result = []
    for s in submissions:
        assignment = db.query(Assignment).filter(Assignment.id == s.assignment_id).first()
        result.append({
            "submission_id": s.id,
            "assignment_title": assignment.title if assignment else "",
            "status": s.status,
            "ai_confidence_score": s.ai_confidence_score,
            "final_grade": s.final_grade,
            "created_at": s.created_at.isoformat() if s.created_at else None,
            "dispute_message": s.dispute_message,
            "dispute_resolved": s.dispute_resolved,
        })
    return {"student": {"id": student.id, "anonymous_id": student.anonymous_id}, "submissions": result}


@app.get("/api/admin/disputes")
def admin_list_disputes(user: Teacher = Depends(require_admin), db: Session = Depends(get_db)):
    disputes = db.query(Dispute).all()
    result = []
    for d in disputes:
        student = db.query(Student).filter(Student.id == d.student_id).first()
        result.append({
            "id": d.id,
            "student_anonymous_id": student.anonymous_id if student else "",
            "message": d.message,
            "teacher_response": d.teacher_response,
            "status": d.status,
            "created_at": d.created_at.isoformat() if d.created_at else None,
            "resolved_at": d.resolved_at.isoformat() if d.resolved_at else None,
        })
    return result


@app.post("/api/admin/units/{unit_id}/purge")
def admin_purge_unit(unit_id: str, user: Teacher = Depends(require_admin), db: Session = Depends(get_db)):
    clean_unit_id = _validate_unit_id(unit_id)
    assignments = db.query(Assignment).filter(Assignment.unit_id == clean_unit_id).all()
    return _purge_assignments(db, assignments, clean_unit_id)


# --- Health ---

@app.get("/api/health")
def health():
    return {"status": "ok"}


if __name__ == "__main__":
    import uvicorn

    port = int(os.getenv("PORT", "8001"))
    uvicorn.run(app, host="0.0.0.0", port=port)
