import fs from 'fs';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import cron from 'node-cron';
import axios from 'axios';
import dotenv from 'dotenv';
import { google } from 'googleapis';
import { GoogleGenAI } from '@google/genai';
import { MongoClient } from 'mongodb';
import { v2 as cloudinary } from 'cloudinary';

dotenv.config();
const app = express();
app.use(cors());
app.use(express.json());
const upload = multer({ dest: '/tmp/uploads' });

let dbCol = null;
if (process.env.MONGODB_URI) {
  const client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  dbCol = client.db('shoupload').collection('state');
}

async function loadDb() {
  let db = dbCol ? (await dbCol.findOne({ _id: 'main' })) : (fs.existsSync('./db.json') ? JSON.parse(fs.readFileSync('./db.json', 'utf-8')) : null);
  db = db || { tokens: { youtube: null }, channels: [], queue: [] };
  if (!db.channels) db.channels = [];
  if (db.tokens?.youtube?.refresh_token && db.channels.length === 0) {
    db.channels.push({ id: 'default', name: 'Main Channel', tokens: db.tokens.youtube });
  }
  return db;
}

async function saveDb(db) {
  if (dbCol) await dbCol.updateOne({ _id: 'main' }, { $set: { tokens: db.tokens, channels: db.channels, queue: db.queue } }, { upsert: true });
  else fs.writeFileSync('./db.json', JSON.stringify(db, null, 2));
}

const getAi = () => process.env.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }) : null;
const getYt = () => new google.auth.OAuth2(process.env.YOUTUBE_CLIENT_ID, process.env.YOUTUBE_CLIENT_SECRET, `${process.env.BASE_URL}/auth/youtube/callback`);

async function analyze(filePath, mimeType) {
  const ai = getAi();
  if (!ai) throw new Error('GEMINI_API_KEY missing');
  let f = await ai.files.upload({ file: filePath, config: { mimeType: mimeType || 'video/mp4' } });
  while (f.state === 'PROCESSING') { await new Promise((r) => setTimeout(r, 3000)); f = await ai.files.get({ name: f.name }); }
  const r = await ai.models.generateContent({
    model: 'gemini-3.5-flash-lite',
    contents: [{ fileData: { fileUri: f.uri, mimeType: f.mimeType } }, { text: 'Return ONLY JSON: {"title":"title under 70 chars #Shorts","description":"2-3 sentence description","hashtags":["#Shorts"],"captions":[{"time":"00:00","text":"caption"}]}' }],
    config: { responseMimeType: 'application/json' }
  });
  return JSON.parse(r.text);
}

async function processInBg(tasks) {
  for (const t of tasks) {
    let cloudUrl = null, errs = [];
    if (process.env.CLOUDINARY_URL) {
      try { const up = await cloudinary.uploader.upload(t.filePath, { resource_type: 'video', folder: 'shoupload' }); cloudUrl = up.secure_url; }
      catch (ce) { errs.push('Cloud: ' + ce.message); }
    }
    let aiRes = {};
    for (let i = 1; i <= 3; i++) {
      try { aiRes = await analyze(t.filePath, t.mimeType); break; }
      catch (ae) { if (i === 3) errs.push('AI: ' + ae.message); else await new Promise((r) => setTimeout(r, 4000)); }
    }
    const db = await loadDb(), item = db.queue.find((q) => q.id === t.id);
    if (item) { Object.assign(item, aiRes, { publicUrl: cloudUrl || item.publicUrl, error: errs.length ? errs.join(' | ') : null }); await saveDb(db); }
    fs.unlink(t.filePath, () => {});
  }
}

async function publishItem(item, db) {
  const ch = db.channels.find((c) => c.id === item.channelId) || db.channels[0];
  const tokens = ch?.tokens || db.tokens?.youtube;
  if (!tokens?.refresh_token) throw new Error('Authorize YouTube via /auth/youtube');
  if (!item.publicUrl) throw new Error('Cloud video URL missing');
  const o = getYt(); o.setCredentials(tokens);
  const vidStream = await axios.get(item.publicUrl, { responseType: 'stream' });
  await google.youtube({ version: 'v3', auth: o }).videos.insert({
    part: ['snippet', 'status'],
    requestBody: { snippet: { title: item.title, description: `${item.description}\n\n${(item.hashtags || []).join(' ')}`, categoryId: '22' }, status: { privacyStatus: 'public', selfDeclaredMadeForKids: false } },
    media: { body: vidStream.data }
  });
}

