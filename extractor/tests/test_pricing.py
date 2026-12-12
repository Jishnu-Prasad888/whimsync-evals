"""Display-time dreaming cost and editing pricing.toml from the UI."""

import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from extractor_eval import compare, costs, dreaming, pricing_edit, store
from extractor_eval.web import pricing_api

PRICING = """\
# Prices, USD per million tokens.

[gemini]
# Copy current rates from the Gemini pricing page.
"gemini-test" = { input_per_million = 0.1, output_per_million = 0.4 }

[jev]
# Jev output is free.
"typesafe/jev-1.14.0" = { input_per_million = 0.042, output_per_million = 0.0 }

[llamaparse]
default_tier = "cost_effective"

[llamaparse.tiers]
cost_effective = 0.0045
"""


def usage(model, calls=1, tin=1000, tout=0):
    return {"model": model, "calls": calls, "inputTokens": tin, "outputTokens": tout}


def row(episode, judge=None, consolidation_model="gemini-test"):
    out = {
        "episodeId": episode,
        "run": 0,
        "latencyMs": 1,
        "metrics": {"claims": {"f1": 1.0}},
        "dream": {
            "usage": {
                "filter": [usage("jev-1.14.0", tin=2000)],
                "consolidation": [usage(consolidation_model, tin=1000, tout=500)],
            },
            "metrics": {"signalRecall": 1.0},
        },
    }
    if judge is not None:
        out["judge"] = judge
    return out


@pytest.fixture
def prices_file(tmp_path, monkeypatch):
    path = tmp_path / "pricing.toml"
    path.write_text(PRICING)
    monkeypatch.setenv("EVAL_PRICING_FILE", str(path))
    costs._cache.clear()
    return path


def test_run_cost_separates_judge_and_strips_prefixes(prices_file):
    judge = {"synthetic": False, "usage": usage("gemini-test", tin=3000, tout=1000)}
    cost = dreaming.run_cost({"results": [row("a", judge), row("b", judge)]})
    # per session: jev 2000*0.042/1e6 + gemini 1000*0.1/1e6 + 500*0.4/1e6
    per = 2000 * 0.042 / 1e6 + 1000 * 0.1 / 1e6 + 500 * 0.4 / 1e6
    assert cost["pipeline_usd"] == pytest.approx(2 * per)
    assert cost["judge_usd"] == pytest.approx(2 * (3000 * 0.1 + 1000 * 0.4) / 1e6)
    assert cost["total_usd"] == pytest.approx(cost["pipeline_usd"] + cost["judge_usd"])
    assert cost["usd_per_session"] == pytest.approx(per)
    assert cost["judge_status"] == "recorded"
    assert cost["missing_prices"] == []


def test_missing_price_is_null_not_zero(prices_file):
    cost = dreaming.run_cost({"results": [row("a", consolidation_model="unpriced-model")]})
    assert cost["pipeline_usd"] is None
    assert cost["total_usd"] is None
    assert cost["missing_prices"] == ["unpriced-model"]
    assert cost["judge_status"] == "off" and cost["judge_usd"] == 0.0


def test_old_runs_without_judge_usage(prices_file):
    cost = dreaming.run_cost({"results": [row("a", {"synthetic": False})]})
    assert cost["judge_status"] == "not_recorded"
    assert cost["judge_usd"] is None and cost["total_usd"] is None
    assert cost["pipeline_usd"] is not None


def test_failed_judge_calls_dont_hide_judge_cost(prices_file):
    ok = {"synthetic": False, "usage": usage("gemini-test", tin=1000)}
    failed = {"synthetic": False, "verdict": None, "error": "429"}
    cost = dreaming.run_cost({"results": [row("a", ok), row("b", failed)]})
    assert cost["judge_status"] == "recorded"
    assert cost["judge_usd"] == pytest.approx(1000 * 0.1 / 1e6)


def test_pricing_edit_preserves_comments_and_other_sections(prices_file):
    out = pricing_edit.write(
        {
            "gemini": {
                "gemini-test": {"input_per_million": 0.2, "output_per_million": 0.8},
                "gemini-new": {"input_per_million": 1, "output_per_million": 2},
            },
            "jev": {},
        }
    )
    text = prices_file.read_text()
    assert "# Copy current rates from the Gemini pricing page." in text
    assert "# Jev output is free." in text
    assert "cost_effective = 0.0045" in text
    # rows that didn't change keep their original formatting
    pricing_edit.write(pricing_edit.read()["sections"])
    assert prices_file.read_text() == text
    assert "typesafe/jev-1.14.0" not in text  # removed from [jev]
    assert out["sections"]["gemini"]["gemini-new"] == {
        "input_per_million": 1.0,
        "output_per_million": 2.0,
    }
    assert costs.pricing()["gemini"]["gemini-test"]["input_per_million"] == 0.2


@pytest.mark.parametrize(
    "sections",
    [
        {"gemini": {"bad name!": {"input_per_million": 1, "output_per_million": 1}}},
        {"gemini": {"m": {"input_per_million": -1, "output_per_million": 1}}},
        {"gemini": {"m": {"input_per_million": "1", "output_per_million": 1}}},
        {"llamaparse": {}},
    ],
)
def test_pricing_edit_validation(prices_file, sections):
    before = prices_file.read_text()
    with pytest.raises(pricing_edit.PricingError):
        pricing_edit.write(sections)
    assert prices_file.read_text() == before


