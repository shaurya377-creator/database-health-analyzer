// server/workload_generator.js - pg_stat_statements traffic generator
// Run: cd server && node workload_generator.js
import { Pool } from 'pg';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import dotenv from 'dotenv';
const __filename=fileURLToPath(import.meta.url);
const __dirname=dirname(__filename);
dotenv.config({path:join(__dirname,'.env')});
const pool=new Pool({
  host:process.env.PGHOST||'localhost',port:+(process.env.PGPORT||5432),
  database:process.env.PGDATABASE||'ecommerce',
  user:process.env.PGUSER||'postgres',password:process.env.PGPASSWORD||'postgres123',
});
const pick=arr=>arr[Math.floor(Math.random()*arr.length)];
async function main(){
  const t0=Date.now();
  console.log('\n======================================================');
  console.log('  DB Health Analyzer - Workload Generator');
  console.log('  Seeding pg_stat_statements with real traffic');
  console.log('======================================================\n');
  const c=await pool.connect();
  try {
    console.log('Resetting pg_stat_statements...');
    await c.query('SELECT pg_stat_statements_reset();');
    let sids={};
    try{sids=JSON.parse(readFileSync(join(__dirname,'../db/sample_ids.json'),'utf-8'));}catch{}
    const {rows:cr}=await c.query("SELECT DISTINCT customer_id FROM orders WHERE order_status='delivered' LIMIT 80 OFFSET 1000");
    const {rows:or}=await c.query("SELECT order_id FROM orders LIMIT 80 OFFSET 500");
    const custIds=cr.map(r=>r.customer_id);
    const orderIds=or.map(r=>r.order_id);
    const etypes=['order','product','customer','order_item'];
    let total=0;

    console.log('(1/8) orders-by-customer seq scan (x100)...');
    for(let i=0;i<100;i++){
      await c.query("SELECT order_id,order_status,order_purchase_timestamp,order_delivered_customer_date FROM orders WHERE customer_id=$1 AND order_status='delivered' ORDER BY order_purchase_timestamp DESC LIMIT 20",[pick(custIds)||sids.customer_id]);
      total++;
    }
    console.log('(2/8) customer-orders aggregate join (x40)...');
    for(let i=0;i<40;i++){
      await c.query("SELECT c.customer_city,c.customer_state,COUNT(o.order_id) as orders,ROUND(AVG(oi.price)::NUMERIC,2) as avg_price FROM orders o JOIN customers c ON o.customer_id=c.customer_id LEFT JOIN order_items oi ON o.order_id=oi.order_id WHERE o.order_status='delivered' GROUP BY c.customer_city,c.customer_state ORDER BY orders DESC LIMIT 25");
      total++;
    }
    console.log('(3/8) order_items by order_id (x60)...');
    for(let i=0;i<60;i++){
      await c.query("SELECT oi.order_item_id,oi.price,oi.freight_value,p.product_category_name FROM order_items oi JOIN products p ON oi.product_id=p.product_id WHERE oi.order_id=$1",[pick(orderIds)||sids.order_id]);
      total++;
    }
    console.log('(4/8) category revenue analysis (x20)...');
    for(let i=0;i<20;i++){
      await c.query("SELECT p.product_category_name,COUNT(DISTINCT oi.order_id) as orders,SUM(oi.price)::NUMERIC(12,2) as revenue,AVG(oi.price)::NUMERIC(10,2) as avg_price FROM order_items oi JOIN products p ON oi.product_id=p.product_id GROUP BY p.product_category_name ORDER BY revenue DESC");
      total++;
    }
    console.log('(5/8) state-level order funnel (x15)...');
    for(let i=0;i<15;i++){
      await c.query("SELECT c.customer_state,COUNT(*) FILTER(WHERE o.order_status='delivered') as delivered,COUNT(*) FILTER(WHERE o.order_status='canceled') as canceled,COUNT(*) as total FROM orders o JOIN customers c ON o.customer_id=c.customer_id GROUP BY c.customer_state ORDER BY total DESC");
      total++;
    }
    console.log('(6/8) audit_logs entity scan (x15)...');
    for(let i=0;i<15;i++){
      await c.query("SELECT entity_type,action,COUNT(*) as freq FROM audit_logs WHERE entity_type=$1 GROUP BY entity_type,action ORDER BY freq DESC",[pick(etypes)]);
      total++;
    }
    console.log('(7/8) audit_logs inserts (x50)...');
    for(let i=0;i<50;i++){
      await c.query("INSERT INTO audit_logs(entity_type,entity_id,action) VALUES($1,$2,$3)",[pick(etypes),pick(orderIds)||'unknown',pick(['viewed','updated','exported'])]);
      total++;
    }
    console.log('(8/8) order status aggregation (x20)...');
    for(let i=0;i<20;i++){
      await c.query("SELECT order_status,COUNT(*) as total,MIN(order_purchase_timestamp) as first_seen,MAX(order_purchase_timestamp) as last_seen FROM orders GROUP BY order_status ORDER BY total DESC");
      total++;
    }
    const elapsed=((Date.now()-t0)/1000).toFixed(1);
    console.log('\nWorkload complete: '+total+' queries in '+elapsed+'s');
    const {rows:tq}=await c.query("SELECT SUBSTR(query,1,85) as q,calls,ROUND(total_exec_time::NUMERIC,1) as tot,ROUND(mean_exec_time::NUMERIC,1) as avg FROM pg_stat_statements WHERE calls>3 ORDER BY total_exec_time DESC LIMIT 8");
    console.log('\n-- Top queries in pg_stat_statements -----------------');
    for(const q of tq) console.log('  ['+q.calls+'x] '+q.avg+'ms avg | '+q.q.trim());
    console.log('\nDone. Start servers and visit http://localhost:5173\n');
  } finally { c.release(); await pool.end(); }
}
main().catch(e=>{console.error(e);process.exit(1);});
