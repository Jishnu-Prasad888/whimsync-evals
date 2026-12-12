"""
The dreaming benchmark (claims/dream.ts) driven from the web UI.

The TypeScript CLI owns the option list: `bun claims/dream.ts --describe` prints
every DreamingConfig field (type, choices, range, step), the presets and the
session fixtures. This module caches that description, validates a run request
against it and turns it into the CLI's argv, so the UI never offers or sends an
option the CLI doesn't know. Runs execute as ordinary jobs (see jobs.py).
"""

import json
import re
import shutil
import subprocess
import threading
from typing import Any

from pydantic import BaseModel, Field

from . import REPO_DIR

DREAM_SCRIPT = "claims/dream.ts"
DESCRIBE_TIMEOUT = 60
MAX_VARIANTS = 64
_NAME = re.compile(r"^[\w .:+=-]{1,80}$")
_lock = threading.Lock()
_cache: dict[str, Any] = {}

HEADLINE = (
    "claim_f1",
    "mutation_accuracy",
    "filter_signal_recall",
    "filter_noise_drop_rate",
    "chunks_to_llm_rate",
    "retrieval_target_recall",
    "llm_calls_per_session",
    "cost_usd_per_1k_sessions",
    "latency_p50_ms",
)


class DreamRequest(BaseModel):
    presets: list[str] = Field(default_factory=list)
    sets: dict[str, Any] = Field(default_factory=dict)
    sweeps: dict[str, list[Any]] = Field(default_factory=dict)
    runs: int = Field(1, ge=1, le=20)
    cases: list[str] = Field(default_factory=list)
    tags: list[str] = Field(default_factory=list)
    label: str | None = None
    group: str | None = None
    judge: bool = True
    rpm: float = Field(0, ge=0, le=1000)
    concurrency: int = Field(2, ge=1, le=16)


def bun() -> str:
    path = shutil.which("bun")
    if not path:
        raise RuntimeError("bun is not on PATH: install Bun to run the dreaming benchmark")
    return path


def _base_cmd() -> list[str]:
    cmd = [bun()]
    if (REPO_DIR / ".env").exists():
        cmd.append("--env-file=.env")
    return [*cmd, DREAM_SCRIPT]


def _run(args: list[str]) -> str:
    proc = subprocess.run(
        [*_base_cmd(), *args],
        cwd=REPO_DIR,
        capture_output=True,
        text=True,
        timeout=DESCRIBE_TIMEOUT,
        stdin=subprocess.DEVNULL,
    )
    if proc.returncode != 0:
        lines = [ln for ln in (proc.stderr or proc.stdout).splitlines() if ln.strip()]
        raise ValueError(lines[-1] if lines else f"dream.ts exited with {proc.returncode}")
    return proc.stdout


def describe(refresh: bool = False) -> dict:
    """Options, presets and sessions from the CLI (cached until refreshed)."""
    with _lock:
        if refresh or "describe" not in _cache:
            _cache["describe"] = json.loads(_run(["--describe"]))
        return _cache["describe"]


def clear_cache() -> None:
    with _lock:
        _cache.clear()


# ---- validation -------------------------------------------------------------------------


def _check_value(field: dict, value: Any) -> str:
    """Validates one value against its field and returns the CLI string form."""
    path, kind = field["path"], field["type"]
    if kind == "boolean":
        if not isinstance(value, bool):
            raise ValueError(f"{path} must be true or false")
        return "true" if value else "false"
    if kind in ("number", "integer"):
        if isinstance(value, bool) or not isinstance(value, int | float):
            raise ValueError(f"{path} must be a number")
        if kind == "integer" and float(value) != int(value):
            raise ValueError(f"{path} must be an integer")
        if field.get("min") is not None and value < field["min"]:
            raise ValueError(f"{path} must be >= {field['min']}")
        if field.get("max") is not None and value > field["max"]:
            raise ValueError(f"{path} must be <= {field['max']}")
        return str(int(value)) if kind == "integer" else repr(float(value))
    if kind == "enum":
        if value not in (field.get("options") or []):
            raise ValueError(f"{path} must be one of {'|'.join(field.get('options') or [])}")
        return str(value)
    if not isinstance(value, str) or not value.strip() or len(value) > 200:
        raise ValueError(f"{path} must be a non-empty string (max 200 chars)")
    if any(c in value for c in ",\n\r\0"):
        raise ValueError(f"{path} must not contain commas or newlines")
    return value.strip()


