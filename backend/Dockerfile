# Lightweight API image (no torch). Pair with VC_WORKER=modal for serverless GPUs.
# Fits a 512 MB free-tier instance (e.g. Render).
FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt modal
COPY app ./app
COPY modal_app.py ./
EXPOSE 8000
CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000}"]
