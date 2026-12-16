# Olist Brazilian E-Commerce Schema

This folder contains the schema DDL (`schema.sql`) for the **Olist Brazilian E-Commerce** benchmark database used with **Database Health Analyzer**.

- `schema.sql` — DDL schema only (`customers`, `orders`, `order_items`, `products`, `audit_logs`) without large CSV/dump payloads.

To initialize only the empty tables into a PostgreSQL database:

```bash
psql -U postgres -h 127.0.0.1 -p 5432 -d ecommerce -f db/olist_brazilian_ecommerce/schema.sql
```
