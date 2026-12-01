"""
What changed between two compared columns (run x tier), in plain language.

`describe(a, b)` explains a score difference: the extractor code (with the commits
and files between the two images when the whimsync checkout has them), the models,
prompts and settings, the judge, the tier, and the dataset (cases added, removed or
with edited PDFs or gold). The compare dashboard in the web UI shows it.
"""

import subprocess
from pathlib import Path

from . import DEFAULT_EXTRACTOR_ROOT, docker_runner, store
from .config import read_json

MAX_COMMITS = 50

_SETTING_LABELS = {
    "vlm_concurrency": "VLM concurrency",
    "vlm_max_retries": "VLM retries",
    "vlm_delay_seconds": "VLM delay between requests (s)",
    "vlm_rpm": "VLM requests per minute",
}


def column(run_id: str, tier: str) -> dict:
    """The settings of one compared column."""
    run_id = store.resolve(run_id)
    run_dir = store.run_dir(run_id)
    run = read_json(run_dir / "run.json") or {}
    summary = read_json(run_dir / "summary.json", {}) or {}
    if tier not in summary:
        raise ValueError(f"run {run_id} has no results for tier {tier}")
    return {
        "run": run_id,
        "name": store.meta(run_id)["name"],
        "tier": tier,
        "created_at": run.get("created_at"),
        "image": run.get("image") or {},
        "config": run.get("config") or {},
        "dataset": (run.get("dataset") or {}).get("cases") or {},
        "fingerprint": summary[tier].get("fingerprint") or {},
    }


def _item(area: str, label: str, before, after, detail: str = "") -> dict:
    return {"area": area, "label": label, "before": before, "after": after, "detail": detail}


def _dict_changes(area: str, label_for, a: dict, b: dict) -> list[dict]:
    return [
        _item(area, label_for(k), a.get(k), b.get(k))
        for k in sorted(set(a) | set(b))
        if a.get(k) != b.get(k)
    ]


def _extractor_root(tag: str | None) -> Path:
    for image in docker_runner.list_images():
        if image.tag == tag and image.extractor_root:
            return Path(image.extractor_root)
    return DEFAULT_EXTRACTOR_ROOT


