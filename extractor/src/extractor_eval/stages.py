"""
Stage-by-stage evaluation of whimsync's parsing pipeline (the "waterfall").

Each (case, tier) result is broken down along the pipeline's own steps, so a
regression can be pinned to the step that caused it and each step can be tested
and fixed in order:

1. complexity: per-page classifier reasons and signals (complexity.py)
2. plan: the text engine each page is planned for (router.py policy)
3. figures: figure/image extraction and dedupe
4. lanes: lane resolution and per-document cost guards
5. digital: the native PyMuPDF lane and its short-output re-route
6. paid: the paid lanes (LlamaParse, full-page VLM, batched figure VLM)
7. fallbacks: second passes and the digital safety net
8. merge: page assembly and link injection (final Markdown quality)

Everything comes from the artifacts whimsync already writes (trace.json and
result.json's strategy_metadata); nothing here imports whimsync. A step whose data
is missing from the artifacts (an older extractor, or the max tier for balanced-only
steps) is reported as not measured, never as zero.
"""

from __future__ import annotations

import json
import os
from collections import Counter, defaultdict
from statistics import fmean

from .dataset import Case

STAGES = [
    ("complexity", "1. Per-page complexity", "Classifier reasons and signals per page"),
    ("plan", "2. Routing plan", "Text engine each page is planned for"),
    ("figures", "3. Figure extraction", "Images/figures found, filtered and deduped"),
    ("lanes", "4. Lanes & cost guards", "Planned engine vs the lane a page ended in"),
    ("digital", "5. Digital lane", "Native extraction and short-output re-routes"),
    ("paid", "6. Paid lanes", "LlamaParse, full-page VLM and figure descriptions"),
    ("fallbacks", "7. Fallbacks", "VLM second pass and the digital safety net"),
    ("merge", "8. Merge & links", "Final Markdown: order, structure, links"),
]

# whimsync parsing/router.py at fbb73a7. Higher engine wins when reasons combine.
ENGINE_RANK = {"none": 0, "pymupdf": 1, "llamaparse": 2}
DEFAULT_REASON_POLICY = {
    "empty": "none",
    "garbled": "llamaparse",
    "scanned": "llamaparse",
    "no-text": "llamaparse",
    "sparse-vector": "llamaparse",
    "sparse-raster": "pymupdf",
    "sparse-text": "llamaparse",
    "vector-graphic": "llamaparse",
    "dense-vector-table": "llamaparse",
    "vector-table": "pymupdf",
    "embedded-images": "pymupdf",
}
UNKNOWN_REASON_ENGINE = "llamaparse"
# Pages whose text came from a paid engine.
PAID_ROUTES = {"vlm", "llamaparse"}

SIGNAL_KEYS = ("text_coverage", "image_coverage", "raster_coverage", "vg_coverage", "text_length")
MERGE_METRICS = (
    "reading_order",
    "heading_sequence",
    "markdown_valid",
    "empty_output",
    "link_precision",
    "link_recall",
    "link_target_recall",
)
LANE_QUALITY = ("text_similarity", "table_cell_accuracy", "judge_overall")


def reason_policy(overrides_json: str | None = None) -> dict[str, str]:
    """The default policy with PARSE_ROUTE_POLICY overrides, as whimsync merges them."""
    policy = dict(DEFAULT_REASON_POLICY)
    if not overrides_json or not overrides_json.strip():
        return policy
    try:
        overrides = json.loads(overrides_json)
    except json.JSONDecodeError:
        return policy
    for reason, spec in (overrides or {}).items():
        engine = spec if isinstance(spec, str) else (spec or {}).get("text_engine")
        if isinstance(engine, str) and engine.lower() in ENGINE_RANK:
            policy[reason] = engine.lower()
    return policy


def plan_engine(complexity: dict | None, policy: dict[str, str]) -> str | None:
    """The text engine whimsync's planner picks for one page (router.plan_page)."""
    if complexity is None:
        return None
    reasons = complexity.get("reasons") or []
    if complexity.get("is_empty") or "empty" in reasons:
        return "none"
    engine = "pymupdf"
    for reason in reasons:
        candidate = policy.get(reason, UNKNOWN_REASON_ENGINE)
        if ENGINE_RANK[candidate] > ENGINE_RANK[engine]:
            engine = candidate
    return engine


