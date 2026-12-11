"""Lightweight ONNX Runtime inference for distilled students (no torch needed).

The browser playground runs the very same ONNX file with onnxruntime-web; the
pre/post-processing here mirrors frontend/src/lib/detector.ts.
"""

from __future__ import annotations

import threading
import time
from collections import OrderedDict
from pathlib import Path

import numpy as np

_CACHE: OrderedDict[str, object] = OrderedDict()
_LOCK = threading.Lock()
_MAX_SESSIONS = 4


def get_session(key: str, onnx_path: Path):
    import onnxruntime as ort

    with _LOCK:
        if key in _CACHE:
            _CACHE.move_to_end(key)
            return _CACHE[key]
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 2
        sess = ort.InferenceSession(str(onnx_path), opts, providers=["CPUExecutionProvider"])
        _CACHE[key] = sess
        while len(_CACHE) > _MAX_SESSIONS:
            _CACHE.popitem(last=False)
        return sess


def letterbox(img: np.ndarray, size: int) -> tuple[np.ndarray, float, tuple[float, float]]:
    """Resize keeping aspect ratio and pad to ``size`` x ``size`` with gray (114)."""
    from PIL import Image

    h, w = img.shape[:2]
    r = min(size / h, size / w)
    nh, nw = round(h * r), round(w * r)
    resized = np.asarray(Image.fromarray(img).resize((nw, nh), Image.BILINEAR))
    canvas = np.full((size, size, 3), 114, dtype=np.uint8)
    top, left = (size - nh) // 2, (size - nw) // 2
    canvas[top : top + nh, left : left + nw] = resized
    return canvas, r, (left, top)


def predict(sess, img: np.ndarray, imgsz: int, conf: float = 0.25) -> tuple[list[dict], float]:
    """Run a YOLO26 end-to-end ONNX model on an RGB uint8 image.

    Returns detections with *normalised* xyxy boxes, and latency in ms.
    """
    h, w = img.shape[:2]
    lb, r, (left, top) = letterbox(img, imgsz)
    x = lb.astype(np.float32).transpose(2, 0, 1)[None] / 255.0
    t0 = time.perf_counter()
    out = sess.run(None, {sess.get_inputs()[0].name: x})[0]
    ms = (time.perf_counter() - t0) * 1000
    dets = out[0]
    if dets.ndim != 2 or dets.shape[1] != 6:
        raise ValueError(f"expected end-to-end output (N, 6), got {out.shape}")
    dets = dets[dets[:, 4] >= conf]
    res = []
    for x1, y1, x2, y2, s, c in dets:
        bx = np.array([(x1 - left) / r / w, (y1 - top) / r / h, (x2 - left) / r / w, (y2 - top) / r / h])
        bx = np.clip(bx, 0, 1)
        if bx[2] - bx[0] <= 0 or bx[3] - bx[1] <= 0:
            continue
        res.append({"cls": int(c), "score": float(s), "box": [round(float(v), 5) for v in bx]})
    return res, ms
