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

const loadDb = () => fs.existsSync(DB_FILE) ? JSON.parse(fs.readFileSync(DB_FILE, 'utf-8')) : { tokens: { youtube: null, instagram: null }, queue: [] };
const saveDb = (db) => fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));

const upload = multer({
  storage: multer.diskStorage({
    destination: (_, __, cb) => cb(null, UPLOAD_DIR),
    filename: (_, file, cb) => cb(null, `${Date.now()}-${file.originalname.replace(/\s+/g, '_')}`)
  })
});

const getAi = () => process.env.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }) : null;
const getYouTubeOAuth = () => new google.auth.OAuth2(process.env.YOUTUBE_CLIENT_ID, process.env.YOUTUBE_CLIENT_SECRET, `${process.env.BASE_URL}/auth/youtube/callback`);

async function analyzeVideoWithGemini(filePath, mimeType) {
  const ai = getAi();
  if (!ai) throw new Error('GEMINI_API_KEY missing in Render Environment');
  const uploaded = await ai.files.upload({ file: filePath, config: { mimeType: mimeType || 'video/mp4' } });
  let fileState = uploaded;
  while (fileState.state === 'PROCESSING') {
    await new Promise((r) => setTimeout(r, 3000));
    fileState = await ai.files.get({ name: uploaded.name });
  }
  if (fileState.state === 'FAILED') throw new Error('Gemini video processing failed');
  const res = await ai.models.generateContent({
    model: 'gemini-3.5-flash-lite'
  
    contents: [
      { fileData: { fileUri: fileState.uri, mimeType: fileState.mimeType } },
      { text: 'Watch this short vertical video and return ONLY JSON: {"title":"catchy title under 70 chars with #Shorts","description":"2-3 sentence description","hashtags":["#Shorts","#Reels"],"captions":[{"time":"00:00","text":"caption line"}]}' }
    ],
    config: { responseMimeType: 'application/json' }
  });
  return JSON.parse(res.text);
}

app.get('/', (_, res) => res.json({ status: 'ShoUpload Backend Live', hasGeminiKey: !!process.env.GEMINI_API_KEY, youtubeLinked: !!loadDb().tokens.youtube }));
app.get('/api/queue', (_, res) => res.json({ queue: loadDb().queue }));

app.post('/api/videos/bulk-upload', upload.array('videos', 31), async (req, res) => {
  try {
    const files = req.files || [];
    const platforms = req.body.platforms ? JSON.parse(req.body.platforms) : { youtube: true, instagram: false };
    const db = loadDb();
    let nextDate = new Date();
    nextDate.setHours(Number(process.env.DEFAULT_POST_HOUR || 18), Number(process.env.DEFAULT_POST_MINUTE || 30), 0, 0);
    if (nextDate <= new Date()) nextDate.setDate(nextDate.getDate() + 1);
    const created = [];
    for (let i = 0; i < files.length; i++) {
      const slot = new Date(nextDate);
      slot.setDate(nextDate.getDate() + i);
      let aiRes;
      let aiWarning = null;
      try {
        aiRes = await analyzeVideoWithGemini(files[i].path, files[i].mimetype);
      } catch (aiErr) {
        console.error('AI ERROR:', aiErr);
        aiWarning = aiErr.message;
        aiRes = { title: `${path.parse(files[i].originalname).name} #Shorts`, description: `AI note: ${aiErr.message}`, hashtags: ['#Shorts'], captions: [] };
      }
      const item = { id: `vid_${Date.now()}_${i}`, filePath: files[i].path, publicUrl: `${process.env.BASE_URL}/uploads/${files[i].filename}`, ...aiRes, platforms, scheduledAt: slot.toISOString(), status: 'scheduled', error: aiWarning };
      db.queue.push(item);
      created.push(item);
    }
    saveDb(db);
    res.json({ message: `Queued ${created.length} videos`, items: created });
  } catch (e) {
    console.error('UPLOAD ERROR:', e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/auth/youtube', (_, res) => {
  const url = getYouTubeOAuth().generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly'] });
  res.redirect(url);
});

app.get('/auth/youtube/callback', async (req, res) => {
  const { tokens } = await getYouTubeOAuth().getToken(req.query.code);
  const db = loadDb();
  db.tokens.youtube = tokens;
  saveDb(db);
  res.send('YouTube connected for 30-day auto-publishing!');
});

cron.schedule('* * * * *', async () => {
  const db = loadDb();
  const now = new Date();
  for (const item of db.queue) {
    if (item.status !== 'scheduled' || new Date(item.scheduledAt) > now) continue;
    item.status = 'publishing';
    saveDb(db);
    try {
      if (item.platforms?.youtube) {
        if (!db.tokens.youtube?.refresh_token) throw new Error('Authorize YouTube via /auth/youtube first');
        const oauth2 = getYouTubeOAuth();
        oauth2.setCredentials(db.tokens.youtube);
        const yt = google.youtube({ version: 'v3', auth: oauth2 });
        await yt.videos.insert({ part: ['snippet', 'status'], requestBody: { snippet: { title: item.title, description: `${item.description}\n\n${(item.hashtags || []).join(' ')}`, categoryId: '22' }, status: { privacyStatus: 'public', selfDeclaredMadeForKids: false } }, media: { body: fs.createReadStream(item.filePath) } });
      }
      item.status = 'published';
      item.error = null;
    } catch (e) { item.status = 'failed'; item.error = e.message; }
    saveDb(db);
  }
});

app.listen(process.env.PORT || 3000, () => console.log('ShoUpload Backend running'));
