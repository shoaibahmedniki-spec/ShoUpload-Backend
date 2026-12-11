import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import cron from 'node-cron';
import axios from 'axios';
import fs from 'fs';
import os from 'os';
import path from 'path';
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
let db = { channels: [], queue: [], assets: { memes: [], sfx: [] } };

const chName = c => (c ? (c.name || c.title || 'YouTube Channel') : 'Main Channel');
const resolveChannel = id => (!db.channels.length ? null : (!id || id === 'default' ? db.channels[0] : db.channels.find(c => c.id === id) || null));
const normKey = id => (!id || id === 'default' ? (db.channels[0]?.id || 'default') : id);

function makeWav(durSec, fn) {
  const sr = 22050, n = Math.floor(sr * durSec), b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const v = Math.max(-1, Math.min(1, fn(i / sr, durSec)));
    b.writeInt16LE(Math.floor(v * 32000), 44 + i * 2);
  }
  return b;
}

const BUILTIN_SFX = [
  { id: 'boom', name: 'Boom (Hook Impact)', pub: 'shoupload_sfx/boom', fn: (t, d) => Math.sin(2 * Math.PI * (65 - 35 * (t / d)) * t) * Math.exp(-3.5 * t) },
  { id: 'whoosh', name: 'Whoosh (Transition)', pub: 'shoupload_sfx/whoosh', fn: (t, d) => (Math.random() * 2 - 1) * Math.sin(Math.PI * (t / d)) * 0.55 },
  { id: 'ding', name: 'Ding (Highlight)', pub: 'shoupload_sfx/ding', fn: (t) => (Math.sin(2 * Math.PI * 1180 * t) + 0.5 * Math.sin(2 * Math.PI * 2360 * t)) * Math.exp(-5 * t) * 0.5 },
  { id: 'pop', name: 'Pop (Text Callout)', pub: 'shoupload_sfx/pop', fn: (t, d) => Math.sin(2 * Math.PI * (320 + 520 * (t / d)) * t) * Math.exp(-14 * t) * 0.8 }
];

async function ensureBuiltinSfx() {
  if (!process.env.CLOUDINARY_URL) return;
  if (!db.assets) db.assets = { memes: [], sfx: [] };
  if (!Array.isArray(db.assets.sfx)) db.assets.sfx = [];
  if (!Array.isArray(db.assets.memes)) db.assets.memes = [];
  let changed = false;
  for (const s of BUILTIN_SFX) {
    if (db.assets.sfx.some(x => x.id === s.id && x.publicId)) continue;
    const tmp = path.join(os.tmpdir(), `sfx_${s.id}.wav`);
    try {
      fs.writeFileSync(tmp, makeWav(s.id === 'pop' ? 0.25 : 0.7, s.fn));
      const up = await cloudinary.uploader.upload(tmp, { resource_type: 'video', public_id: s.pub, overwrite: true });
      db.assets.sfx = db.assets.sfx.filter(x => x.id !== s.id);
      db.assets.sfx.push({ id: s.id, name: s.name, publicId: up.public_id, url: up.secure_url, builtin: true });
      changed = true;
    } catch {} finally { fs.unlink(tmp, () => {}); }
  }
  if (changed) await saveDB();
}

async function saveDB() {
  if (stateCol) await stateCol.updateOne({ _id: 'main' }, { $set: { channels: db.channels, queue: db.queue, assets: db.assets } }, { upsert: true });
}

function getNextSlots(count, perDay = 1, channelId = 'default', extraUsed = []) {
  const key = normKey(channelId), used = new Set(extraUsed);
  for (const q of db.queue) {
    if (['scheduled', 'processing', 'published'].includes(q.status) && q.scheduledAt && normKey(q.channelId) === key) {
      const d = new Date(q.scheduledAt); d.setSeconds(0, 0); used.add(d.getTime());
    }
  }
  const slots = [], now = new Date(), hours = Number(perDay) === 2 ? [[13, 0], [18, 30]] : [[18, 30]];
  for (let day = 0; slots.length < count && day < 365; day++) {
    for (const [h, m] of hours) {
      const c = new Date(now); c.setDate(now.getDate() + day); c.setHours(h, m, 0, 0);
      if (c.getTime() > now.getTime() + 60000 && !used.has(c.getTime())) {
        used.add(c.getTime()); slots.push(c.toISOString());
        if (slots.length >= count) break;
      }
    }
  }
  return slots;
}

function dedupeQueueSlots() {
  let changed = false; const seen = new Set();
  for (const item of [...db.queue].sort((a, b) => new Date(a.scheduledAt || 0) - new Date(b.scheduledAt || 0))) {
    if (item.status !== 'scheduled' && item.status !== 'processing') continue;
    const chKey = normKey(item.channelId), d = new Date(item.scheduledAt || Date.now()); d.setSeconds(0, 0);
    const k = `${chKey}|${d.getTime()}`;
    if (seen.has(k)) {
      const chUsed = [...seen].filter(x => x.startsWith(chKey + '|')).map(x => Number(x.split('|')[1]));
      const [next] = getNextSlots(1, 2, chKey, chUsed);
      if (next) { item.scheduledAt = next; const nd = new Date(next); nd.setSeconds(0, 0); seen.add(`${chKey}|${nd.getTime()}`); changed = true; }
    } else seen.add(k);
  }
  return changed;
}

