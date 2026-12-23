// Records the camera's stream with ffmpeg while the page at / shows it.
// CAMERA_URL=http://<camera address> node esp32cam_recorder_server.js
const express = require('express');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const PORT = process.env.PORT || 3000;
const CAMERA_URL = (process.env.CAMERA_URL || 'http://192.168.1.23').replace(/\/$/, '');
const RECORDINGS_DIR = path.join(__dirname, 'recordings');
fs.mkdirSync(RECORDINGS_DIR, { recursive: true });

const app = express();
app.use(express.json());
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'esp32cam_recorder.html')));
app.get('/stream', (req, res) => res.redirect(`${CAMERA_URL}/stream`));
app.use('/recordings', express.static(RECORDINGS_DIR));

let current = null; // { id, file, process, finished, log }

app.post('/api/start-record', (req, res) => {
  if (current) return res.status(400).json({ error: 'Recording already in progress' });

  const id = Date.now().toString();
  const file = path.join(RECORDINGS_DIR, `esp32cam_${id}.mp4`);
  console.log(`[START] ${CAMERA_URL}/stream -> ${file}`);
  const ffmpeg = spawn('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    // The camera's frame rate varies, so frames are timed by when they arrive
    '-use_wallclock_as_timestamps', '1',
    '-f', 'mjpeg',
    '-i', `${CAMERA_URL}/stream`,
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-pix_fmt', 'yuv420p',
    file,
  ]);
  const recording = { id, file, process: ffmpeg, log: '' };
  ffmpeg.stderr.on('data', (data) => (recording.log += data));
  recording.finished = new Promise((resolve) => {
    ffmpeg.on('error', (error) => {
      recording.log += error.code === 'ENOENT' ? 'ffmpeg is not installed' : error.message;
      resolve();
    });
    ffmpeg.on('close', (code) => {
      recording.complete = code === 0 || code === 255; // 255 is how ffmpeg ends after SIGINT
      resolve();
    });
  });
  current = recording;
  res.json({ id });
});

app.post('/api/stop-record', async (req, res) => {
  const recording = current;
  if (!recording || req.body.id !== recording.id) {
    return res.status(400).json({ error: 'No recording in progress' });
  }
  recording.process.kill('SIGINT');
  await recording.finished; // ffmpeg writes the end of the file only now
  if (current === recording) current = null;

  const size = fs.existsSync(recording.file) ? fs.statSync(recording.file).size : 0;
  console.log(`[STOP] ${size} bytes ${recording.log.trim()}`);
  if (size === 0 || !recording.complete) {
    return res.json({ success: false, error: recording.log.trim() || 'The camera sent no pictures' });
  }
  res.json({ success: true, file: `/recordings/${path.basename(recording.file)}` });
});

// Only this computer can reach the server
app.listen(PORT, '127.0.0.1', () => {
  console.log(`ESP32-CAM Recorder server running at http://localhost:${PORT}`);
});
