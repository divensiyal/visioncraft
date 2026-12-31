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

| Preset (accept 0.55, the default at the time, reject 0.12) | Review share | Auto precision | Auto recall | Teacher mAP50 vs GT | Time / image |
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

## 3. Which boxes to trust, and what that does to the trained model

*(December 2026, 2 vCPU, ultralytics 8.4.267)*

Models trained in the app came out poor although training itself worked. The cause was the
accept threshold of 0.55. Open-vocabulary teachers are rarely that confident even when they are
right, so most photos waited for a manual check and never reached training.

How often a fused box is right (IoU of at least 0.5 with a hand-drawn box), by confidence:

| Confidence | Raccoon, kangaroo, hard hat + vest (one kind of scene each) | COCO128 (cluttered, six classes) |
|---|---:|---:|
| 0.55 and up | 98% (186 of 189) | 93% (157 of 169) |
| 0.35 to 0.55 | **98%** (251 of 257) | 66% (40 of 61) |
| 0.25 to 0.35 | 93% (159 of 171) | 48% (22 of 46) |
| 0.12 to 0.25 | 89% (236 of 264) | 29% (28 of 96) |
| below 0.12 | 65% (100 of 154) | 16% (24 of 151) |

So 0.25 would suit tidy photo sets and hurt cluttered ones. The default is now **0.35**: on
COCO128 the boxes in automatically accepted photos are still 91% right (98% at 0.55).

Three things changed together:

1. accept from 0.35 instead of 0.55
2. photos that still wait for a check are used for their sure boxes, with doubtful regions greyed out
3. the Check page saves the boxes it shows, instead of silently dropping undecided ones (not measured here)

Effect of 1 and 2 on a YOLO26n trained for 60 epochs at 416 px **on automatic labels only, with no
photo checked by hand**, and scored on hand-drawn boxes of photos it never saw:

| Photo set | Settings | Photos used to train | mAP50 | Recall | Precision |
|---|---|---:|---:|---:|---:|
| Kangaroo (54 test photos) | before | 13 | 0.576 | 42% | 71% |
| | **now** | 67 | **0.758** | **70%** | 69% |
| Hard hat + vest (60 test photos) | before | 2 | 0.037 | 3% | 18% |
| | **now** | 73 | **0.562** | **45%** | 86% |
| Raccoon (60 test photos) | before | 45 | 0.740 | 65% | 71% |
| | **now** | 79 | **0.888** | **85%** | 70% |

Recall and precision are at a confidence of 0.25. Single runs on small test sets: read differences
of a few points, such as those in precision, as noise.

### Tried and dropped

* **Starting the student from the teacher's own weights** (YOLOE-26n with its text prompt built
  in) instead of COCO weights: 0.713 against 0.774 mAP50 on the kangaroo set.
* **A confidence cut-off chosen per model** from the validation photos. Those carry automatic
  labels, so they are the easy photos, and the chosen cut-off was far too strict (0.52 to 0.60). On
  hand-drawn boxes it cut kangaroo recall from 70% to 43%. A fixed 0.30 came out at F1 0.56,
  0.71 and 0.80, against a best possible 0.63, 0.71 and 0.83.
* **Showing the validation score in the app.** For the same reason it is far too kind: 91% recall
  for hard hats and vests where the truth was 45%. The app shows a score only when people have
  checked photos to test on.

## 4. Close-ups

*(December 2026, same machine)*

A set of 65 soccer ball photos from the web came back with no box at all on 28 of them, mostly
photos where the ball fills the frame. The teacher misses such objects at 640 px and often finds
them once the photo is shrunk. So every preset now adds two looks, at 320 and 224 px, that are only
asked about objects at least 45% as long as the image. They are counted separately and the surer
box wins. Putting them into the normal average instead gained almost nothing.

Labels at the default thresholds, against hand-drawn boxes (up to 60 photos per set, 150 for
raccoon; "close-ups" are the same photos cropped around their biggest object):

| `balanced` preset | Found before → now | Right before → now |
|---|---:|---:|
| Raccoon | 66% → 73% | 95% → 96% |
| Raccoon, close-ups | 63% → 71% | 99% → 97% |
| Kangaroo | 50% → 54% | 100% → 98% |
| Kangaroo, close-ups | 44% → **64%** | 100% → 100% |
| Hard hat + vest | 34% → 34% | 100% → 100% |
| Hard hat + vest, close-ups | 22% → **55%** | 76% → 89% |
| COCO128, six classes | 53% → 53% | 87% → 86% |
| COCO128, close-ups | 57% → 57% | 94% → 92% |

What that does to the trained model (YOLO26n, 416 px, automatic labels only):

| Photo set | Run | mAP50 before → now | Recall before → now |
|---|---|---:|---:|
| Kangaroo, half of the photos close-ups (45 epochs) | 1 | 0.648 → 0.728 | 52% → 72% |
| | 2 | 0.647 → 0.661 | 55% → 71% |
| Kangaroo, ordinary photos (60 epochs) | 1 | 0.758 → 0.679 | 70% → 66% |

So it helps when the photos contain close-ups. On ordinary photos it changes little: the labels
differed by 6 boxes, 5 of them right. That run scored lower, but two runs of one setting also
differ by up to 0.07, so a single run cannot tell a small loss from chance.

