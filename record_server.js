#!/usr/bin/env node
/*
Simple Express server to receive browser-recorded WebM uploads, convert to MP4 with ffmpeg,
and serve the recordings directory. It exposes:
 - POST /upload   (multipart form 'file') -> converts and returns JSON { mp4: '/recordings/..' }
 - GET /recordings/*  -> static files
 - GET /         -> simple index of recordings

Requirements: npm install express multer cors
Run: node record_server.js
*/

const express = require('express');
const multer = require('multer');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const UPLOAD_DIR = path.resolve(__dirname, 'uploads');
const RECORDINGS_DIR = path.resolve(__dirname, 'recordings');

if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR);
if (!fs.existsSync(RECORDINGS_DIR)) fs.mkdirSync(RECORDINGS_DIR);

const app = express();
app.use(cors());
app.use(express.json());
app.use('/recordings', express.static(RECORDINGS_DIR));

const upload = multer({ dest: UPLOAD_DIR, limits: { fileSize: 200 * 1024 * 1024 } });

function ffmpegConvert(inputPath, outputPath) {
  return new Promise((resolve, reject) => {
    const cmd = [
      '-y',
      '-hide_banner',
      '-loglevel', 'warning',
      '-i', inputPath,
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '23',
      '-pix_fmt', 'yuv420p',
      outputPath
    ];

    console.log('🔁 Running ffmpeg:', ['ffmpeg'].concat(cmd).join(' '));

    const p = spawn('ffmpeg', cmd);
    let stderr = '';
    p.stderr.on('data', (d) => {
      const s = d.toString();
      stderr += s;
      process.stderr.write(s);
    });
    p.on('error', (err) => reject(err));
    p.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error('ffmpeg exit ' + code + '\n' + stderr));
    });
  });
}

app.get('/', async (req, res) => {
  const files = fs.readdirSync(RECORDINGS_DIR).filter(f => f.match(/\.(mp4|webm)$/i));
  let html = '<h2>Recordings</h2><ul>';
  for (const f of files) html += `<li><a href="/recordings/${encodeURIComponent(f)}">${f}</a></li>`;
  html += '</ul>';
  html += '<p>Proxy example: <code>/proxy?url=http://192.168.1.23/capture</code></p>';
  res.send(html);
});

// Proxy endpoint to fetch remote capture and return it (useful for CORS/tainting issues)
app.get('/proxy', async (req, res) => {
  try {
    const u = req.query.url;
    if (!u) return res.status(400).send('missing url');
    const parsed = new URL(u);
    const lib = parsed.protocol === 'https:' ? require('https') : require('http');
    lib.get(u, (r) => {
      res.set('Access-Control-Allow-Origin', '*');
      res.set('Content-Type', r.headers['content-type'] || 'image/jpeg');
      r.pipe(res);
    }).on('error', (e) => {
      res.status(502).send(String(e));
    });
  } catch (e) {
    res.status(400).send(String(e));
  }
});

app.post('/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'missing file' });
    const tmp = req.file.path; // e.g., uploads/xxxxx
    const base = 'rec_' + Date.now();
    const outWebm = path.join(RECORDINGS_DIR, base + '.webm');
    const outMp4 = path.join(RECORDINGS_DIR, base + '.mp4');

    // move to recordings folder as original webm
    fs.renameSync(tmp, outWebm);

    // convert to mp4
    try {
      await ffmpegConvert(outWebm, outMp4);
    } catch (e) {
      console.error('ffmpeg conversion error:', e);
      // return the path to the raw webm so the client can download it for debugging
      return res.status(500).json({ error: 'Error: ' + e.message, webm: '/recordings/' + path.basename(outWebm) });
    }

    // Optionally remove webm after conversion
    try { fs.unlinkSync(outWebm); } catch(e){}

    const url = '/recordings/' + path.basename(outMp4);
    res.json({ mp4: url });
  } catch (err) {
    console.error('upload error', err);
    res.status(500).json({ error: String(err) });
  }
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`📡 Record server running at http://localhost:${port}/`));