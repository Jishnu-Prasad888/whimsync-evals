from extractor_eval import stages
from extractor_eval.dataset import Case, PageLabel


def _case(labels: dict) -> Case:
    return Case(
        id="c", pdf="cases/c/source.pdf", sha256="0" * 64, quality_mode="pages", page_labels=labels
    )


def _page(n, route, reasons, **extra):
    return {
        "page_number": n,
        "route": route,
        "complexity": {
            "reasons": reasons,
            "is_empty": route == "empty",
            "text_coverage": 0.3,
            "image_coverage": 0.0,
            "raster_coverage": 0.0,
            "vg_coverage": 0.0,
            "text_length": 900,
        },
        **extra,
    }


CASE = _case(
    {
        # classifier right, plan right, lane kept
        "1": PageLabel(expected_route="vlm_required", expected_classifier_reasons=["scanned"]),
        # classifier missed the chart: planned digital, lost the figure
        "2": PageLabel(
            expected_route="vlm_required", expected_classifier_reasons=["vector-graphic"]
        ),
        # clean page, right
        "3": PageLabel(expected_route="native_acceptable"),
        # planned LlamaParse, LlamaParse failed -> VLM second pass
        "4": PageLabel(expected_route="vlm_required", expected_classifier_reasons=["garbled"]),
        # planned LlamaParse, cost guard degraded it to digital
        "5": PageLabel(expected_route="either_acceptable"),
    }
)
TRACE = {
    "pages": [
        _page(1, "llamaparse", ["scanned"]),
        _page(2, "native", []),
        _page(3, "native", []),
        _page(4, "vlm", ["garbled"]),
        _page(5, "native", ["dense-vector-table"]),
    ]
}
RESULT = {
    "strategy_metadata": {
        "llamaparse_enabled": True,
        "llamaparse_pages": 1,
        "llamaparse_cached_pages": 0,
        "llamaparse_failed_pages": [3],  # 0-indexed: page 4
        "cost_guard_degraded_pages": [4],  # 0-indexed: page 5
        "crops_total": 6,
        "crops_sent": 3,
        "crops_duplicate": 2,
        "crops_filtered": {"too-small": 1},
    }
}
UNITS = [
    {"id": f"p00{n}", "pages": [n], "metrics": {"text_similarity": sim, "reading_order": 1.0}}
    for n, sim in [(1, 0.9), (2, 0.4), (3, 1.0), (4, 0.8), (5, 0.7)]
]


def _summary(tier="balanced"):
    return stages.aggregate([stages.case_stages(CASE, tier, TRACE, RESULT, UNITS, route_policy="")])


def test_plan_follows_whimsync_policy():
    policy = stages.reason_policy("")
    assert stages.plan_engine({"reasons": []}, policy) == "pymupdf"
    assert stages.plan_engine({"reasons": ["vector-table", "garbled"]}, policy) == "llamaparse"
    assert stages.plan_engine({"reasons": ["empty"], "is_empty": True}, policy) == "none"
    assert stages.plan_engine({"reasons": ["brand-new-reason"]}, policy) == "llamaparse"
    overridden = stages.reason_policy('{"vector-table": {"text_engine": "llamaparse"}}')
    assert stages.plan_engine({"reasons": ["vector-table"]}, overridden) == "llamaparse"


def test_stage1_complexity_per_reason_and_misses():
    c = _summary()["complexity"]
    assert c["labelled_pages"] == 3
    assert c["exact_match"] == 2 / 3
    assert c["per_reason"]["vector-graphic"] == {
        "tp": 0,
        "fp": 0,
        "fn": 1,
        "precision": None,
        "recall": 0.0,
        "f1": None,
    }
    assert c["per_reason"]["scanned"]["f1"] == 1.0
    assert c["confusions"] == [{"expected": "vector-graphic", "got": "(clean)", "pages": 1}]
    assert c["misses"][0]["page"] == 2
    assert c["misses"][0]["signals"]["text_length"] == 900


def test_stage2_plan_scored_against_labels():
    p = _summary()["plan"]
    assert p["planned"] == {"llamaparse": 3, "pymupdf": 2}
    assert p["scored_pages"] == 4
    assert p["false_native"] == 1  # page 2
    assert p["accuracy"] == 0.75


def test_stage4_lane_drift_has_causes():
    lanes = _summary()["lanes"]
    assert lanes["matrix"]["llamaparse"] == {"llamaparse": 1, "vlm": 1, "native": 1}
    assert lanes["drift_by_cause"] == {
        "LlamaParse failed or unavailable: VLM instead": 1,
        "cost guard": 1,
    }
    assert lanes["degraded_pages"] == 1


def test_stages_3_and_5_to_8():
    s = _summary()
    assert s["figures"]["crops_total"] == 6
    assert s["figures"]["crops_filtered"] == {"too-small": 1}
    assert s["digital"]["pages"] == 3
    assert s["paid"]["llamaparse_failed_pages"] == 1
    assert s["paid"]["quality"]["llamaparse"]["text_similarity"] == 0.9
    assert s["fallbacks"] == {"vlm_second_pass": 1, "digital_safety_net": 0, "cost_guard": 1}
    assert s["merge"]["reading_order"] == 1.0
    assert round(s["quality_by_lane"]["native"]["text_similarity"], 4) == 0.7


def test_max_tier_does_not_claim_balanced_steps():
    s = _summary("max")
    assert s["plan"] == {"measured": False}
    assert s["lanes"] == {"measured": False}
    assert s["complexity"]["labelled_pages"] == 3


def test_missing_trace_is_not_measured():
    assert stages.aggregate([stages.case_stages(CASE, "balanced", None, None, [])]) == {
        "measured": False,
        "stages": stages.STAGES,
    }


def test_headline_numbers():
    h = stages.headline(_summary())
    assert h["classifier_exact_match"] == 2 / 3
    assert h["plan_accuracy"] == 0.75
    assert h["lane_kept_plan"] == 3 / 5
    assert h["fallback_page_ratio"] == 1 / 5
    assert stages.headline(_summary("max"))["plan_accuracy"] is None


def test_strip_one_value_per_step():
    s = stages.strip(_summary())
    assert [x["id"] for x in s] == [sid for sid, _, _ in stages.STAGES]
    v = {x["id"]: x["value"] for x in s}
    assert v["plan"] == 0.75
    assert v["figures"] is None
    assert v["fallbacks"] == 0.8
    assert all(x["value"] is None for x in stages.strip({"measured": False}))
