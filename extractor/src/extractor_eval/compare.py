"""
Side-by-side comparison of runs (any number), shared by the CLI and the web UI.

Extractor runs compare column-wise: one column per (run, tier), so two tiers of one
run, one tier across runs, or everything at once all work. Each metric row carries a
verdict per column against the first (base) column. `consistency` lists every setting
that differs between columns (commit, image, models, prompts, render scale, dataset
and gold hashes): a score change should be explainable by one of them.

Claims runs compare one column per run using their embedded metric catalog.
"""

from . import costs, dreaming, stages, store
from . import metrics as catalog
from .config import read_json

UNIT_METRICS = (
    "text_similarity",
    "numeric_recall",
    "table_cell_accuracy",
    "heading_f1",
    "link_recall",
    "reading_order",
    "judge_overall",
)


def _flatten(prefix: str, value, out: dict) -> None:
    if isinstance(value, dict):
        for k, v in value.items():
            _flatten(f"{prefix}.{k}" if prefix else k, v, out)
    else:
        out[prefix] = value


def _differences(columns: list[dict]) -> list[dict]:
    flat = []
    for col in columns:
        out: dict = {}
        _flatten("", col["settings"], out)
        flat.append(out)
    keys = sorted({k for f in flat for k in f})
    return [
        {"key": k, "values": [f.get(k) for f in flat]}
        for k in keys
        if len({repr(f.get(k)) for f in flat}) > 1
    ]


def _extractor_columns(run_ids: list[str], tiers: list[str] | None, scope: str) -> list[dict]:
    columns = []
    for run_id in run_ids:
        run_dir = store.run_dir(run_id)
        run = read_json(run_dir / "run.json")
        summary = costs.load_summary(run_dir)
        name = store.meta(run_id)["name"]
        for tier, tier_summary in summary.items():
            if tiers and tier not in tiers:
                continue
            values = dict(tier_summary["metrics"])
            if scope == "verified":
                values.update(
                    tier_summary.get("metrics_verified")
                    or {
                        k: None
                        for k in values
                        if catalog.get(k).group in ("quality", "links", "judge")
                    }
                )
            scores = read_json(run_dir / f"tier-{tier}.json", []) or []
            columns.append(
                {
                    "run": run_id,
                    "name": name,
                    "tier": tier,
                    "label": f"{name} · {tier}",
                    "metrics": values,
                    "strip": stages.strip(tier_summary.get("stages") or {}),
                    "cases": sorted({s["case"] for s in scores}),
                    "units": {
                        f"{s['case']}/{u['id']}": {k: u["metrics"].get(k) for k in UNIT_METRICS}
                        | {"case": s["case"], "unit": u["id"], "gold_status": s["gold_status"]}
                        for s in scores
                        for u in s["units"]
                    },
                    "settings": {
                        "run": {
                            "image": run["image"],
                            "judge_model": run["config"].get("judge_model"),
                            "judge_prompt_version": run["config"].get("judge_prompt_version"),
                            "judge_temperature": run["config"].get("judge_temperature"),
                            "extraction": run["config"].get("extraction"),
                            "dataset_sha256": run["dataset"]["sha256"],
                        },
                        "parser": tier_summary.get("fingerprint", {}),
                        "inputs": run["dataset"]["cases"],
                    },
                }
            )
    return columns


