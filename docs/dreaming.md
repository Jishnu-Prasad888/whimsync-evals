# Dreaming benchmark (`bun run dream`)

Measures whimsync's Stage 4 consolidation ("dreaming") pipeline end to end and lets you compare any configuration of its four steps on the same fixtures:

| Step | What it does | Options |
|---|---|---|
| **4a filter** | Drops noisy chunks before the LLM | Jev `noul` score per chunk: threshold (0 = no filter, Jev is not called), batch size, concurrency, timeout, fail-open, Jev model |
| **4b context** | Groups kept chunks into extraction units (one LLM call each) | max chunks per call, read-only previous chunk on/off |
| **4c retrieval** | Picks prior claims shown to the LLM | `hybrid` (vector + BM25) or `hybrid_recent` (plus recent same-source claims); top K (0 = none), recent K, RRF k |
| **4d consolidation** | One structured LLM call per unit | model, prompt, temperature, max output tokens |

The code under test is the steps of whimsync's own `runDreamPipeline` (`apps/worker/src/cognitive/consolidator.ts`): its real filter, context prep and consolidation call. The summary that production writes of each ingestion first is not run, so chunks are consolidated without it. The database is replaced: prior-claim retrieval runs in memory over each session's claim pool, using the same steps as the Postgres retriever (cosine against the mean of the unit's chunk embeddings, BM25, each cut to top K, recent same-source claims, reciprocal-rank fusion, expired claims excluded).

## Setup

Same as the claims suite (`GEMINI_API_KEY`, `EMBEDDING_MODEL` in `.env`, and `../whimsync` checked out on a branch that has the dreaming pipeline). For the Jev filter, also set `TYPESAFE_API_KEY` and check it with `bun run dream:jev-check`. Runs with `filter.threshold=0` (such as `baseline-no-filter`) don't need it.

## Cheapest useful run: the `min` set

Six tiny sessions (14 chunks, ~450 characters of text) tagged `min`. Each tests one behaviour:

| Session | Tests |
|---|---|
| `min-noise` | All noise: a filter should drop everything, so 0 LLM calls |
| `min-reference` | Filtered setup + "the first one" (read-only prev chunk), recent same-source mutation |
| `min-lookahead` | Question whose answer is in the next chunk |
| `min-vector` | Update found only by meaning (Puma trainers vs Adidas shoes), 8 near-miss priors |
| `min-bm25` | Update found by the exact name `pymupdf4llm`, 8 near-miss priors |
| `min-ttl` | Temporary event (needs `forgetAfter`) next to a durable goal |

```bash
bun run dream:min -- --preset baseline-no-filter,jev-default,jev-threshold-0.5
bun run dream:min -- --sweep retrieval.strategy=hybrid,hybrid_recent --set retrieval.topK=3
```

`dream:min` turns the judge off (the judge is the most expensive call per session). With the default config that is at most 5 consolidation calls and 6 Jev calls per configuration. Use `--set retrieval.topK=3` when comparing retrieval: with the default top 15, every strategy retrieves the whole small pool.

## Real conversations: the `hf` sets

`bun run dream:import` downloads two public conversational-memory datasets, filters them for windows that can be labelled confidently, and writes `claims/fixtures/sessions/hf-*.json` (already committed; re-run only to change the selection, e.g. `-- --locomo 20`). It also writes the `long-*.json` sessions described below.

| Set | Sessions | Tests |
|---|---|---|
| `locomo` | 10 windows of 6 real chat turns | Filter on real small talk vs facts; claim extraction from casual chat; recent same-source priors |
| `longmemeval` | 8 knowledge updates (one real user message each) | Retrieval of the outdated claim among 7 similar ones, and the `update` mutation |

```bash
bun run dream -- --tags hf-min --no-judge --preset baseline-no-filter,jev-default              # 6 sessions
bun run dream -- --tags hf --no-judge --preset jev-default                                    # all 18
bun run dream -- --tags longmemeval --no-judge --sweep retrieval.topK=1,3
```

Sources, licences and how labels are derived: [claims/fixtures/sessions/README.md](../claims/fixtures/sessions/README.md). LoCoMo is CC BY-NC 4.0 (non-commercial use only).

## Production-sized conversations: the `long` set

The sets above are quick checks of one behaviour each. They can't show how effective dreaming is: a session has at most 6 chunks (one LLM call without a filter) and 12 prior claims (fewer than the default top 15, so every retrieval strategy returns the whole pool). Use `long` for that:

| Set | Sessions | Size of each | Tests |
|---|---|---|---|
| `long-chat` | 10 LoCoMo conversations, one chunk per message | 153-211 chunks, 20-32k characters, 100-248 prior claims, 38-60 expected claims | Filtering and extraction over a long chat, across several LLM calls |
| `long-transcript` | The same 10 conversations, each sitting ingested as one document | 21-32 chunks of up to 1,200 characters, same claims | What chunking does to the same text. Nearly every chunk holds a fact, so the filter has little to drop |
| `long-updates` | 3 sets of 8 joined LongMemEval conversations | 154-172 chunks, 100-129k characters, 144 prior claims, 8 updates | Finding one changed fact among long assistant answers, and its outdated claim among 144 |
| `long-min` | The first of each | | Cheapest useful check |

```bash
bun run dream -- --tags long-min --no-judge --preset baseline-no-filter,jev-default
bun run dream:long -- --preset baseline-no-filter,jev-default,small-units
bun run dream:long -- --tags long-updates --sweep retrieval.topK=0,5,15,30
```

How to read the results:

- Claim recall, mutation accuracy and retrieval target recall are the headline numbers. Claim precision is a lower bound, because the datasets don't list every fact in the conversation; turn the judge on to separate valid extras from noise.
- Filter metrics only count labelled chunks (`signal` true or false). Calls, tokens and `chunks_to_llm_rate` count all of them.
- Retrieval reads the session's starting claims for every unit. In production a later unit also sees claims committed by earlier units, so duplicates across units are more likely here.
- A run with no `--tags` or `--cases` now includes these 23 sessions.

## Running

```bash
bun run dream:list                                   # presets, every option, sessions
bun run dream -- --preset jev-default                # one configuration
bun run dream -- --preset baseline-no-filter,jev-default,small-units --runs 3 --rpm 12
bun run dream -- --set filter.threshold=0.5 --set context.maxGroupChunks=10
bun run dream -- --sweep filter.threshold=0,0.35 --sweep retrieval.strategy=hybrid,hybrid_recent
bun run dream -- --preset jev-default --sweep filter.threshold=0.2,0.35,0.5 --tags filter
bun run dream -- --dry-run --preset small-units --set retrieval.topK=5   # print the resolved config only
```

How configurations are built: each `--preset` (or the defaults when none is given) × every combination of `--sweep` values, with `--set` applied last. Defaults come from whimsync core (`DEFAULT_DREAMING_CONFIG`), then `DREAM_*` variables in `.env`.

| Flag | Meaning |
|---|---|
| `--preset a,b` | Named configurations from `claims/presets/*.json` |
| `--set path=value` | Override one option (repeatable) |
| `--sweep path=a,b,c` | Run every value (repeatable; combinations multiply) |
| `--cases id,id` / `--tags t,t` | Choose sessions |
| `--runs N` | Repeat each session (mean ± std across runs) |
| `--rpm N`, `--concurrency N`, `--retries N` | Pacing for consolidation calls |
| `--no-judge`, `--judge-model`, `--judge-rpm` | LLM judge controls (as in the claims suite) |
| `--label`, `--group` | Run name prefix and the group the configurations share in the UI |

Each configuration writes `claims/results/<timestamp>-<label>-<variant>.json` (`kind: "dreaming"`), plus a `.meta.json` that names it and puts it in the group. Compare them in the web UI (`bun run ui`, **Dreaming** page) or with `bun run eval -- compare claims:<A> claims:<B>`.

## Presets

| Preset | Configuration |
|---|---|
| `baseline-no-filter` | No filter: every chunk goes to consolidation |
| `jev-default` | Core's defaults: Jev at 0.35, up to 4 chunks per call, hybrid+recent |
| `jev-threshold-0.5` | Stricter keep threshold |
| `no-context-prep` | No read-only previous chunk |
| `retrieval-none`, `retrieval-hybrid` | No prior claims; hybrid without recent same-source claims |
| `small-units` | At most 10 kept chunks per LLM call |
| `per-chunk-consolidation` | One LLM call per kept chunk |
| `flash-consolidation` | `gemini-3.5-flash` for consolidation |

To add one, drop a JSON file in `claims/presets/`: `{ "name", "description", "overrides": { "filter": { ... } } }`. Invalid values fail when presets load.

## Metrics

On top of the claims suite metrics (claim P/R/F1, kind, entities, mutations, evidence, referential integrity, noise, judge):

| Metric | Meaning |
|---|---|
| `filter_signal_recall` | Signal chunks that reached the LLM. A lost signal chunk loses memories. |
| `filter_noise_drop_rate` | Noise chunks dropped before the LLM |
| `filter_accuracy` | Labelled chunks with the right keep/drop decision |
| `chunks_to_llm_rate` | Share of chunks sent to consolidation |
| `filter_error_rate` | Filter batches that failed open |
| `retrieval_target_recall` | Expected mutation targets that were among the retrieved candidates (a missed target means the update can't happen) |
| `forget_after_accuracy` | Matched claims with the right `forgetAfter` presence (temporary vs durable) |
| `llm_calls_per_session`, `filter_calls_per_session` | Model calls |
| `input_tokens_per_session`, `output_tokens_per_session` | Filter + consolidation tokens |
| `cost_usd_per_1k_sessions` | Priced from `extractor/pricing.toml` (`[gemini]` and `[jev]`); shown as missing when a model has no price |

Fill in the Gemini prices in `extractor/pricing.toml` to get costs. Results store token usage only, so editing prices updates every run.

## Session fixtures

`claims/fixtures/sessions/*.json` holds arrays of sessions. A session is one source's pending chunks at consolidation time:

```json
{
  "id": "filter-db-choice-reference",
  "tags": ["filter", "reference"],
  "topic": "Choosing DB for billing ledger",
  "chunks": [
    { "text": "Hey everyone, mic check...", "signal": false },
    { "text": "Should the billing ledger use Postgres or Mongo?", "signal": true },
    { "text": "Definitely the first one, strict ACID matters.", "signal": true }
  ],
  "priorClaims": [
    { "id": "mem-b01", "content": "The billing ledger was prototyped on MongoDB.", "kind": "fact",
      "sameSource": true, "ageDays": 2 }
  ],
  "expected": {
    "claims": [{ "content": "The billing ledger will use PostgreSQL.", "kind": "decision" }],
    "mutations": [{ "targetClaimId": "mem-b01", "action": "update" }]
  }
}
```

- `signal`: ground truth for the filter (`true`, `false`, or `null` when a chunk can't be labelled confidently; `null` is not scored). Mark setup questions whose answer is in a neighbouring chunk as signal.
- `priorClaims`: the retrieval pool. Add distractors so retrieval is a real choice. `sameSource` + `ageDays` drive "recent source claims"; a past `forgetAfter` marks an expired claim that must never be retrieved.
- `expected.claims[].temporary: true`: the claim should get a `forgetAfter`.
- The session clock is fixed at `2026-06-01T12:00:00Z`.

Sessions are validated on load. A bad kind, a mutation target that isn't a prior claim, or a duplicate id fails with the file and session id.
