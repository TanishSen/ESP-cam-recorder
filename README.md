# ESP32-CAM Recorder

Records video from an ESP32-CAM, from the command line or the browser. The sketch for the camera is included.

[![CI](https://github.com/TanishSen/ESP-cam-recorder/actions/workflows/ci.yml/badge.svg)](https://github.com/TanishSen/ESP-cam-recorder/actions/workflows/ci.yml)

## Set up the camera

You need an AI Thinker ESP32-CAM and the Arduino IDE with the ESP32 boards package.

1. Open [firmware/esp32cam/esp32cam.ino](firmware/esp32cam/esp32cam.ino) and enter your Wi-Fi name and password. The network must be 2.4 GHz.
2. Upload the sketch, then open the serial monitor at 115200 baud. It prints the camera's address.
3. Open `http://<camera address>/capture` to see a snapshot, or `/stream` for live video.

[firmware/esp32cam_cors](firmware/esp32cam_cors/esp32cam_cors.ino) is another variant that also sends CORS headers. None of the recorders need it.

## Record

Every recorder needs [ffmpeg](https://ffmpeg.org), except the first Python command below. The Node.js ones need Node.js 20 or newer.

### Python

```bash
pip install -r requirements.txt
python3 espcam32.py --poll-capture --url http://<camera address>/stream --duration 30
```

`--poll-capture` asks for one snapshot at a time, which copes best with a weak connection. Leave it out to read the live stream, or use `--use-ffmpeg` to let ffmpeg read it. `--overlay-timestamp` prints the time on each frame, `--display` shows a preview, and `--help` lists the rest.

### Node.js

```bash
node record_stream.js --url http://<camera address>/capture --output video.mp4 --duration 30 --fps 15
```

### Browser

```bash
npm install
CAMERA_URL=http://<camera address> npm start
```

Open http://localhost:3000 and press **Start Recording**. ffmpeg records on your computer, and the page gives you the video when you stop. Videos are kept in `recordings/`.

`npm run server` starts another version, where the browser itself records and the server only converts the result to MP4. Both servers can only be reached from your own computer.

## Find objects in a recording

```bash
pip install ultralytics
python3 yolo_inference.py --source sample.mp4 --save-annotated --save-csv
```

This runs YOLOv8 on a video, draws what it finds, and lists it in a CSV file. [sample.mp4](sample.mp4) is a short clip from the camera, at 320 × 240.

## Tests

```bash
npm test
```

The tests start a pretend camera and run every recorder against it. They need ffmpeg and the packages in `requirements.txt`. The sketches aren't covered.
