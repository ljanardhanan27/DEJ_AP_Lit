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
- **Admin dashboard** — system overview, all teachers/students, metadata-only submissions, disputes, global purge
- **Data privacy** — encrypted at rest, unit-bounded, teacher-purged, peer-anonymous

## Tech Stack

- **Backend:** Python FastAPI + Neon PostgreSQL (free, non-expiring, encrypted fields)
- **Frontend:** Vanilla HTML/CSS/JS + IndexedDB (offline support)
- **AI:** Multi-provider free fallback (OpenRouter `openrouter/free` → Groq → Gemini → Hugging Face)
- **PDF:** Client-side jsPDF
- **Voice:** Browser Web Speech API / MediaRecorder
- **Hosting:** Vercel (frontend) + Render (backend) + Neon (PostgreSQL)

## Deployment (Free)

### Option A: Neon + Render + Vercel (Recommended, $0)

#### 1. Database on Neon (Free, Never Expires)

Render's free Postgres expires after 30 days and deletes the entire database. Use **Neon (Free)** instead so teacher/admin accounts stay intact and you purge unit data only on your schedule:

1. Create a free account at [Neon](https://neon.tech) (no credit card required)
2. Create a **New Project** (e.g., `dej-ap-lit-db`), region: **US West (Oregon)** to match Render
3. Click **Connect** and copy the connection string (starts with `postgresql://...` and includes `?sslmode=require`)
   - *Tip: if `psycopg2` complains about `channel_binding=require`, remove `&channel_binding=require` and keep `?sslmode=require`.*

#### 2. Backend on Render

1. Create an account at [Render](https://render.com)
2. Connect your GitHub repo: `https://github.com/ljanardhanan27/DEJ_AP_Lit.git`
3. Create a **Web Service** named `dej-ap-lit-backend` (Region: **Oregon**, Free tier):
   - Build command: `pip install -r backend/requirements.txt`
   - Start command: `cd backend && python main.py`
   - Runtime: Python
4. Set environment variables in the Render dashboard:

| Variable | Value |
|----------|-------|
| `DATABASE_URL` | Paste your Neon connection string (with `?sslmode=require`) |
| `SECRET_KEY` | Generate locally: `python -c "import secrets; print(secrets.token_hex(32))"` |
| `ENCRYPTION_KEY` | Generate locally: `python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"` (do **not** use `generateValue: true`) |
| `CORS_ORIGINS` | Leave unset until Vercel deploys, then set to `https://your-app.vercel.app` (no trailing slash; empty string blocks all requests) |
| `OPENROUTER_API_KEY` | Get free key at https://openrouter.ai |
| `GROQ_API_KEY` | Get free key at https://console.groq.com |
| `GEMINI_API_KEY` | Get free key at https://aistudio.google.com |
| `HUGGINGFACE_API_KEY` | Get free key at https://huggingface.co |
| `PORT` | `10000` |

5. Deploy. Your backend URL will be: `https://dej-ap-lit-backend.onrender.com`

#### 3. Frontend on Vercel

1. Create an account at [Vercel](https://vercel.com)
2. Connect your GitHub repo
3. Import the project — set Framework Preset to `Other` and leave Output Directory blank/default (`vercel.json` already routes `/(.*)` to `/frontend/$1`).
4. The frontend JS files (`frontend/js/{app,teacher,student,admin}.js`) automatically use `http://localhost:8001` locally and `https://dej-ap-lit-backend.onrender.com` in production (update that URL if your Render service URL differs).

#### 4. Create Admin Account

After the Render backend finishes its first startup (which creates the tables automatically), open **Neon → SQL Editor** and run:

```sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;
INSERT INTO teachers (username, password_hash, role, email, created_at)
VALUES ('admin', crypt('YOUR_STRONG_PASSWORD', gen_salt('bf')), 'admin', 'admin@dej.local', NOW());
```

#### 5. Keep Backend Awake (Optional Free Cron Ping)

Render's free tier spins down after 15 minutes of inactivity. Create a free GET job at [cron-job.org](https://cron-job.org) every 14 minutes pointing to:
`https://dej-ap-lit-backend.onrender.com/api/health` (use `/api/health`, not `/health`). Because `/api/health` does not query the database, it keeps **Render** awake while letting **Neon** scale to zero and conserve its free compute hours.

### Option B: Local Development

```bash
cd backend
pip install -r requirements.txt
cp .env.example .env
# Edit .env with your settings
python main.py
```

Backend runs at `http://localhost:8001`.

```bash
cd frontend
python -m http.server 8081
```

Frontend runs at `http://localhost:8081`.

## Login Credentials

| Role | Username | Password | How to create |
|------|----------|----------|---------------|
| Admin | `admin` | (set strong password in SQL) | Insert directly into database |
| Teacher | (register via UI) | (set at registration) | Register at frontend landing page |
| Student | (class code + anonymous ID) | (none) | Join with class code from teacher |

## Data Flow

1. Teacher uploads text → clicks "Do a call" → AI generates Socratic + reading-check questions
2. Teacher creates assignment → shares class code with students
3. Students join with class code → read text → reading check → Socratic dialogue (3–4 turns) → annotate → capture quotes
4. Teacher views dashboard → sees who completed, AI confidence scores, weak points → exports CSV → resolves disputes → purges unit data when done
5. Admin views system overview → monitors all teachers/students → metadata only (no student content)

## Cost

$0 for teachers and students. All free tiers:
- Vercel frontend: Free
- Render backend: Free tier (spins down after 15 min inactivity, ~30s wake-up)
- Neon PostgreSQL: Free tier (never expires, 1 GB storage, 100 CU-hours/month)
- AI providers: Free tiers via fallback chain

## License

MIT