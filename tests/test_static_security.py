"""
Static security & configuration checks for DEJ AP Lit Journal.
Runs with Python stdlib + Node (for JS syntax check). Does not modify production files.
"""
import json
import os
import re
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FRONTEND = ROOT / "frontend"
BACKEND = ROOT / "backend"

SECRET_PATTERNS = [
    ("OpenAI/OpenRouter style key", re.compile(r"\bsk-[A-Za-z0-9_-]{20,}\b")),
    ("Google AI key", re.compile(r"\bAIza[0-9A-Za-z_-]{30,}\b")),
    ("Groq key", re.compile(r"\bgsk_[A-Za-z0-9_-]{20,}\b")),
    ("HuggingFace token", re.compile(r"\bhf_[A-Za-z0-9_-]{20,}\b")),
    ("GitHub token", re.compile(r"\b(ghp_|github_pat_)[A-Za-z0-9_-]{20,}\b")),
    ("AWS Access Key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("Private Key block", re.compile(r"BEGIN [A-Z ]*PRIVATE KEY")),
    ("Hardcoded Bearer JWT", re.compile(r"Bearer\s+eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}")),
    ("Hardcoded DB credentials", re.compile(r"postgres(ql)?://(?!user:password@)[^/\s\"']+:[^@\s\"']+@")),
]

FRONTEND_FORBIDDEN_REFS = re.compile(
    r"\b(OPENROUTER_API_KEY|GROQ_API_KEY|GEMINI_API_KEY|HUGGINGFACE_API_KEY|SECRET_KEY|ENCRYPTION_KEY|DATABASE_URL)\b"
)


class TestStaticSecurity(unittest.TestCase):
    def test_no_secrets_in_frontend_files(self):
        findings = []
        for path in FRONTEND.rglob("*"):
            if not path.is_file():
                continue
            if path.suffix.lower() not in {".html", ".js", ".css", ".svg", ".json", ".txt", ".md"}:
                continue
            text = path.read_text(encoding="utf-8", errors="replace")
            for label, pattern in SECRET_PATTERNS:
                if pattern.search(text):
                    findings.append(f"{path.relative_to(ROOT)}: matched {label}")
            if FRONTEND_FORBIDDEN_REFS.search(text):
                findings.append(f"{path.relative_to(ROOT)}: references backend secret env var name")
        self.assertEqual(findings, [], f"Secret leaks in frontend:\n" + "\n".join(findings))

    def test_no_secrets_in_backend_source(self):
        findings = []
        for path in BACKEND.rglob("*.py"):
            text = path.read_text(encoding="utf-8", errors="replace")
            for label, pattern in SECRET_PATTERNS:
                if pattern.search(text):
                    findings.append(f"{path.relative_to(ROOT)}: matched {label}")
        self.assertEqual(findings, [], f"Secret leaks in backend:\n" + "\n".join(findings))

    def test_no_tracked_db_or_env_files(self):
        res = subprocess.run(
            ["git", "ls-files"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=True,
        )
        tracked = res.stdout.splitlines()
        bad = [f for f in tracked if f.endswith((".db", ".sqlite", ".sqlite3")) or Path(f).name == ".env"]
        self.assertEqual(bad, [], f"Sensitive files tracked in git: {bad}")

    def test_git_history_no_leaked_secrets(self):
        res = subprocess.run(
            ["git", "log", "-p", "--all", "--", ".", ":(exclude)tests/"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=True,
        )
        findings = []
        for line in res.stdout.splitlines():
            if not line.startswith("+"):
                continue
            for label, pattern in SECRET_PATTERNS:
                if pattern.search(line):
                    findings.append(f"git log matched {label}: {line[:80]}")
        self.assertEqual(findings, [], "\n".join(findings))

    def test_frontend_js_syntax(self):
        js_files = sorted((FRONTEND / "js").glob("*.js"))
        self.assertTrue(len(js_files) >= 4, "Expected at least 4 frontend JS files")
        failures = []
        for js in js_files:
            res = subprocess.run(["node", "--check", str(js)], capture_output=True, text=True)
            if res.returncode != 0:
                failures.append(f"{js.name}: {res.stderr.strip()}")
        self.assertEqual(failures, [], "JS syntax errors:\n" + "\n".join(failures))

    def test_no_dangerous_js_sinks(self):
        dangerous = [
            ("eval()", re.compile(r"\beval\s*\(")),
            ("new Function()", re.compile(r"\bnew\s+Function\s*\(")),
            ("document.write()", re.compile(r"\bdocument\.write\s*\(")),
            ("outerHTML assignment", re.compile(r"\.outerHTML\s*=")),
            ("inline onclick in JS template", re.compile(r"""\bonclick\s*=\s*["'`]""")),
            ("inline onerror in JS template", re.compile(r"""\bonerror\s*=\s*["'`]""")),
            ("stale teacher generate-questions call in student.js", re.compile(r"/api/teacher/texts/0/generate-questions")),
        ]
        findings = []
        for js in sorted((FRONTEND / "js").glob("*.js")):
            text = js.read_text(encoding="utf-8", errors="replace")
            for label, pattern in dangerous:
                if label.startswith("stale ") and js.name != "student.js":
                    continue
                for m in pattern.finditer(text):
                    line_no = text.count("\n", 0, m.start()) + 1
                    findings.append(f"{js.name}:{line_no}: {label}")
        self.assertEqual(findings, [], "Dangerous JS sinks found:\n" + "\n".join(findings))

    def test_svgs_are_safe(self):
        svg_files = list(FRONTEND.rglob("*.svg"))
        bad_svg = re.compile(r"(<script|\bon[a-z]+\s*=|javascript:|https?://)", re.IGNORECASE)
        findings = []
        for svg in svg_files:
            content = svg.read_text(encoding="utf-8", errors="replace")
            for m in bad_svg.finditer(content):
                # Allow standard SVG XML namespace xmlns="http://www.w3.org/2000/svg"
                snippet = content[max(0, m.start() - 12):m.end() + 25]
                if "www.w3.org" in snippet:
                    continue
                findings.append(f"{svg.relative_to(ROOT)}: suspicious token '{m.group(0)}' near '{snippet}'")
        self.assertEqual(findings, [], "Unsafe SVG content:\n" + "\n".join(findings))

    def test_vercel_json_config_and_headers(self):
        vercel_path = ROOT / "vercel.json"
        data = json.loads(vercel_path.read_text(encoding="utf-8"))
        self.assertEqual(data.get("outputDirectory"), "frontend")
        self.assertIsNone(data.get("buildCommand"))
        headers_blocks = data.get("headers", [])
        all_headers = {}
        for block in headers_blocks:
            for h in block.get("headers", []):
                all_headers[h["key"].lower()] = h["value"]
        for required in ("x-content-type-options", "x-frame-options", "referrer-policy", "content-security-policy"):
            self.assertIn(required, all_headers, f"Missing security header '{required}' in vercel.json")


if __name__ == "__main__":
    unittest.main(verbosity=2)
