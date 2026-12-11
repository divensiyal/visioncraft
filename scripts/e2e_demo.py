"""Drive the whole pipeline through the HTTP API on a YOLO-format dataset with ground truth.

Upload -> auto-label -> simulated human review (answers with ground truth) -> train -> report.

    python scripts/e2e_demo.py --api http://localhost:8000 --data path/to/coco128 \
        --classes "0:person,human" "2:car,automobile" "16:dog,puppy" "15:cat,kitten"
"""

from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

import httpx


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", default="http://localhost:8000")
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--split", default="train2017")
    ap.add_argument("--classes", nargs="+", required=True)
    ap.add_argument("--preset", default="balanced")
    ap.add_argument("--budget", default="quick")
    ap.add_argument("--imgsz", type=int, default=640)
    ap.add_argument("--workspace", default="e2e-demo-workspace")
    args = ap.parse_args()

    c = httpx.Client(base_url=args.api, headers={"X-Workspace": args.workspace}, timeout=300)
    specs = []
    coco_ids = []
    for spec in args.classes:
        cid, words = spec.split(":", 1)
        w = [x.strip() for x in words.split(",") if x.strip()]
        specs.append({"name": w[0], "prompts": w[1:]})
        coco_ids.append(int(cid))

    def wait(job_id: str) -> dict:
        while True:
            j = c.get(f"/api/jobs/{job_id}").json()
            print(f"  [{j['kind']}] {j['status']} {j['progress']:.0%} {j['message']}", flush=True)
            if j["status"] in ("succeeded", "failed", "cancelled"):
                return j
            time.sleep(10)

    p = c.post("/api/projects", json={"name": "E2E demo", "classes": specs}).json()
    pid = p["id"]
    class_id = {coco: p["classes"][i]["id"] for i, coco in enumerate(coco_ids)}
    imgs = sorted((args.data / "images" / args.split).glob("*.jpg"))
    stem_of = {}
    for i in range(0, len(imgs), 16):
        files = [("files", (x.name, x.read_bytes(), "image/jpeg")) for x in imgs[i : i + 16]]
        for it in c.post(f"/api/projects/{pid}/images", files=files).json()["created"]:
            stem_of[it["id"]] = Path(it["filename"]).stem
    print(f"project {pid}: uploaded {len(stem_of)} images")

    print(
        "label:",
        wait(c.post(f"/api/projects/{pid}/label", json={"scope": "new", "preset": args.preset}).json()["id"])["result"],
    )

    def truth(stem: str) -> list[dict]:
        out, f = [], args.data / "labels" / args.split / f"{stem}.txt"
        if f.exists():
            for line in f.read_text().splitlines():
                if line.strip():
                    k, x, y, w, h = map(float, line.split()[:5])
                    if int(k) in class_id:
                        out.append(
                            {
                                "class_id": class_id[int(k)],
                                "x1": max(0, x - w / 2),
                                "y1": max(0, y - h / 2),
                                "x2": min(1, x + w / 2),
                                "y2": min(1, y + h / 2),
                            }
                        )
        return out

    n = 0
    while q := c.get(f"/api/projects/{pid}/review/queue", params={"limit": 50}).json():
        for it in q:
            c.put(f"/api/images/{it['id']}/annotations", json={"boxes": truth(stem_of[it["id"]])})
            n += 1
    print(f"simulated reviews: {n}")
    print("quality:", json.dumps(c.get(f"/api/projects/{pid}/quality").json(), indent=1))

    j = wait(c.post(f"/api/projects/{pid}/train", json={"budget": args.budget, "imgsz": args.imgsz}).json()["id"])
    if j["status"] != "succeeded":
        raise SystemExit(j["error"])
    model = c.get(f"/api/projects/{pid}/models").json()[0]
    print("report:", json.dumps(model["report"], indent=1))


if __name__ == "__main__":
    main()
