import os

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

def write(rel, content):
    path = os.path.join(BASE, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        f.write(content)
    print(f"  Wrote {rel} ({os.path.getsize(path):,} bytes)")

# ============================================================
IMPORT_DATA = r"""// server/import_data.js - Olist-compatible dataset loader
// Run: cd server && node import_data.js
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import { writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import dotenv from 'dotenv';
const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);
dotenv.config({ path: join(__dirname, '.env') });

const pool = new Pool({
  host: process.env.PGHOST || 'localhost', port: +(process.env.PGPORT || 5432),
  database: process.env.PGDATABASE || 'ecommerce',
  user: process.env.PGUSER || 'postgres', password: process.env.PGPASSWORD || 'postgres123', max: 1,
});

const uuid = () => randomUUID().replace(/-/g, '');
const pick = arr => arr[Math.floor(Math.random() * arr.length)];
const rng  = (a, b) => a + Math.random() * (b - a);
const flt  = (a, b, d = 2) => +rng(a, b).toFixed(d);
function weighted(items) {
  const t = items.reduce((s, x) => s + x.w, 0);
  let r = Math.random() * t;
  for (const x of items) { r -= x.w; if (r <= 0) return x; }
  return items[items.length - 1];
}

const LOCS = [
  {city:'sao paulo',state:'SP',zip:'01310',w:15.2},{city:'rio de janeiro',state:'RJ',zip:'20040',w:6.8},
  {city:'belo horizonte',state:'MG',zip:'30120',w:4.1},{city:'curitiba',state:'PR',zip:'80010',w:3.2},
  {city:'porto alegre',state:'RS',zip:'90010',w:2.8},{city:'salvador',state:'BA',zip:'40010',w:2.5},
  {city:'brasilia',state:'DF',zip:'70040',w:2.4},{city:'fortaleza',state:'CE',zip:'60010',w:2.2},
  {city:'manaus',state:'AM',zip:'69010',w:1.8},{city:'recife',state:'PE',zip:'50010',w:1.9},
  {city:'goiania',state:'GO',zip:'74010',w:1.7},{city:'belem',state:'PA',zip:'66010',w:1.4},
  {city:'guarulhos',state:'SP',zip:'07010',w:1.6},{city:'campinas',state:'SP',zip:'13010',w:1.4},
  {city:'sao luis',state:'MA',zip:'65010',w:1.3},{city:'maceio',state:'AL',zip:'57010',w:0.9},
  {city:'natal',state:'RN',zip:'59010',w:0.8},{city:'teresina',state:'PI',zip:'64010',w:0.8},
  {city:'campo grande',state:'MS',zip:'79010',w:0.8},{city:'joao pessoa',state:'PB',zip:'58010',w:0.7},
  {city:'florianopolis',state:'SC',zip:'88010',w:0.9},{city:'vitoria',state:'ES',zip:'29010',w:0.8},
  {city:'ribeirao preto',state:'SP',zip:'14010',w:0.9},{city:'uberlandia',state:'MG',zip:'38400',w:0.7},
  {city:'sorocaba',state:'SP',zip:'18010',w:0.7},{city:'joinville',state:'SC',zip:'89201',w:0.6},
  {city:'aracaju',state:'SE',zip:'49010',w:0.6},{city:'cuiaba',state:'MT',zip:'78010',w:0.7},
];
const CATS = [
  {name:'cama_mesa_banho',w:11.2,lo:20,hi:400},{name:'beleza_saude',w:9.8,lo:10,hi:300},
  {name:'esporte_lazer',w:8.4,lo:15,hi:500},{name:'informatica_acessorios',w:7.2,lo:20,hi:800},
  {name:'moveis_decoracao',w:6.8,lo:30,hi:600},{name:'utilidades_domesticas',w:6.3,lo:10,hi:250},
  {name:'relogios_presentes',w:5.1,lo:25,hi:1000},{name:'telefonia',w:4.8,lo:30,hi:1500},
  {name:'ferramentas_jardim',w:4.2,lo:15,hi:300},{name:'automotivo',w:3.9,lo:20,hi:500},
  {name:'brinquedos',w:3.7,lo:10,hi:200},{name:'cool_stuff',w:3.4,lo:15,hi:400},
  {name:'perfumaria',w:3.1,lo:20,hi:500},{name:'eletronicos',w:2.9,lo:50,hi:2000},
  {name:'eletrodomesticos',w:2.7,lo:100,hi:2000},{name:'papelaria',w:2.4,lo:5,hi:150},
  {name:'livros_tecnicos',w:2.2,lo:15,hi:200},{name:'construcao_ferramentas_seguranca',w:2.0,lo:20,hi:400},
  {name:'moda_bolsas_e_acessorios',w:1.9,lo:20,hi:300},{name:'artes',w:1.7,lo:10,hi:300},
  {name:'alimentos_bebidas',w:1.5,lo:5,hi:200},{name:'pet_shop',w:1.4,lo:10,hi:200},
  {name:'musica',w:1.2,lo:15,hi:300},{name:'fashion_calcados',w:1.1,lo:20,hi:400},
  {name:'livros_interesse_geral',w:1.0,lo:10,hi:100},{name:'audio',w:0.9,lo:30,hi:600},
  {name:'fashion_roupa_masculina',w:0.8,lo:20,hi:300},{name:'construcao_ferramentas_jardim',w:0.7,lo:15,hi:400},
];
const STATUSES = [
  {s:'delivered',w:93.0},{s:'invoiced',w:1.8},{s:'shipped',w:1.5},
  {s:'processing',w:1.2},{s:'canceled',w:1.0},{s:'unavailable',w:0.3},{s:'created',w:0.2},
];
const ACTIONS  = ['created','updated','viewed','deleted','exported','approved'];
const ENTITIES = ['order','product','customer','order_item'];

async function insertBatch(c, tbl, cols, rows) {
  if (!rows.length) return;
  const v=[],p=[];let i=1;
  for (const row of rows){v.push('('+row.map(()=>'$'+i++).join(',')+')');p.push(...row);}
  await c.query('INSERT INTO '+tbl+'('+cols.join(',')+')'+'VALUES '+v.join(','),p);
}
async function streamInsert(c, tbl, cols, gen, bsz=500) {
  let batch=[],total=0;
  for (const row of gen){
    batch.push(row);total++;
    if(batch.length>=bsz){await insertBatch(c,tbl,cols,batch);batch=[];}
    if(total%20000===0)console.log('    '+tbl+': '+total.toLocaleString()+'...');
  }
  if(batch.length)await insertBatch(c,tbl,cols,batch);
  console.log('  => '+tbl+': '+total.toLocaleString()+' rows');
  return total;
}

async function createSchema(c) {
  await c.query(`
    DROP TABLE IF EXISTS audit_logs,order_items,orders,products,customers CASCADE;
    CREATE TABLE customers(
      customer_id VARCHAR(32) PRIMARY KEY,customer_unique_id VARCHAR(32) NOT NULL,
      customer_zip_code_prefix VARCHAR(5),customer_city VARCHAR(60),customer_state CHAR(2));
    CREATE TABLE products(
      product_id VARCHAR(32) PRIMARY KEY,product_category_name VARCHAR(60),
      product_weight_g INT,product_length_cm INT,product_height_cm INT,product_width_cm INT,
      is_featured BOOLEAN);
    CREATE TABLE orders(
      order_id VARCHAR(32) PRIMARY KEY,customer_id VARCHAR(32) NOT NULL,
      order_status VARCHAR(20),order_purchase_timestamp TIMESTAMP,
      order_delivered_customer_date TIMESTAMP);
    CREATE TABLE order_items(
      order_id VARCHAR(32) NOT NULL,order_item_id INT NOT NULL,
      product_id VARCHAR(32) NOT NULL,seller_id VARCHAR(32) NOT NULL,
      price NUMERIC(10,2) NOT NULL,freight_value NUMERIC(10,2) NOT NULL);
    CREATE TABLE audit_logs(
      id SERIAL PRIMARY KEY,entity_type VARCHAR(30) NOT NULL,
      entity_id VARCHAR(50) NOT NULL,action VARCHAR(20) NOT NULL,
      executed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP);
  `);
}

function* genCustomers(ids){for(const id of ids){const l=weighted(LOCS);yield[id,uuid(),l.zip.slice(0,5),l.city,l.state];}}
function* genProducts(ids){
  for(const id of ids){
    const c=weighted(CATS);
    yield[id,c.name,Math.round(rng(100,30000)),Math.round(rng(10,100)),Math.round(rng(5,80)),Math.round(rng(10,80)),null];
  }
}
function* genOrders(oids,cids){
  const s=new Date('2016-09-04').getTime(),e=new Date('2018-10-17').getTime();
  for(const oid of oids){
    const cid=cids[Math.floor(Math.random()*cids.length)];
    const st=weighted(STATUSES).s;
    const ts=new Date(s+Math.random()*(e-s));
    const dv=st==='delivered'?new Date(ts.getTime()+rng(3,20)*86400000):null;
    yield[oid,cid,st,ts,dv];
  }
}
function* genOrderItems(oids,pids,sids){
  for(const oid of oids){
    const r=Math.random();const n=r<0.88?1:r<0.99?2:3;
    for(let i=1;i<=n;i++){
      const pid=pids[Math.floor(Math.random()*pids.length)];
      const sid=sids[Math.floor(Math.random()*sids.length)];
      const cat=weighted(CATS);const p=flt(cat.lo,cat.hi);
      yield[oid,i,pid,sid,p,flt(p*0.05,p*0.30)];
    }
  }
}
function* genAuditLogs(oids,n){
  const s=new Date('2016-09-04').getTime(),e=new Date('2018-10-17').getTime();
  for(let i=0;i<n;i++){
    const et=pick(ENTITIES);
    const eid=et==='order'?oids[i%oids.length]:uuid().slice(0,20);
    yield[et,eid,pick(ACTIONS),new Date(s+Math.random()*(e-s))];
  }
}

async function addAntiPatterns(c) {
  await c.query(`ALTER TABLE orders ADD CONSTRAINT fk_orders_customer FOREIGN KEY(customer_id) REFERENCES customers(customer_id);`);
  await c.query(`CREATE INDEX idx_products_id ON products(product_id); CREATE INDEX idx_products_id_cat ON products(product_id,product_category_name);`);
  console.log('  #1 CRITICAL: order_items ? no PRIMARY KEY');
  console.log('  #2 WARNING:  orders.customer_id ? FK, no index');
  console.log('  #3 WARNING:  products ? redundant indexes on product_id');
  console.log('  #4 WARNING:  products.is_featured ? nullable BOOLEAN, no DEFAULT');
}

async function main() {
  const t0=Date.now();
  console.log('\n======================================================');
  console.log('  DB Health Analyzer - Olist-Compatible Dataset Loader');
  console.log('======================================================\n');
  const c=await pool.connect();
  try {
    const NC=96096,NP=32951,NO=99441,NS=3095,NA=25000;
    console.log('Pre-generating '+NC.toLocaleString()+' customer IDs...');
    const custIds  =Array.from({length:NC},uuid);
    const prodIds  =Array.from({length:NP},uuid);
    const orderIds =Array.from({length:NO},uuid);
    const sellerIds=Array.from({length:NS},uuid);
    console.log('Creating schema...');
    await createSchema(c);
    console.log('Inserting customers...');
    await streamInsert(c,'customers',['customer_id','customer_unique_id','customer_zip_code_prefix','customer_city','customer_state'],genCustomers(custIds));
    console.log('Inserting products...');
    await streamInsert(c,'products',['product_id','product_category_name','product_weight_g','product_length_cm','product_height_cm','product_width_cm','is_featured'],genProducts(prodIds));
    console.log('Inserting orders...');
    await streamInsert(c,'orders',['order_id','customer_id','order_status','order_purchase_timestamp','order_delivered_customer_date'],genOrders(orderIds,custIds));
    console.log('Inserting order_items...');
    await streamInsert(c,'order_items',['order_id','order_item_id','product_id','seller_id','price','freight_value'],genOrderItems(orderIds,prodIds,sellerIds));
    console.log('Inserting audit_logs...');
    await streamInsert(c,'audit_logs',['entity_type','entity_id','action','executed_at'],genAuditLogs(orderIds,NA));
    console.log('\nEmbedding anti-patterns...');
    await addAntiPatterns(c);
    console.log('\nRunning ANALYZE...');
    await c.query('ANALYZE customers;ANALYZE products;ANALYZE orders;ANALYZE order_items;ANALYZE audit_logs;');
    console.log('\n-- Row counts ----------------------------------------');
    for(const t of ['customers','products','orders','order_items','audit_logs']){
      const {rows:[{count}]}=await c.query('SELECT COUNT(*) FROM '+t);
      console.log('  '+t.padEnd(14)+': '+parseInt(count).toLocaleString());
    }
    const {rows:[s1]}=await c.query("SELECT customer_id FROM orders WHERE order_status='delivered' LIMIT 1 OFFSET 5000");
    const {rows:[s2]}=await c.query("SELECT product_id FROM products WHERE product_category_name='beleza_saude' LIMIT 1 OFFSET 50");
    const {rows:[s3]}=await c.query("SELECT order_id FROM orders LIMIT 1 OFFSET 10000");
    const ids={customer_id:s1?.customer_id,product_id:s2?.product_id,order_id:s3?.order_id};
    writeFileSync(join(__dirname,'../db/sample_ids.json'),JSON.stringify(ids,null,2),'utf-8');
    console.log('\nSample IDs -> db/sample_ids.json');
    console.log('  customer_id: '+ids.customer_id);
    const elapsed=((Date.now()-t0)/1000).toFixed(1);
    console.log('\nImport complete in '+elapsed+'s\nNext: node workload_generator.js\n');
  } finally { c.release(); await pool.end(); }
}
main().catch(e=>{console.error(e);process.exit(1);});
"""

# ============================================================
WORKLOAD_GEN = r"""// server/workload_generator.js - pg_stat_statements traffic generator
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
"""

write('server/import_data.js',   IMPORT_DATA.lstrip('\n'))
write('server/workload_generator.js', WORKLOAD_GEN.lstrip('\n'))
print("All files generated.")