function getNextSlots(existingQueue, count, perDay, channelId) {
  const taken = new Set(existingQueue.filter((q) => q.status === 'scheduled' && (q.channelId || 'default') === channelId).map((q) => new Date(q.scheduledAt).getTime()));
  const hours = perDay === 2 ? [[13, 0], [18, 30]] : [[18, 30]];
  const slots = [], now = new Date();
  for (let day = 0; slots.length < count && day < 120; day++) {
    for (const [hh, mm] of hours) {
      if (slots.length >= count) break;
      const d = new Date(); d.setDate(d.getDate() + day); d.setHours(hh, mm, 0, 0);
      if (d > now && !taken.has(d.getTime())) { slots.push(d.toISOString()); taken.add(d.getTime()); }
    }
  }
  return slots;
}

app.get('/', async (_, res) => {
  const db = await loadDb();
  res.json({ status: 'ShoUpload Backend Live', mongoConnected: !!dbCol, cloudinaryEnabled: !!process.env.CLOUDINARY_URL, channels: db.channels.map((c) => ({ id: c.id, name: c.name })) });
});
app.get('/api/channels', async (_, res) => res.json({ channels: (await loadDb()).channels.map((c) => ({ id: c.id, name: c.name })) }));
app.delete('/api/channels/:id', async (req, res) => { const db = await loadDb(); db.channels = db.channels.filter((c) => c.id !== req.params.id); await saveDb(db); res.json({ channels: db.channels.map((c) => ({ id: c.id, name: c.name })) }); });
app.get('/api/queue', async (_, res) => res.json({ queue: (await loadDb()).queue }));

app.patch('/api/queue/:id', async (req, res) => {
  const db = await loadDb(), item = db.queue.find((q) => q.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  Object.assign(item, req.body); await saveDb(db); res.json({ queue: db.queue });
});

app.delete('/api/queue/:id', async (req, res) => {
  const db = await loadDb(); db.queue = db.queue.filter((q) => q.id !== req.params.id);
  await saveDb(db); res.json({ queue: db.queue });
});

app.post('/api/queue/:id/publish-now', async (req, res) => {
  const db = await loadDb(), item = db.queue.find((q) => q.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  try { item.status = 'publishing'; await saveDb(db); await publishItem(item, db); item.status = 'published'; item.error = null; await saveDb(db); res.json({ ok: true }); }
  catch (e) { item.status = 'failed'; item.error = e.message; await saveDb(db); res.status(500).json({ error: e.message }); }
});

app.post('/api/videos/bulk-upload', upload.array('videos', 31), async (req, res) => {
  try {
    const files = req.files || [], db = await loadDb();
    const perDay = Number(req.body.perDay || 1);
    const channelId = req.body.channelId || db.channels[0]?.id || 'default';
    const chName = db.channels.find((c) => c.id === channelId)?.name || 'Main Channel';
    const slots = getNextSlots(db.queue, files.length, perDay, channelId);
    const items = [], tasks = [];
    for (let i = 0; i < files.length; i++) {
      const id = `vid_${Date.now()}_${i}`;
      items.push({ id, channelId, channelName: chName, title: `${files[i].originalname} #Shorts`, description: 'Uploading to cloud & generating AI captions...', hashtags: ['#Shorts'], captions: [], publicUrl: null, scheduledAt: slots[i], status: 'scheduled', error: null });
      tasks.push({ id, filePath: files[i].path, mimeType: files[i].mimetype });
    }
    db.queue.push(...items); await saveDb(db);
    res.json({ message: `Queued ${items.length} videos for ${chName} (${perDay}/day)!`, items });
    processInBg(tasks);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/auth/youtube', (_, res) => res.redirect(getYt().generateAuthUrl({ access_type: 'offline', prompt: 'consent select_account', scope: ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly'] })));
app.get('/auth/youtube/callback', async (req, res) => {
  const o = getYt();
  const { tokens } = await o.getToken(req.query.code);
  o.setCredentials(tokens);
  let chId = 'ch_' + Date.now(), chName = 'YouTube Channel';
  try {
    const chRes = await google.youtube({ version: 'v3', auth: o }).channels.list({ part: ['snippet'], mine: true });
    const c = chRes.data.items?.[0];
    if (c) { chId = c.id; chName = c.snippet?.title || chName; }
  } catch {}
  const db = await loadDb();
  const idx = db.channels.findIndex((c) => c.id === chId);
  if (idx >= 0) db.channels[idx] = { id: chId, name: chName, tokens };
  else db.channels.push({ id: chId, name: chName, tokens });
  db.tokens.youtube = tokens;
  await saveDb(db);
  res.send(`Connected channel: ${chName}! You can close this tab and return to ShoUpload.`);
});

