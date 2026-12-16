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

function makeWav(dur, fn) {
  const sr = 22050, n = Math.floor(sr * dur), b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.floor(Math.max(-1, Math.min(1, fn(i / sr, dur))) * 32000), 44 + i * 2);
  return b;
}

const BUILTIN_SFX = [
  { id: 'boom', name: 'Boom (Hook Impact)', pub: 'shoupload_sfx/boom', fn: (t, d) => Math.sin(2 * Math.PI * (65 - 35 * (t / d)) * t) * Math.exp(-3.5 * t) },
  { id: 'whoosh', name: 'Whoosh (Transition)', pub: 'shoupload_sfx/whoosh', fn: (t, d) => (Math.random() * 2 - 1) * Math.sin(Math.PI * (t / d)) * 0.55 },
  { id: 'ding', name: 'Ding (Highlight)', pub: 'shoupload_sfx/ding', fn: t => (Math.sin(2 * Math.PI * 1180 * t) + 0.5 * Math.sin(2 * Math.PI * 2360 * t)) * Math.exp(-5 * t) * 0.5 },
  { id: 'pop', name: 'Pop (Text Callout)', pub: 'shoupload_sfx/pop', fn: (t, d) => Math.sin(2 * Math.PI * (320 + 520 * (t / d)) * t) * Math.exp(-14 * t) * 0.8 }
];