@pytest.fixture
def results_dir(tmp_path, monkeypatch, prices_file):
    d = tmp_path / "results"
    d.mkdir()
    monkeypatch.setattr(store, "CLAIMS_RESULTS_DIR", d)
    monkeypatch.setattr(store, "RUNS_DIR", tmp_path / "none")
    return d


def write_run(d, stem, model):
    data = {
        "kind": "dreaming",
        "label": stem,
        "timestamp": "20260601T000000Z",
        "episodes": {"a": {}},
        "summary": {"cost_usd_per_1k_sessions": {"mean": 999.0}},
        "catalog": [{"key": "cost_usd_per_1k_sessions", "label": "Cost", "better": "lower"}],
        "dreaming": {"config": {"filter": {"strategy": stem}}},
        "results": [row("a", consolidation_model=model)],
    }
    (d / f"{stem}.json").write_text(json.dumps(data))


def test_api_lists_missing_models_and_saves(results_dir):
    write_run(results_dir, "jev", "gemini-unpriced")
    app = FastAPI()
    app.include_router(pricing_api.router)
    client = TestClient(app)
    got = client.get("/api/pricing").json()
    assert got["missing"] == ["gemini-unpriced"]
    assert got["editable"] is True
    sections = got["sections"]
    sections["gemini"]["gemini-unpriced"] = {"input_per_million": 0.5, "output_per_million": 1}
    saved = client.put("/api/pricing", json={"sections": sections}).json()
    assert saved["missing"] == []
    bad = client.put(
        "/api/pricing",
        json={"sections": {"gemini": {"x": {"input_per_million": -2, "output_per_million": 0}}}},
    )
    assert bad.status_code == 400


def test_store_and_compare_use_current_prices(results_dir):
    write_run(results_dir, "jev", "gemini-test")
    write_run(results_dir, "none", "gemini-test")
    record = store.summary("claims:jev")
    # Frozen 999.0 replaced by today's price.
    per = 2000 * 0.042 / 1e6 + 1000 * 0.1 / 1e6 + 500 * 0.4 / 1e6
    assert record["headline"]["all"]["cost_usd_per_1k_sessions"] == pytest.approx(per * 1000)
    assert record["cost"]["pipeline_usd"] == pytest.approx(per)
    result = compare.compare(["claims:jev", "claims:none"])
    rows = {r["key"]: r for r in result["rows"]}
    assert rows["pipeline_usd"]["values"] == [pytest.approx(per), pytest.approx(per)]
    assert rows["cost_usd_per_1k_sessions"]["values"][0] == pytest.approx(per * 1000)
    assert "$" in compare.console(result)


# ---- tokens ------------------------------------------------------------------------------


def test_run_tokens_by_step_model_and_session(prices_file):
    judge = {"synthetic": False, "usage": usage("gemini-test", tin=3000, tout=1000)}
    t = dreaming.run_cost({"results": [row("a", judge), row("b", judge)]})["tokens"]
    # Original keys keep their shape (backward compatible), plus total_tokens.
    assert t["pipeline"] == {
        "calls": 4,
        "input_tokens": 6000,
        "output_tokens": 1000,
        "total_tokens": 7000,
    }
    assert t["judge"]["total_tokens"] == 8000
    assert t["filter"]["total_tokens"] == 4000
    assert t["consolidation"]["total_tokens"] == 3000
    assert t["total"]["total_tokens"] == 15000
    assert t["per_session"]["pipeline"]["total_tokens"] == 3500
    assert t["per_session"]["judge"]["total_tokens"] == 4000
    assert t["per_session"]["total"]["total_tokens"] == 7500
    assert t["pipeline_unrecorded"] == 0
    steps = {(m["step"], m["model"]): m for m in t["by_model"]}
    assert steps[("filter", "jev-1.14.0")]["usd"] == pytest.approx(4000 * 0.042 / 1e6)
    assert steps[("judge", "gemini-test")]["total_tokens"] == 8000


def test_tokens_for_old_runs_are_unknown_not_zero(prices_file):
    old = row("a", {"synthetic": False})
    del old["dream"]["usage"]
    t = dreaming.run_cost({"results": [old]})["tokens"]
    assert t["pipeline_unrecorded"] == 1
    assert t["judge_status"] == "not_recorded"
    assert t["per_session"]["judge"] is None and t["per_session"]["total"] is None
    assert dreaming.session_tokens(old) == {
        "filter": None,
        "consolidation": None,
        "pipeline": None,
        "judge": None,
    }


def test_tokens_with_judge_off(prices_file):
    t = dreaming.run_cost({"results": [row("a")]})["tokens"]
    assert t["judge_status"] == "off"
    assert t["per_session"]["judge"] is None
    assert t["total"] == t["pipeline"]


def test_compare_has_token_rows(results_dir):
    write_run(results_dir, "jev", "gemini-test")
    write_run(results_dir, "none", "gemini-test")
    result = compare.compare(["claims:jev", "claims:none"])
    rows = {r["key"]: r for r in result["rows"]}
    assert rows["tokens_per_session_pipeline"]["values"] == [3500, 3500]
    assert rows["tokens_per_session_pipeline"]["unit"] == "tokens"
    assert rows["tokens_per_session_judge"]["notes"] == ["off", "off"]
    assert rows["tokens_total"]["group"] == "tokens"
