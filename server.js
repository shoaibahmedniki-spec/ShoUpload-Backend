import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import cron from 'node-cron';
import axios from 'axios';
import fs from 'fs';
import os from 'os';
import { MongoClient } from 'mongodb';
import { v2 as cloudinary } from 'cloudinary';
import { GoogleGenAI } from '@google/genai';
import { google } from 'googleapis';

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

const PORT = process.env.PORT || 3000;
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const upload = multer({ dest: os.tmpdir(), limits: { files: 30, fileSize: 250 * 1024 * 1024 } });

const ai = process.env.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }) : null;
if (process.env.CLOUDINARY_URL) cloudinary.config({ secure: true });

let stateCol = null;
let db = { channels: [], queue: [] };

async function initMongo() {
  if (!process.env.MONGODB_URI) return;
  const client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  stateCol = client.db('shoupload').collection('state');
  const doc = await stateCol.findOne({ _id: 'main' });
  if (doc) {
    db.channels = Array.isArray(doc.channels) ? doc.channels : [];
    db.queue = Array.isArray(doc.queue) ? doc.queue : [];
  } else {
    await stateCol.insertOne({ _id: 'main', channels: [], queue: [] });
  }
  if (dedupeQueueSlots()) await saveDB();
}

async function saveDB() {
  if (!stateCol) return;
  await stateCol.updateOne(
    { _id: 'main' },
    { $set: { channels: db.channels, queue: db.queue } },
    { upsert: true }
  );
}

function resolveChannel(channelId) {
  if (!db.channels.length) return null;
  if (!channelId || channelId === 'default') return db.channels[0];
  return db.channels.find(c => c.id === channelId) || null;
}

function normChannelKey(channelId) {
  if (!channelId || channelId === 'default') return db.channels[0]?.id || 'default';
  return channelId;
}

function getNextSlots(count, perDay = 1, channelId = 'default', extraUsed = []) {
  const targetKey = normChannelKey(channelId);
  const used = new Set(extraUsed);
  for (const q of db.queue) {
    if ((q.status === 'scheduled' || q.status === 'processing' || q.status === 'published') && q.scheduledAt) {
      if (normChannelKey(q.channelId) === targetKey) {
        const d = new Date(q.scheduledAt);
        d.setSeconds(0, 0);
        used.add(d.getTime());
      }
    }
  }
  const slots = [];
  const now = new Date();
  const hours = Number(perDay) === 2 ? [[13, 0], [18, 30]] : [[18, 30]];
  let dayOffset = 0;
  while (slots.length < count && dayOffset < 365) {
    for (const [h, m] of hours) {
      const candidate = new Date(now);
      candidate.setDate(now.getDate() + dayOffset);
      candidate.setHours(h, m, 0, 0);
      if (candidate.getTime() > now.getTime() + 60000 && !used.has(candidate.getTime())) {
        used.add(candidate.getTime());
        slots.push(candidate.toISOString());
        if (slots.length >= count) break;
      }
    }
    dayOffset++;
  }
  return slots;
}

function dedupeQueueSlots() {
  let changed = false;
  const seen = new Set();
  const sorted = [...db.queue].sort((a, b) => new Date(a.scheduledAt || 0) - new Date(b.scheduledAt || 0));
  for (const item of sorted) {
    if (item.status !== 'scheduled' && item.status !== 'processing') continue;
    const chKey = normChannelKey(item.channelId);
    const d = new Date(item.scheduledAt || Date.now());
    d.setSeconds(0, 0);
    const slotKey = `${chKey}|${d.getTime()}`;
    if (seen.has(slotKey)) {
      const chUsed = [...seen].filter(k => k.startsWith(chKey + '|')).map(k => Number(k.split('|')[1]));
      const next = getNextSlots(1, 2, chKey, chUsed);
      if (next[0]) {
        item.scheduledAt = next[0];
        const nd = new Date(next[0]);
        nd.setSeconds(0, 0);
        seen.add(`${chKey}|${nd.getTime()}`);
        changed = true;
      }
    } else {
      seen.add(slotKey);
    }
  }
  return changed;
}

