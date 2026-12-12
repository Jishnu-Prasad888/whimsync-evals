"""
What each run cost, and where the money went.

Scoring records raw **usage** per (case, tier), never dollars:

- Gemini tokens per model, from each VLM call in `trace.json` (the balanced tier can
  use a different model than max, e.g. VLM_BALANCED_MODEL for figure enrichment);
- LlamaParse pages and the LlamaParse tier they were parsed at;
- judge tokens per model (an evaluation cost, kept apart from extraction cost).

Prices are applied when results are read, from `pricing.toml` (or the file named by
EVAL_PRICING_FILE), so editing a price updates every run without rescoring. A model
or LlamaParse tier with no price is reported as missing, never as zero.
"""

from __future__ import annotations

import json
import os
import tomllib
from collections.abc import Iterable
from pathlib import Path

from . import PROJECT_DIR

DEFAULT_PRICING_PATH = PROJECT_DIR / "pricing.toml"
_LEGACY_JSON_PATH = PROJECT_DIR / "pricing.json"
# whimsync's own default (apps/extractor/src/config.py LLAMAPARSE_TIER).
WHIMSYNC_DEFAULT_LLAMAPARSE_TIER = "cost_effective"

_cache: dict[str, tuple[float, dict]] = {}


def pricing_path() -> Path:
    env = os.environ.get("EVAL_PRICING_FILE")
    return Path(env).expanduser() if env else DEFAULT_PRICING_PATH


def _empty() -> dict:
    return {
        "gemini": {},
        "jev": {},
        "llamaparse": {"default_tier": None, "tiers": {}},
        "source": None,
    }


def _read(path: Path) -> dict:
    out = _empty()
    out["source"] = str(path)
    if path.suffix == ".json":
        # Legacy pricing.json: {"<model>": {"input_per_million": .., "output_per_million": ..}}
        data = json.loads(path.read_text(encoding="utf-8"))
        out["gemini"] = {k: v for k, v in data.items() if not k.startswith("_")}
        return out
    data = tomllib.loads(path.read_text(encoding="utf-8"))
    out["gemini"] = dict(data.get("gemini") or {})
    out["jev"] = dict(data.get("jev") or {})
    lp = data.get("llamaparse") or {}
    out["llamaparse"] = {
        "default_tier": lp.get("default_tier"),
        "tiers": {k: float(v) for k, v in (lp.get("tiers") or {}).items()},
    }
    return out


def pricing() -> dict:
    """Current prices, re-read whenever the file changes (no restart needed)."""
    path = pricing_path()
    if not path.exists() and path == DEFAULT_PRICING_PATH and _LEGACY_JSON_PATH.exists():
        path = _LEGACY_JSON_PATH
    if not path.exists():
        return _empty()
    mtime = path.stat().st_mtime
    cached = _cache.get(str(path))
    if cached and cached[0] == mtime:
        return cached[1]
    data = _read(path)
    _cache[str(path)] = (mtime, data)
    return data


def _llamaparse_rate(tier: str | None, prices: dict) -> tuple[str, float | None]:
    lp = prices["llamaparse"]
    resolved = tier or lp.get("default_tier") or WHIMSYNC_DEFAULT_LLAMAPARSE_TIER
    return resolved, lp["tiers"].get(resolved)


# ---- usage ---------------------------------------------------------------------


def _add_tokens(bucket: dict, model: str | None, calls: int, tin, tout) -> None:
    entry = bucket.setdefault(
        model or "unknown", {"calls": 0, "input_tokens": 0, "output_tokens": 0}
    )
    entry["calls"] += calls
    entry["input_tokens"] += tin or 0
    entry["output_tokens"] += tout or 0


def usage_from(
    result: dict | None,
    trace: dict | None,
    judge_records: Iterable[dict | None] = (),
    judge_model: str | None = None,
    llamaparse_tier: str | None = None,
) -> dict:
    """Raw usage of one (case, tier) parse plus its judge calls."""
    result = result or {}
    gemini: dict[str, dict] = {}
    calls = (trace or {}).get("vlm_calls") or []
    if calls:
        for c in calls:
            _add_tokens(
                gemini,
                c.get("model") or result.get("model"),
                1,
                c.get("input_tokens"),
                c.get("output_tokens"),
            )
    elif result.get("input_tokens") is not None:
        # Older artifacts: totals only, all at the run's model.
        _add_tokens(
            gemini,
            result.get("model"),
            result.get("vlm_calls") or 0,
            result.get("input_tokens"),
            result.get("output_tokens"),
        )
    judge: dict[str, dict] = {}
    for record in judge_records:
        response = (record or {}).get("response") or {}
        if response:
            _add_tokens(
                judge,
                record.get("model") or judge_model,
                1,
                response.get("input_tokens"),
                response.get("output_tokens"),
            )
    # Billed LlamaParse pages: whimsync caches parsed pages, and a cached page is not
    # billed again (strategy_metadata.llamaparse_cached_pages).
    meta = result.get("strategy_metadata") or {}
    pages = meta.get("llamaparse_pages", result.get("llamaparse_page_count")) or 0
    cached = meta.get("llamaparse_cached_pages") or 0
    pages = max(pages - cached, 0)
    return {
        "gemini": gemini,
        "llamaparse": {
            "pages": pages,
            "cached_pages": cached,
            "tier": llamaparse_tier if pages else None,
        },
        "judge": judge,
        "pages": result.get("total_pages") or 0,
    }


