"""Run YOLOv8 inference on a video file and save annotated video + CSV detections.

Usage:
  python yolo_inference.py --source esp32_record_20251201_120000.mp4 --model yolov8n.pt --device cpu --save-annotated --save-csv

Requirements:
  pip install ultralytics opencv-python

This script attempts to be robust: it prints install instructions if `ultralytics` is not available.
"""

import argparse
import csv
import os
import sys
import time
from datetime import datetime

try:
    from ultralytics import YOLO
except Exception as e:
    print("❌ Missing dependency: ultralytics (YOLOv8). Install with:")
    print("    pip install ultralytics opencv-python")
    sys.exit(1)

import cv2


def parse_args():
    p = argparse.ArgumentParser(description="YOLOv8 inference on video file")
    p.add_argument("--source", required=True, help="Input video file path")
    p.add_argument("--model", default="yolov8n.pt", help="YOLOv8 model file or name (default: yolov8n.pt)")
    p.add_argument("--device", default=None, help="Device for inference, e.g., cpu or 0 (CUDA)")
    p.add_argument("--conf", type=float, default=0.25, help="Confidence threshold")
    p.add_argument("--save-annotated", action="store_true", help="Save annotated output video")
    p.add_argument("--save-csv", action="store_true", help="Save detections to CSV")
    p.add_argument("--output", default=None, help="Output basename (without extension)")
    return p.parse_args()


def main():
    args = parse_args()

    src = args.source
    if not os.path.isfile(src):
        print(f"❌ Source file not found: {src}")
        sys.exit(1)

    base = args.output or os.path.splitext(os.path.basename(src))[0]
    annotated_path = f"{base}_annotated.mp4"
    csv_path = f"{base}_detections.csv"

    print(f"🔎 Loading model: {args.model}")
    model = YOLO(args.model)

    cap = cv2.VideoCapture(src)
    if not cap.isOpened():
        print(f"❌ Cannot open video file: {src}")
        sys.exit(1)

    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0

    writer = None
    if args.save_annotated:
        fourcc = cv2.VideoWriter_fourcc(*"mp4v")
        writer = cv2.VideoWriter(annotated_path, fourcc, fps, (width, height))

    detections = []
    frame_idx = 0
    start = time.time()

    print("▶ Starting inference...")
    while True:
        ret, frame = cap.read()
        if not ret:
            break

        results = model(frame, imgsz=640, conf=args.conf)
        # results is a batch; take first
        r = results[0]

        if r.boxes is not None and len(r.boxes) > 0:
            for box in r.boxes:
                xyxy = box.xyxy.cpu().numpy().astype(int).tolist()
                conf = float(box.conf.cpu().numpy())
                cls = int(box.cls.cpu().numpy())
                label = model.names.get(cls, str(cls))
                x1, y1, x2, y2 = xyxy

                detections.append({
                    "frame": frame_idx,
                    "time_s": frame_idx / fps,
                    "label": label,
                    "conf": conf,
                    "x1": x1,
                    "y1": y1,
                    "x2": x2,
                    "y2": y2,
                })

                # draw on frame
                cv2.rectangle(frame, (x1, y1), (x2, y2), (0, 255, 0), 2)
                txt = f"{label} {conf:.2f}"
                cv2.putText(frame, txt, (x1, y1 - 6), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 255, 0), 1)

        if writer is not None:
            writer.write(frame)

        frame_idx += 1

    cap.release()
    if writer is not None:
        writer.release()

    elapsed = time.time() - start
    print(f"✅ Inference finished — {frame_idx} frames processed in {elapsed:.1f}s")

    if args.save_csv:
        print(f"💾 Writing detections CSV: {csv_path}")
        with open(csv_path, "w", newline="") as f:
            w = csv.DictWriter(f, fieldnames=["frame", "time_s", "label", "conf", "x1", "y1", "x2", "y2"])
            w.writeheader()
            for d in detections:
                w.writerow(d)

    if args.save_annotated:
        print(f"💾 Annotated video saved to: {annotated_path}")

    print("Summary:")
    print(f"  total detections: {len(detections)}")
    if args.save_csv:
        print(f"  csv: {csv_path}")
    if args.save_annotated:
        print(f"  annotated: {annotated_path}")


if __name__ == "__main__":
    main()
