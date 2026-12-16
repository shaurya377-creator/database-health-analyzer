# Database Health Analyzer

PostgreSQL 16 catalog diagnostic suite featuring static design fault detection, `pg_stat_statements` workload ranking, HypoPG / transaction-rollback virtual index rehearsal, **LightGBM ONNX** Net Workload Benefit (NWB) scoring, transactional schema/index commits, optimized dump streaming, and an optional read-only AI advisor.

---

## Architecture

```
Browser (React + Tailwind + Vite)
   │  /api/* (Vite dev proxy in dev, Express static dist/ in production)
   ▼
Express API Server (server/server.js :5000)
   ├── ONNX Runtime Inference (read_regressor.onnx, write_regressor.onnx)
   ├── PostgreSQL CLI Tools (psql, pg_restore, pg_dump)
   └── node-postgres (pg Pool) ──▶ PostgreSQL 16 (pg_stat_statements, optional hypopg)
```

---

## Quick Start (Local Development)

### Prerequisites
- **Node.js 20+**
- **PostgreSQL 16** (with `psql`, `pg_restore`, `pg_dump` in `PATH` or `PGBIN`, and `shared_preload_libraries = 'pg_stat_statements'` enabled)

### 1. Configure Environment
```bash
cp server/.env.example server/.env
# Edit server/.env with your PostgreSQL credentials (and optional AI_API_KEY)
```

### 2. Install Dependencies
```bash
npm install
```
*(Installs both React frontend and Express/ONNX backend dependencies in one pass.)*

### 3. Run Development Servers
```bash
# Terminal 1 — Backend (:5000)
npm run start:backend

# Terminal 2 — Frontend (:5173)
npm run dev
```

Open `http://localhost:5173` and click **Upload from Computer** to mount a `.sql`, `.dump`, or `.tar` database (starter samples are included in `db/samples/`).

---

## Production & Cloud Deployment

### Option A: Single-Container / Node PaaS (Render, Railway, Fly.io)
```bash
npm install
npm run build
npm start
```
Express serves both `/api/*` endpoints (including `GET /api/healthz`) and the compiled React SPA from `dist/` on `PORT` (default `5000`). Set `DATABASE_URL` (or `PGHOST`/`PGPORT`/`PGUSER`/`PGPASSWORD`) and `PGSSL=true` for managed TLS PostgreSQL instances.

### Option B: Docker Compose (PostgreSQL 16 + App)
```bash
docker compose up --build -d
```
Then open `http://localhost:5000`.

---

## Testing & Verification

```bash
npm run lint           # oxlint static check
npm run test:frontend  # React SSR & component unit tests (node --test)
npm run test:backend   # Backend API, DB isolation & ONNX ML tests + coverage report
node tests/test_full_system.js   # Full E2E suite against running backend + PG16
```

## Optional ML Retraining (`ml/`)
Pretrained ONNX artifacts live in `server/models/`. To retrain on local benchmark datasets:
```bash
python ml/setup_benchmarks.py
python ml/generate_training_data.py
python ml/train_models.py
```