def compare(run_ids: list[str], tiers: list[str] | None = None, scope: str = "all") -> dict:
    run_ids = [store.resolve(r) for r in run_ids]
    kinds = {store.kind_of(r) for r in run_ids}
    if len(kinds) > 1:
        raise ValueError("cannot compare extractor runs with claims runs")
    if kinds == {"claims"}:
        return _compare_claims(run_ids)

    columns = _extractor_columns(run_ids, tiers, scope)
    if not columns:
        raise ValueError("nothing to compare (no completed tiers in these runs)")
    keys = [
        m.key for m in catalog.CATALOG if any(c["metrics"].get(m.key) is not None for c in columns)
    ]
    rows = []
    for key in keys:
        values = [c["metrics"].get(key) for c in columns]
        rows.append(
            {
                "key": key,
                **catalog.get(key).to_json(),
                "values": values,
                "verdicts": [catalog.verdict(key, values[0], v) for v in values],
            }
        )
    unit_keys = sorted({k for c in columns for k in c["units"]})
    units = [
        {
            "key": k,
            "case": k.split("/", 1)[0],
            "unit": k.split("/", 1)[1],
            "values": {m: [c["units"].get(k, {}).get(m) for c in columns] for m in UNIT_METRICS},
        }
        for k in unit_keys
    ]
    return {
        "kind": "extractor",
        "scope": scope,
        "columns": [
            {k: c[k] for k in ("run", "name", "tier", "label", "strip", "cases")} for c in columns
        ],
        "rows": rows,
        "units": units,
        "unit_metrics": list(UNIT_METRICS),
        "consistency": _differences(columns),
    }


def _claims_verdict(spec: dict, base, other) -> str:
    if base is None or other is None:
        return "n/a"
    if spec.get("better", "none") == "none":
        return "same"
    delta = other - base
    if spec.get("tolerance") == "relative" or spec.get("unit") in ("ms", "s"):
        significant = abs(delta) > catalog.RELATIVE_TOLERANCE * max(abs(base), 1e-9)
    else:
        significant = abs(delta) > 0.02
    if not significant:
        return "same"
    return "better" if (delta > 0) == (spec["better"] == "higher") else "worse"


JUDGE_PROBLEM_LABELS = {"compound", "partial", "noise", "unsupported"}


def judge_issue_count(row: dict, expected_claims: int) -> int | None:
    """
    Problems the LLM judge found in one result row (same rules as the UI's
    findings card): problem-labelled claims, invalid triples, and expected
    claims no prediction covers. None when the judge was off or failed.
    """
    judge = row.get("judge")
    if not judge or judge.get("error") or not judge.get("verdict"):
        return None
    verdict = judge["verdict"]
    covered: set[int] = set()
    problems = 0
    for c in verdict.get("claims") or []:
        if c.get("label") in ("matches", "compound", "partial"):
            covered.update(c.get("expected") or [])
        if c.get("label") in JUDGE_PROBLEM_LABELS:
            problems += 1
    problems += sum(1 for x in verdict.get("entities") or [] if x.get("label") == "invalid")
    return problems + sum(1 for i in range(expected_claims) if i not in covered)


def _judge_issues(data: dict, episode: str) -> float | None:
    expected = len(
        (((data.get("episodes") or {}).get(episode) or {}).get("expected") or {}).get("claims")
        or []
    )
    counts = [
        n
        for r in data.get("results") or []
        if r.get("episodeId") == episode and (n := judge_issue_count(r, expected)) is not None
    ]
    return sum(counts) / len(counts) if counts else None


def _dream_mean(data: dict, episode: str, key: str) -> float | None:
    vals = [
        r["dream"]["metrics"][key]
        for r in data.get("results", [])
        if r["episodeId"] == episode
        and (r.get("dream") or {}).get("metrics", {}).get(key) is not None
    ]
    return sum(vals) / len(vals) if vals else None


_COST_ROWS = (
    ("pipeline_usd", "Pipeline cost (run)", "Filter + consolidation, priced from pricing.toml"),
    ("judge_usd", "Judge cost (run)", "LLM judge calls (an evaluation cost, not production)"),
    ("total_usd", "Total cost (run)", "Pipeline + judge"),
    ("usd_per_session", "Pipeline cost / session", "What production pays per consolidated source"),
)


