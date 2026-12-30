"""Open-vocabulary *teachers* that produce raw votes.

A voter = (teacher weights, image size, horizontal flip, prompt variant). Running the
same image through several diverse voters and measuring how much they agree is what
lets VisionCraft tell trustworthy auto-labels from doubtful ones.

*Close-up* voters look at a shrunken copy of the image. The teacher often misses an object
that fills most of the frame and finds it once the image is smaller. They are only asked
about big objects and are counted separately (see ``consensus.fuse``), because at that size
small objects are invisible and their silence would count against correct boxes.

This module imports torch/ultralytics lazily so the API can run without them when a
remote (Modal) worker does the heavy lifting.
"""

from __future__ import annotations

import time
from collections.abc import Callable, Iterable
from dataclasses import asdict, dataclass
from pathlib import Path

import numpy as np

from .boxes import hflip


@dataclass(frozen=True)
class VoterSpec:
    model: str  # "small" | "large" (resolved to weights via settings)
    imgsz: int = 640
    flip: bool = False
    prompt_variant: int = 0  # 0 = primary prompt; k = k-th extra prompt
    closeup: bool = False  # only asked about objects that fill much of the frame

    @property
    def name(self) -> str:
        v = f"p{self.prompt_variant}"
        return f"{self.model}@{self.imgsz}{'+flip' if self.flip else ''}/{v}"


# Two small passes cost about as much as a third of a normal one.
CLOSEUP = [VoterSpec("small", imgsz=320, closeup=True), VoterSpec("small", imgsz=224, closeup=True)]

PRESETS: dict[str, list[VoterSpec]] = {
    # 1 pass: quickest, no agreement signal beyond the raw score.
    "fast": [VoterSpec("small"), *CLOSEUP],
    # 3 passes: original, mirrored, larger scale with the 2nd prompt if one exists.
    "balanced": [
        VoterSpec("small"),
        VoterSpec("small", flip=True),
        VoterSpec("small", imgsz=800, prompt_variant=1),
        *CLOSEUP,
    ],
    # 5 passes incl. a second, larger teacher for model diversity.
    "thorough": [
        VoterSpec("small"),
        VoterSpec("small", flip=True),
        VoterSpec("small", imgsz=800, prompt_variant=1),
        VoterSpec("large"),
        VoterSpec("large", flip=True, prompt_variant=1),
        *CLOSEUP,
    ],
}

# Each preset also gets the two small close-up passes.
PRESET_INFO = {
    "fast": "1 teacher pass per image. Fastest; review queue relies on raw scores.",
    "balanced": "3 diverse passes (flip + multi-scale + synonym prompts). Recommended.",
    "thorough": "5 passes across two teacher sizes. Best label quality, ~3x slower.",
}


def plan_voters(
    preset: str, class_prompts: list[list[str]]
) -> tuple[list[VoterSpec], list[list[str]], list[list[int]]]:
    """Resolve a preset against the project's classes.

    Returns (voters, prompts_per_voter, applicable_classes_per_voter). Every voter
    prompts *all* classes (so classes compete for each box), but its votes only count
    for classes where it is a genuinely different view - a voter that would be an exact
    duplicate of an earlier one for some class is marked not applicable there.
    """
    specs = PRESETS.get(preset, PRESETS["balanced"])
    voters, prompts_per_voter, applicable = [], [], []
    seen: set[tuple] = set()
    for spec in specs:
        prompts, app = [], []
        for ci, plist in enumerate(class_prompts):
            plist = [p for p in plist if p.strip()] or [f"class {ci}"]
            text = plist[spec.prompt_variant] if spec.prompt_variant < len(plist) else plist[0]
            prompts.append(text)
            sig = (ci, spec.model, spec.imgsz, spec.flip, text)
            if sig not in seen:
                seen.add(sig)
                app.append(ci)
        if app:
            voters.append(spec)
            prompts_per_voter.append(prompts)
            applicable.append(app)
    return voters, prompts_per_voter, applicable


