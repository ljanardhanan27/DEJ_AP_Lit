from fastapi import FastAPI, Depends, HTTPException, status, UploadFile, File, Form
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy.orm import Session
from sqlalchemy import text
from typing import List, Optional
import asyncio
import csv
import io
import json
import uuid
import os
from datetime import datetime, timezone

from database import SessionLocal, engine, Base
from models import Teacher, Class, Student, ReadingText, Assignment, Submission, Dispute
from auth import (
    verify_password, get_password_hash, create_access_token,
    decode_token,
)
from encryption import encrypt_value, decrypt_value
from ai_providers import get_ai_response, evaluate_reading_check, SOCRATIC_SYSTEM_PROMPT

# Create database tables
Base.metadata.create_all(bind=engine)

# --- Migration: add role column if it doesn't exist (SQLite) ---
def run_migrations():
    try:
        with engine.connect() as conn:
            result = conn.execute(text("PRAGMA table_info(teachers)"))
            columns = [row[1] for row in result.fetchall()]
            if "role" not in columns:
                conn.execute(text("ALTER TABLE teachers ADD COLUMN role VARCHAR(20) DEFAULT 'teacher'"))
                conn.commit()
    except Exception:
        pass  # Migration may already be applied or table doesn't exist yet

run_migrations()

app = FastAPI(title="DEJ AP Lit Journal API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=[o.strip() for o in os.getenv("CORS_ORIGINS", "*").split(",") if o.strip()],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

security = HTTPBearer()


# --- Dependencies ---

def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def get_current_user(credentials: HTTPAuthorizationCredentials = Depends(security), db: Session = Depends(get_db)):
    token = credentials.credentials
    payload = decode_token(token)
    if not payload:
        raise HTTPException(status_code=401, detail="Invalid token")
    user = db.query(Teacher).filter(Teacher.id == payload.get("teacher_id")).first()
    if not user:
        raise HTTPException(status_code=401, detail="User not found")
    return user


def require_teacher(user: Teacher = Depends(get_current_user)):
    """Require teacher role (or admin can also access teacher routes)."""
    if user.role not in ("teacher", "admin"):
        raise HTTPException(status_code=403, detail="Teacher access required")
    return user


def require_admin(user: Teacher = Depends(get_current_user)):
    """Require admin role only."""
    if user.role != "admin":
        raise HTTPException(status_code=403, detail="Admin access required")
    return user


# --- Auth ---

@app.post("/api/auth/register")
def register_teacher(username: str = Form(...), password: str = Form(...), db: Session = Depends(get_db)):
    """Public registration — only creates teacher accounts. Admin accounts must be created directly in the DB."""
    if db.query(Teacher).filter(Teacher.username == username).first():
        raise HTTPException(status_code=400, detail="Username already exists")
    teacher = Teacher(username=username, password_hash=get_password_hash(password), role="teacher")
    db.add(teacher)
    db.commit()
    db.refresh(teacher)
    return {"id": teacher.id, "username": teacher.username, "role": teacher.role}


@app.post("/api/auth/login")
def login(username: str = Form(...), password: str = Form(...), db: Session = Depends(get_db)):
    user = db.query(Teacher).filter(Teacher.username == username).first()
    if not user or not verify_password(password, user.password_hash):
        raise HTTPException(status_code=401, detail="Invalid credentials")
    token = create_access_token({"teacher_id": user.id, "username": user.username, "role": user.role})
    return {"access_token": token, "token_type": "bearer", "role": user.role, "user_id": user.id}


# --- Teacher: Classes ---

@app.post("/api/teacher/classes")
def create_class(name: str = Form(...), db: Session = Depends(get_db), teacher: Teacher = Depends(require_teacher)):
    class_code = str(uuid.uuid4())[:8].upper()
    cls = Class(name=name, class_code=class_code, teacher_id=teacher.id)
    db.add(cls)
    db.commit()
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


def _csv_safe(value: str) -> str:
    """Neutralize spreadsheet formula injection for exported CSV values."""
    if value and value[0] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + value
    return value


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
    elif lower.endswith(".xlsx"):
        from openpyxl import load_workbook
        wb = load_workbook(io.BytesIO(raw_bytes), read_only=True, data_only=True)
        try:
            ws = wb.active
            for r in ws.iter_rows(values_only=True):
                rows.append([str(cell).strip() if cell is not None else "" for cell in r])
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
    if len(labels) > 500:
        raise HTTPException(status_code=400, detail="Maximum 500 students per upload")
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
    if mode not in ("auto", "existing_ids"):
        raise HTTPException(status_code=400, detail="Invalid mode; use 'auto' or 'existing_ids'")

    if teacher.role == "admin":
        cls = db.query(Class).filter(Class.id == class_id).first()
    else:
        cls = db.query(Class).filter(Class.id == class_id, Class.teacher_id == teacher.id).first()
    if not cls:
        raise HTTPException(status_code=404, detail="Class not found")

    raw_bytes = file.file.read(2 * 1024 * 1024 + 1)
    if len(raw_bytes) > 2 * 1024 * 1024:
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
            anon_id = label.strip()
            if not anon_id or len(anon_id) > 50:
                skipped_rows.append({"label": label, "reason": "ID must be 1-50 characters"})
                continue
            if anon_id in existing_ids:
                skipped_rows.append({"label": label, "reason": "ID already exists"})
                continue
            existing_ids.add(anon_id)
            db.add(Student(anonymous_id=anon_id, class_id=cls.id))
            created_rows.append({"label": label, "anonymous_id": anon_id})

    db.commit()

    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(["Label", "Anonymous ID", "Class Code"])
    for row in created_rows:
        writer.writerow([_csv_safe(row["label"]), row["anonymous_id"], cls.class_code])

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
def upload_text(title: str = Form(...), author: Optional[str] = Form(None), file: UploadFile = File(None), content: Optional[str] = Form(None), db: Session = Depends(get_db), teacher: Teacher = Depends(require_teacher)):
    text_content = content or ""
    if file:
        text_content = file.file.read().decode("utf-8")
    text_obj = ReadingText(title=title, author=author, teacher_id=teacher.id)
    text_obj.set_content(text_content)
    db.add(text_obj)
    db.commit()
    db.refresh(text_obj)
    return {"id": text_obj.id, "title": text_obj.title, "author": text_obj.author}


@app.get("/api/teacher/texts")
def list_texts(db: Session = Depends(get_db), teacher: Teacher = Depends(require_teacher)):
    if teacher.role == "admin":
        texts = db.query(ReadingText).all()
    else:
        texts = db.query(ReadingText).filter(ReadingText.teacher_id == teacher.id).all()
    return [{"id": t.id, "title": t.title, "author": t.author, "teacher_id": t.teacher_id} for t in texts]


# --- Teacher: Generate Socratic questions ("Do a call") ---

@app.post("/api/teacher/texts/{text_id}/generate-questions")
def generate_questions(text_id: int, db: Session = Depends(get_db), teacher: Teacher = Depends(require_teacher)):
    if teacher.role == "admin":
        text_obj = db.query(ReadingText).filter(ReadingText.id == text_id).first()
    else:
        text_obj = db.query(ReadingText).filter(ReadingText.id == text_id, ReadingText.teacher_id == teacher.id).first()
    if not text_obj:
        raise HTTPException(status_code=404, detail="Text not found")

    content = text_obj.get_content()
    excerpt = content[:3000]  # limit context

    prompt = f"""Based on this text excerpt, generate 3-5 Socratic questions for students to discuss, plus 3 reading-check questions to verify they read it.

Text excerpt:
{excerpt}

Return JSON:
{{
  "socratic_questions": [
    {{"id": 1, "question": "open-ended question about the text"}},
    ...
  ],
  "reading_check_questions": [
    {{"id": 1, "question": "basic question to verify reading"}},
    ...
  ]
}}"""

    try:
        response = asyncio.run(get_ai_response(prompt, SOCRATIC_SYSTEM_PROMPT))
        start = response.find("{")
        end = response.rfind("}") + 1
        if start >= 0 and end > start:
            data = json.loads(response[start:end])
        else:
            raise ValueError("No JSON in response")
    except Exception:
        # Fallback questions
        data = {
            "socratic_questions": [
                {"id": 1, "question": "What stands out to you most in this passage, and why?"},
                {"id": 2, "question": "How does this character's choice reveal something about their values?"},
                {"id": 3, "question": "What does this passage suggest about the larger themes of the work?"},
            ],
            "reading_check_questions": [
                {"id": 1, "question": "Who are the main characters mentioned in this excerpt?"},
                {"id": 2, "question": "What is the setting or situation described?"},
                {"id": 3, "question": "What happens at the end of this excerpt?"},
            ],
        }

    return data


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
    clean_unit_id = (unit_id or "").strip() or str(uuid.uuid4())[:8]
    if len(clean_unit_id) > 50:
        raise HTTPException(status_code=400, detail="unit_id must be 50 characters or fewer")
    assignment = Assignment(
        title=title,
        text_id=text_id,
        class_id=class_id,
        teacher_id=teacher.id,
        socratic_questions=socratic_questions,
        reading_check_questions=reading_check_questions,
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
        text = db.query(ReadingText).filter(ReadingText.id == a.text_id).first()
        submissions = db.query(Submission).filter(Submission.assignment_id == a.id).all()
        completed = [s for s in submissions if s.status == "completed"]
        result.append({
            "id": a.id,
            "title": a.title,
            "class_name": cls.name if cls else "",
            "text_title": text.title if text else "",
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
        result.append({
            "id": s.id,
            "student_anonymous_id": student.anonymous_id if student else "",
            "status": s.status,
            "ai_confidence_score": s.ai_confidence_score,
            "final_grade": s.final_grade,
            "created_at": s.created_at.isoformat() if s.created_at else None,
            "dispute_message": s.dispute_message,
            "dispute_resolved": s.dispute_resolved,
        })
    return result


@app.get("/api/teacher/assignments/{assignment_id}/export-csv")
def export_csv(assignment_id: int, db: Session = Depends(get_db), teacher: Teacher = Depends(require_teacher)):
    import csv
    import io

    if teacher.role == "admin":
        assignment = db.query(Assignment).filter(Assignment.id == assignment_id).first()
    else:
        assignment = db.query(Assignment).filter(Assignment.id == assignment_id, Assignment.teacher_id == teacher.id).first()
    if not assignment:
        raise HTTPException(status_code=404, detail="Assignment not found")

    submissions = db.query(Submission).filter(Submission.assignment_id == assignment_id).all()
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(["Student ID", "Status", "AI Confidence Score", "Final Grade", "Completed At"])
    for s in submissions:
        student = db.query(Student).filter(Student.id == s.student_id).first()
        writer.writerow([
            student.anonymous_id if student else "",
            s.status,
            s.ai_confidence_score or "",
            s.final_grade or "",
            s.completed_at.isoformat() if s.completed_at else "",
        ])

    return {"csv": output.getvalue()}


# --- Teacher: Disputes ---

def _purge_assignments(db: Session, assignments: List[Assignment], unit_id: str) -> dict:
    """Delete disputes -> submissions -> assignments for a unit and commit transactionally."""
    purged_assignments = 0
    purged_submissions = 0
    purged_disputes = 0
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
            .filter(Dispute.status == "open", Class.teacher_id == teacher.id)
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
def resolve_dispute(dispute_id: int, response: str = Form(...), db: Session = Depends(get_db), teacher: Teacher = Depends(require_teacher)):
    if teacher.role == "admin":
        dispute = db.query(Dispute).filter(Dispute.id == dispute_id).first()
    else:
        dispute = (
            db.query(Dispute)
            .join(Submission, Dispute.submission_id == Submission.id)
            .join(Assignment, Submission.assignment_id == Assignment.id)
            .join(Class, Assignment.class_id == Class.id)
            .filter(Dispute.id == dispute_id, Class.teacher_id == teacher.id)
            .first()
        )
    if not dispute:
        raise HTTPException(status_code=404, detail="Dispute not found")
    dispute.teacher_response = response
    dispute.status = "resolved"
    dispute.resolved_at = datetime.now(timezone.utc)
    submission = db.query(Submission).filter(Submission.id == dispute.submission_id).first()
    if submission:
        submission.dispute_resolved = True
        submission.dispute_teacher_response = response
    db.commit()
    return {"status": "resolved"}


# --- Teacher: Purge unit data ---

@app.post("/api/teacher/units/{unit_id}/purge")
def purge_unit(unit_id: str, db: Session = Depends(get_db), teacher: Teacher = Depends(require_teacher)):
    if teacher.role == "admin":
        assignments = db.query(Assignment).filter(Assignment.unit_id == unit_id).all()
    else:
        assignments = db.query(Assignment).filter(Assignment.unit_id == unit_id, Assignment.teacher_id == teacher.id).all()
    return _purge_assignments(db, assignments, unit_id)


# --- Student: Join / Sign in to class ---

@app.post("/api/student/join")
def student_join(
    class_code: str = Form(...),
    anonymous_id: Optional[str] = Form(None),
    db: Session = Depends(get_db),
):
    clean_code = class_code.strip().upper()
    cls = db.query(Class).filter(Class.class_code == clean_code).first()
    if not cls:
        raise HTTPException(status_code=404, detail="Invalid class code")

    clean_id = (anonymous_id or "").strip()
    if clean_id:
        student = db.query(Student).filter(
            Student.anonymous_id == clean_id,
            Student.class_id == cls.id,
        ).first()
        if not student:
            raise HTTPException(status_code=404, detail="Anonymous ID not found in this class")
        return {
            "anonymous_id": student.anonymous_id,
            "class_id": cls.id,
            "class_name": cls.name,
            "existing": True,
        }

    new_anon_id = f"student_{uuid.uuid4().hex[:8]}"
    student = Student(anonymous_id=new_anon_id, class_id=cls.id)
    db.add(student)
    db.commit()
    db.refresh(student)
    return {
        "anonymous_id": student.anonymous_id,
        "class_id": cls.id,
        "class_name": cls.name,
        "existing": False,
    }


# --- Student: Get assignment ---

@app.get("/api/student/assignments/{assignment_id}")
def get_student_assignment(assignment_id: int, anonymous_id: str, db: Session = Depends(get_db)):
    student = db.query(Student).filter(Student.anonymous_id == anonymous_id).first()
    if not student:
        raise HTTPException(status_code=404, detail="Student not found")

    assignment = db.query(Assignment).filter(Assignment.id == assignment_id).first()
    if not assignment or not assignment.is_active:
        raise HTTPException(status_code=404, detail="Assignment not found")

    # Verify student is in the class
    if student.class_id != assignment.class_id:
        raise HTTPException(status_code=403, detail="Not in this class")

    text_obj = db.query(ReadingText).filter(ReadingText.id == assignment.text_id).first()

    # Check existing submission
    submission = db.query(Submission).filter(
        Submission.student_id == student.id,
        Submission.assignment_id == assignment_id,
    ).first()

    reading_check_qs = json.loads(assignment.reading_check_questions) if assignment.reading_check_questions else []
    socratic_qs = json.loads(assignment.socratic_questions) if assignment.socratic_questions else []

    return {
        "assignment": {
            "id": assignment.id,
            "title": assignment.title,
            "text_title": text_obj.title if text_obj else "",
            "text_author": text_obj.author if text_obj else "",
            "text_content": text_obj.get_content() if text_obj else "",
            "reading_check_questions": reading_check_qs,
            "socratic_questions": socratic_qs,
        },
        "submission": {
            "id": submission.id if submission else None,
            "status": submission.status if submission else None,
            "reading_check_answers": json.loads(decrypt_value(submission.reading_check_answers)) if submission and submission.reading_check_answers else None,
            "dialogue_turns": json.loads(decrypt_value(submission.dialogue_turns)) if submission and submission.dialogue_turns else None,
            "annotations": json.loads(decrypt_value(submission.annotations)) if submission and submission.annotations else None,
            "quotes": json.loads(decrypt_value(submission.quotes)) if submission and submission.quotes else None,
            "ai_confidence_score": submission.ai_confidence_score,
            "final_grade": submission.final_grade,
        },
    }


# --- Student: Submit reading check ---

@app.post("/api/student/submissions/{submission_id}/reading-check")
def submit_reading_check(submission_id: int, anonymous_id: str = Form(...), answers: str = Form(...), db: Session = Depends(get_db)):
    student = db.query(Student).filter(Student.anonymous_id == anonymous_id).first()
    if not student:
        raise HTTPException(status_code=404, detail="Student not found")

    submission = db.query(Submission).filter(Submission.id == submission_id, Submission.student_id == student.id).first()
    if not submission:
        raise HTTPException(status_code=404, detail="Submission not found")

    answers_list = json.loads(answers)
    submission.reading_check_answers = encrypt_value(json.dumps(answers_list))
    submission.status = "reading_check"
    db.commit()

    # Evaluate with AI
    eval_result = asyncio.run(evaluate_reading_check(answers_list))
    submission.ai_confidence_score = eval_result.get("confidence_score")
    submission.ai_weak_points = encrypt_value(json.dumps(eval_result.get("weak_points", [])))
    submission.ai_reading_check_eval = encrypt_value(json.dumps(eval_result.get("reading_check_eval", "")))
    submission.status = "dialogue"
    db.commit()

    return {
        "confidence_score": submission.ai_confidence_score,
        "weak_points": eval_result.get("weak_points", []),
    }


# --- Student: Save dialogue turn ---

@app.post("/api/student/submissions/{submission_id}/dialogue")
def save_dialogue_turn(submission_id: int, anonymous_id: str = Form(...), turn: str = Form(...), db: Session = Depends(get_db)):
    student = db.query(Student).filter(Student.anonymous_id == anonymous_id).first()
    if not student:
        raise HTTPException(status_code=404, detail="Student not found")

    submission = db.query(Submission).filter(Submission.id == submission_id, Submission.student_id == student.id).first()
    if not submission:
        raise HTTPException(status_code=404, detail="Submission not found")

    turn_data = json.loads(turn)
    existing = json.loads(decrypt_value(submission.dialogue_turns)) if submission.dialogue_turns else []
    existing.append(turn_data)
    submission.dialogue_turns = encrypt_value(json.dumps(existing))

    # Count dialogue turns — if 4+ completed, mark as completed
    student_turns = [t for t in existing if t.get("speaker") == "student"]
    if len(student_turns) >= 4:
        submission.status = "completed"
        submission.completed_at = datetime.now(timezone.utc)
        submission.final_grade = min(10, 3 + len(student_turns))  # grade rises with conversation depth

    db.commit()
    return {"status": submission.status, "turn_count": len(student_turns)}


# --- Student: Save annotation ---

@app.post("/api/student/submissions/{submission_id}/annotation")
def save_annotation(submission_id: int, anonymous_id: str = Form(...), annotation: str = Form(...), db: Session = Depends(get_db)):
    student = db.query(Student).filter(Student.anonymous_id == anonymous_id).first()
    if not student:
        raise HTTPException(status_code=404, detail="Student not found")

    submission = db.query(Submission).filter(Submission.id == submission_id, Submission.student_id == student.id).first()
    if not submission:
        raise HTTPException(status_code=404, detail="Submission not found")

    ann = json.loads(annotation)
    existing = json.loads(decrypt_value(submission.annotations)) if submission.annotations else []
    existing.append(ann)
    submission.annotations = encrypt_value(json.dumps(existing))
    db.commit()
    return {"saved": True}


# --- Student: Save quote ---

@app.post("/api/student/submissions/{submission_id}/quote")
def save_quote(submission_id: int, anonymous_id: str = Form(...), quote: str = Form(...), db: Session = Depends(get_db)):
    student = db.query(Student).filter(Student.anonymous_id == anonymous_id).first()
    if not student:
        raise HTTPException(status_code=404, detail="Student not found")

    submission = db.query(Submission).filter(Submission.id == submission_id, Submission.student_id == student.id).first()
    if not submission:
        raise HTTPException(status_code=404, detail="Submission not found")

    q = json.loads(quote)
    existing = json.loads(decrypt_value(submission.quotes)) if submission.quotes else []
    existing.append(q)
    submission.quotes = encrypt_value(json.dumps(existing))
    db.commit()
    return {"saved": True}


# --- Student: Submit dispute ---

@app.post("/api/student/submissions/{submission_id}/dispute")
def submit_dispute(submission_id: int, anonymous_id: str = Form(...), message: str = Form(...), db: Session = Depends(get_db)):
    student = db.query(Student).filter(Student.anonymous_id == anonymous_id).first()
    if not student:
        raise HTTPException(status_code=404, detail="Student not found")

    submission = db.query(Submission).filter(Submission.id == submission_id, Submission.student_id == student.id).first()
    if not submission:
        raise HTTPException(status_code=404, detail="Submission not found")

    submission.dispute_message = message
    dispute = Dispute(submission_id=submission.id, student_id=student.id, message=message)
    db.add(dispute)
    db.commit()
    return {"status": "dispute_submitted"}


# ============================================================
# ADMIN ROUTES — Metadata only, no decrypted student content
# ============================================================

@app.get("/api/admin/health")
def admin_health(user: Teacher = Depends(require_admin)):
    """System health and API key status for admin oversight."""
    # Check which AI keys are configured
    import os
    keys = {
        "openrouter": bool(os.getenv("OPENROUTER_API_KEY")),
        "groq": bool(os.getenv("GROQ_API_KEY")),
        "gemini": bool(os.getenv("GEMINI_API_KEY")),
        "huggingface": bool(os.getenv("HUGGINGFACE_API_KEY")),
    }
    return {
        "status": "ok",
        "database": engine.dialect.name,
        "ai_keys_configured": keys,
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
    clean_username = username.strip()
    if not clean_username or len(clean_username) > 50:
        raise HTTPException(status_code=400, detail="Username must be 1-50 characters")
    if len(password) < 6:
        raise HTTPException(status_code=400, detail="Password must be at least 6 characters")
    if db.query(Teacher).filter(Teacher.username == clean_username).first():
        raise HTTPException(status_code=400, detail="Username already exists")

    clean_email = (email or "").strip() or None
    if clean_email and len(clean_email) > 100:
        raise HTTPException(status_code=400, detail="Email must be 100 characters or fewer")

    teacher = Teacher(
        username=clean_username,
        password_hash=get_password_hash(password),
        email=clean_email,
        role="teacher",
    )
    db.add(teacher)
    db.commit()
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
    assignments = db.query(Assignment).filter(Assignment.unit_id == unit_id).all()
    return _purge_assignments(db, assignments, unit_id)


# --- Health ---

@app.get("/api/health")
def health():
    return {"status": "ok"}


if __name__ == "__main__":
    import uvicorn
    import os
    port = int(os.getenv("PORT", "8001"))
    uvicorn.run(app, host="0.0.0.0", port=port)