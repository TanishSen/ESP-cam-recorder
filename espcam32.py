"""Record ESP32-CAM MJPEG stream robustly with optional timestamp overlay.

Usage examples:
  python espcam32.py --url http://192.168.1.23/stream --output esp32_video.mp4 --fps 15 --display

Features:
- CLI flags for stream URL, output file, FPS, display, duration
- Reconnect attempts on dropped stream
- Timestamp overlay on frames
- Graceful shutdown on 'q' or Ctrl-C
"""

import argparse
import os
import signal
import sys
import time
from datetime import datetime
import subprocess
import shutil

import cv2


def parse_args():
    parser = argparse.ArgumentParser(description="Record ESP32-CAM MJPEG stream")
    parser.add_argument("--url", default="http://192.168.1.23/stream", help="ESP32-CAM stream URL")
    parser.add_argument("--output", default=None, help="Output filename (default: timestamped mp4)")
    parser.add_argument("--fps", type=float, default=15.0, help="Output FPS (default: 15)")
    parser.add_argument("--display", action="store_true", help="Show live preview window")
    parser.add_argument("--duration", type=float, default=0.0, help="Max recording duration in seconds (0 = infinite)")
    parser.add_argument("--retries", type=int, default=5, help="Reconnect attempts before giving up")
    parser.add_argument("--overlay-timestamp", action="store_true", help="Overlay timestamp on frames")
    parser.add_argument("--record-30s", action="store_true", help="Convenience: record for 30 seconds and exit (no display)")
    parser.add_argument("--use-ffmpeg", action="store_true", help="Use ffmpeg to record the stream (more robust for some MJPEG servers)")
    parser.add_argument("--poll-capture", action="store_true", help="Poll the /capture endpoint repeatedly and assemble video (very robust)")
    parser.add_argument("--run-inference", action="store_true", help="Run YOLOv8 inference on the recording when finished")
    parser.add_argument("--yolo-model", default="yolov8n.pt", help="YOLO model to use for post-record inference")
    return parser.parse_args()


stop_requested = False


def handle_sigint(signum, frame):
    global stop_requested
    stop_requested = True
    print("\n⚠️ Stop requested (SIGINT). Shutting down gracefully...")


signal.signal(signal.SIGINT, handle_sigint)


class MJPEGCapture:
    """A small wrapper that provides a .read() and .release() API
    around an HTTP MJPEG stream using requests. Works as a fallback
    when OpenCV's VideoCapture cannot open the URL.
    """

    def __init__(self, url, timeout=5):
        self.url = url
        self.timeout = timeout
        self.session = None
        self.resp = None
        self.iterator = None
        self.buf = b""
        self.closed = False

    def _ensure(self):
        import requests

        if self.resp is None:
            self.session = requests.Session()
            self.resp = self.session.get(self.url, stream=True, timeout=(self.timeout, None))
            self.iterator = self.resp.iter_content(chunk_size=1024)

    def read(self):
        """Return (ret, frame) where frame is a BGR numpy array or None."""
        try:
            self._ensure()
            for chunk in self.iterator:
                if not chunk:
                    continue
                self.buf += chunk
                # look for JPEG start/end
                start = self.buf.find(b"\xff\xd8")
                end = self.buf.find(b"\xff\xd9")
                if start != -1 and end != -1 and end > start:
                    jpg = self.buf[start:end + 2]
                    self.buf = self.buf[end + 2:]
                    import numpy as np

                    arr = np.frombuffer(jpg, dtype=np.uint8)
                    frame = cv2.imdecode(arr, cv2.IMREAD_COLOR)
                    if frame is None:
                        continue
                    return True, frame
            return False, None
        except Exception as e:
            # treat any exception as a read failure
            # ensure resources are cleaned up
            self.release()
            return False, None

    def release(self):
        try:
            if self.resp is not None:
                self.resp.close()
            if self.session is not None:
                self.session.close()
        except Exception:
            pass
        self.closed = True


def probe_http_stream(url, timeout=3):
    """Probe the URL with a HEAD request and return diagnostic info."""
    try:
        import requests

        r = requests.head(url, timeout=timeout, allow_redirects=True)
        ct = r.headers.get("Content-Type", "")
        return True, r.status_code, ct
    except Exception as e:
        return False, None, None


