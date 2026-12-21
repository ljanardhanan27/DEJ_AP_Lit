from sqlalchemy import Column, Integer, String, Text, DateTime, Boolean, ForeignKey, Float, UniqueConstraint
from sqlalchemy.orm import relationship
from sqlalchemy.sql import func
from database import Base
from encryption import encrypt_value, decrypt_value


class Teacher(Base):
    __tablename__ = "teachers"

    id = Column(Integer, primary_key=True, index=True)
    username = Column(String(50), unique=True, index=True, nullable=False)
    password_hash = Column(String(255), nullable=False)
    email = Column(String(100), nullable=True)
    role = Column(String(20), default="teacher")  # "teacher" or "admin"
    created_at = Column(DateTime(timezone=True), server_default=func.now())

    classes = relationship("Class", back_populates="teacher")
    texts = relationship("ReadingText", back_populates="teacher")
    assignments = relationship("Assignment", back_populates="teacher")


class Class(Base):
    __tablename__ = "classes"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(100), nullable=False)  # e.g., "AP Lit Period 1"
    class_code = Column(String(20), unique=True, index=True, nullable=False)  # students join with this
    teacher_id = Column(Integer, ForeignKey("teachers.id"), nullable=False)
    created_at = Column(DateTime(timezone=True), server_default=func.now())

    teacher = relationship("Teacher", back_populates="classes")
    assignments = relationship("Assignment", back_populates="class_obj")
    students = relationship("Student", back_populates="class_obj")


class Student(Base):
    __tablename__ = "students"

    id = Column(Integer, primary_key=True, index=True)
    anonymous_id = Column(String(50), unique=True, index=True, nullable=False)  # e.g., "student_abc123"
    class_id = Column(Integer, ForeignKey("classes.id"), nullable=False)
    created_at = Column(DateTime(timezone=True), server_default=func.now())

    class_obj = relationship("Class", back_populates="students")
    submissions = relationship("Submission", back_populates="student")


class ReadingText(Base):
    __tablename__ = "texts"

    id = Column(Integer, primary_key=True, index=True)
    title = Column(String(200), nullable=False)
    author = Column(String(100), nullable=True)
    content = Column(Text, nullable=True)  # unused when encrypted_content is set
    encrypted_content = Column(Text, nullable=True)  # encrypted version for storage
    teacher_id = Column(Integer, ForeignKey("teachers.id"), nullable=False)
    created_at = Column(DateTime(timezone=True), server_default=func.now())

    teacher = relationship("Teacher", back_populates="texts")
    assignments = relationship("Assignment", back_populates="text_obj")

    # Cached question bank generated for this text (20 MCQ + 10 open).
    reading_check_questions = Column(Text, nullable=True)  # JSON string of MCQ bank
    socratic_questions = Column(Text, nullable=True)  # JSON string of open questions

    def get_content(self) -> str:
        """Return decrypted content if encrypted, otherwise plain content."""
        if self.encrypted_content:
            from encryption import decrypt_value
            return decrypt_value(self.encrypted_content)
        return self.content

    def set_content(self, plaintext: str):
        """Encrypt and store content."""
        from encryption import encrypt_value
        self.encrypted_content = encrypt_value(plaintext)
        self.content = None  # don't store plaintext


class Assignment(Base):
    __tablename__ = "assignments"

    id = Column(Integer, primary_key=True, index=True)
    title = Column(String(200), nullable=False)
    text_id = Column(Integer, ForeignKey("texts.id"), nullable=False)
    class_id = Column(Integer, ForeignKey("classes.id"), nullable=False)
    teacher_id = Column(Integer, ForeignKey("teachers.id"), nullable=False)
    socratic_questions = Column(Text, nullable=True)  # JSON string of generated questions
    reading_check_questions = Column(Text, nullable=True)  # JSON string of reading check questions
    is_active = Column(Boolean, default=True)
    due_date = Column(DateTime(timezone=True), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    unit_id = Column(String(50), nullable=True)  # for grouping + purge by unit

    text_obj = relationship("ReadingText", back_populates="assignments")
    class_obj = relationship("Class", back_populates="assignments")
    teacher = relationship("Teacher", back_populates="assignments")
    submissions = relationship("Submission", back_populates="assignment")


class Submission(Base):
    __tablename__ = "submissions"
    __table_args__ = (
        UniqueConstraint("student_id", "assignment_id", name="uq_student_assignment"),
    )

    id = Column(Integer, primary_key=True, index=True)
    student_id = Column(Integer, ForeignKey("students.id"), nullable=False)
    assignment_id = Column(Integer, ForeignKey("assignments.id"), nullable=False)
    
    # Reading check answers (encrypted)
    reading_check_answers = Column(Text, nullable=True)  # JSON string, encrypted
    
    # Socratic dialogue turns (encrypted JSON)
    dialogue_turns = Column(Text, nullable=True)  # JSON string, encrypted
    
    # Annotations (encrypted JSON)
    annotations = Column(Text, nullable=True)  # JSON string, encrypted
    
    # Quotes extracted (encrypted JSON)
    quotes = Column(Text, nullable=True)  # JSON string, encrypted
    
    # Voice annotation metadata (encrypted JSON)
    voice_annotations = Column(Text, nullable=True)  # JSON string, encrypted
    
    # AI evaluation results
    ai_confidence_score = Column(Integer, nullable=True)  # 1-10
    ai_weak_points = Column(Text, nullable=True)  # JSON string, encrypted
    ai_reading_check_eval = Column(Text, nullable=True)  # JSON string, encrypted
    
    # Final grade (1-10)
    final_grade = Column(Integer, nullable=True)
    
    # Status
    status = Column(String(20), default="started")  # started, reading_check, dialogue, completed, pending_ai
    completed_at = Column(DateTime(timezone=True), nullable=True)
    
    # Dispute
    dispute_message = Column(Text, nullable=True)  # student's "I did better" message
    dispute_resolved = Column(Boolean, default=False)
    dispute_teacher_response = Column(Text, nullable=True)
    
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), onupdate=func.now())

    student = relationship("Student", back_populates="submissions")
    assignment = relationship("Assignment", back_populates="submissions")


class Dispute(Base):
    __tablename__ = "disputes"

    id = Column(Integer, primary_key=True, index=True)
    submission_id = Column(Integer, ForeignKey("submissions.id"), nullable=False)
    student_id = Column(Integer, ForeignKey("students.id"), nullable=False)
    message = Column(Text, nullable=False)
    teacher_response = Column(Text, nullable=True)
    status = Column(String(20), default="open")  # open, resolved, dismissed
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    resolved_at = Column(DateTime(timezone=True), nullable=True)