"""Dreaming benchmark from the web UI: option validation, argv, describe cache,
endpoints, dreaming results in the store/compare, and job result links."""

import json
import subprocess
import sys
import time

import pytest
from fastapi.testclient import TestClient

from extractor_eval import compare, dreaming, jobs, store
from extractor_eval.web import dream_api

INFO = {
    "defaults": {"filter": {"strategy": "jev", "threshold": 0.35}},
    "fields": [
        {"path": "filter.strategy", "type": "enum", "options": ["none", "jev", "llm"]},
        {"path": "filter.threshold", "type": "number", "min": 0, "max": 1},
        {"path": "filter.batchSize", "type": "integer", "min": 1, "max": 64},
        {"path": "filter.failOpen", "type": "boolean"},
        {"path": "consolidation.model", "type": "string"},
    ],
    "presets": [{"name": "baseline-no-filter"}, {"name": "llm-filter"}],
    "sessions": [
        {"id": "s1", "tags": ["filter"], "chunks": 3, "signal": 1},
        {"id": "s2", "tags": ["retrieval"], "chunks": 1, "signal": 1},
    ],
    "tags": ["filter", "retrieval"],
}


def req(**kw) -> dreaming.DreamRequest:
    return dreaming.DreamRequest(**kw)


def test_build_args_valid_request():
    args = dreaming.build_args(
        req(
            presets=["baseline-no-filter", "llm-filter"],
            sets={"filter.threshold": 0.5, "filter.failOpen": False},
            sweeps={"filter.batchSize": [4, 8]},
            runs=2,
            cases=["s1"],
            label="jev vs llm",
            group="g1",
            judge=False,
            rpm=12,
        ),
        INFO,
    )
    assert args == [
        "--preset=baseline-no-filter,llm-filter",
        "--sweep=filter.batchSize=4,8",
        "--set=filter.threshold=0.5",
        "--set=filter.failOpen=false",
        "--runs=2",
        "--cases=s1",
        "--label=jev vs llm",
        "--group=g1",
        "--rpm=12",
        "--concurrency=2",
        "--no-judge",
    ]


@pytest.mark.parametrize(
    ("kw", "message"),
    [
        ({"sets": {"nope.x": 1}}, "unknown option"),
        ({"sets": {"filter.strategy": "magic"}}, "must be one of"),
        ({"sets": {"filter.threshold": 2}}, "<= 1"),
        ({"sets": {"filter.threshold": "0.5"}}, "must be a number"),
        ({"sets": {"filter.batchSize": 2.5}}, "integer"),
        ({"sets": {"filter.failOpen": "yes"}}, "true or false"),
        ({"sets": {"consolidation.model": "a,b"}}, "commas"),
        ({"sets": {"filter.threshold": 0.4}, "sweeps": {"filter.threshold": [0.2]}}, "both"),
        ({"presets": ["ghost"]}, "unknown preset"),
        ({"cases": ["ghost"]}, "unknown session"),
        ({"tags": ["ghost"]}, "unknown tag"),
        ({"label": "--evil; rm"}, "label may only"),
        ({"sweeps": {"filter.batchSize": []}}, "at least one value"),
        (
            {
                "sweeps": {
                    "filter.batchSize": list(range(1, 33)),
                    "filter.strategy": ["none", "jev", "llm"],
                }
            },
            "too many",
        ),
    ],
)
def test_build_args_rejects(kw, message):
    with pytest.raises(ValueError, match=message):
        dreaming.build_args(req(**kw), INFO)


def test_selected_sessions_and_dry_run_parsing():
    assert dreaming.selected_sessions(req(tags=["retrieval"]), INFO) == ["s2"]
    assert dreaming.selected_sessions(req(), INFO) == ["s1", "s2"]
    text = '# a: filter.strategy=none\n{\n  "x": 1\n}\n# b: defaults\n{"x": 2}\n'
    assert dreaming.parse_dry_run(text) == [
        {"name": "a", "description": "filter.strategy=none", "config": {"x": 1}},
        {"name": "b", "description": "defaults", "config": {"x": 2}},
    ]


@pytest.fixture
def fake_bun(monkeypatch):
    calls = []

    def run(cmd, **kw):
        calls.append(cmd)
        if "--describe" in cmd:
            return subprocess.CompletedProcess(cmd, 0, json.dumps(INFO), "")
        if "--dry-run" in cmd:
            return subprocess.CompletedProcess(cmd, 0, '# defaults: defaults\n{"x": 1}\n', "")
        return subprocess.CompletedProcess(cmd, 1, "", "[dream] boom\n")

    monkeypatch.setattr(dreaming.shutil, "which", lambda _: "/usr/bin/bun")
    monkeypatch.setattr(dreaming.subprocess, "run", run)
    dreaming.clear_cache()
    yield calls
    dreaming.clear_cache()


def test_describe_is_cached_until_refreshed(fake_bun):
    assert dreaming.describe() == INFO
    dreaming.describe()
    assert len(fake_bun) == 1
    dreaming.describe(refresh=True)
    assert len(fake_bun) == 2
    assert fake_bun[0][0] == "/usr/bin/bun" and fake_bun[0][-2:] == [
        "claims/dream.ts",
        "--describe",
    ]


