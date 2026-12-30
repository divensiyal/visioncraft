# VisionCraft

**Describe what to detect, drop in raw photos, get a deployable object detector.**

**[Try it live](https://visioncraft-bay.vercel.app)** · [How it works, in plain words](docs/HOW_IT_WORKS.md) · [Benchmarks](docs/BENCHMARKS.md) · [Deploy your own](docs/DEPLOY.md)

VisionCraft turns a sentence ("find *hard hats* and *safety vests* in my photos") and a folder of
unlabelled photos into a small, fast detector that runs in a browser, on a phone, or behind an
API. Open-vocabulary foundation models do the labeling. A consensus engine works out which of
their labels to trust, so you only check the photos where they disagree. The result is
then distilled into a model about 64× faster than the models that taught it.

![Home](docs/img/home.png)

## Why this exists

Labeling is the bottleneck in applied computer vision. Open-vocabulary detectors such as
YOLOE and Grounding DINO can now label from text, but they are slow, and **you can't tell
which of their labels are wrong** without checking all of them. Existing options cover only
part of the problem:

| | Auto-labels from text | How it decides which auto-labels to trust | Human review loop | Teacher vs student on held-out human labels | Runs in browser | Open source, self-hostable |
|---|:-:|:-:|:-:|:-:|:-:|:-:|
| Roboflow | ✓ | per-class confidence threshold | ✓ | – | ✓ | – (hosted, credit-metered) |
| Autodistill | ✓ | – | – | – | – | ✓ (Python library, no UI) |
| Label Studio / CVAT | via ML backends | – | ✓ | – | – | ✓ (labeling tools) |
| **VisionCraft** | ✓ | multi-voter agreement + random audit with confidence interval | ✓ | ✓ | ✓ | ✓ |

## What's different

1. **Consensus labeling with uncertainty.** Every image is seen by several diverse *voters*:
   the same teacher on a mirrored copy, at a higher resolution, with synonym prompts, and
   optionally a second, larger teacher. A separate pair of voters looks at a shrunken copy to
   catch close-ups, which the teacher tends to miss at full size. Votes are fused (weighted-boxes-fusion style), and
   each box gets a confidence from *how many voters found it* and *how tightly their boxes
   agree*. Boxes are triaged into accept / ask a human / drop. On COCO128 this beats a single
   pass on both precision and recall at the same review workload ([benchmarks](docs/BENCHMARKS.md)).
2. **Re-tunable without re-running models.** Raw votes are stored, and fusion is microseconds of
   numpy, so the accept/drop thresholds are live sliders with an instant preview of how many
   images would need review.
3. **An unbiased quality estimate.** A deterministic random sample of auto-accepted images is
   mixed into the review queue. Spot-check results give a precision estimate with a 95%
   Wilson interval for the labels nobody looked at.
4. **An honest distillation report.** Human-checked images are held out as a gold set (random
   spot-checks preferred, because review-queue images are biased towards what the teacher
   found hard). The teacher's single pass, the teacher's consensus, and the student are
   all scored by the same COCO-style mAP code, next to latency and size.
5. **Deploy anywhere.** Students export to NMS-free ONNX (YOLO26 end-to-end head), so every
   output row is already a final detection. The same file runs in the browser via
   ONNX Runtime Web (WebGPU or WebAssembly, nothing leaves the device), behind the REST API,
   or on edge hardware.
6. **Doubt is hidden, not guessed.** A photo with one sure and one doubtful box still teaches the
   sure one. The doubtful region is greyed out in the training copy, so it counts neither as
   the object nor as background.
7. **Control plane / compute plane split.** The API never touches torch. Labeling and
   training go through a `Worker` interface: in-process for laptops and single-box
   self-hosting, or stateless serverless GPU functions on Modal that only see presigned URLs.

| Label | Check: guesses are red |
|---|---|
| ![Label](docs/img/label.png) | ![Check](docs/img/check.jpg) |
| **Train** | **Use, on your own device** |
| ![Train](docs/img/train.png) | ![Use](docs/img/use.jpg) |

## How it works

```mermaid
flowchart LR
    U[Images + class names] --> T
    subgraph Worker [Worker: local process or Modal GPU]
        T[Teacher voters<br/>YOLOE-26: flip, multi-scale,<br/>synonym prompts] --> V[(Raw votes)]
        TR[Train YOLO26 student<br/>export NMS-free ONNX]
    end
    V --> C{Consensus engine<br/>fusion + agreement}
    C -->|confident| A[Auto-accepted]
    C -->|doubtful| R[Review queue]
    A -->|random audit sample| R
    R --> H[Human-checked]
    H -->|held out| G[Gold test set]
    A --> D[Dataset]
    H --> D
    D --> TR
    TR --> M[Student model]
    G --> E[Report: teacher vs student<br/>mAP, latency, size]
    M --> E
    M --> B[Browser, API, edge]
```

| Layer | Tech |
|---|---|
| Teachers | Ultralytics YOLOE-26 (text-prompted open-vocabulary detection) |
| Student | YOLO26n/s, trained with Ultralytics, exported to end-to-end ONNX |
| API | FastAPI, SQLAlchemy 2 (SQLite or Postgres), S3-compatible storage |
| Compute | In-process worker, or Modal serverless GPUs (T4) |
| Frontend | React 19, TypeScript, Vite, TanStack Query, ONNX Runtime Web |
| Quality | pytest (algorithms + API flow with a fake worker), ruff, GitHub Actions |

## Quickstart (local)

Requirements: Python 3.11+, Node 20+.

```bash
# backend
cd backend
python -m venv .venv && source .venv/bin/activate
pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu   # skip if you have a CUDA build
pip install -r requirements-ml.txt -r requirements-dev.txt
uvicorn app.main:app --reload --port 8000

# frontend (second terminal)
cd frontend
npm install
npm run dev     # http://localhost:5173 (proxies /api to :8000)
```

Model weights (YOLOE-26s about 30 MB, its text encoder, YOLO26n about 5 MB) download automatically on first use.
On a laptop CPU, expect about 1 s per image to auto-label with the default preset and a few minutes
to train a quick model on 100 images. A GPU is picked up automatically if present.

Or run everything in one container:

```bash
docker compose up --build    # http://localhost:8000
```

Tests: `cd backend && pytest -q` (no ML dependencies needed).

### Photos to test with

No dataset yet? In the app, choose **Add photos → Find free photos on the web**. To get a folder
instead (Openverse and Wikimedia Commons, no key needed; Pexels with a free key):

```bash
python scripts/fetch_test_images.py "soccer ball" "football match" --count 300 --holdout 30
```

It uses only the Python standard library. `--holdout 30` puts 30 photos in a separate
`test_images/soccer-ball-holdout/` folder so you can test the trained model on pictures it never
saw; `--videos 3` (Pexels key) adds short clips in `test_images/soccer-ball-videos/` to try the
video upload. Authors and licences are written to `credits.csv`.

### On your phone

Click **Open on phone** and scan the QR code: the same detectors open there. Under **Use** you can
take a photo or run the live camera; the model runs on the phone itself. Add the site to your
home screen to use it like an app.

## Deploying for free

| Piece | Service (free tier) |
|---|---|
| Web app | Vercel (`frontend/`, with `VITE_API_URL` pointing to the API) |
| API | Render, from the [`render.yaml`](render.yaml) blueprint (lightweight image, 512 MB is enough) |
| GPU worker | Modal, deployed by a GitHub Action on every push that touches worker code |
| Database + storage | Supabase Postgres (session pooler) and Supabase Storage (S3 API) |

Step-by-step guide: [docs/DEPLOY.md](docs/DEPLOY.md). All settings are documented in
[`backend/app/config.py`](backend/app/config.py) and [`backend/.env.example`](backend/.env.example).

## API

Interactive docs at `/docs` once the API is running. The main endpoints:

```
POST /api/projects                          create with classes + prompts
POST /api/projects/{id}/images              upload (multipart, many files)
POST /api/projects/{id}/images/delete       delete images {ids}, labels and files included
POST /api/projects/{id}/label               start auto-labeling job {scope, preset}
GET  /api/projects/{id}/threshold-preview   live triage preview for new thresholds
GET  /api/projects/{id}/review/queue        most uncertain first, then audit sample
PUT  /api/images/{id}/annotations           save a human verdict
GET  /api/projects/{id}/quality             label quality incl. audit precision CI
POST /api/projects/{id}/train               distil a student {budget, imgsz (0 = automatic), base}
GET  /api/projects/{id}/export/yolo         download the verified dataset
POST /api/models/{id}/predict               run a trained model on an image
```

```bash
curl -X POST "https://<api>/api/models/<model_id>/predict" -F "file=@photo.jpg"   # ?conf=0.5 for fewer, surer boxes
```

## Project layout

```
backend/
  app/core/consensus.py   vote fusion, triage, image uncertainty   <- the core idea
  app/core/teachers.py    voter planning + YOLOE teacher with prompt-embedding cache
  app/core/metrics.py     COCO-style mAP, label agreement, Wilson intervals
  app/core/trainer.py     student training + end-to-end ONNX export
  app/core/inference.py   torch-free ONNX Runtime inference
  app/services.py         re-triage, audit sampling, gold set, dataset build, report
  app/jobs.py             persisted background jobs with progress + cancel
  app/workers/            Worker interface: local | modal
  modal_app.py            serverless GPU functions
frontend/src/
  pages/                  one file per step: Images, Label, Review (Check), Train, Deploy (Use)
  lib/undo.ts             deletes with an undo window
  lib/webphotos.ts        free photos from Wikimedia Commons and Openverse
  components/BoxEditor.tsx  SVG box editor (draw, move, resize, keyboard-first)
  lib/detector.ts         in-browser inference (WebGPU / WASM)
scripts/                  reproducible benchmark + end-to-end demo
```

## Roadmap

- **Segmentation export**: YOLOE already predicts masks; keep them and train YOLO26-seg students
- **Active learning**: rank unlabelled images by student-teacher disagreement and request labels where they help most
- **A VLM verifier voter**: ask a vision-language model to confirm ambiguous crops before they reach a human
- **Video in, events out**: frame sampling for ingestion, tracking and counting at inference time
- **Drift monitoring**: log production predictions from the API and flag when confidence distributions shift
- **More export targets**: TFLite, CoreML, OpenVINO, plus a Raspberry Pi agent
- **Teams**: auth, shared projects, dataset versioning and model registry

## License

AGPL-3.0, because VisionCraft builds on Ultralytics YOLO (AGPL-3.0). If you deploy a modified
version as a service, you must publish your changes.