def connect_stream(url, retries=5, wait=1.0):
    """Try OpenCV VideoCapture first; if it fails, try MJPEGCapture fallback.

    Returns a capture-like object with .read() and .release(), and a first frame.
    """
    attempt = 0

    # Quick probe for better diagnostics
    ok, status, content_type = probe_http_stream(url)
    if ok:
        print(f"🔍 HTTP probe: status={status} content-type={content_type}")
    else:
        print("🔍 HTTP probe failed (could not reach URL)")

    while attempt <= retries:
        print(f"🔁 Trying OpenCV VideoCapture... attempt {attempt + 1}/{retries + 1}")
        cap = cv2.VideoCapture(url)
        if cap.isOpened():
            # Read first frame to verify stream
            ret, frame = cap.read()
            if ret and frame is not None:
                print("✅ OpenCV VideoCapture connected")
                return cap, frame
            cap.release()

        print("⚠️ OpenCV VideoCapture failed, trying HTTP MJPEG fallback")
        mjcap = MJPEGCapture(url)
        ret, frame = mjcap.read()
        if ret and frame is not None:
            print("✅ MJPEG HTTP fallback connected")
            return mjcap, frame
        # Cleanup and retry
        mjcap.release()
        attempt += 1
        print(f"🔁 Retry in {wait}s...")
        time.sleep(wait)

    return None, None


def record_with_ffmpeg(url, out_fname, duration=30, extra_opts=None):
    """Record stream using ffmpeg for `duration` seconds into out_fname.
    Tries a few strategies if the default connection is reset by peer:
      1) default ffmpeg
      2) ffmpeg with -http_persistent 0
      3) ffmpeg with Connection: close header
      4) curl | ffmpeg (pipe MJPEG to ffmpeg)

    Returns True if any attempt succeeds, else False.
    """
    if shutil.which("ffmpeg") is None:
        print("❌ ffmpeg not found on PATH. Install ffmpeg or run without --use-ffmpeg.")
        return False

    base_cmd = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "warning",
    ]

    out_opts = [
        "-t",
        str(int(duration)),
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-pix_fmt",
        "yuv420p",
        str(out_fname),
    ]

    attempts = []

    # 1) Default
    attempts.append(base_cmd + ["-i", str(url)] + out_opts)

    # 2) Disable persistent http
    attempts.append(base_cmd + ["-http_persistent", "0", "-i", str(url)] + out_opts)

    # 3) Add Connection: close header
    attempts.append(
        base_cmd
        + ["-headers", "Connection: close\r\n", "-i", str(url)]
        + out_opts
    )

    # 4) Add a browser-like User-Agent header (some servers only work for browser UAs)
    attempts.append(
        base_cmd
        + ["-headers", "User-Agent: Mozilla/5.0\r\n", "-i", str(url)]
        + out_opts
    )

    # 5) Extra opts passed by caller
    if extra_opts:
        attempts.append(base_cmd + extra_opts + ["-i", str(url)] + out_opts)

    # Try the attempts sequentially
    for i, cmd in enumerate(attempts, start=1):
        print(f"▶ ffmpeg attempt {i}/{len(attempts)}: {' '.join(cmd[:6])} ...")
        try:
            res = subprocess.run(cmd, check=False)
            if res.returncode == 0:
                print("✅ ffmpeg recording finished")
                return True
            else:
                print(f"⚠️ ffmpeg attempt {i} exited with code {res.returncode}")
        except Exception as e:
            print(f"⚠️ ffmpeg attempt {i} failed:", e)

    # 5) Try curl -> ffmpeg pipe as a last resort
    if shutil.which("curl"):
        # Use User-Agent and increase prober settings for MJPEG stream detection
        curl_cmd = ["curl", "-s", "-H", "User-Agent: Mozilla/5.0", str(url)]
        pipe_cmd = base_cmd + ["-f", "mjpeg", "-probesize", "5000000", "-analyzeduration", "5000000", "-i", "-"] + out_opts
        print("▶ Trying curl | ffmpeg fallback (with User-Agent and larger probesize)")
        try:
            with subprocess.Popen(curl_cmd, stdout=subprocess.PIPE) as curl:
                res = subprocess.run(pipe_cmd, stdin=curl.stdout, check=False)
                curl.terminate()
            if res.returncode == 0:
                print("✅ curl|ffmpeg recording finished")
                return True
            else:
                print(f"❌ curl|ffmpeg exited with code {res.returncode}")
        except Exception as e:
            print("❌ curl|ffmpeg failed:", e)

    print("❌ All ffmpeg recording attempts failed")
    return False


def make_output_filename(base=None):
    if base:
        return base
    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    return f"esp32_record_{ts}.mp4"