def _name(value: str | None, what: str) -> str | None:
    value = (value or "").strip()
    if not value:
        return None
    if not _NAME.match(value):
        raise ValueError(f"{what} may only use letters, digits, spaces and . : + = - _")
    return value


def build_args(req: DreamRequest, info: dict) -> list[str]:
    """Validated CLI arguments (after the script path), in --name=value form."""
    fields = {f["path"]: f for f in info["fields"]}
    presets = {p["name"] for p in info["presets"]}
    sessions = {s["id"] for s in info["sessions"]}
    tags = set(info.get("tags") or [])

    unknown = [p for p in [*req.sets, *req.sweeps] if p not in fields]
    if unknown:
        raise ValueError(f"unknown option(s): {', '.join(unknown)}")
    both = set(req.sets) & set(req.sweeps)
    if both:
        raise ValueError(f"an option can't be both set and swept: {', '.join(sorted(both))}")
    bad_presets = [p for p in req.presets if p not in presets]
    if bad_presets:
        raise ValueError(f"unknown preset(s): {', '.join(bad_presets)}")
    bad_cases = [c for c in req.cases if c not in sessions]
    if bad_cases:
        raise ValueError(f"unknown session(s): {', '.join(bad_cases)}")
    bad_tags = [t for t in req.tags if t not in tags]
    if bad_tags:
        raise ValueError(f"unknown tag(s): {', '.join(bad_tags)}")

    variants = max(1, len(set(req.presets)))
    args: list[str] = []
    if req.presets:
        args.append(f"--preset={','.join(dict.fromkeys(req.presets))}")
    for path, values in req.sweeps.items():
        if not values:
            raise ValueError(f"sweep {path} needs at least one value")
        strings = list(dict.fromkeys(_check_value(fields[path], v) for v in values))
        variants *= len(strings)
        args.append(f"--sweep={path}={','.join(strings)}")
    if variants > MAX_VARIANTS:
        raise ValueError(f"{variants} configurations is too many (max {MAX_VARIANTS})")
    for path, value in req.sets.items():
        args.append(f"--set={path}={_check_value(fields[path], value)}")
    args.append(f"--runs={req.runs}")
    if req.cases:
        args.append(f"--cases={','.join(req.cases)}")
    if req.tags:
        args.append(f"--tags={','.join(req.tags)}")
    label = _name(req.label, "label")
    group = _name(req.group, "group")
    if label:
        args.append(f"--label={label}")
    if group:
        args.append(f"--group={group}")
    if req.rpm:
        args.append(f"--rpm={req.rpm:g}")
    args.append(f"--concurrency={req.concurrency}")
    if not req.judge:
        args.append("--no-judge")
    return args


def command(args: list[str]) -> list[str]:
    return [*_base_cmd(), *args]


def selected_sessions(req: DreamRequest, info: dict) -> list[str]:
    return [
        s["id"]
        for s in info["sessions"]
        if (not req.cases or s["id"] in req.cases)
        and (not req.tags or any(t in req.tags for t in s["tags"]))
    ]


def parse_dry_run(text: str) -> list[dict]:
    """`# name: description` followed by a JSON config, per configuration."""
    out: list[dict] = []
    current: dict | None = None
    body: list[str] = []

    def flush() -> None:
        if current is not None:
            current["config"] = json.loads("\n".join(body))
            out.append(current)

    for line in text.splitlines():
        if line.startswith("# "):
            flush()
            name, _, desc = line[2:].partition(": ")
            current, body = {"name": name, "description": desc}, []
        elif current is not None:
            body.append(line)
    flush()
    return out


