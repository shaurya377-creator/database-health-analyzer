# Database Health Analyzer - Setup & Run Guide

Welcome! Follow the simple steps below to run this project locally on your machine.

---

## 1. Prerequisites

Before running, ensure you have installed:
1. **Node.js** (v18 or higher) — [Download Node.js](https://nodejs.org/)
2. **PostgreSQL 16** (or v14+) running locally on port `5432` — [Download PostgreSQL](https://www.postgresql.org/download/)

---

## 2. Install Dependencies

Open a terminal in the root folder of the project:

```powershell
# 1. Install frontend dependencies
npm install

# 2. Install backend dependencies
cd server
npm install
cd ..
```

---

## 3. Configure Database Credentials

Check the `server/.env` file. If it doesn't exist, copy `server/.env.example` to `server/.env`:

```ini
PGHOST=localhost
PGPORT=5432
PGDATABASE=ecommerce
PGUSER=postgres
PGPASSWORD=your_postgres_password_here
PORT=5000
```
> **Note**: Change `PGPASSWORD` to the password you set when installing PostgreSQL.

---

## 4. Setup the Database (Choose Option A or B)

### Option A: Restore the pre-built Olist E-Commerce databases (Fastest)

Run these commands in your terminal:
```powershell
# Create and import baseline database (ecommerce)
psql -U postgres -c "CREATE DATABASE ecommerce;"
psql -U postgres -d ecommerce -f "db/olist_brazilian_ecommerce/olist_ecommerce.sql"

# (Optional) Create and import optimized database (ecommerce_after)
psql -U postgres -c "CREATE DATABASE ecommerce_after;"
psql -U postgres -d ecommerce_after -f "db/olist_brazilian_ecommerce/ecommerce_after.sql"
```

### Option B: Generate the dataset from scratch
```powershell
cd server
node import_data.js
node workload_generator.js
cd ..
```

---

## 5. Start the Application

### Method 1: Using 1-Click Script (Windows)
In PowerShell, run:
```powershell
.\start-dev.ps1
```

### Method 2: Manual Terminal Tabs

**Terminal 1 (Backend Server):**
```powershell
cd server
node server.js
```
*(Runs on port 5000)*

**Terminal 2 (Frontend React App):**
```powershell
npm run dev
```
*(Runs on port 5173)*

---

## 6. Open the Dashboard

Open your web browser and navigate to:
👉 **http://localhost:5173**

You can switch between `ecommerce` (before tuning) and `ecommerce_after` (after tuning) using the top navigation dropdown to inspect the before-and-after query latency and health score gains!
