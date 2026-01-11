const express = require('express');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const app = express();
const PORT = 3000;

app.use(express.json());

// Serve the main HTML at root
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'esp32cam_recorder.html'));
});

app.use(express.static(__dirname));

let currentProcess = null;
let currentFile = null;
let currentId = null;

app.post('/api/start-record', (req, res) => {
  if (currentProcess) {
    return res.status(400).json({ error: 'Recording already in progress' });
  }
  const id = Date.now().toString();
  const file = path.join(__dirname, `esp32cam_record_${id}.mp4`);
  console.log(`[START] Recording to: ${file}`);
  console.log(`[START] ffmpeg connecting to: http://192.168.1.23/stream`);
  // Use -f mjpeg to read MJPEG stream, re-encode to H.264 for MP4
  const ffmpeg = spawn('ffmpeg', [
    '-y',
    '-f', 'mjpeg',
    '-i', 'http://10.119.71.33/stream',
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-pix_fmt', 'yuv420p',
    file
  ]);
  currentProcess = ffmpeg;
  currentFile = file;
  currentId = id;
  ffmpeg.stderr.on('data', data => {
    console.log(`[ffmpeg] ${data.toString()}`);
  });
  ffmpeg.on('error', err => {
    console.error(`[ffmpeg ERROR] ${err.message}`);
  });
  ffmpeg.on('exit', (code, signal) => {
    console.log(`[ffmpeg EXIT] code=${code}, signal=${signal}`);
    currentProcess = null;
  });
  res.json({ id });
});

app.post('/api/stop-record', (req, res) => {
  const { id } = req.body;
  if (!currentProcess || id !== currentId) {
    return res.status(400).json({ error: 'No recording in progress' });
  }
  console.log('[STOP] Stopping ffmpeg...');
  currentProcess.kill('SIGINT');
  currentProcess = null;
  // Wait for file to exist and be non-empty (max 5s)
  let waited = 0;
  const maxWait = 5000;
  const checkInterval = 300;
  const fileToCheck = currentFile;
  function checkFile() {
    console.log(`[STOP] Checking file (waited ${waited}ms): ${fileToCheck}`);
    if (fs.existsSync(fileToCheck) && fs.statSync(fileToCheck).size > 0) {
      console.log(`[STOP] File found! Size: ${fs.statSync(fileToCheck).size} bytes`);
      res.json({
        success: true,
        file: path.basename(fileToCheck),
        info: `Saved locally at: ${fileToCheck}`
      });
      currentFile = null;
      currentId = null;
    } else if (waited >= maxWait) {
      console.log(`[STOP] File not found after ${maxWait}ms`);
      res.json({ success: false, error: 'File not found or empty after recording.' });
      currentFile = null;
      currentId = null;
    } else {
      waited += checkInterval;
      setTimeout(checkFile, checkInterval);
    }
  }
  checkFile();
});

app.get('/:file', (req, res) => {
  const file = path.join(__dirname, req.params.file);
  if (fs.existsSync(file)) {
    res.download(file);
  } else {
    res.status(404).send('Not found');
  }
});

app.listen(PORT, () => {
  console.log(`ESP32-CAM Recorder server running at http://localhost:${PORT}`);
});
