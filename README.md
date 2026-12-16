<div align="center">

# Database Health Analyzer

**Autonomous PostgreSQL 16 Schema Diagnostics, Virtual Index Rehearsal, and LightGBM ONNX Workload Simulation**

[![Live Demo](https://img.shields.io/badge/Live%20Demo-database--health--analyzer.vercel.app-0070f3?style=for-the-badge&logo=vercel&logoColor=white)](https://database-health-analyzer.vercel.app)
[![PostgreSQL 16](https://img.shields.io/badge/PostgreSQL-16-336791?style=for-the-badge&logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![React + Vite](https://img.shields.io/badge/React%2019-Vite%208-61DAFB?style=for-the-badge&logo=react&logoColor=black)](https://react.dev/)
[![Node.js + Express](https://img.shields.io/badge/Node.js-20%2B-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![ONNX Runtime](https://img.shields.io/badge/ML-LightGBM%20ONNX-FF6F00?style=for-the-badge)](https://onnxruntime.ai/)

**[Launch Live Website](https://database-health-analyzer.vercel.app)** · **[API Health Probe](https://database-health-analyzer-api.onrender.com/api/healthz)** · **[1-Click Render Deploy](https://render.com/deploy?repo=https://github.com/shaurya377-creator/database-health-analyzer)**

</div>

---

## Overview

**Database Health Analyzer** is a full-stack PostgreSQL 16 diagnostic and autonomous tuning workbench. Upload any PostgreSQL dump (`.sql`, `.dump`, `.tar`) into an isolated ephemeral session database to inspect schema anti-patterns, evaluate index candidates before creation using **HypoPG** or transactional **CREATE/EXPLAIN/ROLLBACK** rehearsal, score index viability with **Dual LightGBM ONNX** regressors, commit verified DDL live, export the optimized database snapshot via `pg_dump`, and consult a read-only telemetry-grounded AI Diagnostic Advisor.

---

## Core Workflow (`5-Tab Pipeline`)

| Tab | Engine / Module | Capabilities |
| :--- | :--- | :--- |
| **1. Overview** | Composite Health Scorer (`4 × 25 pts`) | Deterministic `0–100` score across Index Scan Efficiency, Table Bloat & Vacuum, Key & Constraint Integrity, and Query Latency Compliance; per-table I/O breakdown chart, read/write workload split, prioritized action plan, and Markdown audit export (`.md`). |
| **2. Design Audit** | Static Catalog Inspector | Inspects `information_schema`, `pg_constraint`, `pg_index`, and `pg_stat_user_tables` for **5 fault classes**: Missing Primary Key, Unindexed Foreign Key, Redundant Index, Nullable Boolean, and Table Bloat, with copy-ready remediation DDL. |
| **3. Workload Simulation** | HypoPG + Dual LightGBM ONNX | Evaluates index candidates via virtual indexes (`hypopg`) or transaction-rollback planner rehearsal, predicting `ReadGain (s/hr)` and `WritePenalty (s/hr)` to compute **Net Workload Benefit (`NWB = ReadGain - WritePenalty`)** and prevent write-amplification traps. |
| **4. Commit** | Transactional DDL Executor & `pg_dump` | Applies verified `APPROVED` index DDLs and structural fixes inside a `120s` elevated-timeout transaction, executes `ANALYZE`, tracks reversible session commits with one-click `DROP INDEX` rollback, and streams the updated database as `.sql` or `.dump`. |
| **5. Query Listing** | `pg_stat_statements` Telemetry | Surfaces live statement latency, call counts, buffer cache hit ratios, and one-click per-query rehearsal directly into **Workload Simulation**. |
| **AI Advisor** | Read-Only Consultation Proxy | Server-side OpenAI-compatible proxy (`POST /api/chat`) grounded in the active session's live telemetry, anti-patterns, NWB candidates, and slow queries with strict scope guardrails and zero key exposure. |

---

## System Architecture

```mermaid
flowchart LR
    U["Browser SPA<br/>Vercel CDN (React 19 + Tailwind)"]
    B["Express API + Session Router<br/>Render Docker Container (:5000)"]
    ML["LightGBM ONNX Engine<br/>read_regressor.onnx & write_regressor.onnx"]
    PGTOOLS["PostgreSQL 16 CLI<br/>psql · pg_restore · pg_dump"]
    DB["PostgreSQL 16 Server<br/>Neon Cloud / Local PG16<br/>(pg_stat_statements + optional HypoPG)"]
    LLM["OpenAI-Compatible LLM API<br/>Server-Side Key Only"]

    U -- "HTTPS + X-Session-Id" --> B
    B --> ML
    B --> PGTOOLS
    PGTOOLS -- "TLS (PGSSLMODE=require)" --> DB
    B -- "node-postgres Session Pool" --> DB
    B -- "POST /chat/completions" --> LLM
```

---

## Live Cloud Stack

| Layer | Platform | Details |
| :--- | :--- | :--- |
| **Frontend** | Vercel | Global CDN serving Vite production bundle ([`vercel.json`](vercel.json)) with normalized `VITE_API_URL` routing and `X-Session-Id` browser isolation. |
| **Backend & ML** | Render (Docker) | Custom [`Dockerfile`](Dockerfile) running Node.js 20, `onnxruntime-node`, and `postgresql-client-16` ([`render.yaml`](render.yaml)). *Note: Free-tier containers sleep after 15 minutes of inactivity (~30–50s wake-up on cold requests).* |
| **PostgreSQL 16** | Neon | Managed PostgreSQL 16.16 with `pg_stat_statements` enabled and `CREATEDB` permissions for ephemeral `*_session` imports. |

---

## API Reference

| Group | Method & Path | Description |
| :--- | :--- | :--- |
| **Health** | `GET /api/healthz` | Non-blocking liveness & ONNX readiness probe |
| **Databases** | `GET /api/databases` | Lists accessible databases & active session status |
| **Upload** | `POST /api/databases/upload-and-restore` | Streams `.sql`, `.dump`, or `.tar` into an isolated `*_session` DB |
| **Overview** | `GET /api/health` | Computes deterministic `4 × 25` composite health score & I/O stats |
| **Audit** | `GET /api/antipatterns` | Runs catalog fault scan + safe remediation DDL planner |
| **Simulation** | `GET /api/autotuner` | Runs HypoPG / rollback rehearsal + LightGBM ONNX NWB gating |
| **Ad-Hoc** | `POST /api/simulate` | Simulates a specific query from Query Listing |
| **Commit** | `POST /api/autotuner/commit` | Commits validated `APPROVED` DDLs & structural fixes (`120s` timeout) |
| **Rollback** | `POST /api/autotuner/rollback` | Reverts a reversible session commit (`DROP INDEX IF EXISTS ...`) |
| **Export DB** | `GET /api/autotuner/export-db` | Streams updated `.sql` or custom `.dump` snapshot via `pg_dump` |
| **Queries** | `GET /api/queries/slow` | Returns sanitized `pg_stat_statements` telemetry |
| **AI Chat** | `GET /api/chat/status` · `POST /api/chat` | Read-only telemetry-grounded diagnostic consultation |

---

## Quick Start (Local Development)

### Prerequisites
- **Node.js 20+**
- **PostgreSQL 16** (`psql`, `pg_restore`, `pg_dump` available in `PATH` or `PGBIN`, plus `pg_stat_statements` enabled)

### Setup & Run
```bash
# 1. Configure server environment
cp server/.env.example server/.env

# 2. Install unified frontend & backend dependencies
npm install

# 3. Start backend (:5000) and Vite frontend (:5173)
npm run start:backend
npm run dev
```

Open `http://localhost:5173` and click **Upload from Computer** to mount any `.sql`, `.dump`, or `.tar` file (starter datasets are included under `db/samples/`).

### Docker Compose
```bash
docker compose up --build -d
```
Then open `http://localhost:5000`.

---

## Verification & Testing

```bash
npm run lint                    # oxlint static analysis
npm run build                   # Vite production bundle check
npm run test:frontend           # React SSR & UI component unit tests (20 tests)
npm run test:backend            # Backend controllers, DB helpers & ONNX ML tests (14 tests + coverage)
node tests/test_full_system.js  # Full system integration suite against live Postgres
```

---

## Security & Secret Hygiene
- All database credentials (`DATABASE_URL`) and AI provider secrets (`AI_API_KEY`) remain strictly server-side inside `server/.env` (gitignored) or encrypted cloud environment variables.
- Client builds never bundle backend credentials, and upstream AI error handlers strip sensitive keys prior to returning responses.
- Destructive DDL/DML payloads in `/api/simulate` and unapproved arbitrary DDL in `/api/autotuner/commit` are rejected at controller boundaries.

---

## Optional ML Retraining (`ml/`)
Pretrained LightGBM ONNX artifacts reside in `server/models/`. To regenerate datasets and retrain locally:
```bash
python ml/setup_benchmarks.py
python ml/generate_training_data.py
python ml/train_models.py
```