def _git(root: Path, *args: str) -> str | None:
    try:
        proc = subprocess.run(
            ["git", "-C", str(root), *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=20,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    return proc.stdout if proc.returncode == 0 else None


def code_history(a_image: dict, b_image: dict) -> dict:
    """Commits and files under apps/extractor between the two images' commits."""
    a, b = a_image.get("commit"), b_image.get("commit")
    out = {
        "from": a,
        "to": b,
        "from_dirty": bool(a_image.get("dirty")),
        "to_dirty": bool(b_image.get("dirty")),
        "same_commit": a == b,
        "same_image": a_image.get("digest") == b_image.get("digest"),
        "commits": [],
        "files": [],
        "direction": "forward",
        "available": False,
        "note": "",
    }
    if not a or not b or a == b:
        return out
    root = _extractor_root(b_image.get("tag"))
    if _git(root, "cat-file", "-e", f"{a}^{{commit}}") is None or (
        _git(root, "cat-file", "-e", f"{b}^{{commit}}") is None
    ):
        out["note"] = f"Commit history isn't available: {root} doesn't contain both commits."
        return out
    if _git(root, "merge-base", "--is-ancestor", a, b) is not None:
        rng = f"{a}..{b}"
    elif _git(root, "merge-base", "--is-ancestor", b, a) is not None:
        rng, out["direction"] = f"{b}..{a}", "backward"
    else:
        rng, out["direction"] = f"{a}...{b}", "diverged"
    log = _git(
        root,
        "log",
        f"--max-count={MAX_COMMITS + 1}",
        "--format=%h%x1f%s%x1f%an%x1f%aI",
        rng,
        "--",
        docker_runner.EXTRACTOR_SUBDIR,
    )
    for line in (log or "").splitlines()[:MAX_COMMITS]:
        sha, subject, author, date = (line.split("\x1f") + ["", "", ""])[:4]
        out["commits"].append({"sha": sha, "subject": subject, "author": author, "date": date})
    out["truncated"] = len((log or "").splitlines()) > MAX_COMMITS
    numstat = _git(root, "diff", "--numstat", a, b, "--", docker_runner.EXTRACTOR_SUBDIR)
    for line in (numstat or "").splitlines():
        added, deleted, path = (line.split("\t") + ["", ""])[:3]
        out["files"].append(
            {
                "path": path.removeprefix(docker_runner.EXTRACTOR_SUBDIR + "/"),
                "added": int(added) if added.isdigit() else None,
                "deleted": int(deleted) if deleted.isdigit() else None,
            }
        )
    out["available"] = True
    return out


def dataset_changes(a: dict, b: dict) -> dict:
    added = sorted(set(b) - set(a))
    removed = sorted(set(a) - set(b))
    edited = []
    for case in sorted(set(a) & set(b)):
        what = []
        if a[case].get("pdf_sha256") != b[case].get("pdf_sha256"):
            what.append("PDF replaced")
        if a[case].get("gold") != b[case].get("gold"):
            what.append("expected output edited")
        if a[case].get("gold_status") != b[case].get("gold_status"):
            what.append(f"gold {a[case].get('gold_status')} → {b[case].get('gold_status')}")
        if what:
            edited.append({"case": case, "changes": what})
    return {
        "added": added,
        "removed": removed,
        "edited": edited,
        "common": len(set(a) & set(b)),
    }


def describe(a: dict, b: dict) -> dict:
    items: list[dict] = []
    if a["tier"] != b["tier"]:
        items.append(_item("Tier", "Parsing tier", a["tier"], b["tier"]))

    fa, fb = a["fingerprint"], b["fingerprint"]
    model_a = fa.get("model") or (a["config"].get("extraction") or {}).get("gemini_model")
    model_b = fb.get("model") or (b["config"].get("extraction") or {}).get("gemini_model")
    if model_a != model_b:
        items.append(_item("Models", "VLM model", model_a, model_b))
    items += _dict_changes(
        "Prompts",
        lambda k: f"VLM prompt: {k.replace('_', ' ')}",
        fa.get("prompt_versions") or {},
        fb.get("prompt_versions") or {},
    )
    scale_a = (fa.get("render_scale") or {}).get(a["tier"])
    scale_b = (fb.get("render_scale") or {}).get(b["tier"])
    if scale_a != scale_b:
        items.append(_item("Settings", "Page render scale", scale_a, scale_b))
    items += _dict_changes(
        "Settings",
        lambda k: _SETTING_LABELS.get(k, k.replace("_", " ")),
        fa.get("settings") or {},
        fb.get("settings") or {},
    )
    items += _dict_changes(
        "Libraries", lambda k: k, fa.get("versions") or {}, fb.get("versions") or {}
    )

    ca, cb = a["config"], b["config"]
    if ca.get("judge") != cb.get("judge"):
        items.append(
            _item(
                "Judge",
                "Gemini judge",
                "on" if ca.get("judge") else "off",
                "on" if cb.get("judge") else "off",
            )
        )
    for key, label in (
        ("judge_model", "Judge model"),
        ("judge_prompt_version", "Judge rubric"),
        ("judge_temperature", "Judge temperature"),
    ):
        if ca.get("judge") and cb.get("judge") and ca.get(key) != cb.get(key):
            items.append(_item("Judge", label, ca.get(key), cb.get(key)))

    code = code_history(a["image"], b["image"])
    if code["same_commit"] and not code["same_image"]:
        detail = "Same commit, rebuilt image"
        if code["from_dirty"] or code["to_dirty"]:
            detail += " (with uncommitted changes)"
        items.insert(
            0,
            _item("Code", "Extractor image", a["image"].get("tag"), b["image"].get("tag"), detail),
        )

    data = dataset_changes(a["dataset"], b["dataset"])
    return {
        "a": {k: a[k] for k in ("run", "name", "tier", "created_at")} | {"image": a["image"]},
        "b": {k: b[k] for k in ("run", "name", "tier", "created_at")} | {"image": b["image"]},
        "code": code,
        "dataset": data,
        "items": items,
        "unchanged": [
            area
            for area, changed in (
                ("extractor code", not code["same_commit"] or not code["same_image"]),
                ("VLM model", model_a != model_b),
                ("prompts", any(i["area"] == "Prompts" for i in items)),
                ("settings", any(i["area"] == "Settings" for i in items)),
                ("judge", any(i["area"] == "Judge" for i in items)),
                ("dataset", bool(data["added"] or data["removed"] or data["edited"])),
            )
            if not changed
        ],
    }