def _mean(values) -> float | None:
    values = [v for v in values if v is not None]
    return fmean(values) if values else None


def _ratio(num: int, den: int) -> float | None:
    return num / den if den else None


# ---- per (case, tier) ------------------------------------------------------------


def case_stages(
    case: Case,
    tier: str,
    trace: dict | None,
    result: dict | None,
    units: list[dict],
    route_policy: str | None = None,
) -> dict:
    """Raw per-stage facts for one (case, tier); `aggregate` turns them into rates."""
    result = result or {}
    meta = result.get("strategy_metadata") or {}
    pages = (trace or {}).get("pages") or []
    policy = reason_policy(
        route_policy if route_policy is not None else os.environ.get("PARSE_ROUTE_POLICY")
    )
    balanced = tier == "balanced"
    degraded = {p + 1 for p in meta.get("cost_guard_degraded_pages") or []}
    lp_failed = {p + 1 for p in meta.get("llamaparse_failed_pages") or []}

    page_rows = []
    for page in pages:
        n = page["page_number"]
        label = case.page_labels.get(str(n))
        complexity = page.get("complexity")
        planned = plan_engine(complexity, policy) if balanced else None
        route = page.get("route") or "empty"
        page_rows.append(
            {
                "page": n,
                "reasons": (complexity or {}).get("reasons", []),
                "expected_reasons": sorted(label.expected_classifier_reasons) if label else [],
                "signals": {k: (complexity or {}).get(k) for k in SIGNAL_KEYS},
                "expected_route": label.expected_route if label else None,
                "planned": planned,
                "route": route,
                "degraded": n in degraded,
                "llamaparse_failed": n in lp_failed,
                "vlm_failed": bool(page.get("vlm_failed")),
                "figures_sent": page.get("figures_sent") or 0,
                "images_enriched": page.get("embedded_images_enriched") or 0,
                "tags": label.tags if label else [],
            }
        )

    # Unit quality by the route of its pages (a unit is one lane when all its pages are).
    by_page = {r["page"]: r["route"] for r in page_rows}
    lane_units: dict[str, list[dict]] = defaultdict(list)
    for unit in units:
        routes = {by_page.get(p) for p in unit["pages"]}
        lane_units[routes.pop() if len(routes) == 1 else "mixed"].append(unit["metrics"])

    return {
        "case": case.id,
        "tier": tier,
        "measured": bool(pages),
        "policy": policy,
        "pages": page_rows,
        "figures": {
            k: meta.get(k)
            for k in (
                "crops_total",
                "crops_sent",
                "crops_described",
                "crops_cached",
                "crops_duplicate",
                "crops_decorative",
                "crops_filtered",
                "crop_bytes",
                "est_image_tokens",
                "cost_guard_skipped_crops",
            )
            if k in meta
        },
        "llamaparse": {
            "enabled": meta.get("llamaparse_enabled"),
            "pages": meta.get("llamaparse_pages"),
            "cached_pages": meta.get("llamaparse_cached_pages"),
            "failed_pages": len(lp_failed),
            "jobs": meta.get("llamaparse_jobs"),
        },
        "lane_quality": {
            lane: {k: _mean(m.get(k) for m in ms) for k in LANE_QUALITY} | {"units": len(ms)}
            for lane, ms in lane_units.items()
        },
        "merge": {k: _mean(u["metrics"].get(k) for u in units) for k in MERGE_METRICS},
    }


# ---- aggregation over cases --------------------------------------------------------


