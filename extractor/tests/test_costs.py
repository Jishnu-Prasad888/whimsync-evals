from extractor_eval import costs

PRICES = {
    "gemini": {
        "max-model": {"input_per_million": 2.0, "output_per_million": 10.0},
        "judge-model": {"input_per_million": 1.0, "output_per_million": 1.0},
    },
    "llamaparse": {"default_tier": "cost_effective", "tiers": {"cost_effective": 0.005}},
    "source": None,
}


def _usage():
    result = {"model": "max-model", "total_pages": 10, "llamaparse_page_count": 4}
    trace = {
        "vlm_calls": [
            {"model": "max-model", "input_tokens": 500_000, "output_tokens": 100_000},
            {"model": "lite-model", "input_tokens": 1000, "output_tokens": 10},
        ]
    }
    judge = [{"model": "judge-model", "response": {"input_tokens": 1_000_000, "output_tokens": 0}}]
    return costs.usage_from(result, trace, judge)


def test_usage_splits_tokens_by_model_and_counts_llamaparse_pages():
    u = _usage()
    assert u["gemini"]["max-model"] == {
        "calls": 1,
        "input_tokens": 500_000,
        "output_tokens": 100_000,
    }
    assert u["gemini"]["lite-model"]["calls"] == 1
    assert u["llamaparse"] == {"pages": 4, "cached_pages": 0, "tier": None}
    assert u["judge"]["judge-model"]["input_tokens"] == 1_000_000


def test_unpriced_model_makes_totals_missing_not_zero():
    cost = costs.price(_usage(), PRICES)
    assert cost["llamaparse_usd"] == 0.02  # 4 pages x $0.005 at the default tier
    assert cost["judge_usd"] == 1.0
    assert cost["gemini_usd"] is None  # lite-model has no price
    assert cost["extraction_usd"] is None
    assert cost["missing_prices"] == ["gemini:lite-model"]
    max_row = next(r for r in cost["gemini"] if r["model"] == "max-model")
    assert max_row["usd"] == 2.0  # 0.5M x $2 + 0.1M x $10


def test_fully_priced_run_reports_per_page_cost():
    prices = {**PRICES, "gemini": {**PRICES["gemini"], "lite-model": {"input_per_million": 0.0}}}
    cost = costs.price(_usage(), prices)
    assert cost["extraction_usd"] == 2.02
    assert cost["usd_per_page"] == 0.202
    assert cost["total_usd"] == 3.02


def test_merge_keeps_llamaparse_tiers_apart():
    a = costs.usage_from(
        {"total_pages": 2, "llamaparse_page_count": 2}, None, llamaparse_tier="fast"
    )
    b = costs.usage_from({"total_pages": 3, "llamaparse_page_count": 1}, None)
    merged = costs.merge([a, b])
    assert merged["llamaparse"]["pages_by_tier"] == {"fast": 2, "": 1}
    assert merged["pages"] == 5
    cost = costs.price(merged, PRICES)
    assert cost["missing_prices"] == ["llamaparse:fast"]


def test_apply_prices_a_summary_in_place():
    summary = {"max": {"metrics": {}, "usage": costs.merge([_usage()])}}
    costs.apply(summary, PRICES)
    assert summary["max"]["metrics"]["llamaparse_usd"] == 0.02
    assert summary["max"]["cost"]["missing_prices"] == ["gemini:lite-model"]


def test_pricing_file_is_read_from_env(tmp_path, monkeypatch):
    path = tmp_path / "prices.toml"
    path.write_text(
        '[gemini]\n"m" = { input_per_million = 1.0, output_per_million = 2.0 }\n'
        "[llamaparse.tiers]\nagentic = 0.01\n"
    )
    monkeypatch.setenv("EVAL_PRICING_FILE", str(path))
    prices = costs.pricing()
    assert prices["gemini"]["m"]["output_per_million"] == 2.0
    assert prices["llamaparse"]["tiers"] == {"agentic": 0.01}


def test_cached_llamaparse_pages_are_not_billed():
    result = {
        "total_pages": 5,
        "llamaparse_page_count": 5,
        "strategy_metadata": {"llamaparse_pages": 5, "llamaparse_cached_pages": 3},
    }
    u = costs.usage_from(result, None)
    assert u["llamaparse"]["pages"] == 2
    assert costs.price(u, PRICES)["llamaparse_usd"] == 0.01