class YOLOETeacher:
    """Text-prompted YOLOE-26 teacher with prompt-embedding caching."""

    def __init__(self, weights_small: str, weights_large: str, device: str = ""):
        self.weights = {"small": weights_small, "large": weights_large}
        self.device = device or _auto_device()
        self._models: dict[str, object] = {}
        self._active_prompts: dict[str, tuple] = {}
        self._pe_cache: dict[tuple, object] = {}  # (model, prompts) -> text embeddings

    def _model(self, key: str):
        if key not in self._models:
            from ultralytics import YOLOE

            self._models[key] = YOLOE(self.weights[key])
        return self._models[key]

    def _set_prompts(self, key: str, prompts: list[str]):
        model = self._model(key)
        t = tuple(prompts)
        if self._active_prompts.get(key) != t:
            # Encoding prompts with the text model is the slow part; voters alternate
            # between prompt sets, so cache the embeddings and just swap them in.
            if (key, t) not in self._pe_cache:
                self._pe_cache[(key, t)] = model.get_text_pe(list(prompts))
            model.set_classes(list(prompts), self._pe_cache[(key, t)])
            self._active_prompts[key] = t
        return model

    def predict(self, img: np.ndarray, spec: VoterSpec, prompts: list[str], conf: float = 0.05):
        """Run one voter on an RGB uint8 image. Returns (N, 6): cls, x1, y1, x2, y2, score."""
        model = self._set_prompts(spec.model, prompts)
        src = img[:, ::-1] if spec.flip else img
        # ultralytics expects BGR numpy arrays
        res = model.predict(
            np.ascontiguousarray(src[..., ::-1]),
            imgsz=spec.imgsz,
            conf=conf,
            device=self.device,
            verbose=False,
            max_det=100,
        )[0]
        b = res.boxes
        if b is None or len(b) == 0:
            return np.zeros((0, 6))
        xyxyn = b.xyxyn.cpu().numpy().astype(np.float64)
        if spec.flip:
            xyxyn = hflip(xyxyn)
        cls = b.cls.cpu().numpy().astype(np.float64)[:, None]
        score = b.conf.cpu().numpy().astype(np.float64)[:, None]
        return np.concatenate([cls, np.clip(xyxyn, 0, 1), score], axis=1)


def label_images(
    teacher: YOLOETeacher,
    images: Iterable[tuple[str, Path | np.ndarray]],
    class_prompts: list[list[str]],
    preset: str = "balanced",
    on_result: Callable[[str, dict], None] | None = None,
) -> dict[str, dict]:
    """Run every voter over every image and return raw votes keyed by image id.

    Votes format (class indices refer to ``class_prompts`` order)::

        {"voters": [...names], "voter_classes": [[...]], "detections": [[voter, cls, x1, y1, x2, y2, score]],
         "latency_ms": {"total": float, "per_pass": float}}
    """
    voters, prompts_per_voter, applicable = plan_voters(preset, class_prompts)
    out: dict[str, dict] = {}
    for image_id, src in images:
        img = load_rgb(src) if not isinstance(src, np.ndarray) else src
        dets: list[list[float]] = []
        t0 = time.perf_counter()
        for vi, (spec, prompts, app) in enumerate(zip(voters, prompts_per_voter, applicable, strict=True)):
            app_set = set(app)
            for row in teacher.predict(img, spec, prompts):
                c = int(row[0])
                if c in app_set:
                    dets.append([vi, c, *[round(float(x), 5) for x in row[1:]]])
        total_ms = (time.perf_counter() - t0) * 1000
        votes = {
            "voters": [v.name for v in voters],
            "voter_specs": [asdict(v) for v in voters],
            "voter_classes": applicable,
            "detections": dets,
            "latency_ms": {"total": round(total_ms, 1), "per_pass": round(total_ms / max(len(voters), 1), 1)},
        }
        out[image_id] = votes
        if on_result:
            on_result(image_id, votes)
    return out


def load_rgb(path: Path | str) -> np.ndarray:
    from PIL import Image, ImageOps

    with Image.open(path) as im:
        im = ImageOps.exif_transpose(im).convert("RGB")
        return np.asarray(im)


def _auto_device() -> str:
    try:
        import torch

        if torch.cuda.is_available():
            return "0"
        if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
            return "mps"
    except Exception:  # pragma: no cover
        pass
    return "cpu"