def merge(usages: Iterable[dict | None]) -> dict:
    out = {"gemini": {}, "llamaparse": {"pages_by_tier": {}}, "judge": {}, "pages": 0}
    for u in usages:
        if not u:
            continue
        for role in ("gemini", "judge"):
            for model, e in (u.get(role) or {}).items():
                _add_tokens(out[role], model, e["calls"], e["input_tokens"], e["output_tokens"])
        lp = u.get("llamaparse") or {}
        tiers = lp.get("pages_by_tier")
        if tiers is None and lp.get("pages"):
            tiers = {lp.get("tier") or "": lp["pages"]}
        for tier, n in (tiers or {}).items():
            out["llamaparse"]["pages_by_tier"][tier] = (
                out["llamaparse"]["pages_by_tier"].get(tier, 0) + n
            )
        out["pages"] += u.get("pages") or 0
    return out


# ---- pricing -------------------------------------------------------------------


def _token_usd(e: dict, rate: dict | None) -> float | None:
    if not rate:
        return None
    return round(
        e["input_tokens"] / 1e6 * float(rate.get("input_per_million", 0))
        + e["output_tokens"] / 1e6 * float(rate.get("output_per_million", 0)),
        6,
    )


def _sum(values: list[float | None]) -> float | None:
    """Sum of known costs; None when nothing was billed or a part is unpriced."""
    if any(v is None for v in values):
        return None
    return round(sum(values), 6) if values else 0.0


def price(usage: dict | None, prices: dict | None = None) -> dict:
    """Dollars per engine for merged (or single) usage. Unpriced parts make totals None."""
    prices = prices or pricing()
    usage = (
        merge([usage])
        if usage and "pages_by_tier" not in (usage.get("llamaparse") or {})
        else (usage or merge([]))
    )
    missing: list[str] = []

    def models(role: str) -> list[dict]:
        rows = []
        for model, e in sorted(usage[role].items()):
            usd = _token_usd(e, prices["gemini"].get(model))
            if usd is None and (e["input_tokens"] or e["output_tokens"]):
                missing.append(f"gemini:{model}")
            rate = prices["gemini"].get(model) or {}
            rows.append(
                {
                    "model": model,
                    **e,
                    "input_per_million": rate.get("input_per_million"),
                    "output_per_million": rate.get("output_per_million"),
                    "usd": usd if (e["input_tokens"] or e["output_tokens"]) else 0.0,
                }
            )
        return rows

    gemini_rows = models("gemini")
    judge_rows = models("judge")
    lp_rows = []
    for tier, pages in sorted(usage["llamaparse"]["pages_by_tier"].items()):
        resolved, rate = _llamaparse_rate(tier or None, prices)
        usd = round(pages * rate, 6) if rate is not None else None
        if usd is None:
            missing.append(f"llamaparse:{resolved}")
        lp_rows.append({"tier": resolved, "pages": pages, "usd_per_page": rate, "usd": usd})

    gemini_usd = _sum([r["usd"] for r in gemini_rows])
    llamaparse_usd = _sum([r["usd"] for r in lp_rows])
    judge_usd = _sum([r["usd"] for r in judge_rows])
    extraction_usd = _sum([gemini_usd, llamaparse_usd])
    pages = usage.get("pages") or 0
    return {
        "extraction_usd": extraction_usd,
        "gemini_usd": gemini_usd,
        "llamaparse_usd": llamaparse_usd,
        "judge_usd": judge_usd,
        "total_usd": _sum([extraction_usd, judge_usd]),
        "usd_per_page": round(extraction_usd / pages, 6)
        if extraction_usd is not None and pages
        else None,
        "pages": pages,
        "gemini": gemini_rows,
        "llamaparse": lp_rows,
        "judge": judge_rows,
        "missing_prices": sorted(set(missing)),
        "pricing_file": prices.get("source"),
    }


def _legacy_usage(tier_summary: dict) -> dict:
    """Usage for summaries written before usage was recorded (tokens at one model)."""
    model = (tier_summary.get("fingerprint") or {}).get("model")
    usages = []
    for op in (tier_summary.get("operational_by_case") or {}).values():
        usages.append(
            op.get("usage")
            or usage_from(
                {
                    "model": model,
                    "input_tokens": op.get("input_tokens"),
                    "output_tokens": op.get("output_tokens"),
                    "vlm_calls": op.get("vlm_calls"),
                    "total_pages": op.get("total_pages"),
                },
                None,
            )
        )
    return merge(usages)


COST_METRICS = ("cost_usd", "usd_per_page", "gemini_usd", "llamaparse_usd", "judge_usd")


def apply(summary: dict, prices: dict | None = None) -> dict:
    """Price every tier of a run summary in place: `cost` breakdown and cost metrics."""
    prices = prices or pricing()
    for tier_summary in summary.values():
        usage = tier_summary.get("usage") or _legacy_usage(tier_summary)
        cost = price(usage, prices)
        tier_summary["cost"] = cost
        metrics = tier_summary.setdefault("metrics", {})
        metrics["cost_usd"] = cost["extraction_usd"]
        metrics["usd_per_page"] = cost["usd_per_page"]
        metrics["gemini_usd"] = cost["gemini_usd"]
        metrics["llamaparse_usd"] = cost["llamaparse_usd"]
        metrics["judge_usd"] = cost["judge_usd"]
        for op in (tier_summary.get("operational_by_case") or {}).values():
            if op.get("usage"):
                op["cost"] = price(op["usage"], prices)
                op["cost_usd"] = op["cost"]["extraction_usd"]
    return summary


def load_summary(run_dir: Path) -> dict:
    """summary.json with current prices applied."""
    path = run_dir / "summary.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    return apply(data or {})
