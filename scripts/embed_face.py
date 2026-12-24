"""Server-side image step for Visitor Recognizer.

Reads one image from stdin. argv[1] is the MobileFaceNet model path, argv[2] a JSON options object:
  {"zones": [[{"x":0..1,"y":0..1}, ...], ...],  # Ring privacy zones: blacked out before anything else
   "embed": true|false,                           # compute face templates (only with recognition consent)
   "maxFaces": 5}
Prints JSON: {"decodable": bool, "maskedJpeg": base64 | null, "faces": [{"box": [x,y,w,h], "score": float,
              "embedding": [...]|null}]}

Pipeline: privacy-zone masking -> YuNet face detector (5 facial landmarks) -> similarity-transform
alignment to the standard 112x112 face layout -> MobileFaceNet embedding (original + mirrored crop,
averaged, L2-normalised). Falls back to the OpenCV Haar detector (no landmarks, box crop) only if the
YuNet model file is missing.

Nothing is written to disk and no network access is made. Embeddings exist only in this process's
memory and in the JSON printed to the calling Node process; this script never stores or logs them.
"""
import base64
import io
import json
import os
import sys

import cv2
import numpy as np
from PIL import Image, ImageOps

model_path = sys.argv[1]
opts = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
yunet_path = os.path.join(os.path.dirname(os.path.abspath(model_path)), "face_detection_yunet_2023mar.onnx")
data = sys.stdin.buffer.read()

try:
    image = ImageOps.exif_transpose(Image.open(io.BytesIO(data))).convert("RGB")  # phone photos carry rotation in EXIF
except Exception:
    print(json.dumps({"decodable": False, "maskedJpeg": None, "faces": []}))
    sys.exit(0)

rgb = np.array(image)
h, w = rgb.shape[:2]
for zone in opts.get("zones") or []:
    pts = np.array([[int(float(p.get("x", 0)) * w), int(float(p.get("y", 0)) * h)] for p in zone], dtype=np.int32)
    if len(pts) >= 3:
        cv2.fillPoly(rgb, [pts], (0, 0, 0))

bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
# The stored arrival snapshot is downscaled (longest side <= 1280 px) and re-encoded at quality 75 so
# a month of arrivals fits the database; detection/recognition below still run on the full frame.
store_scale = min(1.0, float(opts.get("storeMaxSide", 1280)) / max(h, w))
store_img = cv2.resize(bgr, None, fx=store_scale, fy=store_scale, interpolation=cv2.INTER_AREA) if store_scale < 1 else bgr
ok, jpeg = cv2.imencode(".jpg", store_img, [int(cv2.IMWRITE_JPEG_QUALITY), int(opts.get("storeQuality", 75))])
masked_b64 = base64.b64encode(jpeg.tobytes()).decode("ascii") if ok else None

max_faces = int(opts.get("maxFaces", 5))
# Reference landmark layout for a 112x112 aligned face (eyes, nose tip, mouth corners).
REF = np.array([[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]], dtype=np.float32)


def detect_yunet(img_bgr):
    """Returns [(box[x,y,w,h], score, landmarks 5x2 or None)]. Large frames are downscaled for detection."""
    scale = min(1.0, 1280.0 / max(img_bgr.shape[:2]))
    small = cv2.resize(img_bgr, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA) if scale < 1 else img_bgr
    sh, sw = small.shape[:2]
    det = cv2.FaceDetectorYN.create(yunet_path, "", (sw, sh), score_threshold=0.7, nms_threshold=0.3, top_k=50)
    det.setInputSize((sw, sh))
    _, found = det.detect(small)
    out = []
    for f in found if found is not None else []:
        box = [int(round(v / scale)) for v in f[0:4]]
        lm = (np.array(f[4:14], dtype=np.float32).reshape(5, 2) / scale)
        if box[2] < 20 or box[3] < 20:
            continue  # too small to recognise reliably
        out.append((box, float(f[14]), lm))
    return out


def detect_haar(img_bgr):
    gray = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2GRAY)
    cascade = cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")
    boxes = cascade.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=5, minSize=(40, 40))
    return [([int(v) for v in b], 1.0, None) for b in boxes]


# With recognition off (embed false) no face detection or other face processing runs at all.
if not opts.get("embed"):
    found = []
elif os.path.exists(yunet_path):
    found = detect_yunet(bgr)
else:
    found = detect_haar(bgr)
found.sort(key=lambda f: f[0][2] * f[0][3], reverse=True)
# Ignore detections far smaller than the main face (background false positives, posters).
if found:
    found = [f for f in found if f[0][2] >= 0.3 * found[0][0][2]]
found = found[:max_faces]

interpreter = None
if opts.get("embed") and found:
    from ai_edge_litert.interpreter import Interpreter

    interpreter = Interpreter(model_path=model_path)
    interpreter.allocate_tensors()


def aligned_crop(box, lm):
    if lm is not None:
        M, _ = cv2.estimateAffinePartial2D(lm, REF, method=cv2.LMEDS)
        if M is not None:
            return cv2.warpAffine(rgb, M, (112, 112), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT)
    x, y, bw, bh = box
    mx, my = int(bw * 0.2), int(bh * 0.2)
    crop = rgb[max(0, y - my): min(h, y + bh + my), max(0, x - mx): min(w, x + bw + mx)]
    return cv2.resize(crop, (112, 112), interpolation=cv2.INTER_LINEAR)


def embed(face_rgb):
    vecs = []
    for img in (face_rgb, face_rgb[:, ::-1, :]):
        nchw = np.transpose(np.ascontiguousarray(img, dtype=np.float32) / 255.0, (2, 0, 1))[np.newaxis, ...]
        for detail in interpreter.get_input_details():
            interpreter.set_tensor(detail["index"], nchw)
        interpreter.invoke()
        vecs.append(np.asarray(interpreter.get_tensor(interpreter.get_output_details()[0]["index"])[0], dtype=np.float32))
    v = vecs[0] + vecs[1]
    n = float(np.linalg.norm(v))
    return (v / n if n else v).tolist()


faces = []
for box, score, lm in found:
    embedding = embed(aligned_crop(box, lm)) if interpreter is not None else None
    faces.append({"box": box, "score": round(score, 3), "embedding": embedding})

print(json.dumps({"decodable": True, "maskedJpeg": masked_b64, "faces": faces}))
