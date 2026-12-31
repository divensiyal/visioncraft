from pathlib import Path

import numpy as np
import pytest

from app.core.boxes import greedy_match, hflip, iou_matrix
from app.core.consensus import fuse
from app.core.metrics import evaluate, label_agreement, wilson_interval
from app.core.teachers import PRESETS, plan_voters


# ---------------------------------------------------------------- boxes
def test_iou_basic():
    a = [[0, 0, 0.5, 0.5]]
    b = [[0, 0, 0.5, 0.5], [0.25, 0.25, 0.75, 0.75], [0.6, 0.6, 1, 1]]
    iou = iou_matrix(a, b)[0]
    assert iou[0] == pytest.approx(1.0)
    assert iou[1] == pytest.approx(0.0625 / (0.25 + 0.25 - 0.0625))
    assert iou[2] == 0.0


def test_iou_empty():
    assert iou_matrix([], [[0, 0, 1, 1]]).shape == (0, 1)


def test_hflip_roundtrip():
    b = np.array([[0.1, 0.2, 0.3, 0.9]])
    assert np.allclose(hflip(b), [[0.7, 0.2, 0.9, 0.9]])
    assert np.allclose(hflip(hflip(b)), b)


def test_greedy_match_prefers_highest_iou():
    iou = np.array([[0.9, 0.6], [0.7, 0.0]])
    assert sorted(greedy_match(iou, 0.5)) == [(0, 0)]  # row 1's only option is taken
    assert greedy_match(np.zeros((2, 2)), 0.5) == []


# ---------------------------------------------------------------- consensus
def _votes(dets, n_voters, voter_classes=None):
    v = {"voters": [f"v{i}" for i in range(n_voters)], "detections": dets}
    if voter_classes is not None:
        v["voter_classes"] = voter_classes
    return v


def test_full_agreement_is_accepted():
    box = [0.1, 0.1, 0.4, 0.5]
    dets = [[v, 0, *box, 0.8] for v in range(3)]
    r = fuse(_votes(dets, 3), n_classes=1)
    assert r.status == "auto_accepted"
    assert len(r.accepted) == 1
    b = r.accepted[0]
    assert b.votes == 3 and b.support == pytest.approx(1.0)
    assert b.conf == pytest.approx(0.8)


def test_single_voter_of_three_is_uncertain_or_rejected():
    dets = [[0, 0, 0.1, 0.1, 0.4, 0.5, 0.9]]
    r = fuse(_votes(dets, 3), n_classes=1, accept_threshold=0.55, reject_threshold=0.2)
    # 0.9 / 3 = 0.3 -> inside the review band
    assert r.status == "needs_review"
    assert r.boxes[0].decision == "uncertain"
    assert r.uncertainty > 0


def test_weak_box_is_rejected():
    dets = [[0, 0, 0.1, 0.1, 0.4, 0.5, 0.3]]
    r = fuse(_votes(dets, 3), n_classes=1)
    assert r.boxes[0].decision == "reject"
    assert r.status == "auto_accepted"
    assert r.as_dict()["boxes"] == []  # rejected boxes are hidden


def test_localisation_disagreement_lowers_confidence():
    tight = [[v, 0, 0.1, 0.1, 0.4, 0.5, 0.8] for v in range(2)]
    loose = [[0, 0, 0.1, 0.1, 0.4, 0.5, 0.8], [1, 0, 0.13, 0.15, 0.45, 0.55, 0.8]]
    a = fuse(_votes(tight, 2), 1).boxes[0]
    b = fuse(_votes(loose, 2), 1).boxes[0]
    assert b.votes == 2
    assert b.loc_agreement < a.loc_agreement
    assert b.conf < a.conf


def test_voter_cannot_vote_twice_for_same_object():
    dets = [[0, 0, 0.1, 0.1, 0.4, 0.5, 0.9], [0, 0, 0.11, 0.1, 0.41, 0.5, 0.85]]
    r = fuse(_votes(dets, 2), 1)
    assert len(r.boxes) == 2  # duplicates from one voter don't inflate agreement
    assert all(b.votes == 1 for b in r.boxes)


def test_separate_objects_stay_separate():
    dets = [[v, 0, 0.0, 0.0, 0.2, 0.2, 0.9] for v in range(2)] + [[v, 0, 0.6, 0.6, 0.9, 0.9, 0.9] for v in range(2)]
    r = fuse(_votes(dets, 2), 1)
    assert len(r.accepted) == 2