def record_by_polling(capture_url, out_fname, duration, fps, args):
    """Poll the /capture endpoint and write frames to out_fname.
    Returns True on success.

    This version uses a requests.Session with 'Connection: close' and retries on
    transient failures (ConnectionResetError, timeouts), making it more reliable
    when the ESP32 restricts concurrent connections.
    """
    import requests
    import numpy as np

    retries = max(3, args.retries)
    print(f"⚙️ Polling capture URL: {capture_url} for {duration}s at {fps} FPS (retries={retries})")

    session = requests.Session()
    session.headers.update({"User-Agent": "Mozilla/5.0", "Connection": "close"})

    fourcc = cv2.VideoWriter_fourcc(*"mp4v")
    start = time.time()
    frames_written = 0

    def get_frame_with_retries():
        last_exc = None
        for attempt in range(1, retries + 1):
            try:
                # Use stream=True and read iter_content to avoid issues when the server
                # sends conflicting headers (Content-Length duplicates) which cause
                # requests to raise early. Read raw bytes and decode manually.
                r = session.get(capture_url, timeout=5, stream=True)
                r.raise_for_status()
                chunks = []
                for chunk in r.iter_content(chunk_size=8192):
                    if chunk:
                        chunks.append(chunk)
                content = b''.join(chunks)
                r.close()
                arr = np.frombuffer(content, dtype=np.uint8)
                frame = cv2.imdecode(arr, cv2.IMREAD_COLOR)
                if frame is None:
                    raise ValueError("Could not decode JPEG or empty response")
                return frame
            except Exception as e:
                last_exc = e
                # If user interrupts, bubble up
                if isinstance(e, KeyboardInterrupt):
                    raise
                # If this looks like the 'multiple Content-Length' error, try curl fallback
                msg = str(e)
                if 'Content-Length contained multiple' in msg or 'multiple unmatching values' in msg:
                    try:
                        import subprocess
                        print("🔁 Falling back to curl to fetch snapshot due to header issues")
                        proc = subprocess.run(["curl", "-sS", "-H", "Connection: close", capture_url], check=True, stdout=subprocess.PIPE)
                        content = proc.stdout
                        arr = np.frombuffer(content, dtype=np.uint8)
                        frame = cv2.imdecode(arr, cv2.IMREAD_COLOR)
                        if frame is None:
                            raise ValueError("Curl fetch returned non-decodable content")
                        return frame
                    except Exception as e2:
                        last_exc = e2
                # small backoff
                backoff = 0.5 * attempt
                print(f"⚠️ GET failed (attempt {attempt}/{retries}): {e}. Retrying in {backoff:.1f}s")
                time.sleep(backoff)
        # all attempts failed
        raise last_exc

    # First request to get a sample frame and shape
    try:
        frame = get_frame_with_retries()
    except Exception as e:
        print("❌ Poll capture initial GET failed:", e)
        session.close()
        return False

    h, w = frame.shape[:2]
    out = cv2.VideoWriter(out_fname, fourcc, fps, (w, h))

    # optional timestamp overlay immediate on first frame
    if args.overlay_timestamp:
        ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        cv2.putText(frame, ts, (10, h - 10), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 255, 0), 2)

    out.write(frame)
    frames_written += 1

    # Sleep interval to target fps
    interval = 1.0 / fps if fps > 0 else 0

    try:
        while (time.time() - start) < duration and not stop_requested:
            t0 = time.time()
            try:
                frame = get_frame_with_retries()
                if args.overlay_timestamp:
                    ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
                    cv2.putText(frame, ts, (10, h - 10), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 255, 0), 2)
                out.write(frame)
                frames_written += 1
                if args.display:
                    cv2.imshow("ESP32-CAM Capture Poll", frame)
                    if cv2.waitKey(1) & 0xFF == ord('q'):
                        print("✋ 'q' pressed — stopping poll-recording")
                        break
            except Exception as e:
                print("⚠️ Poll GET failed, skipping this frame:", e)
            # maintain approx fps
            elapsed = time.time() - t0
            to_sleep = interval - elapsed
            if to_sleep > 0:
                time.sleep(to_sleep)
    finally:
        out.release()
        session.close()
        if args.display:
            cv2.destroyAllWindows()

    elapsed = time.time() - start
    print("\n✅ Poll-recording finished")
    print(f"📄 File: {out_fname}")
    print(f"⏳ Duration: {elapsed:.1f}s")
    print(f"🧾 Frames written: {frames_written}")
    return True

