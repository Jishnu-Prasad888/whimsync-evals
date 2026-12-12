"""Judge issue counts (same rules as the UI's findings card) and the compare column."""

import json

from extractor_eval import compare, store

VERDICT = {
    "claims": [
        {"index": 0, "label": "matches", "expected": [0], "reason": ""},
        {"index": 1, "label": "compound", "expected": [1, 2], "reason": ""},
        {"index": 2, "label": "partial", "expected": [3], "reason": ""},
        {"index": 3, "label": "valid_extra", "expected": [], "reason": ""},
        {"index": 4, "label": "noise", "expected": [], "reason": ""},
        {"index": 5, "label": "unsupported", "expected": [], "reason": ""},
    ],
    "entities": [
        {"index": 0, "label": "matches", "reason": ""},
        {"index": 1, "label": "invalid", "reason": ""},
    ],
    "summary": "",
}


def test_issue_count_every_label():
    row = {"judge": {"synthetic": False, "verdict": VERDICT}}
    # compound, partial, noise, unsupported + 1 invalid triple + expected #4 missed
    assert compare.judge_issue_count(row, 5) == 6


def test_issue_count_states():
    assert compare.judge_issue_count({}, 3) is None  # judge off
    assert compare.judge_issue_count({"judge": {"error": "429", "verdict": None}}, 3) is None
    nothing = {"judge": {"synthetic": True, "verdict": {"claims": [], "entities": []}}}
    assert compare.judge_issue_count(nothing, 2) == 2  # every expected claim missed


def test_compare_has_judge_issues_column(tmp_path, monkeypatch):
    monkeypatch.setattr(store, "CLAIMS_RESULTS_DIR", tmp_path)
    monkeypatch.setattr(store, "RUNS_DIR", tmp_path / "none")
    episode = {"expected": {"claims": [{"content": str(i)} for i in range(5)]}}
    for stem, judge in (("a", {"synthetic": False, "verdict": VERDICT}), ("b", None)):
        row = {"episodeId": "s1", "run": 0, "metrics": {"claims": {"f1": 0.5}}}
        if judge:
            row["judge"] = judge
        data = {
            "kind": "claims",
            "label": stem,
            "timestamp": "20260601T000000Z",
            "episodes": {"s1": episode},
            "summary": {},
            "catalog": [],
            "results": [row],
        }
        (tmp_path / f"{stem}.json").write_text(json.dumps(data))
    result = compare.compare(["claims:a", "claims:b"])
    assert "judge_issues" in result["unit_metrics"]
    assert result["units"][0]["values"]["judge_issues"] == [6, None]
