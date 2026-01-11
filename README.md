# ESP32-CAM Recorder

This workspace includes several ways to record video from an ESP32-CAM that streams MJPEG:

Options:
- Python recorder (`espcam32.py`) with multiple strategies:
  - `--poll-capture` (recommended): polls `/capture` repeatedly and writes MP4
  - `--use-ffmpeg`: attempts to record with `ffmpeg` (tries multiple header strategies)
- Browser recorder (`record_stream.html`): capture stream into a WebM file using MediaRecorder
- Node.js recorder (`record_stream.js`): server-side polling and piping into `ffmpeg`

ESP32 sketches:
- `esp32_cors_patch.ino`: small patch to add `Access-Control-Allow-Origin: *` header
- `esp32_async.ino`: AsyncWebServer-based example for better concurrency

Quick start (recommended):
1. On ESP32: flash `esp32_cors_patch.ino` or `esp32_async.ino` (install `ESPAsyncWebServer` and `AsyncTCP` libraries for the async sketch).
2. Verify stream in browser: `http://<ESP32_IP>/stream` and snapshot `http://<ESP32_IP>/capture`.
3. Record locally (Python, poll-capture):
   ```bash
   python3 espcam32.py --poll-capture --record-30s --output test30.mp4
   ```
4. Or use Node recorder:
   ```bash
   node record_stream.js --url http://<ESP32_IP>/capture --output test30.mp4 --duration 30 --fps 15
   ```
5. Or open `record_stream.html` (e.g., `python3 -m http.server 8000`) in the browser and click "Start 30s Record".


Automatic upload & conversion (browser -> server)

- Start the Node upload/conversion server (requires `ffmpeg` and Node dependencies):
  ```bash
  npm install
  npm run server
  ```
- Open `record_stream.html` in the browser and click "Start 30s Record". The page will upload the recorded WebM to `http://localhost:3000/upload`, convert it to MP4 on the server, and return a link to the MP4 which you can open or download.
- The server also serves the recordings at `http://localhost:3000/`.

If something fails, paste the terminal output here and I will diagnose it.
