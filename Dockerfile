# All-in-one image: web UI + API + in-process ML worker (CPU).
# Good for self-hosting on any VM with >= 4 GB RAM:
#   docker build -t visioncraft . && docker run -p 8000:8000 -v vcdata:/data visioncraft

FROM node:22-slim AS web
WORKDIR /web
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    VC_DATA_DIR=/data VC_WORKER=local YOLO_CONFIG_DIR=/data/.ultralytics
RUN apt-get update && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 git \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app/backend
RUN pip install --no-cache-dir torch torchvision --index-url https://download.pytorch.org/whl/cpu
COPY backend/requirements.txt backend/requirements-ml.txt ./
RUN pip install --no-cache-dir -r requirements-ml.txt
COPY backend/ ./
COPY --from=web /web/dist /app/frontend/dist
# Weights are downloaded on first use into the working dir; keep them on the volume.
WORKDIR /data
EXPOSE 8000
CMD ["sh", "-c", "uvicorn app.main:app --app-dir /app/backend --host 0.0.0.0 --port ${PORT:-8000}"]