async function initMongo() {
  if (!process.env.MONGODB_URI) return;
  const client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  stateCol = client.db('shoupload').collection('state');
  const doc = await stateCol.findOne({ _id: 'main' });
  if (doc) {
    db.channels = doc.channels || [];
    db.queue = doc.queue || [];
    db.assets = doc.assets || { memes: [], sfx: [] };
  } else await stateCol.insertOne({ _id: 'main', channels: [], queue: [], assets: { memes: [], sfx: [] } });
  if (dedupeQueueSlots()) await saveDB();
  ensureBuiltinSfx().catch(() => {});
}

const getOAuth = () => new google.auth.OAuth2(process.env.YOUTUBE_CLIENT_ID, process.env.YOUTUBE_CLIENT_SECRET, `${BASE_URL}/auth/youtube/callback`);

app.get('/', (req, res) => res.json({ status: 'ShoUpload Backend Live', mongoConnected: !!stateCol, cloudinaryEnabled: !!process.env.CLOUDINARY_URL, youtubeLinked: db.channels.length > 0, channels: db.channels.length, queueCount: db.queue.length }));

app.get('/auth/youtube', (req, res) => res.redirect(getOAuth().generateAuthUrl({
  access_type: 'offline', prompt: 'consent select_account',
  scope: ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly']
})));

app.get('/auth/youtube/callback', async (req, res) => {
  try {
    const oa = getOAuth(); const { tokens } = await oa.getToken(req.query.code); oa.setCredentials(tokens);
    const yt = google.youtube({ version: 'v3', auth: oa });
    const me = await yt.channels.list({ part: 'snippet', mine: true });
    const ch = me.data.items?.[0];
    if (!ch) return res.status(400).send('No YouTube channel found.');
    const entry = { id: ch.id, name: ch.snippet?.title || 'YouTube Channel', title: ch.snippet?.title || 'YouTube Channel', tokens };
    const idx = db.channels.findIndex(c => c.id === entry.id);
    if (idx >= 0) db.channels[idx] = { ...db.channels[idx], ...entry }; else db.channels.push(entry);
    await saveDB();
    res.send(`<html><body style="background:#09090F;color:#fff;font-family:sans-serif;text-align:center;padding:60px 20px"><h2>Connected: ${entry.title}</h2><p>ShoUpload app mein jaake Refresh dabao.</p></body></html>`);
  } catch (e) { res.status(500).send('YouTube Auth Error: ' + e.message); }
});

app.get('/api/channels', (req, res) => res.json({ channels: db.channels.map(c => ({ id: c.id, title: chName(c) })) }));
app.delete('/api/channels/:id', async (req, res) => { db.channels = db.channels.filter(c => c.id !== req.params.id); await saveDB(); res.json({ ok: true }); });
app.get('/api/queue', (req, res) => res.json({ queue: [...db.queue].sort((a, b) => new Date(a.scheduledAt || 0) - new Date(b.scheduledAt || 0)) }));