def test_voter_classes_denominator():
    # voter 1 was only asked about class 1, so class 0 has 1 applicable voter
    dets = [[0, 0, 0.1, 0.1, 0.4, 0.5, 0.7]]
    r = fuse(_votes(dets, 2, voter_classes=[[0, 1], [1]]), n_classes=2)
    assert r.boxes[0].support == pytest.approx(1.0)
    assert r.boxes[0].decision == "accept"


def test_class_conflict_flags_review():
    box = [0.1, 0.1, 0.4, 0.5]
    dets = [[0, 0, *box, 0.7], [1, 1, *box, 0.65]]
    r = fuse(_votes(dets, 2, voter_classes=[[0, 1], [0, 1]]), n_classes=2, accept_threshold=0.3)
    assert r.status == "needs_review"
    assert {b.reason for b in r.uncertain} == {"class conflict"}


def test_class_conflict_dominant_wins():
    box = [0.1, 0.1, 0.4, 0.5]
    dets = [[0, 0, *box, 0.9], [1, 1, *box, 0.3]]
    r = fuse(_votes(dets, 2, voter_classes=[[0, 1], [0, 1]]), n_classes=2, accept_threshold=0.3, reject_threshold=0.1)
    assert [b.cls for b in r.accepted] == [0]


def test_empty_votes():
    r = fuse(_votes([], 2), 1)
    assert r.boxes == [] and r.status == "auto_accepted" and r.uncertainty == 0


# ---------------------------------------------------------------- metrics
def test_perfect_predictions_score_one():
    gts = [[(0, 0.1, 0.1, 0.4, 0.4)], [(0, 0.5, 0.5, 0.9, 0.9), (1, 0.1, 0.1, 0.2, 0.2)]]
    preds = [[(*g, 0.9) for g in img] for img in gts]
    m = evaluate(preds, gts, n_classes=2)
    assert m["map50"] == pytest.approx(1.0)
    assert m["map50_95"] == pytest.approx(1.0)
    assert m["precision"] == 1.0 and m["recall"] == 1.0


def test_false_positive_with_higher_score_hurts_ap():
    gts = [[(0, 0.1, 0.1, 0.4, 0.4)]]
    good = [[(0, 0.1, 0.1, 0.4, 0.4, 0.5)]]
    bad = [[(0, 0.1, 0.1, 0.4, 0.4, 0.5), (0, 0.6, 0.6, 0.9, 0.9, 0.9)]]
    assert evaluate(good, gts, 1)["map50"] > evaluate(bad, gts, 1)["map50"]


def test_missed_object_halves_recall():
    gts = [[(0, 0.1, 0.1, 0.4, 0.4), (0, 0.6, 0.6, 0.9, 0.9)]]
    preds = [[(0, 0.1, 0.1, 0.4, 0.4, 0.9)]]
    m = evaluate(preds, gts, 1)
    assert m["recall"] == pytest.approx(0.5)
    assert m["map50"] == pytest.approx(0.5, abs=0.02)


def test_classes_without_gt_are_skipped():
    gts = [[(0, 0.1, 0.1, 0.4, 0.4)]]
    preds = [[(0, 0.1, 0.1, 0.4, 0.4, 0.9)]]
    m = evaluate(preds, gts, n_classes=3)
    assert m["map50"] == pytest.approx(1.0)
    assert set(m["per_class"]) == {0}


def test_label_agreement():
    final = [[(0, 0.1, 0.1, 0.4, 0.4), (0, 0.6, 0.6, 0.9, 0.9)]]
    proposed = [[(0, 0.1, 0.1, 0.4, 0.4), (1, 0.6, 0.6, 0.9, 0.9), (0, 0.0, 0.8, 0.1, 0.9)]]
    a = label_agreement(proposed, final)
    assert a["kept"] == 1 and a["removed_or_moved"] == 2 and a["added"] == 1
    assert a["precision"] == pytest.approx(1 / 3)
    assert a["recall"] == pytest.approx(0.5)


def test_wilson_interval():
    lo, hi = wilson_interval(95, 100)
    assert lo < 0.95 < hi and lo > 0.85 and hi < 1.0
    assert wilson_interval(0, 0) == (0.0, 1.0)


