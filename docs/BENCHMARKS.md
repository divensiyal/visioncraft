# Benchmarks

All numbers below were measured on a **2 vCPU cloud VM with no GPU** (December 2026,
ultralytics 8.4.233, YOLOE-26s teacher, YOLO26n student). They are small-scale sanity
checks, not a paper: COCO128 is 128 images and the test sets are small. Re-run them on
your own data with `scripts/benchmark_autolabel.py`.

## 1. Does consensus labeling beat a single teacher pass?

COCO128, six classes (person, car, dog, cat, bottle, cup), compared against COCO's own
ground-truth boxes. "Review share" = images sent to a human. "Auto precision / recall" =
quality of the labels on images that skipped review.

Thresholds were swept on stored votes (no models re-run). At the same review workload,
the 3-voter consensus is better on both axes:

| Preset (accept 0.55, reject 0.12) | Review share | Auto precision | Auto recall | Teacher mAP50 vs GT | Time / image |
|---|---:|---:|---:|---:|---:|
| `fast`: 1 pass | 50% | 90.8% | 81.9% | 0.556 | 0.26 s |
| `balanced`: 3 voters (flip, 800 px, synonym prompt) | 50% | **93.6%** | **84.6%** | **0.607** | 1.07 s |

Full sweep (balanced preset):

| accept | reject | review share | auto precision | auto recall |
|---:|---:|---:|---:|---:|
| 0.45 | 0.08 | 51% | 93.9% | 82.1% |
| 0.55 | 0.08 | 55% | 97.6% | 83.7% |
| 0.55 | 0.12 | 50% | 93.6% | 84.6% |
| 0.55 | 0.20 | 45% | 94.1% | 54.5% |

The last row is why the default `reject_threshold` is 0.12 and not 0.20. With 0.20,
weak-but-real boxes were silently dropped from images that then skipped review, so half the
objects in "auto-accepted" images were missing labels. A missing label trains the
student to treat that object as background.

COCO128 is a hard, cluttered set (many tiny people and bottles). Single-domain datasets
(one site, one camera, a few classes) typically need far less review.

Caching the text-prompt embeddings (voters alternate between prompt sets) cut the
balanced preset from 2.05 s to 1.07 s per image on CPU.

## 2. Full pipeline, CPU only

Real end-to-end run through the HTTP API (`scripts/e2e_demo.py`): 128 COCO images, classes
person, car, dog and cat. The "human" reviewer was simulated by answering with COCO's
ground truth.

| Stage | Result |
|---|---|
| Auto-label (balanced) | 128 images in 137 s, 81 auto-accepted, 47 sent to review |
| Review suggestions | reviewer kept 72% of suggested boxes, models had found 61% of objects |
| Train (quick: 25 epochs, 416 px) | 3.2 min on CPU, 97 train / 17 val images |
| Student size | 9.8 MB ONNX (end-to-end, no NMS) |
| Student latency (CPU, ONNX Runtime) | **15.5 ms / image** |
| Teacher latency (3-pass consensus) | 987 ms / image, **64x slower** |
| In-browser (WebAssembly, no GPU) | ~0.5 s for the first image incl. warm-up |

Held-out gold set (14 human-checked images, from the review queue):

| Model | mAP50 | mAP50-95 | Precision | Recall | Latency |
|---|---:|---:|---:|---:|---:|
| Teacher, single pass | 0.544 | 0.329 | 88% | 51% | 329 ms |
| Teacher, 3-pass consensus | 0.568 | 0.344 | 95% | 45% | 987 ms |
| Student (YOLO26n, quick CPU run) | 0.399 | 0.225 | 80% | 41% | 15.5 ms |

Reading this honestly:

* The quick 25-epoch CPU run trails the teacher. A `standard` or `max` budget on a GPU,
  more images, and 640 px input are the obvious levers. The report exists to make this gap
  visible rather than hide it.
* That gold set came only from the review queue: the images the teacher found *hard*.
  This run surfaced the problem, so VisionCraft now always draws a random audit
  sample (10%, at least 10 images) and prefers it for the gold set.
* 14 test images is small. The UI warns when the test set is below 20 images.
