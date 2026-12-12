"""
Dreaming benchmark endpoints: the option description (from `claims/dream.ts
--describe`), a dry run that previews the configurations a request expands to,
and starting a run as a background job (same CLI, same results files).
"""

import subprocess

from fastapi import APIRouter, HTTPException

from .. import dreaming, store
from ..jobs import manager

router = APIRouter(prefix="/api/dreaming")


def _info(refresh: bool = False) -> dict:
    try:
        return dreaming.describe(refresh)
    except (RuntimeError, ValueError, subprocess.TimeoutExpired) as e:
        raise HTTPException(503, f"could not read the dreaming options: {e}") from e


@router.get("/options")
def options(refresh: bool = False) -> dict:
    return _info(refresh)


@router.post("/dry-run")
def dry_run(body: dreaming.DreamRequest) -> dict:
    try:
        return dreaming.dry_run(body, _info())
    except subprocess.TimeoutExpired as e:
        raise HTTPException(504, "dream.ts --dry-run timed out") from e


@router.post("/run")
def start(body: dreaming.DreamRequest) -> dict:
    info = _info()
    args = dreaming.build_args(body, info)
    if not dreaming.selected_sessions(body, info):
        raise HTTPException(400, "no session matches the chosen sessions/tags")
    variants = max(1, len(set(body.presets)))
    for values in body.sweeps.values():
        variants *= len(set(map(str, values)))
    label = (body.label or "").strip() or "dream"
    title = f"Dreaming '{label}' ({variants} configuration{'s' if variants != 1 else ''})"
    return manager().submit("dreaming", title, [], command=dreaming.command(args))


@router.get("/runs")
def runs() -> list[dict]:
    """Dreaming runs, newest first (the UI groups them by group)."""
    return store.list_runs(kind="dreaming")