# ---------------------------------------------------------------- trainer (Ultralytics stubbed out)
@pytest.mark.parametrize("n_val, expect_weights, expect_patience", [(3, "last.pt", 61), (12, "best.pt", 15)])
def test_small_validation_sets_train_to_the_end(tmp_path, monkeypatch, n_val, expect_weights, expect_patience):
    """With a handful of validation images the "best" epoch is noise: train the full
    schedule and keep the last epoch instead."""
    import sys
    import types

    from app.core.trainer import train_student

    calls = {}

    class FakeYOLO:
        def __init__(self, weights):
            calls.setdefault("loaded", []).append(Path(weights).name)

        def add_callback(self, *a):
            pass

        def train(self, **kw):
            calls["train"] = kw
            w = Path(kw["project"]) / "run" / "weights"
            w.mkdir(parents=True, exist_ok=True)
            (w / "best.pt").write_bytes(b"best")
            (w / "last.pt").write_bytes(b"last")

        def val(self, **kw):
            return types.SimpleNamespace(box=types.SimpleNamespace(map50=0.5, map=0.3, mp=0.6, mr=0.4))

        def export(self, **kw):
            p = tmp_path / "exported.onnx"
            p.write_bytes(b"onnx")
            return str(p)

    monkeypatch.setitem(sys.modules, "ultralytics", types.SimpleNamespace(YOLO=FakeYOLO))
    ds = tmp_path / "ds"
    (ds / "images" / "val").mkdir(parents=True)
    for i in range(n_val):
        (ds / "images" / "val" / f"{i}.jpg").write_bytes(b"x")
    (ds / "data.yaml").write_text("names: {0: ball}\n")

    out = train_student(ds / "data.yaml", tmp_path / "out", epochs=60, device="cpu")
    assert calls["train"]["patience"] == expect_patience
    assert calls["loaded"][-1] == expect_weights
    assert (tmp_path / "out" / "model.pt").read_bytes() == expect_weights.split(".")[0].encode()
    assert out["kept"] == ("last epoch" if n_val < 10 else "best epoch")


def _closeup_votes(dets):
    """Three normal voters, then two close-up ones (numbers 3 and 4)."""
    v = _votes(dets, 5, voter_classes=[[0]] * 5)
    v["voter_specs"] = [{"closeup": False}] * 3 + [{"closeup": True}] * 2
    return v


def test_closeup_voters_find_big_objects_the_others_missed():
    big = [0.1, 0.1, 0.9, 0.9]
    r = fuse(_closeup_votes([[3, 0, *big, 0.6], [4, 0, *big, 0.7]]), 1, 0.35)
    assert [b.decision for b in r.boxes] == ["accept"] and r.boxes[0].support == 1.0
    # one of the two alone is only a guess
    r = fuse(_closeup_votes([[3, 0, *big, 0.6]]), 1, 0.35)
    assert r.status == "needs_review"


def test_closeup_voters_have_no_say_about_small_objects():
    small = [0.4, 0.4, 0.5, 0.5]
    seen = [[v, 0, *small, 0.6] for v in range(3)]
    with_them, without = fuse(_closeup_votes(seen), 1, 0.35), fuse(_votes(seen, 3), 1, 0.35)
    assert with_them.boxes[0].conf == without.boxes[0].conf  # their silence costs nothing
    assert not fuse(_closeup_votes([[3, 0, *small, 0.9], [4, 0, *small, 0.9]]), 1, 0.35).boxes


def test_an_object_seen_by_both_panels_is_one_box_with_the_better_confidence():
    big = [0.1, 0.1, 0.9, 0.9]
    dets = [[v, 0, *big, 0.3] for v in range(3)] + [[v, 0, *big, 0.8] for v in (3, 4)]
    r = fuse(_closeup_votes(dets), 1, 0.35)
    assert len(r.boxes) == 1 and abs(r.boxes[0].conf - 0.8) < 1e-6


def test_every_preset_takes_a_closeup_look():
    for name in PRESETS:
        voters, _, applicable = plan_voters(name, [["ball"], ["net"]])
        assert sum(v.closeup for v in voters) == 2
        assert all(a == [0, 1] for v, a in zip(voters, applicable, strict=True) if v.closeup)