def main():
    args = parse_args()

    # Convenience: if --record-30s is specified, enforce duration and no display
    if args.record_30s:
        args.duration = 30.0
        args.display = False
        print("⚙️ Mode: record for 30 seconds (automated)")

    url = args.url
    out_fname = make_output_filename(args.output)
    fps = args.fps

    print(f"📡 Stream URL: {url}")
    print(f"💾 Output file: {out_fname}")
    print(f"🎚️ FPS: {fps}")

    # If user requested poll-capture mode, use it (very robust)
    if args.poll_capture:
        # build capture URL from stream URL
        if url.endswith('/stream'):
            capture_url = url[:-len('/stream')] + '/capture'
        else:
            capture_url = url.rstrip('/') + '/capture'

        # duration default for record-30s convenience
        duration = args.duration if args.duration > 0 else (30.0 if args.record_30s else 0.0)
        if duration <= 0:
            print("❌ poll-capture mode requires a positive duration. Use --duration or --record-30s")
            sys.exit(1)

        ok = record_by_polling(capture_url, out_fname, duration, fps, args)
        if not ok:
            print("❌ poll-capture recording failed")
            sys.exit(1)
    elif args.use_ffmpeg:
        print("⚙️ Using ffmpeg to record the stream (direct mode)")
        # if record-30s mode is enabled, ensure duration is 30
        duration = args.duration if args.duration > 0 else (30.0 if args.record_30s else 0.0)
        if duration <= 0:
            print("❌ ffmpeg direct mode requires a positive duration. Use --duration or --record-30s")
            sys.exit(1)
        ok = record_with_ffmpeg(url, out_fname, duration=duration)
        if not ok:
            sys.exit(1)
    else:
        cap, frame = connect_stream(url, retries=args.retries)
        if cap is None:
            print("❌ Unable to connect to stream via OpenCV/MJPEG fallback. You can try --use-ffmpeg if ffmpeg is available locally, or --poll-capture which pulls /capture repeatedly.")
            sys.exit(1)
        record_stream(cap, frame, url, out_fname, fps, args)

    # Optionally run YOLO inference on the recorded video
    if args.run_inference:
        print("🔁 Running YOLO inference on the recorded file...")
        script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "yolo_inference.py")
        cmd = [sys.executable, script, "--source", out_fname, "--model", args.yolo_model, "--save-annotated", "--save-csv"]
        try:
            subprocess.run(cmd, check=True)
        except subprocess.CalledProcessError as e:
            print("❌ YOLO inference failed:", e)
            sys.exit(1)


def record_stream(cap, frame, url, out_fname, fps, args):
    """Write frames from an open stream to out_fname, reconnecting when it drops."""
    h, w = frame.shape[:2]

    fourcc = cv2.VideoWriter_fourcc(*"mp4v")
    out = cv2.VideoWriter(out_fname, fourcc, fps, (w, h))

    print("🎥 Recording... Press 'q' in the preview window or Ctrl-C to stop")
    start_time = time.time()
    frames_written = 0
    reconnect_attempts = 0

    while not stop_requested:
        ret, frame = cap.read() if cap else (False, None)
        if not ret or frame is None:
            print("⚠️ Frame read failed — attempting reconnect")
            if cap:
                cap.release()
            reconnect_attempts += 1
            if reconnect_attempts > args.retries:
                print("❌ Max reconnect attempts reached. Stopping.")
                break
            cap, frame = connect_stream(url, retries=1)
            if cap is None:
                time.sleep(1)
                continue
            else:
                reconnect_attempts = 0
                continue

        reconnect_attempts = 0

        if args.overlay_timestamp:
            ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            cv2.putText(
                frame,
                ts,
                (10, h - 10),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.6,
                (0, 255, 0),
                2,
            )

        out.write(frame)
        frames_written += 1

        if args.display:
            cv2.imshow("ESP32-CAM Stream", frame)
            # WaitKey needed for imshow to work; also capture 'q'
            if cv2.waitKey(1) & 0xFF == ord("q"):
                print("✋ 'q' pressed — stopping recording")
                break

        # Duration check
        if args.duration > 0 and (time.time() - start_time) >= args.duration:
            print("⏱️ Duration reached — stopping recording")
            break

    # Cleanup
    if cap:
        cap.release()
    out.release()
    if args.display:
        cv2.destroyAllWindows()

    elapsed = time.time() - start_time
    print("\n✅ Recording finished")
    print(f"📄 File: {out_fname}")
    print(f"⏳ Duration: {elapsed:.1f}s")
    print(f"🧾 Frames written: {frames_written}")


if __name__ == "__main__":
    main()
