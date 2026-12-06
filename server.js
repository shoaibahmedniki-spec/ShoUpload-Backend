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
  if (dbCol) return (await dbCol.findOne({ _id: 'main' })) || { _id: 'main', tokens: { youtube: null }, queue: [] };
  return fs.existsSync('./db.json') ? JSON.parse(fs.readFileSync('./db.json', 'utf-8')) : { tokens: { youtube: null }, queue: [] };
}

async function saveDb(db) {
  if (dbCol) await dbCol.updateOne({ _id: 'main' }, { $set: { tokens: db.tokens, queue: db.queue } }, { upsert: true });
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
      try {
        const up = await cloudinary.uploader.upload(t.filePath, { resource_type: 'video', folder: 'shoupload' });
        cloudUrl = up.secure_url;
      } catch (ce) {
        console.error('CLOUDINARY ERR:', ce.message);
        errs.push('Cloud: ' + ce.message);
      }
    }
    let aiRes = {};
    for (let i = 1; i <= 3; i++) {
      try { aiRes = await analyze(t.filePath, t.mimeType); break; }
      catch (ae) {
        console.error('AI ERR:', ae.message);
        if (i === 3) errs.push('AI: ' + ae.message);
        else await new Promise((r) => setTimeout(r, 4000));
      }
    }
    const db = await loadDb(), item = db.queue.find((q) => q.id === t.id);
    if (item) {
      Object.assign(item, aiRes, { publicUrl: cloudUrl || item.publicUrl, error: errs.length ? errs.join(' | ') : null });
      await saveDb(db);
    }
    fs.unlink(t.filePath, () => {});
  }
}

app.get('/', async (_, res) => {
  const db = await loadDb();
  res.json({ status: 'ShoUpload Backend Live', mongoConnected: !!dbCol, cloudinaryEnabled: !!process.env.CLOUDINARY_URL, youtubeLinked: !!db.tokens.youtube });
});
app.get('/api/queue', async (_, res) => res.json({ queue: (await loadDb()).queue }));

app.patch('/api/queue/:id', async (req, res) => {
  const db = await loadDb(), item = db.queue.find((q) => q.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  Object.assign(item, req.body); await saveDb(db); res.json({ queue: db.queue });
});

app.post('/api/videos/bulk-upload', upload.array('videos', 31), async (req, res) => {
  try {
    const files = req.files || [], db = await loadDb();
    let d = new Date(); d.setHours(18, 30, 0, 0); if (d <= new Date()) d.setDate(d.getDate() + 1);
    const sched = db.queue.filter((q) => q.status === 'scheduled');
    if (sched.length > 0) { d = new Date(Math.max(...sched.map((q) => new Date(q.scheduledAt).getTime()))); d.setDate(d.getDate() + 1); }
    const items = [], tasks = [];
    for (let i = 0; i < files.length; i++) {
      const slot = new Date(d); slot.setDate(d.getDate() + i);
      const id = `vid_${Date.now()}_${i}`;
      items.push({ id, title: `${files[i].originalname} #Shorts`, description: 'Uploading to cloud & generating AI captions...', hashtags: ['#Shorts'], captions: [], publicUrl: null, scheduledAt: slot.toISOString(), status: 'scheduled', error: null });
      tasks.push({ id, filePath: files[i].path, mimeType: files[i].mimetype });
    }
    db.queue.push(...items); await saveDb(db);
    res.json({ message: `Queued ${items.length} videos!`, items });
    processInBg(tasks);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/auth/youtube', (_, res) => res.redirect(getYt().generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: ['https://www.googleapis.com/auth/youtube.upload'] })));
app.get('/auth/youtube/callback', async (req, res) => {
  const { tokens } = await getYt().getToken(req.query.code);
  const db = await loadDb(); db.tokens.youtube = tokens; await saveDb(db);
  res.send('YouTube connected permanently!');
});

cron.schedule('* * * * *', async () => {
  const db = await loadDb(), now = new Date();
  for (const item of db.queue) {
    if (item.status !== 'scheduled' || new Date(item.scheduledAt) > now) continue;
    item.status = 'publishing'; await saveDb(db);
    try {
      if (!db.tokens.youtube?.refresh_token) throw new Error('Authorize YouTube via /auth/youtube');
      if (!item.publicUrl) throw new Error('Cloud video URL missing');
      const o = getYt(); o.setCredentials(db.tokens.youtube);
      const vidStream = await axios.get(item.publicUrl, { responseType: 'stream' });
      await google.youtube({ version: 'v3', auth: o }).videos.insert({
        part: ['snippet', 'status'],
        requestBody: { snippet: { title: item.title, description: `${item.description}\n\n${(item.hashtags || []).join(' ')}`, categoryId: '22' }, status: { privacyStatus: 'public', selfDeclaredMadeForKids: false } },
        media: { body: vidStream.data }
      });
      item.status = 'published'; item.error = null;
    } catch (e) { item.status = 'failed'; item.error = e.message; }
    await saveDb(db);
  }
});

app.listen(process.env.PORT || 3000, () => console.log('ShoUpload Backend Permanent Mode Live'));
app.delete('/api/queue/:id', async (req, res) => {
  const db = await loadDb(); db.queue = db.queue.filter((q) => q.id !== req.params.id);
  await saveDb(db); res.json({ queue: db.queue });
});