def dry_run(req: DreamRequest, info: dict) -> dict:
    args = build_args(req, info)
    variants = parse_dry_run(_run([*args, "--dry-run"]))
    sessions = selected_sessions(req, info)
    return {
        "variants": variants,
        "sessions": len(sessions),
        "runs": req.runs,
        "jobs": len(variants) * len(sessions) * req.runs,
        "argv": command(args),
    }


# ---- cost (priced when read, from the current pricing.toml) ------------------------------


def model_rate(model: str | None, prices: dict) -> dict | None:
    """Price row for a model from [gemini] or [jev], tolerating provider prefixes."""
    if not model:
        return None
    table = {**(prices.get("gemini") or {}), **(prices.get("jev") or {})}
    bare = model.removeprefix("models/").removeprefix("typesafe/")
    for candidate in (model, bare, f"typesafe/{bare}", f"models/{bare}"):
        if candidate in table:
            return table[candidate]
    return None


def _tokens(rows: list[dict]) -> dict:
    inp = sum(int(u.get("inputTokens") or 0) for u in rows)
    out = sum(int(u.get("outputTokens") or 0) for u in rows)
    return {
        "calls": sum(int(u.get("calls") or 0) for u in rows),
        "input_tokens": inp,
        "output_tokens": out,
        "total_tokens": inp + out,
    }


def _per(tokens: dict, n: int) -> dict | None:
    """Token counts averaged over n sessions (None when n is 0)."""
    if not n:
        return None
    return {k: round(v / n, 1) for k, v in tokens.items()}


def _by_model(steps: dict[str, list[dict]], prices: dict) -> list[dict]:
    """One row per (step, model) with its tokens and today's price (None when unpriced)."""
    out = []
    for step, rows in steps.items():
        models: dict[str, list[dict]] = {}
        for u in rows:
            models.setdefault(str(u.get("model") or "?"), []).append(u)
        for model, group in sorted(models.items()):
            out.append(
                {"step": step, "model": model, **_tokens(group), "usd": _usd(group, prices, set())}
            )
    return out


def session_tokens(row: dict) -> dict:
    """Tokens one result row used: filter, consolidation, pipeline, judge (None if unknown)."""
    usage = (row.get("dream") or {}).get("usage")
    judge = row.get("judge") or {}
    filt = _tokens((usage or {}).get("filter") or [])
    cons = _tokens((usage or {}).get("consolidation") or [])
    pipe = _tokens(
        [*((usage or {}).get("filter") or []), *((usage or {}).get("consolidation") or [])]
    )
    return {
        "filter": filt if usage is not None else None,
        "consolidation": cons if usage is not None else None,
        "pipeline": pipe if usage is not None else None,
        "judge": _tokens([judge["usage"]]) if judge.get("usage") else None,
    }


def _usd(rows: list[dict], prices: dict, missing: set[str]) -> float | None:
    """Dollars for usage rows; None when any model has no price (never $0)."""
    total, priced = 0.0, True
    for u in rows:
        rate = model_rate(u.get("model"), prices)
        if rate is None:
            missing.add(str(u.get("model")))
            priced = False
            continue
        total += (int(u.get("inputTokens") or 0) / 1e6) * float(
            rate.get("input_per_million", 0)
        ) + (int(u.get("outputTokens") or 0) / 1e6) * float(rate.get("output_per_million", 0))
    return round(total, 6) if priced else None


def usage_models(data: dict) -> set[str]:
    """Every model a dreaming results file used (pipeline and judge)."""
    models: set[str] = set()
    for r in data.get("results") or []:
        usage = (r.get("dream") or {}).get("usage") or {}
        for u in [*(usage.get("filter") or []), *(usage.get("consolidation") or [])]:
            if u.get("model"):
                models.add(u["model"])
        judge_usage = (r.get("judge") or {}).get("usage")
        if judge_usage and judge_usage.get("model"):
            models.add(judge_usage["model"])
    return models


