"""Benchmark consensus auto-labeling against a YOLO-format dataset that has ground truth.

    pip install -r backend/requirements-ml.txt
    python scripts/benchmark_autolabel.py --data path/to/coco128 --presets fast balanced \
        --classes "0:person,human" "2:car,automobile" "16:dog,puppy"

``--classes`` maps dataset class ids to prompts (first prompt = class name).
Votes are cached per preset so the threshold sweep is free to re-run.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

from app.core.consensus import fuse  # noqa: E402
from app.core.metrics import evaluate, label_agreement  # noqa: E402


def load_gt(label_file: Path, cmap: dict[int, int]) -> list[tuple]:
    out = []
    if label_file.exists():
        for line in label_file.read_text().splitlines():
            if not line.strip():
                continue
            c, x, y, w, h = map(float, line.split()[:5])
            if int(c) in cmap:
                out.append((cmap[int(c)], x - w / 2, y - h / 2, x + w / 2, y + h / 2))
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, required=True, help="dir with images/<split> and labels/<split>")
    ap.add_argument("--split", default="train2017")
    ap.add_argument("--classes", nargs="+", required=True)
    ap.add_argument("--presets", nargs="+", default=["fast", "balanced"])
    ap.add_argument("--teacher-small", default="yoloe-26s-seg.pt")
    ap.add_argument("--teacher-large", default="yoloe-26m-seg.pt")
    ap.add_argument("--cache", type=Path, default=Path("bench_cache"))
    args = ap.parse_args()

    cmap, prompts = {}, []
    for i, spec in enumerate(args.classes):
        cid, words = spec.split(":", 1)
        cmap[int(cid)] = i
        prompts.append([w.strip() for w in words.split(",") if w.strip()])
    imgs = sorted((args.data / "images" / args.split).glob("*.jpg"))
    gts = [load_gt(args.data / "labels" / args.split / f"{p.stem}.txt", cmap) for p in imgs]
    args.cache.mkdir(exist_ok=True)

    teacher = None
    for preset in args.presets:
        cache = args.cache / f"votes_{preset}.json"
        if cache.exists():
            votes, elapsed = json.loads(cache.read_text()), None
        else:
            from app.core.teachers import YOLOETeacher, label_images

            teacher = teacher or YOLOETeacher(args.teacher_small, args.teacher_large)
            t0 = time.time()
            votes = label_images(teacher, [(p.stem, p) for p in imgs], prompts, preset)
            elapsed = (time.time() - t0) / len(imgs)
            cache.write_text(json.dumps(votes))

        preds = [
            [(b.cls, b.x1, b.y1, b.x2, b.y2, b.conf) for b in fuse(votes[p.stem], len(prompts)).boxes] for p in imgs
        ]
        m = evaluate(preds, gts, len(prompts))
        print(
            f"\n== {preset}: teacher mAP50 {m['map50']:.3f}, mAP50-95 {m['map50_95']:.3f}"
            + (f", {elapsed:.2f} s/img" if elapsed else "")
        )
        print("accept reject review_share auto_precision auto_recall")
        for acc in (0.35, 0.45, 0.55, 0.65):
            for rej in (0.08, 0.12, 0.2):
                if rej >= acc:
                    continue
                auto_p, auto_g, n_review = [], [], 0
                for p, g in zip(imgs, gts, strict=True):
                    r = fuse(votes[p.stem], len(prompts), acc, rej)
                    if r.status == "needs_review":
                        n_review += 1
                    else:
                        auto_p.append([(b.cls, b.x1, b.y1, b.x2, b.y2) for b in r.accepted])
                        auto_g.append(g)
                q = label_agreement(auto_p, auto_g)
                print(
                    f"{acc:.2f}   {rej:.2f}   {n_review / len(imgs):.2f}         {q['precision']:.3f}          {q['recall']:.3f}"
                )


if __name__ == "__main__":
    main()