def _complexity(rows: list[dict]) -> dict:
    labelled = [r for r in rows if r["expected_reasons"]]
    counts: dict[str, Counter] = defaultdict(Counter)
    confusions: Counter = Counter()
    misses = []
    for r in labelled:
        exp, got = set(r["expected_reasons"]), set(r["reasons"])
        for reason in exp | got:
            counts[reason][
                "tp" if reason in exp and reason in got else "fn" if reason in exp else "fp"
            ] += 1
        if exp != got:
            confusions[
                (", ".join(sorted(exp)) or "(clean)", ", ".join(sorted(got)) or "(clean)")
            ] += 1
            misses.append(
                {
                    k: r[k]
                    for k in ("case", "page", "expected_reasons", "reasons", "signals", "tags")
                }
            )
    per_reason = {}
    for reason, c in sorted(counts.items()):
        p = _ratio(c["tp"], c["tp"] + c["fp"])
        rec = _ratio(c["tp"], c["tp"] + c["fn"])
        per_reason[reason] = {
            **{k: c[k] for k in ("tp", "fp", "fn")},
            "precision": p,
            "recall": rec,
            "f1": 2 * p * rec / (p + rec)
            if p and rec
            else (0.0 if p is not None and rec is not None else None),
        }
    return {
        "pages": len(rows),
        "labelled_pages": len(labelled),
        "exact_match": _ratio(
            sum(set(r["expected_reasons"]) == set(r["reasons"]) for r in labelled), len(labelled)
        ),
        "per_reason": per_reason,
        "confusions": [
            {"expected": e, "got": g, "pages": n} for (e, g), n in confusions.most_common()
        ],
        "misses": misses,
        "reasons_seen": dict(Counter(x for r in rows for x in r["reasons"] or ["(clean)"])),
    }


def _plan(rows: list[dict]) -> dict:
    rows = [r for r in rows if r["planned"] is not None]
    if not rows:
        return {"measured": False}
    scored = [r for r in rows if r["expected_route"] in ("vlm_required", "native_acceptable")]
    out = Counter()
    wrong = []
    for r in scored:
        paid = r["planned"] == "llamaparse"
        if r["expected_route"] == "vlm_required":
            outcome = "correct" if paid else "false_native"
        else:
            outcome = "false_paid" if paid else "correct"
        out[outcome] += 1
        if outcome != "correct":
            wrong.append(
                {k: r[k] for k in ("case", "page", "expected_route", "planned", "reasons", "tags")}
            )
    return {
        "measured": True,
        "planned": dict(Counter(r["planned"] for r in rows)),
        "scored_pages": len(scored),
        "accuracy": _ratio(out["correct"], len(scored)),
        "false_native": out["false_native"],
        "false_paid": out["false_paid"],
        "wrong": wrong,
    }


_FINAL_FOR_PLAN = {"none": {"empty"}, "pymupdf": {"native"}, "llamaparse": {"llamaparse"}}


def _lanes(rows: list[dict]) -> dict:
    rows = [r for r in rows if r["planned"] is not None]
    if not rows:
        return {"measured": False}
    matrix: dict[str, Counter] = defaultdict(Counter)
    drift = []
    for r in rows:
        matrix[r["planned"]][r["route"]] += 1
        if r["route"] not in _FINAL_FOR_PLAN[r["planned"]]:
            if r["degraded"]:
                cause = "cost guard"
            elif r["planned"] == "llamaparse" and r["route"] == "vlm":
                cause = "LlamaParse failed or unavailable: VLM instead"
            elif r["planned"] == "pymupdf" and r["route"] in PAID_ROUTES:
                cause = "short digital output: re-routed"
            elif r["planned"] in ("llamaparse",) and r["route"] == "native":
                cause = "paid lane gave no text: digital safety net"
            else:
                cause = "other"
            drift.append({k: r[k] for k in ("case", "page", "planned", "route")} | {"cause": cause})
    return {
        "measured": True,
        "matrix": {k: dict(v) for k, v in matrix.items()},
        "kept_plan": _ratio(len(rows) - len(drift), len(rows)),
        "degraded_pages": sum(r["degraded"] for r in rows),
        "drift_by_cause": dict(Counter(d["cause"] for d in drift)),
        "drift": drift,
    }


def _sum_dicts(items: list[dict]) -> dict:
    out: dict = {}
    for d in items:
        for k, v in d.items():
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                out[k] = out.get(k, 0) + v
            elif isinstance(v, dict):
                out[k] = _sum_dicts([out.get(k, {}), v])
            elif isinstance(v, list):
                out[k] = out.get(k, 0) + len(v)
    return out


def _quality_by_lane(stages: list[dict]) -> dict:
    lanes: dict[str, list[tuple[dict, int]]] = defaultdict(list)
    for s in stages:
        for lane, q in s["lane_quality"].items():
            lanes[lane].append((q, q["units"]))
    out = {}
    for lane, items in sorted(lanes.items()):
        total = sum(n for _, n in items)
        row = {"units": total}
        for k in LANE_QUALITY:
            known = [(q[k], n) for q, n in items if q[k] is not None]
            weight = sum(n for _, n in known)
            row[k] = sum(v * n for v, n in known) / weight if weight else None
        out[lane] = row
    return out