async function ensureBuiltinSfx() {
  if (!process.env.CLOUDINARY_URL) return;
  db.assets = db.assets || { memes: [], sfx: [] };
  db.assets.sfx = db.assets.sfx || []; db.assets.memes = db.assets.memes || [];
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
  for (const q of db.queue) if (['scheduled', 'processing', 'published'].includes(q.status) && q.scheduledAt && normKey(q.channelId) === key) { const d = new Date(q.scheduledAt); d.setSeconds(0, 0); used.add(d.getTime()); }
  const slots = [], now = new Date(), hours = Number(perDay) === 2 ? [[13, 0], [18, 30]] : [[18, 30]];
  for (let day = 0; slots.length < count && day < 365; day++) {
    for (const [h, m] of hours) {
      const c = new Date(now); c.setDate(now.getDate() + day); c.setHours(h, m, 0, 0);
      if (c.getTime() > now.getTime() + 60000 && !used.has(c.getTime())) { used.add(c.getTime()); slots.push(c.toISOString()); if (slots.length >= count) break; }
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
  if (doc) { db.channels = doc.channels || []; db.queue = doc.queue || []; db.assets = doc.assets || { memes: [], sfx: [] }; }
  else await stateCol.insertOne({ _id: 'main', channels: [], queue: [], assets: { memes: [], sfx: [] } });
  if (dedupeQueueSlots()) await saveDB();
  ensureBuiltinSfx().catch(() => {});
}

const getOAuth = () => new google.auth.OAuth2((process.env.YOUTUBE_CLIENT_ID || '').trim(), (process.env.YOUTUBE_CLIENT_SECRET || '').trim(), `${BASE_URL}/auth/youtube/callback`);
app.get('/', (req, res) => res.json({ status: 'ShoUpload Backend Live', mongoConnected: !!stateCol, cloudinaryEnabled: !!process.env.CLOUDINARY_URL, youtubeLinked: db.channels.length > 0, channels: db.channels.length, queueCount: db.queue.length }));
app.get('/auth/youtube', (req, res) => res.redirect(getOAuth().generateAuthUrl({ access_type: 'offline', prompt: 'consent select_account', scope: ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly'] })));
app.get('/auth/youtube/callback', async (req, res) => {
  try {
    const cid = (process.env.YOUTUBE_CLIENT_ID || '').trim(), csec = (process.env.YOUTUBE_CLIENT_SECRET || '').trim();
    if (!cid || !csec) return res.status(500).send('Missing YOUTUBE_CLIENT_ID or YOUTUBE_CLIENT_SECRET');
    if (!req.query.code) return res.status(400).send('Google did not return auth code: ' + (req.query.error || 'cancelled'));
    const tokRes = await axios.post('https://oauth2.googleapis.com/token', new URLSearchParams({ code: String(req.query.code), client_id: cid, client_secret: csec, redirect_uri: `${BASE_URL}/auth/youtube/callback`, grant_type: 'authorization_code' }).toString(), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    const tokens = tokRes.data;
    if (tokens.expires_in && !tokens.expiry_date) tokens.expiry_date = Date.now() + Number(tokens.expires_in) * 1000;
    const oa = getOAuth(); oa.setCredentials(tokens);
    const yt = google.youtube({ version: 'v3', auth: oa }), me = await yt.channels.list({ part: 'snippet', mine: true }), ch = me.data.items?.[0];
    if (!ch) return res.status(400).send('No YouTube channel found.');
    const entry = { id: ch.id, name: ch.snippet?.title || 'YouTube Channel', title: ch.snippet?.title || 'YouTube Channel', tokens };
    const idx = db.channels.findIndex(c => c.id === entry.id);
    if (idx >= 0) {
      if (!entry.tokens.refresh_token && db.channels[idx]?.tokens?.refresh_token) entry.tokens.refresh_token = db.channels[idx].tokens.refresh_token;
      db.channels[idx] = { ...db.channels[idx], ...entry };
    } else db.channels.push(entry);
    await saveDB();
    res.send(`<html><body style="background:#09090F;color:#fff;font-family:sans-serif;text-align:center;padding:60px 20px"><h2>Connected: ${entry.title}</h2><p>ShoUpload app mein jaake Refresh dabao.</p></body></html>`);
  } catch (e) { res.status(500).send('YouTube Auth Error: ' + e.message); }
});

app.get('/api/channels', (req, res) => res.json({ channels: db.channels.map(c => ({ id: c.id, title: chName(c) })) }));
app.delete('/api/channels/:id', async (req, res) => { db.channels = db.channels.filter(c => c.id !== req.params.id); await saveDB(); res.json({ ok: true }); });
app.get('/api/queue', (req, res) => res.json({ queue: [...db.queue].sort((a, b) => new Date(a.scheduledAt || 0) - new Date(b.scheduledAt || 0)) }));
app.get('/api/assets', (req, res) => res.json({ memes: db.assets?.memes || [], sfx: db.assets?.sfx || [] }));

app.get('/api/sign-upload', (req, res) => {
  if (!process.env.CLOUDINARY_URL) return res.status(400).json({ error: 'Cloudinary missing' });
  const cfg = cloudinary.config(), timestamp = Math.round(Date.now() / 1000);
  const folder = ['shoupload', 'shoupload_memes', 'shoupload_sfx'].includes(req.query.folder) ? req.query.folder : 'shoupload';
  const signature = cloudinary.utils.api_sign_request({ timestamp, folder }, cfg.api_secret);
  res.json({ timestamp, signature, apiKey: cfg.api_key, cloudName: cfg.cloud_name, folder });
});

app.post('/api/assets-register/:type', async (req, res) => {
  try {
    const type = req.params.type === 'memes' ? 'memes' : 'sfx';
    const { publicId, url, name } = req.body || {};
    if (!publicId || !url) return res.status(400).json({ error: 'Missing asset data' });
    db.assets = db.assets || { memes: [], sfx: [] };
    const entry = { id: `${type}_${Date.now()}`, name: String(name || 'Asset').replace(/[.][^/.]+$/, '').slice(0, 40), publicId, url };
    db.assets[type].push(entry); await saveDB(); res.json({ ok: true, entry });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/assets/:type', upload.single('file'), async (req, res) => {
  try {
    const type = req.params.type === 'memes' ? 'memes' : 'sfx';
    if (!req.file || !process.env.CLOUDINARY_URL) return res.status(400).json({ error: 'File or Cloudinary missing' });
    const up = await cloudinary.uploader.upload(req.file.path, { resource_type: 'video', folder: `shoupload_${type}` });
    fs.unlink(req.file.path, () => {});
    db.assets = db.assets || { memes: [], sfx: [] };
    const entry = { id: `${type}_${Date.now()}`, name: (req.body.name || req.file.originalname).replace(/[.][^/.]+$/, '').slice(0, 40), publicId: up.public_id, url: up.secure_url };
    db.assets[type].push(entry); await saveDB(); res.json({ ok: true, entry });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/assets/:type/:id', async (req, res) => {
  const type = req.params.type === 'memes' ? 'memes' : 'sfx', list = db.assets?.[type] || [], idx = list.findIndex(x => x.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  const [rem] = list.splice(idx, 1);
  if (rem.publicId && process.env.CLOUDINARY_URL) cloudinary.uploader.destroy(rem.publicId, { resource_type: 'video' }).catch(() => {});
  await saveDB(); res.json({ ok: true });
});

app.patch('/api/queue/:id', async (req, res) => {
  const item = db.queue.find(q => q.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  const b = req.body;
  for (const k of ['hook', 'commentary', 'title', 'description', 'credit', 'hashtags', 'captions', 'sfxId', 'memeId']) if (b[k] !== undefined) item[k] = b[k];
  if (b.tags !== undefined) item.tags = Array.isArray(b.tags) ? b.tags : String(b.tags).split(',').map(s => s.trim()).filter(Boolean);
  if (b.editFx !== undefined) item.editFx = !!b.editFx;
  if (b.scheduledAt !== undefined) item.scheduledAt = new Date(b.scheduledAt).toISOString();
  if (b.channelId !== undefined) { const ch = resolveChannel(b.channelId); if (ch) { item.channelId = ch.id; item.channelTitle = chName(ch); item.channelName = chName(ch); } }
  await saveDB(); res.json({ ok: true, item });
});

app.delete('/api/queue/:id', async (req, res) => {
  const idx = db.queue.findIndex(q => q.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  const [rem] = db.queue.splice(idx, 1);
  if (rem.publicId && process.env.CLOUDINARY_URL) cloudinary.uploader.destroy(rem.publicId, { resource_type: 'video' }).catch(() => {});
  await saveDB(); res.json({ ok: true });
});

app.delete('/api/queue-failed', async (req, res) => {
  const before = db.queue.length;
  db.queue = db.queue.filter(q => q.status !== 'failed');
  await saveDB(); res.json({ ok: true, removed: before - db.queue.length });
});

const AI_PROMPT = 'Watch and listen to this entire short vertical video carefully. Return ONLY valid JSON with keys: "hook" (3-5 word ALL CAPS curiosity-gap or shocking hook specific to this clip; NEVER generic like WAIT FOR THE END), "commentary" (4-6 word punchy mid-video callout specific to the moment), "title" (ULTRA-SHORT punchy viral Shorts title, 4-6 words MAX under 42 chars + 1 emoji + #shorts, e.g. "He really said that 😳 #shorts" — NEVER long or boring), "description" (1-2 engaging sentences + question), "credit" ("@creator" or "" if unknown), "hashtags" (3-5 space-separated hashtags), "tags" (8-12 SEO keywords without #), "captions" (array of "00:00 ..." lines), "useMeme" (boolean: true ONLY if funny/gaming/podcast/roast/reaction clip where a funny meme at the end fits; false if serious, emotional, Islamic, Quran, nasheed, or calm), "sfx1" ("boom"|"whoosh"|"ding"|"pop"|"none" for hook/intro), "sfx1Time" (number in seconds like 0.2), "sfx2" ("boom"|"whoosh"|"ding"|"pop"|"none" at the main punchline/reveal/highlight moment), "sfx2Time" (number in seconds like 4.5 where that highlight happens).';

async function analyzeWithGemini(localPath, name) {
  const fb = { hook: 'WAIT FOR THE END', commentary: 'WATCH CLOSELY HERE', useMeme: false, sfx1: 'whoosh', sfx1Time: 0.2, sfx2: 'pop', sfx2Time: 3.5, title: `${name.replace(/[.][^/.]+$/, '').slice(0, 65)} #Shorts`, description: 'Watch till the end! What do you think?', credit: '', hashtags: '#shorts #viral #trending', tags: ['shorts', 'viral', 'trending'], captions: ['00:00 Watch this!'] };
  if (!ai) return fb;
  for (let a = 1; a <= 3; a++) {
    let up = null;
    try {
      up = await ai.files.upload({ file: localPath, config: { mimeType: 'video/mp4' } });
      let st = await ai.files.get({ name: up.name }), t = 0;
      while (st.state === 'PROCESSING' && t++ < 25) { await new Promise(r => setTimeout(r, 2000)); st = await ai.files.get({ name: up.name }); }
      const resp = await ai.models.generateContent({ model: 'gemini-3.5-flash-lite', contents: [{ fileData: { fileUri: st.uri, mimeType: 'video/mp4' } }, AI_PROMPT], config: { responseMimeType: 'application/json' } });
      const p = JSON.parse(resp.text || '{}');
      const rawTags = Array.isArray(p.hashtags) ? p.hashtags.join(' ') : String(p.hashtags || fb.hashtags);
      return {
        hook: p.hook || fb.hook, commentary: p.commentary || fb.commentary, useMeme: p.useMeme === true, sfx1: p.sfx1 || fb.sfx1, sfx1Time: Math.max(0.1, Math.min(25, Number(p.sfx1Time) || 0.2)), sfx2: p.sfx2 || fb.sfx2, sfx2Time: Math.max(1, Math.min(45, Number(p.sfx2Time) || 3.5)), title: p.title || fb.title, description: p.description || fb.description,
        credit: String(p.credit || '').trim(), hashtags: rawTags.replace(/,/g, ' ').trim().split(/\s+/).slice(0, 5).join(' ') || fb.hashtags,
        tags: Array.isArray(p.tags) ? p.tags.map(x => String(x).replace(/^#/, '').trim()).filter(Boolean).slice(0, 12) : fb.tags,
        captions: Array.isArray(p.captions) ? p.captions : fb.captions
      };
    } catch { if (a === 3) return fb; await new Promise(r => setTimeout(r, 3000 * a)); }
    finally { if (up?.name) ai.files.delete({ name: up.name }).catch(() => {}); }
  }
  return fb;
}

function buildEditedVideoUrl(item, ch) {
  const raw = item.videoUrl || item.cloudinaryUrl || item.url;
  if (item.editFx === false || !item.publicId || !process.env.CLOUDINARY_URL) return raw;
  try {
    const clean = v => String(v || '').replace(/[^a-zA-Z0-9 !?.'@-]/g, '').trim().slice(0, 42);
    const tx = [{ width: 1080, height: 1920, crop: 'fill', gravity: 'center' }, { effect: 'accelerate:4' }, { effect: 'contrast:14' }, { effect: 'saturation:18' }];
    const hk = clean(item.hook), cm = clean(item.commentary), wm = clean(chName(ch));
    if (hk) tx.push({ overlay: { font_family: 'Arial', font_size: 62, font_weight: 'bold', text: hk }, color: '#FDE047', background: '#000000' }, { flags: 'layer_apply', gravity: 'north', y: 180, start_offset: '0', end_offset: '3' });
    if (cm) tx.push({ overlay: { font_family: 'Arial', font_size: 46, font_weight: 'bold', text: cm }, color: '#FFFFFF', background: '#7C3AED' }, { flags: 'layer_apply', gravity: 'south', y: 340, start_offset: '3.5', end_offset: '7' });
    if (wm) tx.push({ overlay: { font_family: 'Arial', font_size: 30, font_weight: 'bold', text: `@${wm}` }, color: '#FFFFFF' }, { flags: 'layer_apply', opacity: 75, gravity: 'south_east', x: 36, y: 120 });
    const sId = item.sfxId || 'auto', findSfx = k => (k && k !== 'none' ? db.assets?.sfx?.find(x => x.id === k) : null);
    if (sId === 'auto') {
      const a1 = findSfx(item.sfx1 || 'boom'), t1 = Math.max(0.1, Math.min(25, Number(item.sfx1Time) || 0.2));
      if (a1?.publicId) tx.push({ overlay: `video:${a1.publicId.replace(/\//g, ':')}` }, { flags: 'layer_apply', start_offset: String(t1) });
      const a2 = findSfx(item.sfx2 || 'pop'), t2 = Math.max(1, Math.min(45, Number(item.sfx2Time) || 3.5));
      if (a2?.publicId) tx.push({ overlay: `video:${a2.publicId.replace(/\//g, ':')}` }, { flags: 'layer_apply', start_offset: String(t2) });
    } else if (sId !== 'none') {
      const a1 = findSfx(sId);
      if (a1?.publicId) tx.push({ overlay: `video:${a1.publicId.replace(/\//g, ':')}` }, { flags: 'layer_apply', start_offset: '0.2' });
    }
    const mId = item.memeId || 'auto', allowMeme = mId === 'auto' ? item.useMeme === true : mId !== 'none';
    const memeObj = allowMeme && db.assets?.memes?.length ? (mId === 'auto' ? db.assets.memes[Math.floor(Math.random() * db.assets.memes.length)] : db.assets.memes.find(x => x.id === mId)) : null;
    if (memeObj?.publicId) tx.push({ overlay: `video:${memeObj.publicId.replace(/\//g, ':')}`, flags: 'splice', width: 1080, height: 1920, crop: 'fill' }, { flags: 'layer_apply' });
    return cloudinary.url(item.publicId, { resource_type: 'video', secure: true, format: 'mp4', transformation: tx });
  } catch { return raw; }
}

app.post('/api/videos/bulk-upload', upload.array('videos', 30), async (req, res) => {
  try {
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: 'No videos uploaded' });
    const perDay = Number(req.body.perDay) === 2 ? 2 : 1, ch = resolveChannel(req.body.channelId);
    const channelId = ch ? ch.id : 'default', channelTitle = chName(ch), slots = getNextSlots(files.length, perDay, channelId), created = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i]; let videoUrl = '', thumbUrl = '', publicId = '';
      if (process.env.CLOUDINARY_URL) {
        const up = await cloudinary.uploader.upload(f.path, { resource_type: 'video', folder: 'shoupload' });
        videoUrl = up.secure_url; publicId = up.public_id; thumbUrl = up.secure_url.replace(/[.][^/.]+$/, '.jpg');
      }
      const item = { id: `${Date.now()}_${i}_${Math.random().toString(36).slice(2, 7)}`, channelId, channelTitle, channelName: channelTitle, originalName: f.originalname, videoUrl, thumbUrl, publicId, hook: 'GENERATING HOOK...', commentary: 'WATCH CLOSELY', title: f.originalname.replace(/[.][^/.]+$/, '') + ' #Shorts', description: 'Processing AI metadata...', credit: String(req.body.credit || '').trim(), hashtags: '#shorts', tags: [], captions: ['00:00 Generating captions...'], editFx: req.body.editFx !== 'false', sfxId: String(req.body.sfxId || 'auto'), memeId: String(req.body.memeId || 'auto'), scheduledAt: slots[i], status: 'processing', createdAt: new Date().toISOString() };
      db.queue.push(item); created.push(item);
      analyzeWithGemini(f.path, f.originalname).then(async m => {
        const tg = db.queue.find(q => q.id === item.id);
        if (tg) { tg.hook = m.hook; tg.commentary = m.commentary; tg.useMeme = m.useMeme; tg.sfx1 = m.sfx1; tg.sfx1Time = m.sfx1Time; tg.sfx2 = m.sfx2; tg.sfx2Time = m.sfx2Time; tg.title = m.title; tg.description = m.description; if (!tg.credit && m.credit) tg.credit = m.credit; tg.hashtags = m.hashtags; tg.tags = m.tags; tg.captions = m.captions; if (tg.status === 'processing') tg.status = 'scheduled'; await saveDB(); }
      }).finally(() => fs.unlink(f.path, () => {}));
    }
    await saveDB(); res.json({ ok: true, count: created.length, items: created });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/videos/register', async (req, res) => {
  try {
    const b = req.body || {}, videoUrl = String(b.videoUrl || ''), publicId = String(b.publicId || ''), originalName = String(b.originalName || 'short.mp4');
    if (!videoUrl) return res.status(400).json({ error: 'Missing videoUrl' });
    const perDay = Number(b.perDay) === 2 ? 2 : 1, ch = resolveChannel(b.channelId);
    const channelId = ch ? ch.id : 'default', channelTitle = chName(ch), [slot] = getNextSlots(1, perDay, channelId);
    const thumbUrl = String(b.thumbUrl || videoUrl.replace(/[.][^/.]+$/, '.jpg'));
    const item = { id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, channelId, channelTitle, channelName: channelTitle, originalName, videoUrl, thumbUrl, publicId, hook: 'GENERATING HOOK...', commentary: 'WATCH CLOSELY', title: originalName.replace(/[.][^/.]+$/, '') + ' #Shorts', description: 'Processing AI metadata...', credit: String(b.credit || '').trim(), hashtags: '#shorts', tags: [], captions: ['00:00 Generating captions...'], editFx: b.editFx !== false, sfxId: String(b.sfxId || 'auto'), memeId: String(b.memeId || 'auto'), scheduledAt: slot, status: 'processing', createdAt: new Date().toISOString() };
    db.queue.push(item); await saveDB();
    res.json({ ok: true, item });
    (async () => {
      const tmp = path.join(os.tmpdir(), `su_${item.id}.mp4`);
      try {
        const resp = await axios({ url: videoUrl, responseType: 'stream', timeout: 120000 });
        await new Promise((ok, bad) => { const w = fs.createWriteStream(tmp); resp.data.pipe(w); w.on('finish', ok); w.on('error', bad); });
        const m = await analyzeWithGemini(tmp, originalName);
        const tg = db.queue.find(q => q.id === item.id);
        if (tg) { tg.hook = m.hook; tg.commentary = m.commentary; tg.useMeme = m.useMeme; tg.sfx1 = m.sfx1; tg.sfx1Time = m.sfx1Time; tg.sfx2 = m.sfx2; tg.sfx2Time = m.sfx2Time; tg.title = m.title; tg.description = m.description; if (!tg.credit && m.credit) tg.credit = m.credit; tg.hashtags = m.hashtags; tg.tags = m.tags; tg.captions = m.captions; if (tg.status === 'processing') tg.status = 'scheduled'; await saveDB(); }
      } catch (e) {
        const tg = db.queue.find(q => q.id === item.id);
        if (tg && tg.status === 'processing') { tg.status = 'scheduled'; await saveDB(); }
      } finally { fs.unlink(tmp, () => {}); }
    })();
  } catch (e) { res.status(500).json({ error: e.message }); }
});

let publishing = false;
async function publishItem(item) {
  const ch = resolveChannel(item.channelId);
  if (!ch) { item.status = 'failed'; item.error = 'Connected channel not found'; await saveDB(); throw new Error(item.error); }
  const rawUrl = item.videoUrl || item.cloudinaryUrl || item.url;
  if (!rawUrl) { item.status = 'failed'; item.error = 'Video URL missing'; await saveDB(); throw new Error(item.error); }
  const oa = getOAuth(); oa.setCredentials(ch.tokens);
  if (ch.tokens?.refresh_token && (!ch.tokens.expiry_date || Date.now() > ch.tokens.expiry_date - 120000)) {
    try {
      const rr = await axios.post('https://oauth2.googleapis.com/token', new URLSearchParams({ client_id: (process.env.YOUTUBE_CLIENT_ID || '').trim(), client_secret: (process.env.YOUTUBE_CLIENT_SECRET || '').trim(), refresh_token: ch.tokens.refresh_token, grant_type: 'refresh_token' }).toString(), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
      ch.tokens = { ...ch.tokens, ...rr.data, expiry_date: Date.now() + (Number(rr.data.expires_in) || 3599) * 1000 };
      oa.setCredentials(ch.tokens); await saveDB();
    } catch (re) { console.error('Token refresh err:', re.response?.data || re.message); }
  }
  const yt = google.youtube({ version: 'v3', auth: oa });
  let videoResp;
  try { videoResp = await axios.get(buildEditedVideoUrl(item, ch), { responseType: 'stream', timeout: 120000 }); }
  catch { videoResp = await axios.get(rawUrl, { responseType: 'stream', timeout: 120000 }); }
  const cr = String(item.credit || '').trim(), fullDesc = `${item.description || ''}${cr ? `\n\nCredit: ${cr.replace(/^credit:\s*/i, '')}` : ''}\n\nSubscribe to ${chName(ch)} for more!\n\n${String(item.hashtags || '').replace(/,/g, ' ').trim()}`.trim();
  const up = await yt.videos.insert({ part: 'snippet,status', requestBody: { snippet: { title: (item.title || 'Short #Shorts').slice(0, 100), description: fullDesc, tags: Array.isArray(item.tags) && item.tags.length ? item.tags : [chName(ch), 'Shorts'], categoryId: '22' }, status: { privacyStatus: 'public', selfDeclaredMadeForKids: false } }, media: { body: videoResp.data } });
  item.status = 'published'; item.youtubeVideoId = up.data.id; item.publishedAt = new Date().toISOString(); item.channelId = ch.id; item.channelTitle = chName(ch); item.channelName = chName(ch);
  await saveDB(); return up.data.id;
}

app.get('/api/queue/:id/preview', (req, res) => {
  const item = db.queue.find(q => q.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  res.json({ url: buildEditedVideoUrl(item, resolveChannel(item.channelId)), rawUrl: item.videoUrl || item.cloudinaryUrl || item.url || '' });
});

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
      if (db.queue.some(q => q.status === 'published' && normKey(q.channelId) === chKey && q.publishedAt && (Date.now() - new Date(q.publishedAt).getTime()) < 30 * 60 * 1000)) {
        const [next] = getNextSlots(1, 2, chKey); if (next) { item.scheduledAt = next; await saveDB(); } continue;
      }
      await publishItem(item).catch(() => {});
    }
  } finally { publishing = false; }
});

app.use((err, req, res, next) => res.status(500).json({ error: err?.message || 'Server error' }));
app.get('/app', (req, res) => res.send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"><title>ShoUpload</title><style>*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}body{background:#09090F;color:#F3F4F6;font-family:-apple-system,sans-serif;padding:42px 14px 125px;min-height:100vh}.hdr{display:flex;justify-content:space-between;align-items:center;margin-bottom:18px}.logo{font-size:21px;font-weight:800;display:flex;align-items:center;gap:8px}.badge{font-size:11px;background:#1E1B4B;color:#A78BFA;padding:3px 8px;border-radius:99px;border:1px solid #4C1D95}.btn-sm{background:#161622;color:#E5E7EB;border:1px solid #2D2D3F;padding:7px 14px;border-radius:10px;font-size:13px;font-weight:600}.card{background:#12121C;border:1px solid #222233;border-radius:16px;padding:16px;margin-bottom:14px}.spot{border-color:#6D28D9;background:linear-gradient(180deg,#18122B,#12121C)}.lbl{font-size:11px;font-weight:700;letter-spacing:.7px;color:#A78BFA;text-transform:uppercase;margin-bottom:8px}select,input,textarea{width:100%;background:#0B0B12;color:#F9FAFB;border:1px solid #2A2A3C;border-radius:11px;padding:11px 12px;font-size:14px;margin-bottom:12px}.chk{display:flex;align-items:center;gap:10px;font-size:13px;color:#E5E7EB;margin-bottom:12px}.chk input{width:18px;height:18px;margin:0;accent-color:#7C3AED}.btn-pri{width:100%;background:linear-gradient(135deg,#7C3AED,#5B21B6);color:#fff;border:none;padding:14px;border-radius:13px;font-size:15px;font-weight:700}.row{display:flex;gap:12px;align-items:flex-start}.thumb{width:70px;height:100px;object-fit:cover;border-radius:10px;background:#1F1F2E;flex-shrink:0}.ch-tag{font-size:11px;color:#A78BFA;font-weight:600;margin-bottom:3px}.hook-tag{display:inline-block;font-size:11px;font-weight:700;background:#2E1065;color:#FDE047;padding:3px 8px;border-radius:6px;margin:0 4px 6px 0}.fx-tag{display:inline-block;font-size:10px;font-weight:700;background:#064E3B;color:#6EE7B7;padding:3px 7px;border-radius:6px;margin-bottom:6px}.ttl{font-size:15px;font-weight:700;line-height:1.3;margin-bottom:5px}.dsc{font-size:13px;color:#9CA3AF;line-height:1.4;margin-bottom:6px}.cr-tag{font-size:12px;color:#60A5FA;margin-bottom:4px}.tags{font-size:12px;color:#818CF8;margin-bottom:4px;word-break:break-word}.seo-tag{font-size:11px;color:#9CA3AF;margin-bottom:6px;word-break:break-word}.meta{font-size:12px;color:#34D399;font-weight:600}.meta.failed{color:#F87171}.meta.processing{color:#FBBF24}.caps{background:#0B0B12;border:1px solid #1F1F2E;border-radius:10px;padding:10px;margin:10px 0;font-size:12px;color:#D1D5DB;line-height:1.5;max-height:140px;overflow-y:auto;white-space:pre-line}.acts{display:flex;gap:8px;margin-top:8px}.b-pub{background:#059669;color:#fff;border:none;padding:8px 13px;border-radius:9px;font-size:13px;font-weight:600}.b-ed{background:#7C3AED;color:#fff;border:none;padding:8px 13px;border-radius:9px;font-size:13px;font-weight:600}.b-del{background:#991B1B;color:#fff;border:none;padding:8px 13px;border-radius:9px;font-size:13px;font-weight:600}.pills{display:flex;gap:8px;overflow-x:auto;margin-bottom:14px;padding-bottom:2px}.pill{background:#161622;color:#9CA3AF;border:1px solid #2D2D3F;padding:8px 14px;border-radius:99px;font-size:13px;font-weight:600;white-space:nowrap}.pill.act{background:#6D28D9;color:#fff;border-color:#7C3AED}.nav{position:fixed;bottom:0;left:0;right:0;background:#0E0E17;border-top:1px solid #222233;display:flex;justify-content:space-around;padding:10px 10px 54px;z-index:50}.nav button{background:none;border:none;color:#9CA3AF;font-size:13px;font-weight:600;padding:8px 20px;border-radius:99px}.nav button.act{background:#2E1065;color:#DDD6FE}.modal{position:fixed;inset:0;background:rgba(0,0,0,.8);z-index:100;display:flex;align-items:center;justify-content:center;padding:16px}.modal-box{background:#12121C;border:1px solid #2D2D3F;border-radius:16px;padding:18px;width:100%;max-width:440px;max-height:85vh;overflow-y:auto}.ch-row{display:flex;justify-content:space-between;align-items:center;background:#0B0B12;padding:12px;border-radius:11px;margin-bottom:10px;border:1px solid #222233}.hide{display:none!important}</style></head><body>
<div class="hdr"><div class="logo">ShoUpload <span class="badge">AI</span></div><button class="btn-sm" onclick="loadAll()">Refresh</button></div>
<div id="tab-home"><div class="card"><div class="lbl">Select YouTube Channel</div><select id="selCh"></select><div class="lbl">Daily Upload Speed</div><select id="selFreq"><option value="1">1 Video / Day (6:30 PM IST)</option><option value="2">2 Videos / Day (1:00 PM &amp; 6:30 PM IST)</option></select><div class="lbl">Credit (Blank chhodo toh AI khud detect karega)</div><input id="inpCredit" placeholder="e.g. @ishowspeed (optional)"><div class="lbl">Auto-Edit (Reused Content Protection)</div><label class="chk"><input type="checkbox" id="chkFx" checked> Burn Hook, Commentary, Watermark &amp; Color Pop on Video</label><div class="lbl">Sound Effect (SFX)</div><select id="selSfx"><option value="auto">AI Smart SFX (Auto Timing)</option><option value="none">No Sound Effect</option></select><div class="lbl">Meme Clip Cutaway</div><select id="selMeme"><option value="auto">AI Smart Meme (Only if Video Fits)</option><option value="none">No Meme Clip</option></select><input type="file" id="vidInput" accept="video/*" multiple class="hide" onchange="doUpload()"><button class="btn-pri" id="upBtn" onclick="$('vidInput').click()">+ Upload Shorts (1-30 Videos)</button><div id="upStat" style="margin-top:10px;font-size:13px;color:#A78BFA;text-align:center"></div></div></div>
<div id="tab-cal" class="hide"><div id="calPills" class="pills"></div><div id="clrBar" class="hide" style="margin-bottom:12px"><button class="b-del" style="width:100%;padding:10px" onclick="clearFailed()">Clear All Failed Videos</button></div><div id="calList"></div></div>
<div id="tab-set" class="hide"><div class="card"><div class="lbl">Connected YouTube Channels</div><div id="chList"></div><p style="font-size:12px;color:#9CA3AF;margin:10px 0 14px">Add channel: open <b>${BASE_URL}/auth/youtube</b> in Chrome.</p><button class="btn-pri" onclick="location.href='/auth/youtube'">+ Add Another YouTube Channel</button></div><div class="card"><div class="lbl">Meme Clips Library (2-3 sec clips)</div><div id="memeList"></div><input type="file" id="memeInput" accept="video/*" class="hide" onchange="upAsset('memes')"><button class="btn-sm" style="width:100%" onclick="$('memeInput').click()">+ Upload Meme Clip</button></div><div class="card"><div class="lbl">Sound Effects (SFX) Library</div><div id="sfxList"></div><input type="file" id="sfxInput" accept="audio/*,video/*" class="hide" onchange="upAsset('sfx')"><button class="btn-sm" style="width:100%" onclick="$('sfxInput').click()">+ Upload Custom Sound Effect</button></div></div>
<div id="edModal" class="modal hide"><div class="modal-box"><div class="lbl">Edit Scheduled Short</div><input id="edHook" placeholder="Hook (3-5 words)"><input id="edComm" placeholder="Mid-Video Commentary Text"><input id="edTitle" placeholder="Title"><textarea id="edDesc" rows="3" placeholder="Description"></textarea><input id="edCredit" placeholder="Credit (e.g. @ishowspeed)"><input id="edTags" placeholder="Hashtags"><input id="edSeo" placeholder="SEO Tags (comma separated)"><label class="chk"><input type="checkbox" id="edFx"> Enable Auto-Edit Overlay &amp; FX</label><select id="edSfx"></select><select id="edMeme"></select><textarea id="edCaps" rows="4" placeholder="Captions"></textarea><input type="datetime-local" id="edTime"><select id="edCh"></select><div class="acts"><button class="btn-pri" style="flex:1" onclick="saveEd()">Save</button><button class="btn-sm" onclick="closeEd()">Cancel</button></div></div></div>
<div id="prevModal" class="modal hide"><div class="modal-box"><div class="lbl">Video Preview</div><div id="prevStat" style="font-size:12px;color:#A78BFA;margin-bottom:8px"></div><video id="prevVid" controls playsinline style="width:100%;max-height:65vh;border-radius:12px;background:#000"></video><div class="acts"><button class="btn-sm" style="width:100%" onclick="closePrev()">Close</button></div></div></div>
<div class="nav"><button id="n-home" class="act" onclick="go('home')">Home</button><button id="n-cal" onclick="go('cal')">Calendar</button><button id="n-set" onclick="go('set')">Settings</button></div>
<script>
const NL=String.fromCharCode(10),$=id=>document.getElementById(id);
let Q=[],CHS=[],MEMES=[],SFX=[],edId=null,calF='all';
const esc=s=>String(s||'').replace(/[&<>"]/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[m]));
const go=t=>['home','cal','set'].forEach(k=>{$('tab-'+k).classList.toggle('hide',k!==t);$('n-'+k).classList.toggle('act',k===t);});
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
  $('selCh').innerHTML=opts; $('edCh').innerHTML=opts;
  const sOpts='<option value="auto">Auto SFX (Boom + Pop)</option><option value="none">No Sound Effect</option>'+SFX.map(s=>'<option value="'+esc(s.id)+'">'+esc(s.name)+'</option>').join('');
  $('selSfx').innerHTML=sOpts; $('edSfx').innerHTML=sOpts;
  const mOpts='<option value="auto">Auto Random Meme ('+MEMES.length+' saved)</option><option value="none">No Meme Clip</option>'+MEMES.map(m=>'<option value="'+esc(m.id)+'">'+esc(m.name)+'</option>').join('');
  $('selMeme').innerHTML=mOpts; $('edMeme').innerHTML=mOpts;
  $('chList').innerHTML=CHS.length?CHS.map((c,i)=>'<div class="ch-row"><span>'+esc(chName(c))+'</span><button class="b-del" onclick="delCh('+i+')">Remove</button></div>').join(''):'<div style="color:#9CA3AF;font-size:13px">No channel connected yet.</div>';
  $('memeList').innerHTML=MEMES.length?MEMES.map((m,i)=>'<div class="ch-row"><span>'+esc(m.name)+'</span><button class="b-del" onclick="delAsset(0,'+i+')">Del</button></div>').join(''):'<div style="color:#9CA3AF;font-size:12px;margin-bottom:10px">No meme clips uploaded yet.</div>';
  $('sfxList').innerHTML=SFX.length?SFX.map((s,i)=>'<div class="ch-row"><span>'+esc(s.name)+'</span>'+(s.builtin?'<span style="font-size:11px;color:#6EE7B7">Built-in</span>':'<button class="b-del" onclick="delAsset(1,'+i+')">Del</button>')+'</div>').join(''):'<div style="color:#9CA3AF;font-size:12px;margin-bottom:10px">Loading built-in SFX...</div>';
  renderQ();
}
function renderQ(){
  const pList=[{id:'all',title:'All ('+Q.length+')'}].concat(CHS.map(c=>({id:c.id,title:chName(c)+' ('+Q.filter(q=>chKey(q)===c.id).length+')'})));
  $('calPills').innerHTML=pList.map((p,idx)=>'<button class="pill '+(calF===p.id?'act':'')+'" onclick="setCalFIdx('+(idx-1)+')">'+esc(p.title)+'</button>').join('');
  const failCnt=Q.filter(q=>q.status==='failed').length;$('clrBar').classList.toggle('hide',!failCnt);const list=Q.map((q,i)=>({q,i})).filter(x=>calF==='all'||chKey(x.q)===calF);
  if(!list.length){$('calList').innerHTML='<div class="card" style="text-align:center;color:#9CA3AF">No videos yet.</div>';return;}
  const today=new Date().toDateString();
  $('calList').innerHTML=list.map(({q,i},idx)=>{
    const isT=q.scheduledAt&&new Date(q.scheduledAt).toDateString()===today, caps=capStr(q.captions), th=getThumb(q), seo=Array.isArray(q.tags)?q.tags.join(', '):(q.tags||'');
    return '<div class="card '+(isT&&idx===0?'spot':'')+'">'+(isT&&idx===0?'<div class="lbl">UPLOADING TODAY</div>':'')+'<div class="ch-tag">'+esc(q.channelName||q.channelTitle||chName(CHS.find(c=>c.id===chKey(q))))+'</div>'+(q.hook?'<span class="hook-tag">HOOK: '+esc(q.hook)+'</span>':'')+(q.editFx!==false?'<span class="fx-tag">AUTO-FX'+(q.sfx1&&q.sfx1!=='none'?' • '+esc(q.sfx1)+'@'+(q.sfx1Time||0.2)+'s':'')+(q.useMeme?' • MEME':'')+'</span>':'')+'<div class="row">'+(th?'<img class="thumb" src="'+esc(th)+'">':'')+'<div style="flex:1;min-width:0"><div class="ttl">'+esc(q.title)+'</div><div class="dsc">'+esc(q.description)+'</div>'+(q.commentary?'<div class="cr-tag">Overlay: '+esc(q.commentary)+'</div>':'')+(q.credit?'<div class="cr-tag">Credit: '+esc(q.credit)+'</div>':'')+'<div class="tags">'+esc(q.hashtags)+'</div>'+(seo?'<div class="seo-tag">Tags: '+esc(seo)+'</div>':'')+'<div class="meta '+esc(q.status)+'">'+esc(fmt(q.scheduledAt))+' • '+esc(q.status)+'</div></div></div>'+(caps?'<div class="caps">'+esc(caps)+'</div>':'')+'<div class="acts"><button class="b-ed" style="background:#2563EB" onclick="openPrev('+i+')">Preview</button><button class="b-pub" onclick="pubNow('+i+')">Publish Now</button><button class="b-ed" onclick="openEd('+i+')">Edit</button><button class="b-del" onclick="delQ('+i+')">Delete</button></div></div>';
  }).join('');
}
async function cldUp(file,folder){
  const sr=await fetch('/api/sign-upload?folder='+folder);const s=await sr.json();if(s.error)throw new Error(s.error);
  const fd=new FormData();fd.append('file',file);fd.append('api_key',s.apiKey);fd.append('timestamp',s.timestamp);fd.append('signature',s.signature);fd.append('folder',s.folder);
  const cr=await fetch('https://api.cloudinary.com/v1_1/'+s.cloudName+'/video/upload',{method:'POST',body:fd});
  const cd=await cr.json();if(!cd.secure_url)throw new Error(cd.error?.message||'Cloudinary upload failed');
  return cd;
}
async function upAsset(type){const inp=$(type==='memes'?'memeInput':'sfxInput'),f=inp.files[0];if(!f)return;try{const cd=await cldUp(f,'shoupload_'+type);await fetch('/api/assets-register/'+type,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({publicId:cd.public_id,url:cd.secure_url,name:f.name})});}catch(e){alert('Upload error: '+e.message);}inp.value='';loadAll();}
async function delAsset(t,i){const type=t===0?'memes':'sfx',a=(type==='memes'?MEMES:SFX)[i];if(!a||!confirm('Delete '+a.name+'?'))return;await fetch('/api/assets/'+type+'/'+a.id,{method:'DELETE'});loadAll();}
async function doUpload(){
  const files=[...$('vidInput').files];if(!files.length)return;
  $('upBtn').disabled=true;let okCnt=0,lastErr='';
  for(let i=0;i<files.length;i++){
    $('upStat').textContent='Uploading '+(i+1)+' / '+files.length+' to Cloudinary...';
    try{
      const cd=await cldUp(files[i],'shoupload');
      const r=await fetch('/api/videos/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({videoUrl:cd.secure_url,publicId:cd.public_id,originalName:files[i].name,channelId:$('selCh').value,perDay:$('selFreq').value,credit:$('inpCredit').value,editFx:$('chkFx').checked,sfxId:$('selSfx').value,memeId:$('selMeme').value})});
      const d=await r.json();if(!d.ok)throw new Error(d.error||'Failed');
      okCnt++;
    }catch(e){lastErr=e.message;}
  }
  $('upStat').textContent=okCnt?'Uploaded '+okCnt+'/'+files.length+' video(s)! AI metadata generating...':'Error: '+lastErr;
  await loadAll();if(okCnt)go('cal');
  $('upBtn').disabled=false;$('vidInput').value='';
}
function openEd(i){
  const q=Q[i];if(!q)return;edId=q.id;
  $('edHook').value=q.hook||'';$('edComm').value=q.commentary||'';$('edTitle').value=q.title||'';$('edDesc').value=q.description||'';$('edCredit').value=q.credit||'';$('edTags').value=q.hashtags||'';$('edSeo').value=Array.isArray(q.tags)?q.tags.join(', '):(q.tags||'');
  $('edFx').checked=q.editFx!==false;$('edSfx').value=q.sfxId||'auto';$('edMeme').value=q.memeId||'auto';$('edCaps').value=capStr(q.captions);
  if(q.scheduledAt){const d=new Date(q.scheduledAt);$('edTime').value=new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16);}
  if(q.channelId)$('edCh').value=q.channelId;
  $('edModal').classList.remove('hide');
}
async function openPrev(i){const q=Q[i];if(!q)return;$('prevStat').textContent='Rendering preview (10-20s first time)...';$('prevVid').src='';$('prevModal').classList.remove('hide');try{const r=await fetch('/api/queue/'+q.id+'/preview');const d=await r.json();const v=$('prevVid');v.onerror=()=>{if(d.rawUrl&&v.src!==d.rawUrl){$('prevStat').textContent='FX preview failed, playing original...';v.src=d.rawUrl;}};v.onloadeddata=()=>{$('prevStat').textContent=q.editFx?'Showing Edited Video (Hook + Commentary + SFX + Meme)':'Showing Original Video';};v.src=d.url||d.rawUrl||'';}catch(e){$('prevStat').textContent='Preview error: '+e.message;}}
function closePrev(){$('prevVid').pause();$('prevVid').src='';$('prevModal').classList.add('hide');}
function closeEd(){$('edModal').classList.add('hide');edId=null;}
async function saveEd(){if(!edId)return;await fetch('/api/queue/'+edId,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({hook:$('edHook').value,commentary:$('edComm').value,title:$('edTitle').value,description:$('edDesc').value,credit:$('edCredit').value,hashtags:$('edTags').value,tags:$('edSeo').value,editFx:$('edFx').checked,sfxId:$('edSfx').value,memeId:$('edMeme').value,captions:$('edCaps').value.split(NL).filter(Boolean),scheduledAt:new Date($('edTime').value).toISOString(),channelId:$('edCh').value})});closeEd();loadAll();}
async function clearFailed(){if(!confirm('Delete all failed videos?'))return;await fetch('/api/queue-failed',{method:'DELETE'});loadAll();}
async function delQ(i){const q=Q[i];if(!q||!confirm('Delete this video?'))return;await fetch('/api/queue/'+q.id,{method:'DELETE'});loadAll();}
async function pubNow(i){const q=Q[i];if(!q||!confirm('Publish to YouTube right now?'))return;const r=await fetch('/api/queue/'+q.id+'/publish-now',{method:'POST'});const d=await r.json();alert(d.ok?'Published!':'Error: '+d.error);loadAll();}
async function delCh(i){const c=CHS[i];if(!c||!confirm('Remove this channel?'))return;await fetch('/api/channels/'+c.id,{method:'DELETE'});loadAll();}
loadAll();
</script></body></html>`));

initMongo().catch(console.error).finally(() => app.listen(PORT, () => console.log('ShoUpload Backend Live', PORT)));