app.get('/api/assets', (req, res) => res.json({ memes: db.assets?.memes || [], sfx: db.assets?.sfx || [] }));
app.post('/api/assets/:type', upload.single('file'), async (req, res) => {
  try {
    const type = req.params.type === 'memes' ? 'memes' : 'sfx';
    if (!req.file || !process.env.CLOUDINARY_URL) return res.status(400).json({ error: 'File or Cloudinary missing' });
    const up = await cloudinary.uploader.upload(req.file.path, { resource_type: 'video', folder: `shoupload_${type}` });
    fs.unlink(req.file.path, () => {});
    if (!db.assets) db.assets = { memes: [], sfx: [] };
    const entry = { id: `${type}_${Date.now()}`, name: (req.body.name || req.file.originalname).replace(/[.][^/.]+$/, '').slice(0, 40), publicId: up.public_id, url: up.secure_url };
    db.assets[type].push(entry);
    await saveDB();
    res.json({ ok: true, entry });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/assets/:type/:id', async (req, res) => {
  const type = req.params.type === 'memes' ? 'memes' : 'sfx';
  const list = db.assets?.[type] || [];
  const idx = list.findIndex(x => x.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  const [rem] = list.splice(idx, 1);
  if (rem.publicId && process.env.CLOUDINARY_URL) cloudinary.uploader.destroy(rem.publicId, { resource_type: 'video' }).catch(() => {});
  await saveDB();
  res.json({ ok: true });
});

app.patch('/api/queue/:id', async (req, res) => {
  const item = db.queue.find(q => q.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  const { hook, commentary, title, description, credit, hashtags, tags, captions, scheduledAt, channelId, editFx, sfxId, memeId } = req.body;
  if (hook !== undefined) item.hook = hook;
  if (commentary !== undefined) item.commentary = commentary;
  if (title !== undefined) item.title = title;
  if (description !== undefined) item.description = description;
  if (credit !== undefined) item.credit = credit;
  if (hashtags !== undefined) item.hashtags = hashtags;
  if (tags !== undefined) item.tags = Array.isArray(tags) ? tags : String(tags).split(',').map(s => s.trim()).filter(Boolean);
  if (captions !== undefined) item.captions = captions;
  if (editFx !== undefined) item.editFx = !!editFx;
  if (sfxId !== undefined) item.sfxId = sfxId;
  if (memeId !== undefined) item.memeId = memeId;
  if (scheduledAt !== undefined) item.scheduledAt = new Date(scheduledAt).toISOString();
  if (channelId !== undefined) { const ch = resolveChannel(channelId); if (ch) { item.channelId = ch.id; item.channelTitle = chName(ch); item.channelName = chName(ch); } }
  await saveDB(); res.json({ ok: true, item });
});

app.delete('/api/queue/:id', async (req, res) => {
  const idx = db.queue.findIndex(q => q.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  const [rem] = db.queue.splice(idx, 1);
  if (rem.publicId && process.env.CLOUDINARY_URL) cloudinary.uploader.destroy(rem.publicId, { resource_type: 'video' }).catch(() => {});
  await saveDB(); res.json({ ok: true });
});

const AI_PROMPT = 'Watch and listen to this entire short vertical video carefully. Return ONLY valid JSON with these exact keys: "hook" (3-5 word scroll-stopping hook for first 2 seconds in ALL CAPS), "commentary" (short 4-6 word reaction/callout overlay for mid-video like "NOTICE THIS PART" or "WAIT FOR HIS REACTION"), "title" (high-CTR YouTube Shorts title under 70 chars + #Shorts), "description" (1-2 engaging sentences + short question at the end for comments), "credit" (identify the creator/streamer/speaker/channel shown in the clip like "@ishowspeed" or "@MrBeast", or "" if unknown), "hashtags" (ONLY 3-5 space-separated relevant hashtags like "#shorts #topic1 #topic2", NO commas), "tags" (array of 8-12 YouTube SEO search keywords without #), and "captions" (array of timestamped spoken/scene lines like "00:00 ...").';

async function analyzeWithGemini(localPath, name) {
  const fb = { hook: 'WAIT FOR THE END', commentary: 'WATCH CLOSELY HERE', title: `${name.replace(/[.][^/.]+$/, '').slice(0, 65)} #Shorts`, description: 'Watch till the end! What do you think?', credit: '', hashtags: '#shorts #viral #trending', tags: ['shorts', 'viral', 'trending'], captions: ['00:00 Watch this!'] };
  if (!ai) return fb;
  for (let a = 1; a <= 3; a++) {
    let up = null;
    try {
      up = await ai.files.upload({ file: localPath, config: { mimeType: 'video/mp4' } });
      let st = await ai.files.get({ name: up.name }), t = 0;
      while (st.state === 'PROCESSING' && t++ < 25) { await new Promise(r => setTimeout(r, 2000)); st = await ai.files.get({ name: up.name }); }
      const resp = await ai.models.generateContent({
        model: 'gemini-3.5-flash-lite',
        contents: [{ fileData: { fileUri: st.uri, mimeType: 'video/mp4' } }, AI_PROMPT],
        config: { responseMimeType: 'application/json' }
      });
      const p = JSON.parse(resp.text || '{}');
      const rawTags = Array.isArray(p.hashtags) ? p.hashtags.join(' ') : String(p.hashtags || fb.hashtags);
      const cleanHashtags = rawTags.replace(/,/g, ' ').trim().split(/\s+/).slice(0, 5).join(' ');
      const seoTags = Array.isArray(p.tags) ? p.tags.map(x => String(x).replace(/^#/, '').trim()).filter(Boolean).slice(0, 12) : fb.tags;
      return { hook: p.hook || fb.hook, commentary: p.commentary || fb.commentary, title: p.title || fb.title, description: p.description || fb.description, credit: String(p.credit || '').trim(), hashtags: cleanHashtags || fb.hashtags, tags: seoTags, captions: Array.isArray(p.captions) ? p.captions : fb.captions };
    } catch { if (a === 3) return fb; await new Promise(r => setTimeout(r, 3000 * a)); }
    finally { if (up?.name) ai.files.delete({ name: up.name }).catch(() => {}); }
  }
  return fb;
}

function buildEditedVideoUrl(item, ch) {
  const raw = item.videoUrl || item.cloudinaryUrl || item.url;
  if (!item.editFx || !item.publicId || !process.env.CLOUDINARY_URL) return raw;
  try {
    const clean = s => String(s || '').replace(/[^a-zA-Z0-9 !?.'@-]/g, '').trim().slice(0, 42);
    const tx = [{ width: 1080, height: 1920, crop: 'fill', gravity: 'center' }, { effect: 'contrast:12' }, { effect: 'saturation:15' }];
    const hk = clean(item.hook);
    if (hk) tx.push({ overlay: { font_family: 'Arial', font_size: 62, font_weight: 'bold', text: hk }, color: '#FDE047', background: '#000000CC', gravity: 'north', y: 180, start_offset: '0', end_offset: '3' });
    const cm = clean(item.commentary);
    if (cm) tx.push({ overlay: { font_family: 'Arial', font_size: 46, font_weight: 'bold', text: cm }, color: '#FFFFFF', background: '#7C3AEDCC', gravity: 'south', y: 340, start_offset: '3.5', end_offset: '7' });
    const wm = clean(chName(ch));
    if (wm) tx.push({ overlay: { font_family: 'Arial', font_size: 30, font_weight: 'bold', text: `@${wm}` }, color: '#FFFFFFAA', gravity: 'south_east', x: 36, y: 120 });
    const sfxObj = item.sfxId && item.sfxId !== 'none' ? (item.sfxId === 'auto' ? (db.assets?.sfx?.find(x => x.id === 'boom') || db.assets?.sfx?.[0]) : db.assets?.sfx?.find(x => x.id === item.sfxId)) : null;
    if (sfxObj?.publicId) tx.push({ overlay: `video:${sfxObj.publicId.replace(/\//g, ':')}`, start_offset: '0.1', effect: 'volume:70' });
    const sfx2 = item.sfxId === 'auto' ? db.assets?.sfx?.find(x => x.id === 'pop') : null;
    if (sfx2?.publicId) tx.push({ overlay: `video:${sfx2.publicId.replace(/\//g, ':')}`, start_offset: '3.5', effect: 'volume:65' });
    const memeObj = item.memeId && item.memeId !== 'none' ? (item.memeId === 'auto' && db.assets?.memes?.length ? db.assets.memes[Math.floor(Math.random() * db.assets.memes.length)] : db.assets?.memes?.find(x => x.id === item.memeId)) : null;
    if (memeObj?.publicId) tx.push({ overlay: `video:${memeObj.publicId.replace(/\//g, ':')}`, flags: 'splice', width: 1080, height: 1920, crop: 'fill' });
    return cloudinary.url(item.publicId, { resource_type: 'video', secure: true, format: 'mp4', transformation: tx });
  } catch { return raw; }
}

app.post('/api/videos/bulk-upload', upload.array('videos', 30), async (req, res) => {
  try {
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: 'No videos uploaded' });
    const perDay = Number(req.body.perDay) === 2 ? 2 : 1, ch = resolveChannel(req.body.channelId);
    const channelId = ch ? ch.id : 'default', channelTitle = chName(ch);
    const manualCredit = String(req.body.credit || '').trim();
    const editFx = req.body.editFx !== 'false';
    const sfxId = String(req.body.sfxId || 'auto');
    const memeId = String(req.body.memeId || 'auto');
    const slots = getNextSlots(files.length, perDay, channelId), created = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i]; let videoUrl = '', thumbUrl = '', publicId = '';
      if (process.env.CLOUDINARY_URL) {
        const up = await cloudinary.uploader.upload(f.path, { resource_type: 'video', folder: 'shoupload' });
        videoUrl = up.secure_url; publicId = up.public_id; thumbUrl = up.secure_url.replace(/[.][^/.]+$/, '.jpg');
      }
      const item = { id: `${Date.now()}_${i}_${Math.random().toString(36).slice(2, 7)}`, channelId, channelTitle, channelName: channelTitle, originalName: f.originalname, videoUrl, thumbUrl, publicId, hook: 'GENERATING HOOK...', commentary: 'WATCH CLOSELY', title: f.originalname.replace(/[.][^/.]+$/, '') + ' #Shorts', description: 'Processing AI metadata...', credit: manualCredit, hashtags: '#shorts', tags: [], captions: ['00:00 Generating captions...'], editFx, sfxId, memeId, scheduledAt: slots[i], status: 'processing', createdAt: new Date().toISOString() };
      db.queue.push(item); created.push(item);
      analyzeWithGemini(f.path, f.originalname).then(async m => {
        const tg = db.queue.find(q => q.id === item.id);
        if (tg) { tg.hook = m.hook; tg.commentary = m.commentary; tg.title = m.title; tg.description = m.description; if (!tg.credit && m.credit) tg.credit = m.credit; tg.hashtags = m.hashtags; tg.tags = m.tags; tg.captions = m.captions; if (tg.status === 'processing') tg.status = 'scheduled'; await saveDB(); }
      }).finally(() => fs.unlink(f.path, () => {}));
    }
    await saveDB(); res.json({ ok: true, count: created.length, items: created });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
let publishing = false;
async function publishItem(item) {
  const ch = resolveChannel(item.channelId);
  if (!ch) { item.status = 'failed'; item.error = 'Connected channel not found'; await saveDB(); throw new Error(item.error); }
  const rawUrl = item.videoUrl || item.cloudinaryUrl || item.url;
  if (!rawUrl) { item.status = 'failed'; item.error = 'Video URL missing'; await saveDB(); throw new Error(item.error); }
  const oa = getOAuth(); oa.setCredentials(ch.tokens);
  const yt = google.youtube({ version: 'v3', auth: oa });
  const editedUrl = buildEditedVideoUrl(item, ch);
  let videoResp;
  try { videoResp = await axios.get(editedUrl, { responseType: 'stream', timeout: 120000 }); }
  catch { videoResp = await axios.get(rawUrl, { responseType: 'stream', timeout: 120000 }); }
  const cleanTags = String(item.hashtags || '').replace(/,/g, ' ').trim();
  const cr = String(item.credit || '').trim();
  const creditLine = cr ? `\n\nCredit: ${cr.replace(/^credit:\s*/i, '')}` : '';
  const chLine = `\n\nSubscribe to ${chName(ch)} for more!`;
  const fullDesc = `${item.description || ''}${creditLine}${chLine}\n\n${cleanTags}`.trim();
  const seoTags = Array.isArray(item.tags) && item.tags.length ? item.tags : [chName(ch), 'Shorts'];
  const up = await yt.videos.insert({
    part: 'snippet,status',
    requestBody: { snippet: { title: (item.title || 'Short #Shorts').slice(0, 100), description: fullDesc, tags: seoTags, categoryId: '22' }, status: { privacyStatus: 'public', selfDeclaredMadeForKids: false } },
    media: { body: videoResp.data }
  });
  item.status = 'published'; item.youtubeVideoId = up.data.id; item.publishedAt = new Date().toISOString(); item.channelId = ch.id; item.channelTitle = chName(ch); item.channelName = chName(ch);
  await saveDB(); return up.data.id;
}

app.post('/api/queue/:id/publish-now', async (req, res) => {
  const item = db.queue.find(q => q.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  try { res.json({ ok: true, videoId: await publishItem(item) }); } catch (e) { res.status(500).json({ error: e.message }); }
});

cron.schedule('* * * * *', async () => {
  if (publishing) return;
  const now = Date.now(), due = db.queue.filter(q => q.status === 'scheduled' && q.scheduledAt && new Date(q.scheduledAt).getTime() <= now).sort((a, b) => new Date(a.scheduledAt) - new Date(b.scheduledAt));
  if (!due.length) return;
  publishing = true;
  try {
    for (const item of due) {
      const chKey = normKey(item.channelId);
      const recent = db.queue.some(q => q.status === 'published' && normKey(q.channelId) === chKey && q.publishedAt && (Date.now() - new Date(q.publishedAt).getTime()) < 30 * 60 * 1000);
      if (recent) { const [next] = getNextSlots(1, 2, chKey); if (next) { item.scheduledAt = next; await saveDB(); } continue; }
      await publishItem(item).catch(() => {});
    }
  } finally { publishing = false; }
});
app.get('/app', (req, res) => res.send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"><title>ShoUpload</title><style>*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}body{background:#09090F;color:#F3F4F6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;padding:42px 14px 125px;min-height:100vh}.hdr{display:flex;justify-content:space-between;align-items:center;margin-bottom:18px}.logo{font-size:21px;font-weight:800;display:flex;align-items:center;gap:8px}.badge{font-size:11px;background:#1E1B4B;color:#A78BFA;padding:3px 8px;border-radius:99px;border:1px solid #4C1D95}.btn-sm{background:#161622;color:#E5E7EB;border:1px solid #2D2D3F;padding:7px 14px;border-radius:10px;font-size:13px;font-weight:600}.card{background:#12121C;border:1px solid #222233;border-radius:16px;padding:16px;margin-bottom:14px}.spot{border-color:#6D28D9;background:linear-gradient(180deg,#18122B 0%,#12121C 100%)}.lbl{font-size:11px;font-weight:700;letter-spacing:.7px;color:#A78BFA;text-transform:uppercase;margin-bottom:8px}select,input,textarea{width:100%;background:#0B0B12;color:#F9FAFB;border:1px solid #2A2A3C;border-radius:11px;padding:11px 12px;font-size:14px;margin-bottom:12px}.chk{display:flex;align-items:center;gap:10px;font-size:13px;color:#E5E7EB;margin-bottom:12px}.chk input{width:18px;height:18px;margin:0;accent-color:#7C3AED}.btn-pri{width:100%;background:linear-gradient(135deg,#7C3AED,#5B21B6);color:#fff;border:none;padding:14px;border-radius:13px;font-size:15px;font-weight:700}.row{display:flex;gap:12px;align-items:flex-start}.thumb{width:70px;height:100px;object-fit:cover;border-radius:10px;background:#1F1F2E;flex-shrink:0}.ch-tag{font-size:11px;color:#A78BFA;font-weight:600;margin-bottom:3px}.hook-tag{display:inline-block;font-size:11px;font-weight:700;background:#2E1065;color:#FDE047;padding:3px 8px;border-radius:6px;margin:0 4px 6px 0}.fx-tag{display:inline-block;font-size:10px;font-weight:700;background:#064E3B;color:#6EE7B7;padding:3px 7px;border-radius:6px;margin-bottom:6px}.ttl{font-size:15px;font-weight:700;line-height:1.3;margin-bottom:5px}.dsc{font-size:13px;color:#9CA3AF;line-height:1.4;margin-bottom:6px}.cr-tag{font-size:12px;color:#60A5FA;margin-bottom:4px}.tags{font-size:12px;color:#818CF8;margin-bottom:4px;word-break:break-word}.seo-tag{font-size:11px;color:#9CA3AF;margin-bottom:6px;word-break:break-word}.meta{font-size:12px;color:#34D399;font-weight:600}.meta.failed{color:#F87171}.meta.processing{color:#FBBF24}.caps{background:#0B0B12;border:1px solid #1F1F2E;border-radius:10px;padding:10px;margin:10px 0;font-size:12px;color:#D1D5DB;line-height:1.5;max-height:140px;overflow-y:auto;white-space:pre-line}.acts{display:flex;gap:8px;margin-top:8px}.b-pub{background:#059669;color:#fff;border:none;padding:8px 13px;border-radius:9px;font-size:13px;font-weight:600}.b-ed{background:#7C3AED;color:#fff;border:none;padding:8px 13px;border-radius:9px;font-size:13px;font-weight:600}.b-del{background:#991B1B;color:#fff;border:none;padding:8px 13px;border-radius:9px;font-size:13px;font-weight:600}.pills{display:flex;gap:8px;overflow-x:auto;margin-bottom:14px;padding-bottom:2px}.pill{background:#161622;color:#9CA3AF;border:1px solid #2D2D3F;padding:8px 14px;border-radius:99px;font-size:13px;font-weight:600;white-space:nowrap}.pill.act{background:#6D28D9;color:#fff;border-color:#7C3AED}.nav{position:fixed;bottom:0;left:0;right:0;background:#0E0E17;border-top:1px solid #222233;display:flex;justify-content:space-around;padding:10px 10px 54px;z-index:50}.nav button{background:none;border:none;color:#9CA3AF;font-size:13px;font-weight:600;padding:8px 20px;border-radius:99px}.nav button.act{background:#2E1065;color:#DDD6FE}.modal{position:fixed;inset:0;background:rgba(0,0,0,.8);z-index:100;display:flex;align-items:center;justify-content:center;padding:16px}.modal-box{background:#12121C;border:1px solid #2D2D3F;border-radius:16px;padding:18px;width:100%;max-width:440px;max-height:85vh;overflow-y:auto}.ch-row{display:flex;justify-content:space-between;align-items:center;background:#0B0B12;padding:12px;border-radius:11px;margin-bottom:10px;border:1px solid #222233}.hide{display:none!important}</style></head><body>
<div class="hdr"><div class="logo">ShoUpload <span class="badge">AI</span></div><button class="btn-sm" onclick="loadAll()">Refresh</button></div>
<div id="tab-home"><div class="card"><div class="lbl">Select YouTube Channel</div><select id="selCh"></select><div class="lbl">Daily Upload Speed</div><select id="selFreq"><option value="1">1 Video / Day (6:30 PM IST)</option><option value="2">2 Videos / Day (1:00 PM &amp; 6:30 PM IST)</option></select><div class="lbl">Credit (Blank chhodo toh AI khud detect karega)</div><input id="inpCredit" placeholder="e.g. @ishowspeed (optional)"><div class="lbl">Auto-Edit (Reused Content Protection)</div><label class="chk"><input type="checkbox" id="chkFx" checked> Burn Hook, Commentary, Watermark &amp; Color Pop on Video</label><div class="lbl">Sound Effect (SFX)</div><select id="selSfx"><option value="auto">Auto SFX (Boom + Pop)</option><option value="none">No Sound Effect</option></select><div class="lbl">Meme Clip Cutaway</div><select id="selMeme"><option value="auto">Auto Random Meme (if uploaded)</option><option value="none">No Meme Clip</option></select><input type="file" id="vidInput" accept="video/*" multiple class="hide" onchange="doUpload()"><button class="btn-pri" id="upBtn" onclick="document.getElementById('vidInput').click()">+ Upload Shorts (1-30 Videos)</button><div id="upStat" style="margin-top:10px;font-size:13px;color:#A78BFA;text-align:center"></div></div></div>
<div id="tab-cal" class="hide"><div id="calPills" class="pills"></div><div id="calList"></div></div>
<div id="tab-set" class="hide"><div class="card"><div class="lbl" style="font-size:13px;color:#fff;text-transform:none;margin-bottom:12px">Connected YouTube Channels</div><div id="chList"></div><p style="font-size:12px;color:#9CA3AF;margin:10px 0 14px">To add another channel, open <b>shoupload-backend.onrender.com/auth/youtube</b> in Chrome and sign in with that channel.</p><button class="btn-pri" onclick="window.open('/auth/youtube','_blank')">+ Add Another YouTube Channel</button></div><div class="card"><div class="lbl">Meme Clips Library (2-3 sec clips)</div><div id="memeList"></div><input type="file" id="memeInput" accept="video/*" class="hide" onchange="upAsset('memes')"><button class="btn-sm" style="width:100%" onclick="document.getElementById('memeInput').click()">+ Upload Meme Clip</button></div><div class="card"><div class="lbl">Sound Effects (SFX) Library</div><div id="sfxList"></div><input type="file" id="sfxInput" accept="audio/*,video/*" class="hide" onchange="upAsset('sfx')"><button class="btn-sm" style="width:100%" onclick="document.getElementById('sfxInput').click()">+ Upload Custom Sound Effect</button></div></div>
<div id="edModal" class="modal hide"><div class="modal-box"><div class="lbl">Edit Scheduled Short</div><input id="edHook" placeholder="Hook (3-5 words)"><input id="edComm" placeholder="Mid-Video Commentary Text"><input id="edTitle" placeholder="Title"><textarea id="edDesc" rows="3" placeholder="Description"></textarea><input id="edCredit" placeholder="Credit (e.g. @ishowspeed)"><input id="edTags" placeholder="Hashtags (3-5 space separated)"><input id="edSeo" placeholder="SEO Tags (comma separated)"><label class="chk"><input type="checkbox" id="edFx"> Enable Auto-Edit Overlay &amp; FX</label><select id="edSfx"></select><select id="edMeme"></select><textarea id="edCaps" rows="4" placeholder="Captions"></textarea><input type="datetime-local" id="edTime"><select id="edCh"></select><div class="acts"><button class="btn-pri" style="flex:1" onclick="saveEd()">Save</button><button class="btn-sm" onclick="closeEd()">Cancel</button></div></div></div>
<div class="nav"><button id="n-home" class="act" onclick="go('home')">Home</button><button id="n-cal" onclick="go('cal')">Calendar</button><button id="n-set" onclick="go('set')">Settings</button></div>
<script>
const NL=String.fromCharCode(10);
let Q=[],CHS=[],MEMES=[],SFX=[],edId=null,calF='all';
const esc=s=>String(s||'').replace(/[&<>"]/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[m]));
const go=t=>['home','cal','set'].forEach(k=>{document.getElementById('tab-'+k).classList.toggle('hide',k!==t);document.getElementById('n-'+k).classList.toggle('act',k===t);});
const fmt=iso=>iso?new Date(iso).toLocaleString('en-IN',{day:'numeric',month:'short',year:'numeric',hour:'numeric',minute:'2-digit',hour12:true}):'';
const chName=c=>c?(c.name||c.title||'YouTube Channel'):'Main Channel';
const chKey=q=>(!q.channelId||q.channelId==='default')?(CHS[0]?CHS[0].id:'default'):q.channelId;
const capStr=a=>Array.isArray(a)?a.map(x=>typeof x==='string'?x:((x.time||x.timestamp||'')+' '+(x.text||x.caption||'')).trim()).filter(Boolean).join(NL):(a||'');
const getThumb=q=>q.thumbUrl||q.thumbnailUrl||((q.cloudinaryUrl||q.url||q.videoUrl||'').replace(/[.][^/.]+$/,'.jpg'));
function setCalFIdx(idx){calF=idx<0?'all':CHS[idx].id;renderQ();}
async function loadAll(){
  const [cr,qr,ar]=await Promise.all([fetch('/api/channels'),fetch('/api/queue'),fetch('/api/assets')]);
  const cd=await cr.json(),qd=await qr.json(),ad=await ar.json();
  CHS=cd.channels||[]; Q=qd.queue||[]; MEMES=ad.memes||[]; SFX=ad.sfx||[];
  const opts=CHS.length?CHS.map(c=>'<option value="'+esc(c.id)+'">'+esc(chName(c))+'</option>').join(''):'<option value="default">No channel connected</option>';
  document.getElementById('selCh').innerHTML=opts; document.getElementById('edCh').innerHTML=opts;
  const sOpts='<option value="auto">Auto SFX (Boom + Pop)</option><option value="none">No Sound Effect</option>'+SFX.map(s=>'<option value="'+esc(s.id)+'">'+esc(s.name)+'</option>').join('');
  document.getElementById('selSfx').innerHTML=sOpts; document.getElementById('edSfx').innerHTML=sOpts;
  const mOpts='<option value="auto">Auto Random Meme ('+MEMES.length+' saved)</option><option value="none">No Meme Clip</option>'+MEMES.map(m=>'<option value="'+esc(m.id)+'">'+esc(m.name)+'</option>').join('');
  document.getElementById('selMeme').innerHTML=mOpts; document.getElementById('edMeme').innerHTML=mOpts;
  document.getElementById('chList').innerHTML=CHS.length?CHS.map((c,i)=>'<div class="ch-row"><span>'+esc(chName(c))+'</span><button class="b-del" onclick="delCh('+i+')">Remove</button></div>').join(''):'<div style="color:#9CA3AF;font-size:13px">No channel connected yet.</div>';
  document.getElementById('memeList').innerHTML=MEMES.length?MEMES.map((m,i)=>'<div class="ch-row"><span>'+esc(m.name)+'</span><button class="b-del" onclick="delAsset(\'memes\','+i+')">Del</button></div>').join(''):'<div style="color:#9CA3AF;font-size:12px;margin-bottom:10px">No meme clips uploaded yet.</div>';
  document.getElementById('sfxList').innerHTML=SFX.length?SFX.map((s,i)=>'<div class="ch-row"><span>'+esc(s.name)+'</span>'+(s.builtin?'<span style="font-size:11px;color:#6EE7B7">Built-in</span>':'<button class="b-del" onclick="delAsset(\'sfx\','+i+')">Del</button>')+'</div>').join(''):'<div style="color:#9CA3AF;font-size:12px;margin-bottom:10px">Loading built-in SFX...</div>';
  renderQ();
}
function renderQ(){
  const pBox=document.getElementById('calPills'), box=document.getElementById('calList');
  const pList=[{id:'all',title:'All ('+Q.length+')'}].concat(CHS.map(c=>({id:c.id,title:chName(c)+' ('+Q.filter(q=>chKey(q)===c.id).length+')'})));
  pBox.innerHTML=pList.map((p,idx)=>'<button class="pill '+(calF===p.id?'act':'')+'" onclick="setCalFIdx('+(idx-1)+')">'+esc(p.title)+'</button>').join('');
  const list=Q.map((q,i)=>({q,i})).filter(x=>calF==='all'||chKey(x.q)===calF);
  if(!list.length){box.innerHTML='<div class="card" style="text-align:center;color:#9CA3AF">No videos for this channel yet.</div>';return;}
  const today=new Date().toDateString();
  box.innerHTML=list.map(({q,i},idx)=>{
    const isT=q.scheduledAt&&new Date(q.scheduledAt).toDateString()===today, caps=capStr(q.captions), th=getThumb(q), seo=Array.isArray(q.tags)?q.tags.join(', '):(q.tags||'');
    return '<div class="card '+(isT&&idx===0?'spot':'')+'">'+(isT&&idx===0?'<div class="lbl">UPLOADING TODAY</div>':'')+'<div class="ch-tag">'+esc(q.channelName||q.channelTitle||chName(CHS.find(c=>c.id===chKey(q))))+'</div>'+(q.hook?'<span class="hook-tag">HOOK: '+esc(q.hook)+'</span>':'')+(q.editFx?'<span class="fx-tag">AUTO-FX + SFX</span>':'')+'<div class="row">'+(th?'<img class="thumb" src="'+esc(th)+'">':'')+'<div style="flex:1;min-width:0"><div class="ttl">'+esc(q.title)+'</div><div class="dsc">'+esc(q.description)+'</div>'+(q.commentary?'<div class="cr-tag">Overlay: '+esc(q.commentary)+'</div>':'')+(q.credit?'<div class="cr-tag">Credit: '+esc(q.credit)+'</div>':'')+'<div class="tags">'+esc(q.hashtags)+'</div>'+(seo?'<div class="seo-tag">Tags: '+esc(seo)+'</div>':'')+'<div class="meta '+esc(q.status)+'">'+esc(fmt(q.scheduledAt))+' • '+esc(q.status)+'</div></div></div>'+(caps?'<div class="caps">'+esc(caps)+'</div>':'')+'<div class="acts"><button class="b-pub" onclick="pubNow('+i+')">Publish Now</button><button class="b-ed" onclick="openEd('+i+')">Edit</button><button class="b-del" onclick="delQ('+i+')">Delete</button></div></div>';
  }).join('');
}
async function upAsset(type){
  const inp=document.getElementById(type==='memes'?'memeInput':'sfxInput'), f=inp.files[0]; if(!f)return;
  const fd=new FormData(); fd.append('file',f); fd.append('name',f.name);
  await fetch('/api/assets/'+type,{method:'POST',body:fd}); inp.value=''; loadAll();
}
async function delAsset(type,i){const a=(type==='memes'?MEMES:SFX)[i];if(!a||!confirm('Delete '+a.name+'?'))return;await fetch('/api/assets/'+type+'/'+a.id,{method:'DELETE'});loadAll();}
async function doUpload(){
  const files=document.getElementById('vidInput').files; if(!files.length)return;
  const btn=document.getElementById('upBtn'),st=document.getElementById('upStat'); btn.disabled=true; st.textContent='Uploading '+files.length+' video(s)...';
  const fd=new FormData(); fd.append('channelId',document.getElementById('selCh').value); fd.append('perDay',document.getElementById('selFreq').value); fd.append('credit',document.getElementById('inpCredit').value);
  fd.append('editFx',document.getElementById('chkFx').checked); fd.append('sfxId',document.getElementById('selSfx').value); fd.append('memeId',document.getElementById('selMeme').value);
  for(const f of files)fd.append('videos',f);
  try{const r=await fetch('/api/videos/bulk-upload',{method:'POST',body:fd});const d=await r.json();st.textContent=d.ok?'Uploaded '+d.count+' video(s)! AI metadata generating...':'Error: '+(d.error||'Failed');await loadAll();go('cal');}catch(e){st.textContent='Upload error: '+e.message;}
  btn.disabled=false; document.getElementById('vidInput').value='';
}
function openEd(i){
  const q=Q[i]; if(!q)return; edId=q.id;
  document.getElementById('edHook').value=q.hook||''; document.getElementById('edComm').value=q.commentary||'';
  document.getElementById('edTitle').value=q.title||''; document.getElementById('edDesc').value=q.description||''; document.getElementById('edCredit').value=q.credit||''; document.getElementById('edTags').value=q.hashtags||''; document.getElementById('edSeo').value=Array.isArray(q.tags)?q.tags.join(', '):(q.tags||'');
  document.getElementById('edFx').checked=!!q.editFx; document.getElementById('edSfx').value=q.sfxId||'auto'; document.getElementById('edMeme').value=q.memeId||'auto';
  document.getElementById('edCaps').value=capStr(q.captions);
  if(q.scheduledAt){const d=new Date(q.scheduledAt);document.getElementById('edTime').value=new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16);}
  if(q.channelId)document.getElementById('edCh').value=q.channelId;
  document.getElementById('edModal').classList.remove('hide');
}
function closeEd(){document.getElementById('edModal').classList.add('hide');edId=null;}
async function saveEd(){if(!edId)return;await fetch('/api/queue/'+edId,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({hook:document.getElementById('edHook').value,commentary:document.getElementById('edComm').value,title:document.getElementById('edTitle').value,description:document.getElementById('edDesc').value,credit:document.getElementById('edCredit').value,hashtags:document.getElementById('edTags').value,tags:document.getElementById('edSeo').value,editFx:document.getElementById('edFx').checked,sfxId:document.getElementById('edSfx').value,memeId:document.getElementById('edMeme').value,captions:document.getElementById('edCaps').value.split(NL).filter(Boolean),scheduledAt:new Date(document.getElementById('edTime').value).toISOString(),channelId:document.getElementById('edCh').value})});closeEd();loadAll();}
async function delQ(i){const q=Q[i];if(!q||!confirm('Delete this video?'))return;await fetch('/api/queue/'+q.id,{method:'DELETE'});loadAll();}
async function pubNow(i){const q=Q[i];if(!q||!confirm('Publish to YouTube right now?'))return;const r=await fetch('/api/queue/'+q.id+'/publish-now',{method:'POST'});const d=await r.json();alert(d.ok?'Published!':'Error: '+d.error);loadAll();}
async function delCh(i){const c=CHS[i];if(!c||!confirm('Remove this channel?'))return;await fetch('/api/channels/'+c.id,{method:'DELETE'});loadAll();}
loadAll();
</script></body></html>`));

initMongo().catch(console.error).finally(() => app.listen(PORT, () => console.log('ShoUpload Backend Multi-Channel Live', PORT)));