def run_cost(data: dict, prices: dict | None = None) -> dict:
    """
    What a dreaming run cost with today's prices:
    pipeline (Jev/LLM filter + consolidation), judge (an evaluation cost, kept
    apart), their total, and pipeline cost per session (what production pays).
    `judge_status` is "off", "not_recorded" (runs from before judge usage was
    stored) or "recorded".
    """
    from . import costs

    prices = prices or costs.pricing()
    rows = data.get("results") or []
    pipeline: list[dict] = []
    judge: list[dict] = []
    judged_calls = 0
    judge_missing_usage = False
    filt: list[dict] = []
    cons: list[dict] = []
    pipeline_unrecorded = 0
    for r in rows:
        if r.get("dream") and (r["dream"].get("usage") is None):
            pipeline_unrecorded += 1
        usage = (r.get("dream") or {}).get("usage") or {}
        filt += usage.get("filter") or []
        cons += usage.get("consolidation") or []
        pipeline += [*(usage.get("filter") or []), *(usage.get("consolidation") or [])]
        record = r.get("judge")
        # Synthetic verdicts made no call; failed calls report no usage.
        if record and not record.get("synthetic") and not record.get("error"):
            judged_calls += 1
            if record.get("usage"):
                judge.append(record["usage"])
            else:
                judge_missing_usage = True

    missing: set[str] = set()
    pipeline_usd = _usd(pipeline, prices, missing)
    if not judged_calls:
        judge_status, judge_usd = "off", 0.0
    elif judge_missing_usage:
        judge_status, judge_usd = "not_recorded", None
    else:
        judge_status, judge_usd = "recorded", _usd(judge, prices, missing)
    total_usd = (
        None if pipeline_usd is None or judge_usd is None else round(pipeline_usd + judge_usd, 6)
    )
    sessions = sum(1 for r in rows if r.get("dream"))
    return {
        "pipeline_usd": pipeline_usd,
        "judge_usd": judge_usd,
        "total_usd": total_usd,
        "judge_status": judge_status,
        "sessions": sessions,
        "usd_per_session": (
            round(pipeline_usd / sessions, 8) if pipeline_usd is not None and sessions else None
        ),
        "missing_prices": sorted(missing),
        "tokens": run_tokens(
            filt, cons, judge, prices, sessions, judged_calls, judge_status, pipeline_unrecorded
        ),
    }


def run_tokens(
    filt: list[dict],
    cons: list[dict],
    judge: list[dict],
    prices: dict,
    sessions: int,
    judged: int,
    judge_status: str,
    pipeline_unrecorded: int = 0,
) -> dict:
    """
    Tokens a run used, by step and by model, with per-session averages.
    `pipeline` and `judge` keep their original shape (calls, input_tokens,
    output_tokens) and gain total_tokens; everything else is additive.
    """
    pipeline = _tokens([*filt, *cons])
    judge_t = _tokens(judge)
    total = {k: pipeline[k] + judge_t[k] for k in pipeline}
    return {
        "pipeline": pipeline,
        "judge": judge_t,
        "filter": _tokens(filt),
        "consolidation": _tokens(cons),
        "total": total,
        "judge_status": judge_status,
        # Rows from before usage was recorded: their tokens are unknown, not 0.
        "pipeline_unrecorded": pipeline_unrecorded,
        "per_session": {
            "pipeline": _per(pipeline, sessions),
            # Judge averages over judged sessions only.
            "judge": _per(judge_t, len(judge)) if judged and judge else None,
            "total": _per(total, sessions) if judge_status != "not_recorded" else None,
        },
        "by_model": _by_model({"filter": filt, "consolidation": cons, "judge": judge}, prices),
    }