function getOAuthClient() {
  return new google.auth.OAuth2(
    process.env.YOUTUBE_CLIENT_ID,
    process.env.YOUTUBE_CLIENT_SECRET,
    `${BASE_URL}/auth/youtube/callback`
  );
}

app.get('/', (req, res) => {
  res.json({
    status: 'ShoUpload Backend Live',
    mongoConnected: Boolean(stateCol),
    cloudinaryEnabled: Boolean(process.env.CLOUDINARY_URL),
    youtubeLinked: db.channels.length > 0,
    channels: db.channels.length,
    queueCount: db.queue.length
  });
});

app.get('/auth/youtube', (req, res) => {
  const oauth2 = getOAuthClient();
  const url = oauth2.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent select_account',
    scope: [
      'https://www.googleapis.com/auth/youtube.upload',
      'https://www.googleapis.com/auth/youtube.readonly'
    ]
  });
  res.redirect(url);
});

app.get('/auth/youtube/callback', async (req, res) => {
  try {
    const oauth2 = getOAuthClient();
    const { tokens } = await oauth2.getToken(req.query.code);
    oauth2.setCredentials(tokens);
    const yt = google.youtube({ version: 'v3', auth: oauth2 });
    const me = await yt.channels.list({ part: 'snippet', mine: true });
    const ch = me.data.items?.[0];
    if (!ch) return res.status(400).send('No YouTube channel found on this account.');
    const entry = {
      id: ch.id,
      title: ch.snippet?.title || 'YouTube Channel',
      tokens
    };
    const idx = db.channels.findIndex(c => c.id === entry.id);
    if (idx >= 0) db.channels[idx] = { ...db.channels[idx], ...entry };
    else db.channels.push(entry);
    await saveDB();
    res.send(`<html><body style="background:#09090F;color:#fff;font-family:sans-serif;text-align:center;padding:60px 20px"><h2>Channel Connected: ${entry.title}</h2><p>Ab ShoUpload app mein jaake Refresh dabao.</p></body></html>`);
  } catch (e) {
    res.status(500).send('YouTube Auth Error: ' + e.message);
  }
});

app.get('/api/channels', (req, res) => {
  res.json({ channels: db.channels.map(c => ({ id: c.id, title: c.title })) });
});

app.delete('/api/channels/:id', async (req, res) => {
  db.channels = db.channels.filter(c => c.id !== req.params.id);
  await saveDB();
  res.json({ ok: true });
});

app.get('/api/queue', (req, res) => {
  const sorted = [...db.queue].sort((a, b) => new Date(a.scheduledAt || 0) - new Date(b.scheduledAt || 0));
  res.json({ queue: sorted });
});