def test_missing_bun_is_a_clear_error(monkeypatch):
    monkeypatch.setattr(dreaming.shutil, "which", lambda _: None)
    dreaming.clear_cache()
    with pytest.raises(RuntimeError, match="bun is not on PATH"):
        dreaming.describe()


@pytest.fixture
def client(fake_bun, monkeypatch):
    from extractor_eval.web.server import app

    submitted = []

    class FakeManager:
        def submit(self, kind, title, args, *, links=None, cleanup=None, command=None):
            submitted.append({"kind": kind, "title": title, "command": command})
            return {"id": "job1", "kind": kind, "title": title}

    monkeypatch.setattr(dream_api, "manager", lambda: FakeManager())
    c = TestClient(app)
    c.submitted = submitted
    return c


def test_endpoints(client):
    assert client.get("/api/dreaming/options").json()["presets"][0]["name"] == "baseline-no-filter"

    preview = client.post("/api/dreaming/dry-run", json={"runs": 3}).json()
    assert preview["sessions"] == 2 and preview["jobs"] == 6
    assert preview["variants"][0]["name"] == "defaults"

    bad = client.post("/api/dreaming/run", json={"sets": {"filter.strategy": "magic"}})
    assert bad.status_code == 400 and "must be one of" in bad.json()["detail"]
    assert (
        client.post("/api/dreaming/run", json={"tags": ["filter"], "cases": ["s2"]}).status_code
        == 400
    )

    ok = client.post("/api/dreaming/run", json={"presets": ["llm-filter"], "label": "x"})
    assert ok.status_code == 200
    job = client.submitted[0]
    assert job["kind"] == "dreaming" and "1 configuration" in job["title"]
    assert job["command"][-3:] == ["--runs=1", "--label=x", "--concurrency=2"]
    assert "--preset=llm-filter" in job["command"]


def _dream_file(claims_dir, stem, strategy, f1):
    data = {
        "kind": "dreaming",
        "label": f"dream-{strategy}",
        "group": "g1",
        "timestamp": "20261201T000000Z",
        "model": "gemini-3.5-flash-lite",
        "runs": 1,
        "dreaming": {
            "variant": strategy,
            "description": f"filter.strategy={strategy}",
            "config": {"filter": {"strategy": strategy, "threshold": 0.35}},
        },
        "catalog": [{"key": "claim_f1", "label": "Claim F1", "better": "higher", "unit": "ratio"}],
        "episodes": {"s1": {"tags": ["filter"]}},
        "summary": {
            "claim_f1": {"mean": f1, "std": 0},
            "filter_signal_recall": {"mean": 1.0, "std": 0},
        },
        "results": [
            {
                "episodeId": "s1",
                "run": 0,
                "metrics": {"claims": {"f1": f1}},
                "dream": {"metrics": {"signalRecall": 1.0}},
            }
        ],
    }
    (claims_dir / f"{stem}.json").write_text(json.dumps(data))
    (claims_dir / f"{stem}.meta.json").write_text(
        json.dumps({"name": data["label"], "groups": ["g1"]})
    )
    return f"claims:{stem}"


def test_dreaming_runs_in_store_and_compare(tmp_path, monkeypatch):
    monkeypatch.setattr(store, "CLAIMS_RESULTS_DIR", tmp_path)
    monkeypatch.setattr(store, "RUNS_DIR", tmp_path / "none")
    a = _dream_file(tmp_path, "a", "none", 0.7)
    b = _dream_file(tmp_path, "b", "jev", 0.8)
    (tmp_path / "plain.json").write_text(json.dumps({"label": "plain", "summary": {}}))

    record = store.summary(a)
    assert record["kind"] == "claims" and record["suite"] == "dreaming"
    assert record["dreaming"]["description"] == "filter.strategy=none"
    assert record["headline"]["all"]["filter_signal_recall"] == 1.0
    assert {r["id"] for r in store.list_runs(kind="dreaming")} == {a, b}

    result = compare.compare([a, b])
    assert result["suite"] == "dreaming"
    assert result["columns"][1]["description"] == "filter.strategy=jev"
    assert "signal_kept" in result["unit_metrics"]
    diffs = {d["key"]: d["values"] for d in result["consistency"]}
    assert diffs["dreaming.filter.strategy"] == ["none", "jev"]
    assert "dreaming.filter.threshold" not in diffs


def test_raw_command_job_links_dream_results(tmp_path):
    manager = jobs.JobManager(tmp_path / "jobs")
    script = (
        "print('[dream] 2 configuration(s), group \"g1\"');"
        "print('[dream] Results written to /x/claims/results/aaa.json');"
        "print('[dream] Results written to /x/claims/results/bbb.json')"
    )
    job = manager.submit("dreaming", "t", [], command=[sys.executable, "-c", script])
    assert job["raw"] and job["argv"][0] == sys.executable
    for _ in range(100):
        job = manager.get(job["id"])
        if job["status"] not in jobs.ACTIVE:
            break
        time.sleep(0.05)
    assert job["status"] == "succeeded"
    assert job["links"]["runs"] == ["claims:aaa", "claims:bbb"]
    assert job["links"]["run"] == "claims:bbb" and job["links"]["group"] == "g1"
