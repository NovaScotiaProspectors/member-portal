const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const express = require('express');
const multer = require('multer');
const ExcelJS = require('exceljs');
const { createBackup, createSupabaseBackup } = require('../server/backup');
const { fetchTenureGeoJSON } = require('../server/services/novaRoc');

test('NovaROC location parser preserves table, entity and nested markup handling', async t => {
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  global.fetch = async url => String(url).includes('MapServer')
    ? { json: async () => ({ features: [{ attributes: { TENURE_NUMBER_ID: '12345' }, geometry: { rings: [[[-63,45],[-63,46],[-62,46],[-63,45]]] } }] }) }
    : { ok: true, text: async () => '<html><body><table><tr><td>Tenure</td><td>12345</td></tr><tr><th>Location</th><td><b>Guysborough County</b>, A &amp; B</td></tr></table></body></html>' };
  const data = await fetchTenureGeoJSON('12345');
  assert.equal(data.features[0].properties.location, 'Guysborough County, A & B');
  assert.equal(data.features[0].properties.parsedLocation.county, 'Guysborough');
  assert.equal(data.features[0].properties.parsedLocation.area, 'A & B');
  assert.equal(data.features[0].geometry.type, 'Polygon');
});

test('ExcelJS regular and streamed spreadsheet reading survive dependency updates', async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Projects');
  sheet.addRow(['Project', 'Primary commodity']);
  sheet.addRow(['Synthetic test project', 'Au']);
  sheet.addConditionalFormatting({ ref: 'B2', rules: [{ type: 'cellIs', operator: 'equal', formulae: ['"Au"'], style: { font: { bold: true } } }] });
  const bytes = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(bytes);
  assert.equal(loaded.getWorksheet('Projects').getCell('B2').value,'Au');
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from([Buffer.from(bytes)]));
  const rows = [];
  for await (const ws of reader) for await (const row of ws) rows.push(row.values);
  assert.equal(rows[1][2], 'Au');
});

test('local and Supabase backup ZIPs can be created and reopened using isolated records', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nspa-backup-test-'));
  t.after(() => fs.rm(dir, {recursive:true,force:true}));
  const unzipper = require('unzipper');
  await fs.mkdir(path.join(dir,'uploads'));
  await fs.writeFile(path.join(dir,'uploads','fixture.txt'),'synthetic');
  await fs.writeFile(path.join(dir,'submissions.json'),'[]');
  const local = await createBackup({ dataDir: dir, kind:'full' });
  const localZip = await unzipper.Open.file(local.path);
  assert.equal((await localZip.files.find(f=>f.path==='uploads/fixture.txt').buffer()).toString(),'synthetic');
  assert.equal((await localZip.files.find(f=>f.path==='submissions.json').buffer()).toString(),'[]');
  const hosted = await createSupabaseBackup({ dataDir: dir, supabase: {select: async table => table === 'projects' ? [{id:'SYNTHETIC'}] : []} });
  const hostedZip = await unzipper.Open.file(hosted.path);
  assert.deepEqual(JSON.parse((await hostedZip.files.find(f=>f.path==='supabase/projects.json').buffer()).toString()), [{id:'SYNTHETIC'}]);
  assert.ok(hostedZip.files.some(f=>f.path==='README.txt'));
});

test('Express JSON and multipart uploads still work and enforce configured upload size', async t => {
  const app = express();
  app.use(express.json());
  app.post('/json', (req,res)=>res.json(req.body));
  app.post('/upload', multer({storage:multer.memoryStorage(),limits:{fileSize:16}}).single('file'), (req,res)=>res.json({name:req.file.originalname,size:req.file.size}));
  app.use((err,req,res,next)=>res.status(400).json({code:err.code}));
  const server = await new Promise(resolve => { const s=app.listen(0,'127.0.0.1',()=>resolve(s)); });
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const endpoint='http://127.0.0.1:'+server.address().port;
  const json=await fetch(endpoint+'/json',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({primaryCommodity:'Au'})});
  assert.deepEqual(await json.json(),{primaryCommodity:'Au'});
  const upload=async text=>{const body=new FormData();body.append('file',new Blob([text]),'fixture.txt');return fetch(endpoint+'/upload',{method:'POST',body});};
  const valid=await upload('synthetic');
  assert.deepEqual(await valid.json(),{name:'fixture.txt',size:9});
  const tooBig=await upload('a'.repeat(32));
  assert.equal(tooBig.status,400);
  assert.equal((await tooBig.json()).code,'LIMIT_FILE_SIZE');
});