def aggregate(stages: list[dict | None]) -> dict:
    """Per-stage results over every case of one tier."""
    stages = [s for s in stages if s and s.get("measured")]
    if not stages:
        return {"measured": False, "stages": STAGES}
    rows = [r | {"case": s.get("case")} for s in stages for r in s["pages"]]
    route_counts = Counter(r["route"] for r in rows)
    lanes = _lanes(rows)
    drift = lanes.get("drift_by_cause", {}) if lanes.get("measured") else {}
    lp = _sum_dicts([s["llamaparse"] for s in stages])
    quality = _quality_by_lane(stages)
    return {
        "measured": True,
        "stages": STAGES,
        # The reason -> engine policy the plan was rebuilt with.
        "policy": stages[0].get("policy") or reason_policy(""),
        "complexity": _complexity(rows),
        "plan": _plan(rows),
        "figures": {
            **_sum_dicts([s["figures"] for s in stages]),
            "pages_with_figures_sent": sum(r["figures_sent"] > 0 for r in rows),
            "images_enriched": sum(r["images_enriched"] for r in rows),
        },
        "lanes": lanes,
        "digital": {
            "pages": route_counts["native"],
            "rerouted_short_output": drift.get("short digital output: re-routed", 0),
            "quality": quality.get("native"),
        },
        "paid": {
            "llamaparse_pages": route_counts["llamaparse"],
            "vlm_pages": route_counts["vlm"],
            "llamaparse_cached_pages": lp.get("cached_pages"),
            "llamaparse_failed_pages": lp.get("failed_pages"),
            "vlm_failed_pages": sum(r["vlm_failed"] for r in rows),
            "quality": {k: quality.get(k) for k in ("llamaparse", "vlm") if k in quality},
        },
        "fallbacks": {
            "vlm_second_pass": drift.get("LlamaParse failed or unavailable: VLM instead", 0),
            "digital_safety_net": drift.get("paid lane gave no text: digital safety net", 0),
            "cost_guard": drift.get("cost guard", 0),
        },
        "merge": {k: _mean(s["merge"].get(k) for s in stages) for k in MERGE_METRICS},
        "quality_by_lane": quality,
    }


def headline(summary: dict) -> dict:
    """One comparable number per stage, for the metric catalog and comparisons."""
    if not summary.get("measured"):
        return {}
    plan = summary["plan"]
    lanes = summary["lanes"]
    fallbacks = summary["fallbacks"]
    pages = summary["complexity"]["pages"]
    return {
        "classifier_exact_match": summary["complexity"]["exact_match"],
        "plan_accuracy": plan.get("accuracy"),
        "lane_kept_plan": lanes.get("kept_plan"),
        "fallback_page_ratio": (
            (fallbacks["vlm_second_pass"] + fallbacks["digital_safety_net"]) / pages
            if lanes.get("measured") and pages
            else None
        ),
    }


def strip(summary: dict) -> list[dict]:
    """One 0-1 health value per step (None = not measured or nothing to score).

    This is what the UI's control strip shades. Figures have no gold labels, so step 3
    reports counts only and never gets a score.
    """
    measured = bool(summary.get("measured"))
    values: dict[str, float | None] = {}
    if measured:
        values["complexity"] = summary["complexity"].get("exact_match")
        values["plan"] = summary["plan"].get("accuracy")
        values["lanes"] = summary["lanes"].get("kept_plan")
        values["digital"] = (summary["digital"].get("quality") or {}).get("text_similarity")
        paid = [
            (q["text_similarity"], q["units"])
            for q in (summary["paid"].get("quality") or {}).values()
            if q and q.get("text_similarity") is not None
        ]
        weight = sum(n for _, n in paid)
        values["paid"] = sum(v * n for v, n in paid) / weight if weight else None
        ratio = headline(summary).get("fallback_page_ratio")
        values["fallbacks"] = 1 - ratio if ratio is not None else None
        merge = summary["merge"]
        values["merge"] = _mean(
            merge.get(k)
            for k in ("reading_order", "heading_sequence", "markdown_valid", "link_recall")
        )
    return [{"id": sid, "title": title, "value": values.get(sid)} for sid, title, _ in STAGES]