def _add_cost_rows(rows: list[dict], data: list[dict]) -> None:
    """Costs priced now from stored usage (frozen cost_* numbers are replaced)."""
    costs_now = [dreaming.run_cost(d) if d.get("kind") == "dreaming" else None for d in data]
    for row in rows:
        if row["key"] == "cost_usd_per_1k_sessions":
            row["values"] = [
                None if c is None or c["usd_per_session"] is None else c["usd_per_session"] * 1000
                for c in costs_now
            ]
            row["stds"] = [None] * len(data)
            row["unit"] = "usd"
            row["verdicts"] = [
                _claims_verdict(_COST_SPEC, row["values"][0], v) for v in row["values"]
            ]
    for key, label, description in _COST_ROWS:
        values = [None if c is None else c[key] for c in costs_now]
        notes = [None] * len(data)
        if key in ("judge_usd", "total_usd"):
            for i, c in enumerate(costs_now):
                if c and key == "judge_usd" and c["judge_status"] == "off":
                    values[i], notes[i] = None, "off"
                elif c and c["judge_status"] == "not_recorded":
                    notes[i] = "not recorded"
        rows.append(
            {
                "key": key,
                "label": label,
                "group": "cost",
                "better": "lower",
                "unit": "usd",
                "description": description,
                "values": values,
                "stds": [None] * len(data),
                "verdicts": [_claims_verdict(_COST_SPEC, values[0], v) for v in values],
                "notes": notes,
            }
        )


_COST_SPEC = {"better": "lower", "tolerance": "relative", "unit": "usd"}
_TOKEN_SPEC = {"better": "lower", "tolerance": "relative", "unit": "tokens"}

_TOKEN_ROWS = (
    (("per_session", "pipeline"), "Pipeline tokens / session", "Filter + consolidation, in + out"),
    (("per_session", "judge"), "Judge tokens / session", "LLM judge, in + out (evaluation only)"),
    (("filter",), "Filter tokens (run)", "Jev or LLM filter, in + out"),
    (("consolidation",), "Consolidation tokens (run)", "Consolidation LLM, in + out"),
    (("total",), "Total tokens (run)", "Pipeline + judge, in + out"),
)


def _add_token_rows(rows: list[dict], data: list[dict]) -> None:
    """Token counts from stored usage, next to cost. Unknown (older runs) stays None."""
    tokens = [dreaming.run_cost(d)["tokens"] if d.get("kind") == "dreaming" else None for d in data]
    for path, label, description in _TOKEN_ROWS:
        values, notes = [], []
        for t in tokens:
            node = t
            for k in path:
                node = None if node is None else node.get(k)
            value = None if node is None else node.get("total_tokens")
            note = None
            if t and path == ("per_session", "judge") and t["judge_status"] != "recorded":
                value, note = (
                    None,
                    {"off": "off", "not_recorded": "not recorded"}[t["judge_status"]],
                )
            elif t and t["pipeline_unrecorded"] and path != ("per_session", "judge"):
                value, note = None, "not recorded"
            elif t and path == ("total",) and t["judge_status"] == "not_recorded":
                value, note = None, "not recorded"
            values.append(value)
            notes.append(note)
        rows.append(
            {
                "key": "tokens_" + "_".join(path),
                "label": label,
                "group": "tokens",
                "better": "lower",
                "unit": "tokens",
                "description": description,
                "values": values,
                "stds": [None] * len(data),
                "verdicts": [_claims_verdict(_TOKEN_SPEC, values[0], v) for v in values],
                "notes": notes,
            }
        )


