#!/usr/bin/env python3
"""
ml/setup_benchmarks.py
======================
Downloads Pagila and Northwind SQL files, creates `pagila_ml` and `northwind_ml`
databases in local PostgreSQL 16, imports schemas/data, and runs ANALYZE.

Credentials: host=localhost, port=5432, user=postgres, password=postgres123
"""

import os
import sys
import urllib.request
import subprocess
import psycopg2
from psycopg2 import sql
from psycopg2.extensions import ISOLATION_LEVEL_AUTOCOMMIT

# ── Configuration ──────────────────────────────────────────────────────────────
PG_HOST     = os.getenv("PGHOST",     "localhost")
PG_PORT     = int(os.getenv("PGPORT", "5432"))
PG_USER     = os.getenv("PGUSER",     "postgres")
PG_PASSWORD = os.getenv("PGPASSWORD", "postgres123")

SAMPLES_DIR = os.path.join(os.path.dirname(__file__), "..", "db", "samples")
os.makedirs(SAMPLES_DIR, exist_ok=True)

DOWNLOADS = {
    "pagila_schema.sql": "https://raw.githubusercontent.com/devrimgunduz/pagila/master/pagila-schema.sql",
    "pagila_data.sql":   "https://raw.githubusercontent.com/devrimgunduz/pagila/master/pagila-data.sql",
    "northwind_ml.sql":  "https://raw.githubusercontent.com/pthom/northwind_psql/master/northwind.sql",
}

DATABASES = {
    "pagila_ml":    ["pagila_schema.sql", "pagila_data.sql"],
    "northwind_ml": ["northwind_ml.sql"],
}


def log(msg):
    print(f"[setup_benchmarks] {msg}", flush=True)


def download_file(name, url):
    dest = os.path.join(SAMPLES_DIR, name)
    if os.path.exists(dest):
        log(f"  Already present: {name}")
        return dest
    log(f"  Downloading {name} from {url} ...")
    try:
        urllib.request.urlretrieve(url, dest)
        size_kb = os.path.getsize(dest) // 1024
        log(f"  Saved {name} ({size_kb} KB)")
    except Exception as e:
        log(f"  ERROR downloading {name}: {e}")
        raise
    return dest


def admin_conn():
    """Connect to the postgres maintenance DB with autocommit."""
    conn = psycopg2.connect(
        host=PG_HOST, port=PG_PORT,
        user=PG_USER, password=PG_PASSWORD,
        dbname="postgres"
    )
    conn.set_isolation_level(ISOLATION_LEVEL_AUTOCOMMIT)
    return conn


def db_exists(conn, dbname):
    cur = conn.cursor()
    cur.execute("SELECT 1 FROM pg_database WHERE datname = %s", (dbname,))
    return cur.fetchone() is not None


def create_db_if_missing(conn, dbname):
    if db_exists(conn, dbname):
        log(f"  Database '{dbname}' already exists — skipping creation.")
        return False
    log(f"  Creating database '{dbname}' ...")
    cur = conn.cursor()
    cur.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(dbname)))
    log(f"  Created '{dbname}'.")
    return True


import shutil

def find_psql():
    which = shutil.which("psql")
    if which:
        return which
    candidates = [
        os.path.expanduser(r"~\postgresql16\pgsql\bin\psql.exe"),
        r"C:\Program Files\PostgreSQL\16\bin\psql.exe",
        r"C:\Program Files\PostgreSQL\15\bin\psql.exe",
        r"C:\Program Files\PostgreSQL\14\bin\psql.exe",
    ]
    for c in candidates:
        if os.path.exists(c):
            return c
    return "psql"

def run_psql(dbname, sql_file):
    """Shell out to psql CLI for reliable large-file import."""
    log(f"  Importing {os.path.basename(sql_file)} into '{dbname}' via psql ...")
    psql_bin = find_psql()
    env = os.environ.copy()
    env["PGPASSWORD"] = PG_PASSWORD
    result = subprocess.run(
        [psql_bin, "-h", PG_HOST, "-p", str(PG_PORT), "-U", PG_USER,
         "-d", dbname, "-f", sql_file, "--set=ON_ERROR_STOP=0"],
        capture_output=True, text=True, env=env
    )
    if result.returncode != 0:
        # Non-fatal — some duplicate object errors are expected on re-run
        log(f"  psql exited {result.returncode} (some errors may be benign).")
        if result.stderr:
            # Print only first 10 lines of stderr
            for line in result.stderr.splitlines()[:10]:
                log(f"    {line}")
    else:
        log(f"  Import complete.")


def run_analyze(dbname):
    log(f"  Running ANALYZE on '{dbname}' to populate pg_stats ...")
    conn = psycopg2.connect(
        host=PG_HOST, port=PG_PORT,
        user=PG_USER, password=PG_PASSWORD,
        dbname=dbname
    )
    conn.set_isolation_level(ISOLATION_LEVEL_AUTOCOMMIT)
    cur = conn.cursor()
    cur.execute("ANALYZE;")
    conn.close()
    log(f"  ANALYZE complete.")


def main():
    log("=== Step 1: Downloading SQL files ===")
    for name, url in DOWNLOADS.items():
        download_file(name, url)

    log("\n=== Step 2: Creating databases and importing schemas ===")
    admin = admin_conn()

    for dbname, files in DATABASES.items():
        log(f"\n--- Processing '{dbname}' ---")
        create_db_if_missing(admin, dbname)
        for fname in files:
            fpath = os.path.join(SAMPLES_DIR, fname)
            run_psql(dbname, fpath)
        run_analyze(dbname)

    admin.close()
    log("\n=== setup_benchmarks.py COMPLETE ===")
    log("Databases ready: pagila_ml, northwind_ml")
    log("You can now run: python ml/generate_training_data.py")


if __name__ == "__main__":
    main()
