FROM python:3.12-slim
WORKDIR /app
RUN pip install --no-cache-dir onnxruntime==1.23.2 numpy==2.3.5
# CLIP ViT-B/32 image encoder (MIT), pinned by commit and checksum.
ARG MODEL=vision_model_quantized.onnx
ARG SHA=583fd1110a514667812fee7d684952aaf82a99b959760c8d7dca7e0ab9839299
RUN python -c "import hashlib,urllib.request as u; d=u.urlopen('https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/6b7c523703ae26e39be4b03774966f8571c7f523/onnx/${MODEL}').read(); assert hashlib.sha256(d).hexdigest()=='${SHA}'; open('vision.onnx','wb').write(d)" && chmod 644 vision.onnx
COPY app.py prompts.json ./
RUN chmod 644 app.py prompts.json
USER 65534
CMD ["python", "app.py"]
