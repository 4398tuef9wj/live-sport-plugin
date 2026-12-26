"""Scores pictures: above 0 looks like a commercial, below 0 like a live game.

CLIP ViT-B/32 on the CPU. The sentences it compares with are precomputed in
prompts.json, so only the image half of the model is needed.
POST /score with raw 224x224 RGB pictures, one after another.
"""
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import onnxruntime as ort

SIZE = 224 * 224 * 3
MAX_PICTURES = 32
here = os.path.dirname(os.path.abspath(__file__))
options = ort.SessionOptions()
options.intra_op_num_threads = int(os.environ.get("THREADS", "1"))
options.inter_op_num_threads = 1
model = ort.InferenceSession(os.path.join(here, "vision.onnx"), options, providers=["CPUExecutionProvider"])
name = model.get_inputs()[0].name
with open(os.path.join(here, "prompts.json")) as file:
    prompts = {key: np.array(value, np.float32) for key, value in json.load(file).items()}
mean = np.array([0.48145466, 0.4578275, 0.40821073], np.float32)
std = np.array([0.26862954, 0.26130258, 0.27577711], np.float32)
lock = threading.Lock()


def likely(values):
    top = values.max()
    return float(np.log(np.exp(values - top).sum()) + top)


def score(picture):
    pixels = ((picture.reshape(224, 224, 3).astype(np.float32) / 255 - mean) / std).transpose(2, 0, 1)[None]
    found = model.run(None, {name: pixels})[0][0]
    found /= np.linalg.norm(found)
    return round(likely(100 * prompts["ad"] @ found) - likely(100 * prompts["game"] @ found), 2)


class Handler(BaseHTTPRequestHandler):
    def reply(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.reply(200, {"ok": True})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        if not length or length % SIZE or length > SIZE * MAX_PICTURES:
            return self.reply(400, {"error": "send raw 224x224 RGB pictures"})
        pictures = np.frombuffer(self.rfile.read(length), np.uint8).reshape(-1, SIZE)
        with lock:
            return self.reply(200, {"scores": [score(picture) for picture in pictures]})

    def log_message(self, *_):
        pass


score(np.zeros(SIZE, np.uint8))
print("ready", flush=True)
ThreadingHTTPServer(("0.0.0.0", 8000), Handler).serve_forever()