app.patch('/api/queue/:id', async (req, res) => {
  const item = db.queue.find(q => q.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  const { title, description, hashtags, captions, scheduledAt, channelId } = req.body;
  if (title !== undefined) item.title = title;
  if (description !== undefined) item.description = description;
  if (hashtags !== undefined) item.hashtags = hashtags;
  if (captions !== undefined) item.captions = captions;
  if (scheduledAt !== undefined) item.scheduledAt = new Date(scheduledAt).toISOString();
  if (channelId !== undefined) {
    const ch = resolveChannel(channelId);
    if (ch) {
      item.channelId = ch.id;
      item.channelTitle = ch.title;
    }
  }
  await saveDB();
  res.json({ ok: true, item });
});

app.delete('/api/queue/:id', async (req, res) => {
  const idx = db.queue.findIndex(q => q.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  const [removed] = db.queue.splice(idx, 1);
  if (removed.publicId && process.env.CLOUDINARY_URL) {
    cloudinary.uploader.destroy(removed.publicId, { resource_type: 'video' }).catch(() => {});
  }
  await saveDB();
  res.json({ ok: true });
});

async function analyzeWithGemini(localPath, fallbackName) {
  const fallback = {
    title: `${fallbackName.replace(/\.[^/.]+$/, '').slice(0, 70)} #Shorts`,
    description: 'Watch till the end!',
    hashtags: '#Shorts #Viral #Trending',
    captions: ['00:00 Watch this!']
  };
  if (!ai) return fallback;
  for (let attempt = 1; attempt <= 3; attempt++) {
    let uploaded = null;
    try {
      uploaded = await ai.files.upload({ file: localPath, config: { mimeType: 'video/mp4' } });
      let fileState = await ai.files.get({ name: uploaded.name });
      let tries = 0;
      while (fileState.state === 'PROCESSING' && tries < 25) {
        await new Promise(r => setTimeout(r, 2000));
        fileState = await ai.files.get({ name: uploaded.name });
        tries++;
      }
      const resp = await ai.models.generateContent({
        model: 'gemini-3.5-flash-lite',
        contents: [
          { fileData: { fileUri: fileState.uri, mimeType: 'video/mp4' } },
          'Watch and listen to this short vertical video. Return ONLY valid JSON with keys: "title" (catchy YouTube Shorts title under 80 chars including #Shorts), "description" (1-2 engaging sentences), "hashtags" (5-8 relevant hashtags string), and "captions" (array of timestamped spoken/scene lines like "00:00 ...").'
        ],
        config: { responseMimeType: 'application/json' }
      });
      const parsed = JSON.parse(resp.text || '{}');
      return {
        title: parsed.title || fallback.title,
        description: parsed.description || fallback.description,
        hashtags: Array.isArray(parsed.hashtags) ? parsed.hashtags.join(' ') : (parsed.hashtags || fallback.hashtags),
        captions: Array.isArray(parsed.captions) ? parsed.captions : fallback.captions
      };
    } catch (e) {
      if (attempt === 3) return fallback;
      await new Promise(r => setTimeout(r, 3000 * attempt));
    } finally {
      if (uploaded?.name) ai.files.delete({ name: uploaded.name }).catch(() => {});
    }
  }
  return fallback;
}

app.post('/api/videos/bulk-upload', upload.array('videos', 30), async (req, res) => {
  try {
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: 'No videos uploaded' });
    const perDay = Number(req.body.perDay) === 2 ? 2 : 1;
    const ch = resolveChannel(req.body.channelId);
    const channelId = ch ? ch.id : 'default';
    const channelTitle = ch ? ch.title : 'Main Channel';
    const slots = getNextSlots(files.length, perDay, channelId);

    const created = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      let videoUrl = '';
      let thumbUrl = '';
      let publicId = '';
      if (process.env.CLOUDINARY_URL) {
        const up = await cloudinary.uploader.upload(f.path, { resource_type: 'video', folder: 'shoupload' });
        videoUrl = up.secure_url;
        publicId = up.public_id;
        thumbUrl = up.secure_url.replace(/\.[^/.]+$/, '.jpg');
      }
      const item = {
        id: `${Date.now()}_${i}_${Math.random().toString(36).slice(2, 7)}`,
        channelId,
        channelTitle,
        originalName: f.originalname,
        videoUrl,
        thumbUrl,
        publicId,
        title: f.originalname.replace(/\.[^/.]+$/, '') + ' #Shorts',
        description: 'Processing AI metadata...',
        hashtags: '#Shorts',
        captions: ['00:00 Generating captions...'],
        scheduledAt: slots[i],
        status: 'processing',
        createdAt: new Date().toISOString()
      };
      db.queue.push(item);
      created.push(item);

      analyzeWithGemini(f.path, f.originalname).then(async meta => {
        const target = db.queue.find(q => q.id === item.id);
        if (target) {
          target.title = meta.title;
          target.description = meta.description;
          target.hashtags = meta.hashtags;
          target.captions = meta.captions;
          if (target.status === 'processing') target.status = 'scheduled';
          await saveDB();
        }
      }).finally(() => {
        fs.unlink(f.path, () => {});
      });
    }
    await saveDB();
    res.json({ ok: true, count: created.length, items: created });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

let publishing = false;
async function publishItem(item) {
  const ch = resolveChannel(item.channelId);
  if (!ch) {
    item.status = 'failed';
    item.error = 'Connected channel not found';
    await saveDB();
    throw new Error(item.error);
  }
  const oauth2 = getOAuthClient();
  oauth2.setCredentials(ch.tokens);
  const yt = google.youtube({ version: 'v3', auth: oauth2 });

  const videoResp = await axios.get(item.videoUrl, { responseType: 'stream' });
  const fullDesc = `${item.description || ''}\n\n${item.hashtags || ''}`.trim();
  const up = await yt.videos.insert({
    part: 'snippet,status',
    requestBody: {
      snippet: {
        title: (item.title || 'Short #Shorts').slice(0, 100),
        description: fullDesc,
        categoryId: '22'
      },
      status: { privacyStatus: 'public', selfDeclaredMadeForKids: false }
    },
    media: { body: videoResp.data }
  });
  item.status = 'published';
  item.youtubeVideoId = up.data.id;
  item.publishedAt = new Date().toISOString();
  item.channelId = ch.id;
  item.channelTitle = ch.title;
  await saveDB();
  return up.data.id;
}

app.post('/api/queue/:id/publish-now', async (req, res) => {
  const item = db.queue.find(q => q.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  try {
    const videoId = await publishItem(item);
    res.json({ ok: true, videoId });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

cron.schedule('* * * * *', async () => {
  if (publishing) return;
  const now = Date.now();
  const due = db.queue
    .filter(q => q.status === 'scheduled' && q.scheduledAt && new Date(q.scheduledAt).getTime() <= now)
    .sort((a, b) => new Date(a.scheduledAt) - new Date(b.scheduledAt));
  if (!due.length) return;

  publishing = true;
  try {
    for (const item of due) {
      const chKey = normChannelKey(item.channelId);
      const recentlyPublished = db.queue.some(q =>
        q.status === 'published' &&
        normChannelKey(q.channelId) === chKey &&
        q.publishedAt &&
        (Date.now() - new Date(q.publishedAt).getTime()) < 30 * 60 * 1000
      );
      if (recentlyPublished) {
        const [nextSlot] = getNextSlots(1, 2, chKey);
        if (nextSlot) {
          item.scheduledAt = nextSlot;
          await saveDB();
        }
        continue;
      }
      await publishItem(item).catch(() => {});
    }
  } finally {
    publishing = false;
  }
});

app.get('/app', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>ShoUpload</title>
<style>
*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}
body{background:#09090F;color:#F3F4F6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;padding:42px 14px 125px;min-height:100vh}
.hdr{display:flex;justify-content:space-between;align-items:center;margin-bottom:18px}
.logo{font-size:21px;font-weight:800;display:flex;align-items:center;gap:8px}
.badge{font-size:11px;background:#1E1B4B;color:#A78BFA;padding:3px 8px;border-radius:99px;border:1px solid #4C1D95}
.btn-sm{background:#161622;color:#E5E7EB;border:1px solid #2D2D3F;padding:7px 14px;border-radius:10px;font-size:13px;font-weight:600}
.card{background:#12121C;border:1px solid #222233;border-radius:16px;padding:16px;margin-bottom:14px}
.spot{border-color:#6D28D9;background:linear-gradient(180deg,#18122B 0%,#12121C 100%)}
.lbl{font-size:11px;font-weight:700;letter-spacing:.7px;color:#A78BFA;text-transform:uppercase;margin-bottom:8px}
select,input,textarea{width:100%;background:#0B0B12;color:#F9FAFB;border:1px solid #2A2A3C;border-radius:11px;padding:11px 12px;font-size:14px;margin-bottom:12px}
.btn-pri{width:100%;background:linear-gradient(135deg,#7C3AED,#5B21B6);color:#fff;border:none;padding:14px;border-radius:13px;font-size:15px;font-weight:700}
.row{display:flex;gap:12px;align-items:flex-start}
.thumb{width:70px;height:100px;object-fit:cover;border-radius:10px;background:#1F1F2E;flex-shrink:0}
.ch-tag{font-size:11px;color:#A78BFA;font-weight:600;margin-bottom:3px}
.ttl{font-size:15px;font-weight:700;line-height:1.3;margin-bottom:5px}
.dsc{font-size:13px;color:#9CA3AF;line-height:1.4;margin-bottom:6px}
.tags{font-size:12px;color:#818CF8;margin-bottom:6px;word-break:break-word}
.meta{font-size:12px;color:#34D399;font-weight:600}
.meta.failed{color:#F87171}
.meta.processing{color:#FBBF24}
.caps{background:#0B0B12;border:1px solid #1F1F2E;border-radius:10px;padding:10px;margin:10px 0;font-size:12px;color:#D1D5DB;line-height:1.5;max-height:140px;overflow-y:auto;white-space:pre-line}
.acts{display:flex;gap:8px;margin-top:8px}
.b-pub{background:#059669;color:#fff;border:none;padding:8px 13px;border-radius:9px;font-size:13px;font-weight:600}
.b-ed{background:#7C3AED;color:#fff;border:none;padding:8px 13px;border-radius:9px;font-size:13px;font-weight:600}
.b-del{background:#991B1B;color:#fff;border:none;padding:8px 13px;border-radius:9px;font-size:13px;font-weight:600}
.nav{position:fixed;bottom:0;left:0;right:0;background:#0E0E17;border-top:1px solid #222233;display:flex;justify-content:space-around;padding:10px 10px 54px;z-index:50}
.nav button{background:none;border:none;color:#9CA3AF;font-size:13px;font-weight:600;padding:8px 20px;border-radius:99px}
.nav button.act{background:#2E1065;color:#DDD6FE}
.hide{display:none}
.modal{position:fixed;inset:0;background:rgba(0,0,0,.8);z-index:100;display:flex;align-items:center;justify-content:center;padding:16px}
.modal-box{background:#12121C;border:1px solid #2D2D3F;border-radius:16px;padding:18px;width:100%;max-width:440px;max-height:85vh;overflow-y:auto}
.ch-row{display:flex;justify-content:space-between;align-items:center;background:#0B0B12;padding:12px;border-radius:11px;margin-bottom:10px;border:1px solid #222233}
</style>
</head>
<body>
<div class="hdr">
  <div class="logo">ShoUpload <span class="badge">AI</span></div>
  <button class="btn-sm" onclick="loadAll()">Refresh</button>
</div>

<div id="tab-home">
  <div class="card">
    <div class="lbl">Select YouTube Channel</div>
    <select id="selCh"></select>
    <div class="lbl">Daily Upload Speed</div>
    <select id="selFreq">
      <option value="1">1 Video / Day (6:30 PM IST)</option>
      <option value="2">2 Videos / Day (1:00 PM &amp; 6:30 PM IST)</option>
    </select>
    <input type="file" id="vidInput" accept="video/*" multiple class="hide" onchange="doUpload()">
    <button class="btn-pri" id="upBtn" onclick="document.getElementById('vidInput').click()">+ Upload Shorts (1-30 Videos)</button>
    <div id="upStat" style="margin-top:10px;font-size:13px;color:#A78BFA;text-align:center"></div>
  </div>
</div>

<div id="tab-cal" class="hide"></div>

<div id="tab-set" class="hide">
  <div class="card">
    <div class="lbl" style="font-size:13px;color:#fff;text-transform:none;margin-bottom:12px">Connected YouTube Channels</div>
    <div id="chList"></div>
    <p style="font-size:12px;color:#9CA3AF;margin:10px 0 14px">To add another channel, open <b>shoupload-backend.onrender.com/auth/youtube</b> in Chrome and sign in with that channel.</p>
    <button class="btn-pri" onclick="window.open('/auth/youtube','_blank')">+ Add Another YouTube Channel</button>
  </div>
</div>

<div id="edModal" class="modal hide">
  <div class="modal-box">
    <div class="lbl">Edit Scheduled Short</div>
    <input id="edTitle" placeholder="Title">
    <textarea id="edDesc" rows="3" placeholder="Description"></textarea>
    <input id="edTags" placeholder="Hashtags">
    <textarea id="edCaps" rows="4" placeholder="Captions"></textarea>
    <input type="datetime-local" id="edTime">
    <select id="edCh"></select>
    <div class="acts">
      <button class="btn-pri" style="flex:1" onclick="saveEd()">Save</button>
      <button class="btn-sm" onclick="closeEd()">Cancel</button>
    </div>
  </div>
</div>

<div class="nav">
  <button id="n-home" class="act" onclick="go('home')">Home</button>
  <button id="n-cal" onclick="go('cal')">Calendar</button>
 