def _compare_claims(run_ids: list[str]) -> dict:
    data = [read_json(store._paths(r)[0]) for r in run_ids]
    dreaming = any(d.get("kind") == "dreaming" for d in data)
    specs: dict[str, dict] = {}
    for d in data:
        for spec in d.get("catalog", []):
            specs.setdefault(spec["key"], spec)
    keys = [k for k in specs if any(k in (d.get("summary") or {}) for d in data)]
    keys += sorted({k for d in data for k in (d.get("summary") or {}) if k not in specs})
    rows = []
    for key in keys:
        spec = specs.get(key, {"key": key, "label": key, "better": "none", "unit": "ratio"})
        values = [((d.get("summary") or {}).get(key) or {}).get("mean") for d in data]
        stds = [((d.get("summary") or {}).get(key) or {}).get("std") for d in data]
        rows.append(
            {
                "key": key,
                "label": spec.get("label", key),
                "group": "claims",
                "better": spec.get("better", "none"),
                "unit": spec.get("unit", "ratio"),
                "description": spec.get("description", ""),
                "values": values,
                "stds": stds,
                "verdicts": [_claims_verdict(spec, values[0], v) for v in values],
            }
        )
    if dreaming:
        _add_cost_rows(rows, data)
        _add_token_rows(rows, data)
    episodes = sorted({e for d in data for e in (d.get("episodes") or {})})
    units = []
    for episode in episodes:
        f1 = []
        for d in data:
            vals = [
                r["metrics"]["claims"]["f1"]
                for r in d.get("results", [])
                if r["episodeId"] == episode and r.get("metrics")
            ]
            f1.append(sum(vals) / len(vals) if vals else None)
        values = {"claim_f1": f1, "judge_issues": [_judge_issues(d, episode) for d in data]}
        if dreaming:
            values["signal_kept"] = [_dream_mean(d, episode, "signalRecall") for d in data]
        units.append({"key": episode, "case": episode, "unit": "", "values": values})
    settings = [
        {
            k: d.get(k)
            for k in (
                "model",
                "embeddingModel",
                "simThreshold",
                "judge",
                "runs",
                "gitSha",
                "evalsSha",
            )
        }
        # dreaming runs: the full pipeline config, so differing paths show up
        | ({"dreaming": (d.get("dreaming") or {}).get("config")} if dreaming else {})
        for d in data
    ]
    return {
        "kind": "claims",
        "suite": "dreaming" if dreaming else "claims",
        "scope": "all",
        "columns": [
            {
                "run": r,
                "name": store.meta(r)["name"],
                "tier": "",
                "label": store.meta(r)["name"],
                "description": (d.get("dreaming") or {}).get("description"),
            }
            for r, d in zip(run_ids, data, strict=True)
        ],
        "rows": rows,
        "units": units,
        "unit_metrics": (
            ["claim_f1", "signal_kept", "judge_issues"]
            if dreaming
            else ["claim_f1", "judge_issues"]
        ),
        "consistency": _differences([{"settings": s} for s in settings]),
    }


def console(result: dict) -> str:
    cols = result["columns"]
    width = max([len(r["label"]) for r in result["rows"]] + [10]) + 2
    colw = max([len(c["label"]) for c in cols] + [12]) + 2
    marks = {"better": "+", "worse": "!", "same": " ", "n/a": " "}
    lines = [f"{'metric':<{width}}" + "".join(f"{c['label']:>{colw}}" for c in cols)]
    lines.append("-" * len(lines[0]))
    for row in result["rows"]:
        cells = []
        notes = row.get("notes") or [None] * len(row["values"])
        for v, verdict, note in zip(row["values"], row["verdicts"], notes, strict=True):
            if result["kind"] == "extractor":
                text = catalog.fmt(row["key"], v)
            elif v is None:
                text = note or "-"
            elif row.get("unit") == "usd" or row["key"].startswith("cost_"):
                text = f"${v:.4f}" if v < 1 else f"${v:.2f}"
            else:
                text = f"{v:.3f}"
            cells.append(f"{text}{marks[verdict]}".rjust(colw))
        lines.append(f"{row['label']:<{width}}" + "".join(cells))
    lines.append("\n(+ better / ! worse than the first column, beyond tolerance)")
    if result["consistency"]:
        lines.append("\nSettings that differ between columns:")
        for diff in result["consistency"][:40]:
            lines.append(f"  {diff['key']}: " + " | ".join(str(v) for v in diff["values"]))
    return "\n".join(lines)
