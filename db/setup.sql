-- =============================================================================
-- DB Health Analyzer — PostgreSQL 16 Setup Script
-- Run: psql -U postgres -f db/setup.sql
-- =============================================================================

\echo '==> Enabling extensions...'
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
DO $$
BEGIN
  BEGIN
    CREATE EXTENSION IF NOT EXISTS hypopg;
    RAISE NOTICE 'HypoPG extension enabled';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'HypoPG not available on this build';
  END;
END
$$;

-- DROP & RECREATE SCHEMA
DROP TABLE IF EXISTS audit_logs  CASCADE;
DROP TABLE IF EXISTS order_items CASCADE;
DROP TABLE IF EXISTS orders      CASCADE;
DROP TABLE IF EXISTS products    CASCADE;
DROP TABLE IF EXISTS customers   CASCADE;

-- Clean reference table
CREATE TABLE customers (
  id         BIGSERIAL PRIMARY KEY,
  name       TEXT      NOT NULL,
  email      TEXT      NOT NULL UNIQUE,
  country    TEXT      NOT NULL DEFAULT 'US',
  tier       TEXT      NOT NULL DEFAULT 'standard',
  is_active  BOOLEAN   NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_customers_email ON customers(email);
CREATE INDEX idx_customers_tier  ON customers(tier);

-- Products with REDUNDANT index anti-pattern
CREATE TABLE products (
  id             BIGSERIAL PRIMARY KEY,
  name           TEXT    NOT NULL,
  sku            TEXT    NOT NULL UNIQUE,
  category       TEXT    NOT NULL,
  price          NUMERIC(10,2) NOT NULL,
  stock_quantity INT     NOT NULL DEFAULT 0,
  is_active      BOOLEAN NOT NULL DEFAULT true,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_products_category       ON products(category);
CREATE INDEX idx_products_category_price ON products(category, price);

-- orders.customer_id FK with NO index (anti-pattern)
CREATE TABLE orders (
  id           BIGSERIAL PRIMARY KEY,
  customer_id  BIGINT    NOT NULL,
  status       TEXT      NOT NULL DEFAULT 'pending',
  total_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  order_date   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (customer_id) REFERENCES customers(id)
);
CREATE INDEX idx_orders_status     ON orders(status);
CREATE INDEX idx_orders_order_date ON orders(order_date);
-- idx_orders_customer_id intentionally MISSING

-- order_items NO PRIMARY KEY (anti-pattern)
CREATE TABLE order_items (
  order_id    BIGINT  NOT NULL,
  product_id  BIGINT  NOT NULL,
  quantity    INT     NOT NULL DEFAULT 1,
  unit_price  NUMERIC(10,2) NOT NULL,
  FOREIGN KEY (order_id)   REFERENCES orders(id),
  FOREIGN KEY (product_id) REFERENCES products(id)
);
CREATE INDEX idx_order_items_order_id ON order_items(order_id);

-- audit_logs high-write, non-indexed filter columns (anti-pattern)
CREATE TABLE audit_logs (
  id        BIGSERIAL PRIMARY KEY,
  user_id   BIGINT NOT NULL,
  action    TEXT   NOT NULL,
  entity_id BIGINT,
  metadata  JSONB,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- SEED DATA
\echo '==> Seeding customers (5,000)...'
INSERT INTO customers (name, email, country, tier, is_active, created_at)
SELECT
  'Customer ' || gs,
  'user' || gs || '@' || (ARRAY['gmail.com','yahoo.com','outlook.com','company.io','example.net'])[1+(gs%5)],
  (ARRAY['US','US','US','GB','CA','AU','DE','IN','FR','JP'])[(gs%10)+1],
  (ARRAY['standard','standard','standard','gold','gold','platinum'])[(gs%6)+1],
  (gs%20!=0),
  NOW()-(gs*INTERVAL '4 hours')
FROM generate_series(1,5000) gs;

\echo '==> Seeding products (2,000)...'
INSERT INTO products (name, sku, category, price, stock_quantity, is_active, created_at)
SELECT
  (ARRAY['Premium','Pro','Ultra','Elite','Budget','Deluxe'])[(gs%6)+1] || ' Product ' || gs,
  'SKU-' || LPAD(gs::TEXT,6,'0'),
  (ARRAY['Electronics','Clothing','Home','Sports','Books','Toys','Kitchen','Garden'])[(gs%8)+1],
  ROUND((4.99+(gs%500)+random()*100)::NUMERIC,2),
  (gs*7)%500, (gs%15!=0),
  NOW()-(gs*INTERVAL '6 hours')
FROM generate_series(1,2000) gs;

\echo '==> Seeding orders (50,000)...'
INSERT INTO orders (customer_id, status, total_amount, order_date, updated_at)
SELECT
  1+(gs%5000),
  (ARRAY['pending','pending','processing','shipped','delivered','delivered','delivered','cancelled'])[(gs%8)+1],
  ROUND((9.99+(gs%2000)+random()*500)::NUMERIC,2),
  NOW()-(gs*INTERVAL '15 minutes'),
  NOW()-(gs*INTERVAL '10 minutes')
FROM generate_series(1,50000) gs;

\echo '==> Seeding order_items (100,000)...'
INSERT INTO order_items (order_id, product_id, quantity, unit_price)
SELECT
  1+(gs%50000), 1+(gs%2000), 1+(gs%5),
  ROUND((2.99+(gs%300)+random()*50)::NUMERIC,2)
FROM generate_series(1,100000) gs;

\echo '==> Seeding audit_logs (25,000)...'
INSERT INTO audit_logs (user_id, action, entity_id, metadata, timestamp)
SELECT
  1+(gs%5000),
  (ARRAY['login','logout','view_product','add_to_cart','checkout','payment_success','update_profile','password_change','search','refund_request'])[(gs%10)+1],
  1+(gs%50000),
  jsonb_build_object('ip','192.168.'||(gs%254)||'.'||(gs%254),'ua','Mozilla/5.0'),
  NOW()-(gs*INTERVAL '5 minutes')
FROM generate_series(1,25000) gs;

ANALYZE customers; ANALYZE products; ANALYZE orders; ANALYZE order_items; ANALYZE audit_logs;

\echo '==> Warmup queries for pg_stat_statements...'
SELECT o.id, o.status, c.email FROM orders o JOIN customers c ON o.customer_id=c.id WHERE o.customer_id=1042 AND o.status='pending' LIMIT 20;
SELECT o.id, o.status, c.email FROM orders o JOIN customers c ON o.customer_id=c.id WHERE o.customer_id=2500 AND o.status='shipped' LIMIT 20;
SELECT oi.*, p.name FROM order_items oi JOIN products p ON oi.product_id=p.id WHERE oi.order_id=5000;
SELECT p.category, SUM(oi.quantity) as sold FROM order_items oi JOIN products p ON oi.product_id=p.id GROUP BY p.category ORDER BY sold DESC;
SELECT * FROM audit_logs WHERE user_id=100 AND action='login' ORDER BY timestamp DESC LIMIT 50;
SELECT * FROM audit_logs WHERE user_id=750 AND action='checkout' ORDER BY timestamp DESC LIMIT 50;
SELECT id, name, email, tier FROM customers WHERE tier='gold' AND country='US' AND is_active=true;

\echo '==> Extensions active:'
SELECT extname, extversion FROM pg_extension WHERE extname IN ('pg_stat_statements','hypopg');
\echo '==> Row counts:'
SELECT 'customers' AS t, COUNT(*) FROM customers
UNION ALL SELECT 'products', COUNT(*) FROM products
UNION ALL SELECT 'orders', COUNT(*) FROM orders
UNION ALL SELECT 'order_items', COUNT(*) FROM order_items
UNION ALL SELECT 'audit_logs', COUNT(*) FROM audit_logs;
\echo '==> Setup complete!'