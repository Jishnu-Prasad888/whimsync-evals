"""
Editing pricing.toml from the UI.

Only the token-price sections ([gemini], [jev]) are editable; [llamaparse] is
shown read-only. Edits go through tomlkit so comments, ordering and every other
section survive, and the file is replaced atomically. Costs are priced when
results are read (costs.pricing() re-reads on mtime change), so a save updates
every run at once.
"""

from __future__ import annotations

import math
import os
import re
import tempfile
from pathlib import Path

import tomlkit
from tomlkit.items import Table

from . import costs

EDITABLE = ("gemini", "jev")
MODEL_RE = re.compile(r"^[A-Za-z0-9._:/@+-]{1,120}$")
MAX_PRICE = 10_000.0


class PricingError(ValueError):
    pass


def _path() -> Path:
    path = costs.pricing_path()
    if path.suffix != ".toml":
        raise PricingError(f"{path} is not a TOML file; edit it by hand")
    return path


def _rows(section) -> dict:
    out = {}
    for model, rate in (section or {}).items():
        if isinstance(rate, dict):
            out[str(model)] = {
                "input_per_million": float(rate.get("input_per_million", 0)),
                "output_per_million": float(rate.get("output_per_million", 0)),
            }
    return out


def missing_models(prices: dict | None = None) -> list[str]:
    """Models used by dreaming runs that have no price yet."""
    from . import dreaming, store
    from .config import read_json

    prices = prices or costs.pricing()
    seen: set[str] = set()
    for run_id in store.all_ids():
        if store.kind_of(run_id) != "claims":
            continue
        try:
            data = read_json(store._paths(run_id)[0]) or {}
        except (store.RunNotFound, OSError, ValueError):
            continue
        if data.get("kind") == "dreaming":
            seen |= dreaming.usage_models(data)
    return sorted(m for m in seen if dreaming.model_rate(m, prices) is None)


def read() -> dict:
    path = costs.pricing_path()
    prices = costs.pricing()
    return {
        "path": str(path),
        "editable": path.suffix == ".toml",
        "sections": {name: _rows(prices.get(name)) for name in EDITABLE},
        "llamaparse": prices.get("llamaparse"),
        "missing": missing_models(prices),
    }


def _validate(sections: dict) -> dict[str, dict[str, tuple[float, float]]]:
    clean: dict[str, dict[str, tuple[float, float]]] = {}
    for name, rows in sections.items():
        if name not in EDITABLE:
            raise PricingError(f"section [{name}] is not editable (only {', '.join(EDITABLE)})")
        if not isinstance(rows, dict):
            raise PricingError(f"[{name}] must map model names to prices")
        clean[name] = {}
        for model, rate in rows.items():
            if not MODEL_RE.match(str(model)):
                raise PricingError(f"invalid model name: {model!r}")
            values = []
            for key in ("input_per_million", "output_per_million"):
                value = (rate or {}).get(key)
                if isinstance(value, bool) or not isinstance(value, int | float):
                    raise PricingError(f"{model}: {key} must be a number")
                if not math.isfinite(value) or value < 0 or value > MAX_PRICE:
                    raise PricingError(f"{model}: {key} must be between 0 and {MAX_PRICE:g}")
                values.append(float(value))
            clean[name][str(model)] = (values[0], values[1])
    return clean


def write(sections: dict) -> dict:
    """Replaces the model rows of the given sections; everything else is kept."""
    clean = _validate(sections)
    path = _path()
    doc = tomlkit.parse(path.read_text(encoding="utf-8")) if path.exists() else tomlkit.document()
    for name, rows in clean.items():
        table = doc.get(name)
        if not isinstance(table, Table):
            table = tomlkit.table()
            doc[name] = table
        for model in [k for k in table if k not in rows]:
            del table[model]
        for model, (inp, out) in rows.items():
            current = table.get(model)
            if (
                isinstance(current, dict)
                and float(current.get("input_per_million", -1)) == inp
                and float(current.get("output_per_million", -1)) == out
            ):
                continue  # unchanged: keep its original formatting
            entry = tomlkit.inline_table()
            entry["input_per_million"] = inp
            entry["output_per_million"] = out
            table[model] = entry
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".pricing-", suffix=".toml")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(tomlkit.dumps(doc))
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise
    return read()