test('isolated portal boots, enforces membership, saves project commodities, serves the snapshot and creates a backup', async t => {
  const { spawn } = require('node:child_process');
  const { createServer } = require('node:http');
  const crypto = require('node:crypto');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'nspa-portal-smoke-'));
  const root = path.resolve(__dirname,'..');
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Users');
  sheet.addRow(['Member ID','Timestamp','First Name','Last Name','Email','Phone','Password Hash','Payment Customer ID','Payment Reference ID','Membership Status','Member Since','Account Status','Membership Expiry','Network Status','Network Visibility','Profile','Wix Member ID']);
  const expiry = new Date(Date.now()+365*86400000).toISOString();
  for (const [id,email,status] of [['00001','member@example.invalid','active'],['00002','admin@example.invalid','active'],['00003','pending@example.invalid','pending_payment']]) {
    sheet.addRow([id,new Date().toISOString(),'Synthetic','Member',email,'0000000000','not-a-real-password','','',status,'','active',expiry,'out','','','']);
  }
  await workbook.xlsx.writeFile(path.join(dir,'users.xlsx'));
  const guard = path.join(dir,'network-guard.cjs');
  await fs.writeFile(guard,`const f=global.fetch;global.fetch=(url,opts)=>{const parsed=new URL(typeof url==='string'?url:url.url||url.href);if(parsed.hostname!=='127.0.0.1')throw new Error('External network disabled in smoke test');return f(url,opts)};`);
  const listener = await new Promise(resolve=>{const s=createServer().listen(0,'127.0.0.1',()=>resolve(s))});
  const port=listener.address().port;
  await new Promise(resolve=>listener.close(resolve));
  const secret=crypto.randomBytes(32).toString('hex');
  const base='http://127.0.0.1:'+port;
  const child=spawn(process.execPath,['--require',guard,'server/server.js'],{cwd:root,env:{PATH:process.env.PATH,HOME:dir,NODE_ENV:'test',DATA_DIR:dir,DATA_DRIVER:'local',PORT:String(port),SESSION_SECRET:secret,APP_BASE_URL:base,ADMIN_EMAILS:'admin@example.invalid',BACKUPS:'off',CLAIM_WATCH:'off'},stdio:['ignore','pipe','pipe']});
  let logs='';
  child.stdout.on('data',b=>logs+=b);
  child.stderr.on('data',b=>logs+=b);
  t.after(async()=>{if(child.exitCode===null){child.kill();await new Promise(resolve=>child.once('exit',resolve));}await fs.rm(dir,{recursive:true,force:true});});
  const cookie=email=>'nspa_session='+encodeURIComponent('s:'+email+'.'+crypto.createHmac('sha256',secret).update(email).digest('base64').replace(/=+$/,''));
  async function request(route,{method='GET',body,email}={}) {
    return fetch(base+route,{method,headers:{...(body?{'content-type':'application/json'}:{}),...(email?{cookie:cookie(email)}:{})},...(body?{body:JSON.stringify(body)}:{})});
  }
  let ready=false;
  for(let i=0;i<100;i++){if(child.exitCode!==null) break;try{if((await request('/api/me')).ok){ready=true;break;}}catch{}await new Promise(r=>setTimeout(r,100));}
  assert.ok(ready,logs);
  const meta=await (await request('/api/mineral-occurrences/meta')).json();
  assert.equal(meta.sourceMode,'snapshot');assert.equal(meta.count,3254);assert.equal(meta.occurrenceCount,2245);
  assert.equal((await request('/api/projects',{method:'POST',body:{}})).status,401);
  assert.equal((await request('/api/projects',{method:'POST',email:'pending@example.invalid',body:{}})).status,403);
  const email='member@example.invalid';
  assert.equal((await (await request('/api/me',{email})).json()).authenticated,true);
  assert.equal((await request('/index.html',{email})).status,200);
  const body={project:'SYNTHETIC — dependency test',primaryCommodity:'Au',secondaryCommodities:['Ag','Cu'],commodities:['Ag','Au','Cu'],tenures:[]};
  let response=await request('/api/projects',{method:'POST',email,body});
  assert.equal(response.status,201,await response.clone().text());
  const {id}=await response.json();
  response=await request('/api/projects/'+id,{email});
  assert.equal(response.status,200,await response.clone().text());
  const detail=await response.json();
  const record=detail.project||detail;
  assert.equal(record.primaryCommodity,'Au');
  response=await request('/api/projects/'+id,{method:'PUT',email,body:{primaryCommodity:'Cu',secondaryCommodities:['Au','Ag']}});
  assert.equal(response.status,200,await response.clone().text());
  const projects=await (await request('/api/projects/map',{email})).json();
  const changed=projects.projects.find(p=>p.id===id);
  assert.equal(changed.primaryCommodity,'Cu');
  assert.deepEqual(changed.commodities,['Cu','Au','Ag']);
  assert.equal((await request('/api/admin/backups/run',{method:'POST',email,body:{email:false}})).status,403);
  response=await request('/api/admin/backups/run',{method:'POST',email:'admin@example.invalid',body:{kind:'core',email:false}});
  assert.equal(response.status,200,await response.clone().text());
  assert.equal((await response.json()).ok,true);
  assert.doesNotMatch(logs,/live mineral occurrences unavailable/);
});
