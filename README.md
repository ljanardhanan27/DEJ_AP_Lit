# DEJ — AP Lit Double-Entry Journal

A free, privacy-focused web app for AP Literature classes. Students read texts ahead of time, then use the app to annotate, capture quotes, pass a reading check, and engage in a bounded Socratic dialogue with AI. Teachers get a separate dashboard with reports, gradebook exports, and dispute management.

## Core Features

- **Teacher login** — upload texts, assign readings, generate Socratic questions ("Do a call")
- **Student access** — class code + anonymous ID (no email, no PII)
- **Reading check** — open-ended questions, AI-evaluated confidence score (1–10)
- **Socratic dialogue** — 3–4 bounded AI exchanges, questioner-only mode (never gives answers)
- **Annotations** — text notes + voice recordings (browser-based, no API cost)
- **Quote capture** — highlight text, auto-captures quote + page + author
- **PDF export** — single-page, two-column double-entry journal (client-side jsPDF)
- **Teacher dashboard** — completion status, weak points, gradebook CSV export, dispute queue
- **Data privacy** — encrypted at rest, unit-bounded, teacher-purged, peer-anonymous

## Tech Stack

- **Backend:** Python FastAPI + SQLite (encrypted fields)
- **Frontend:** Vanilla HTML/CSS/JS + IndexedDB (offline support)
- **AI:** Multi-provider free fallback (OpenRouter `:free` → Groq → Gemini → Hugging Face)
- **PDF:** Client-side jsPDF
- **Voice:** Browser Web Speech API / MediaRecorder

## Setup

### 1. Clone and install

```bash
git clone https://github.com/ljanardhanan27/DEJ_AP_Lit.git
cd DEJ_AP_Lit/backend
pip install -r requirements.txt
cp .env.example .env
```

### 2. Configure `.env`

Set `SECRET_KEY` to a random string. Generate `ENCRYPTION_KEY`:

```bash
python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"
```

Add free AI API keys (all optional — app works with fallbacks):
- `OPENROUTER_API_KEY` — https://openrouter.ai
- `GROQ_API_KEY` — https://console.groq.com
- `GEMINI_API_KEY` — https://aistudio.google.com
- `HUGGINGFACE_API_KEY` — https://huggingface.co

### 3. Run the backend

```bash
cd backend
python main.py
```

API runs at `http://localhost:8000`.

### 4. Serve the frontend

Open `frontend/index.html` in a browser, or serve with any static server:

```bash
cd frontend
python -m http.server 8080
```

Update `API_BASE` in `frontend/js/app.js`, `frontend/js/teacher.js`, and `frontend/js/student.js` to point to your deployed backend URL.

## Data Flow

1. Teacher uploads text → clicks "Do a call" → AI generates Socratic + reading-check questions
2. Teacher creates assignment → shares class code with students
3. Students join with class code → read text → reading check → Socratic dialogue (3–4 turns) → annotate → capture quotes
4. Teacher views dashboard → sees who completed, AI confidence scores, weak points → exports CSV → resolves disputes → purges unit data when done

## Cost

$0 for teachers and students. The builder may incur minimal cost if using paid AI tiers, but all free tiers are supported via fallback chain.

## License

MIT