app.get('/app', (_, res) => res.send(`<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1"><title>ShoUpload</title><style>*{box-sizing:border-box}body{margin:0;background:#09090F;color:#F4F4F8;font-family:system-ui,-apple-system,sans-serif;padding:42px 16px 125px}.hdr{display:flex;justify-content:space-between;align-items:center;margin-bottom:14px}.logo{display:flex;align-items:center;gap:8px;font-size:18px;font-weight:800}.badge{background:#8B5CF633;color:#C084FC;font-size:10px;padding:2px 7px;border-radius:99px;border:1px solid #8B5CF666}.card{background:#1A1A28;border:1px solid #27273A;border-radius:20px;padding:15px;margin-bottom:12px}.today{background:linear-gradient(145deg,#8B5CF626,#1A1A28);border:1px solid #A855F766}.btn{background:linear-gradient(135deg,#8B5CF6,#A855F7);color:#fff;border:0;border-radius:14px;padding:13px;width:100%;font-weight:700;font-size:14px}.row{display:flex;gap:12px;align-items:flex-start}img.th{width:58px;height:86px;object-fit:cover;border-radius:12px;background:#09090F;border:1px solid #8B5CF655;flex-shrink:0}.tag{color:#C084FC;font-size:11px;margin-top:4px}.cap{background:#09090F;padding:9px;border-radius:12px;font-size:11px;margin-top:8px;border:1px solid #27273A}.sm{padding:6px 12px;border-radius:10px;border:0;font-size:11px;font-weight:600;margin-right:6px}.nav{position:fixed;bottom:0;left:0;right:0;background:#12121CF2;border-top:1px solid #27273A;display:flex;justify-content:space-around;padding:10px 4px 54px;backdrop-filter:blur(10px)}.nb{background:none;border:0;color:#9CA3AF;font-size:12px;font-weight:600;padding:8px 14px;border-radius:12px}.nb.act{background:#8B5CF633;color:#C084FC}.hide{display:none}.mbg{position:fixed;inset:0;background:#000B;display:none;align-items:center;justify-content:center;padding:16px;z-index:50}.mcard{background:#12121C;border:1px solid #27273A;border-radius:22px;padding:16px;width:100%;max-width:400px}input,textarea,select{width:100%;background:#09090F;color:#fff;border:1px solid #27273A;border-radius:10px;padding:10px;font-size:12px;margin:6px 0 10px}</style></head><body>
<div class="hdr"><div class="logo"><span>ShoUpload</span><span class="badge">AI</span></div><button class="sm" style="background:#1A1A28;color:#C084FC;border:1px solid #27273A" onclick="load();loadCh();">Refresh</button></div>
<div id="v-home"><div class="card"><div style="font-weight:700;font-size:15px;margin-bottom:4px">Bulk Upload (Multi-Channel)</div><div style="font-size:12px;color:#A1A1AA;margin-bottom:8px">Choose channel & daily pace. AI generates captions & schedules automatically.</div><select id="chSel"></select><select id="pd"><option value="1">1 Video / Day (6:30 PM IST)</option><option value="2">2 Videos / Day (1:00 PM & 6:30 PM IST)</option></select><input id="f" type="file" multiple accept="video/*" style="display:none" onchange="up(this.files)"><button class="btn" onclick="f.click()">+ Choose Videos from Phone</button><p id="st" style="font-size:12px;color:#10B981;margin:10px 0 0"></p></div></div>
<div id="v-cal" class="hide"><div id="q"></div></div>
<div id="v-set" class="hide"><div class="card"><div style="font-weight:700;margin-bottom:8px">Connected YouTube Channels</div><div id="chList" style="margin-bottom:10px"></div><div style="font-size:11px;color:#A1A1AA;margin-bottom:10px">To add another channel, open <b>shoupload-backend.onrender.com/auth/youtube</b> in Chrome and sign in with that channel.</div><button class="btn" onclick="location.href='/auth/youtube'">+ Add Another YouTube Channel</button></div></div>
<div class="nav"><button class="nb act" onclick="tab('home',this)">Home</button><button class="nb" onclick="tab('cal',this)">Calendar</button><button class="nb" onclick="tab('set',this)">Settings</button></div>
<div id="mod" class="mbg"><div class="mcard"><div style="font-weight:700;margin-bottom:8px">Edit Title & Description</div><input id="et" placeholder="Title"><textarea id="ed" rows="3" placeholder="Description"></textarea><input id="eh" placeholder="Hashtags (space separated)"><div style="display:flex;gap:8px"><button class="sm" style="flex:1;padding:10px;background:#27273A;color:#fff" onclick="mod.style.display='none'">Cancel</button><button class="sm" style="flex:1;padding:10px;background:#8B5CF6;color:#fff" onclick="saveEd()">Save</button></div></div></div>
<script>
let curId=null,Q=[];
function esc(s){return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
function tab(t,b){['home','cal','set'].forEach(x=>document.getElementById('v-'+x).classList.add('hide'));document.getElementById('v-'+t).classList.remove('hide');document.querySelectorAll('.nb').forEach(x=>x.classList.remove('act'));b.classList.add('act');if(t==='cal')load();if(t==='set'||t==='home')loadCh();}
async function loadCh(){const r=await fetch('/api/channels');const {channels}=await r.json();chSel.innerHTML=channels.length?channels.map(c=>'<option value="'+c.id+'">Channel: '+esc(c.name)+'</option>').join(''):'<option value="default">No channel connected yet</option>';chList.innerHTML=channels.length?channels.map(c=>'<div style="display:flex;justify-content:space-between;align-items:center;background:#09090F;padding:10px;border-radius:12px;margin-bottom:6px;border:1px solid #27273A"><span style="font-size:13px;font-weight:600">'+esc(c.name)+'</span><button class="sm" style="background:#7f1d1d;color:#fca5a5" onclick="rmCh(\\''+c.id+'\\')">Remove</button></div>').join(''):'<div style="font-size:12px;color:#F59E0B">No channels linked.</div>';}
async function rmCh(id){await fetch('/api/channels/'+id,{method:'DELETE'});loadCh();}
async function up(files){if(!files.length)return;st.textContent='Uploading '+files.length+' video(s)...';const fd=new FormData();fd.append('channelId',chSel.value);fd.append('perDay',pd.value);for(const x of files)fd.append('videos',x);const r=await fetch('/api/videos/bulk-upload',{method:'POST',body:fd});const d=await r.json();st.textContent=d.message||d.error;setTimeout(()=>{tab('cal',document.querySelectorAll('.nb')[1]);setTimeout(load,8000);},1500);}
async function del(idx){await fetch('/api/queue/'+Q[idx].id,{method:'DELETE'});load();}
async function pubNow(idx,b){b.textContent='Uploading...';b.disabled=true;await fetch('/api/queue/'+Q[idx].id+'/publish-now',{method:'POST'});load();}
function openEd(idx){const i=Q[idx];curId=i.id;et.value=i.title||'';ed.value=i.description||'';eh.value=(i.hashtags||[]).join(' ');mod.style.display='flex';}
async function saveEd(){await fetch('/api/queue/'+curId,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({title:et.value,description:ed.value,hashtags:eh.value.split(' ').filter(Boolean)})});mod.style.display='none';load();}
async function load(){const r=await fetch('/api/queue');const {queue}=await r.json();Q=queue;const td=new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Kolkata'});q.innerHTML=queue.map((i,idx)=>{const th=(i.publicUrl||'').replace(/\\.(mp4|mov|mkv|webm)$/i,'.jpg');const caps=(i.captions||[]).map(c=>esc(c.time)+' '+esc(c.text)).join('<br>');const ist=new Date(i.scheduledAt).toLocaleString('en-IN',{timeZone:'Asia/Kolkata',dateStyle:'medium',timeStyle:'short'});const isTd=new Date(i.scheduledAt).toLocaleDateString('en-CA',{timeZone:'Asia/Kolkata'})===td;return '<div class="card '+(isTd?'today':'')+'">'+(isTd?'<div style="color:#C084FC;font-size:11px;font-weight:700;margin-bottom:6px">UPLOADING TODAY</div>':'')+'<div style="font-size:10px;color:#A855F7;font-weight:700;margin-bottom:4px">'+esc(i.channelName||'Main Channel')+'</div><div class="row">'+(th?'<img class="th" src="'+th+'">':'')+'<div style="flex:1"><b>'+esc(i.title)+'</b><div style="font-size:12px;color:#D4D4D8;margin:4px 0">'+esc(i.description)+'</div><div class="tag">'+esc((i.hashtags||[]).join(' '))+'</div><div style="font-size:11px;color:#10B981;margin-top:4px">'+ist+' • '+esc(i.status)+'</div>'+(i.error?'<div style="font-size:11px;color:#F87171;margin-top:4px">'+esc(i.error)+'</div>':'')+'</div></div>'+(caps?'<div class="cap">'+caps+'</div>':'')+'<div style="margin-top:10px"><button class="sm" style="background:#10B981;color:#000" onclick="pubNow('+idx+',this)">Publish Now</button><button class="sm" style="background:#8B5CF6;color:#fff" onclick="openEd('+idx+')">Edit</button><button class="sm" style="background:#7f1d1d;color:#fca5a5" onclick="del('+idx+')">Delete</button></div></div>'}).join('')||'<div class="card">No videos yet.</div>';}
loadCh();load();
</script></body></html>`));

cron.schedule('* * * * *', async () => {
  const db = await loadDb(), now = new Date();
  for (const item of db.queue) {
    if (item.status !== 'scheduled' || new Date(item.scheduledAt) > now) continue;
    item.status = 'publishing'; await saveDb(db);
    try { await publishItem(item, db); item.status = 'published'; item.error = null; }
    catch (e) { item.status = 'failed'; item.error = e.message; }
    await saveDb(db);
  }
});

app.listen(process.env.PORT || 3000, () => console.log('ShoUpload Backend Multi-Channel Live'));
