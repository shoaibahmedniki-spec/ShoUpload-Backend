import fs from 'fs';
import path from 'path';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import cron from 'node-cron';
import dotenv from 'dotenv';
import { google } from 'googleapis';
import { GoogleGenAI } from '@google/genai';

dotenv.config();
const app = express();
app.use(cors());
app.use(express.json());
const UPLOAD_DIR = path.resolve('./uploads');
const DB_FILE = path.resolve('./db.json');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
app.use('/uploads', express.static(UPLOAD_DIR));

const loadDb = () => fs.existsSync(DB_FILE) ? JSON.parse(fs.readFileSync(DB_FILE, 'utf-8')) : { tokens: { youtube: null }, queue: [] };
const saveDb = (db) => fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
const upload = multer({ dest: UPLOAD_DIR });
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

async function analyzeInBackground(ids) {
  for (const id of ids) {
    const db = loadDb(), item = db.queue.find((q) => q.id === id);
    if (!item) continue;
    for (let i = 1; i <= 3; i++) {
      try { Object.assign(item, await analyze(item.filePath, item.mimeType), { error: null }); break; }
      catch (e) { if (i === 3) item.error = e.message; else await new Promise((r) => setTimeout(r, 4000)); }
    }
    saveDb(db);
  }
}

app.get('/', (_, res) => res.json({ status: 'ShoUpload Backend Live', hasGeminiKey: !!process.env.GEMINI_API_KEY, youtubeLinked: !!loadDb().tokens.youtube }));
app.get('/api/queue', (_, res) => res.json({ queue: loadDb().queue }));

app.post('/api/videos/bulk-upload', upload.array('videos', 31), (req, res) => {
  try {
    const files = req.files || [], db = loadDb();
    let d = new Date(); d.setHours(18, 30, 0, 0); if (d <= new Date()) d.setDate(d.getDate() + 1);
    const sched = db.queue.filter((q) => q.status === 'scheduled');
    if (sched.length > 0) {
      d = new Date(Math.max(...sched.map((q) => new Date(q.scheduledAt).getTime())));
      d.setDate(d.getDate() + 1);
    }
    const items = [];
    for (let i = 0; i < files.length; i++) {
      const slot = new Date(d); slot.setDate(d.getDate() + i);
      const item = { id: `vid_${Date.now()}_${i}`, filePath: files[i].path, mimeType: files[i].mimetype, title: `${files[i].originalname} #Shorts`, description: 'AI is generating caption & description...', hashtags: ['#Shorts'], captions: [], scheduledAt: slot.toISOString(), status: 'scheduled', error: null };
      db.queue.push(item); items.push(item);
    }
    saveDb(db);
    res.json({ message: `Queued ${items.length} videos (1 per day)!`, items });
    analyzeInBackground(items.map((x) => x.id));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/auth/youtube', (_, res) => res.redirect(getYt().generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: ['https://www.googleapis.com/auth/youtube.upload'] })));
app.get('/auth/youtube/callback', async (req, res) => { const { tokens } = await getYt().getToken(req.query.code); const db = loadDb(); db.tokens.youtube = tokens; saveDb(db); res.send('YouTube connected!'); });

cron.schedule('* * * * *', async () => {
  const db = loadDb(), now = new Date();
  for (const item of db.queue) {
    if (item.status !== 'scheduled' || new Date(item.scheduledAt) > now) continue;
    item.status = 'publishing'; saveDb(db);
    try {
      if (!db.tokens.youtube?.refresh_token) throw new Error('Authorize YouTube via /auth/youtube');
      const o = getYt(); o.setCredentials(db.tokens.youtube);
      await google.youtube({ version: 'v3', auth: o }).videos.insert({ part: ['snippet', 'status'], requestBody: { snippet: { title: item.title, description: `${item.description}\n\n${(item.hashtags || []).join(' ')}`, categoryId: '22' }, status: { privacyStatus: 'public', selfDeclaredMadeForKids: false } }, media: { body: fs.createReadStream(item.filePath) } });
      item.status = 'published'; item.error = null;
    } catch (e) { item.status = 'failed'; item.error = e.message; }
    saveDb(db);
  }
});

app.listen(process.env.PORT || 3000, () => console.log('ShoUpload Backend Live'));
app.patch('/api/queue/:id', (req, res) => {
  const db = loadDb(), item = db.queue.find((q) => q.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Not found' });
  Object.assign(item, req.body); saveDb(db); res.json({ queue: db.queue });
});
