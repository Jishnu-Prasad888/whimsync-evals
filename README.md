# whimsync-evals

Evaluation harnesses for [whimsync](https://github.com/whimsync/whimsync), plus one CLI and web UI to manage, compare, group, rename and comment on every result.

| Suite | Measures | Runner | Inputs |
|---|---|---|---|
| **Document parser** (`extractor/`) | PDF → Markdown quality, routing, links and cost of the `balanced` / `max` tiers, run in Docker | `extractor-eval` (Python, `uv`) | `extractor/dataset.json` + `extractor/cases/` |
| **Claim extractor** (`claims/`) | Claims, entities, mutations and evidence from the single Gemini extraction call | `claims/run.ts` (TypeScript, Bun) | `claims/fixtures/episodes/*.json` |
| **Dreaming** (`claims/dream.ts`) | The Stage 4 pipeline (filter → context → retrieval → consolidation) under any configuration: no filter vs Jev, chunks per call, retrieval strategies, prompts, models | `bun run dream` (CLI) or the **Dreaming** page in `bun run ui` | `claims/fixtures/sessions/*.json` + `claims/presets/*.json` |

- [docs/running.md](docs/running.md): step-by-step guide to setup, building a dataset, running, reading and comparing results
- [docs/framework.md](docs/framework.md): what the parser evaluation measures, how runs and scoring work, how to read and manage results
- [docs/extending.md](docs/extending.md): adding cases, labels, metrics and suites
- [docs/dreaming.md](docs/dreaming.md): the dreaming benchmark: options, presets, sweeps, metrics, session fixtures

---

## Setup

```bash
bun run setup                  # bun install (claims) + uv sync (extractor-eval)
cp .env.example .env           # fill in GEMINI_API_KEY
bun run eval -- image build    # build whimsync-extractor-eval:<commit> from ../whimsync
```

The parser runs **inside a Docker image** built from a whimsync checkout (`apps/extractor/Dockerfile.eval`, added in [whimsync#40](https://github.com/whimsync/whimsync/pull/40); until it merges, check that branch out in `../whimsync`, see [docs/running.md](docs/running.md#1-prerequisites)). The evaluator never imports whimsync code. The image tag is the extractor commit, or `<commit>-dirty-<hash>` when `apps/extractor` has uncommitted changes, so every result names the exact code it measured. Use `--extractor-root` to build from another checkout.

| Variable | Used by | Notes |
|---|---|---|
| `GEMINI_API_KEY` | VLM tiers, judge, claims | Passed into the container by name, never on the command line. |
| `GEMINI_MODEL` | extraction | VLM model the tiers use (override per run with `--model`). |
| `VLM_RPM`, `VLM_CONCURRENCY`, `VLM_MAX_RETRIES` | extraction | Forwarded to the container. Use `VLM_RPM=12` on free-tier keys. |
| `JUDGE_MODEL`, `JUDGE_RPM`, `JUDGE_TEMPERATURE` | judge, claims judge | Defaults: `gemini-3.8-flash`, 12, 0. The claims judge reads `JUDGE_MODEL` and `JUDGE_RPM` and always runs at temperature 0. |
| `LLM_MODEL`, `EMBEDDING_MODEL` | claims | Model under test, and the model that matches claims. |

---

## Document parser: `extractor-eval`

```bash
bun run eval -- run --suite synthetic,links --tiers balanced,max --label baseline --group baseline
bun run eval -- run --case my-doc --tiers balanced,max
bun run eval -- run --suite mine --perf-repeats 3 --no-judge        # timing only (3 extra runs per small case)
bun run eval -- run --resume <run-id>                               # continue an interrupted run
bun run eval -- rescore <run>                                       # re-score saved outputs (no API calls)
bun run eval -- compare <runA> <runB> [--tier max] [--scope verified]
bun run ui                                                          # http://127.0.0.1:8765
```

Each (case, tier) is parsed by `docker run --rm <image> --input /input/source.pdf --tier <tier> --output /output`. The container writes:
- `document.md`: the stitched Markdown production would store;
- `pages/NNN.md`: each page's final Markdown;
- `trace.json`: per-page classifier facts, route and every VLM call;
- `result.json`: configuration and summary.

The evaluator then scores each **unit** (a gold page, or a quality range of pages):

| Layer | What it checks |
|---|---|
| Deterministic | Text, character (CJK) and word similarity, reading order, heading level/sequence, table shape/rows/columns/cells, numbers (anywhere and in tables), required phrases (e.g. footers), Markdown validity, empty output |
| Links | Exact `[anchor](url)` precision/recall and URL recall against `expected/links.json`. Never judged by an LLM. |
| Gemini judge | Page image(s), gold and candidate go to a fixed rubric with a strict JSON schema, which scores text, reading order, tables and visuals (1–5) and lists critical errors. Each request and response is saved. |
| Routing | `vlm_required` pages parsed natively (**false native**, critical) and `native_acceptable` pages sent to the VLM (**false VLM**, cost). Results are grouped by classifier reason and tag. |
| Operational | Status, parse seconds, VLM and LlamaParse page ratios, VLM failures, retries, tokens, and cost by engine (Gemini per model, LlamaParse per page, judge) from `extractor/pricing.toml`, plus perf median/min/max |

### Dataset

`extractor/dataset.json` lists every case. The gold sits next to the PDF:

```
cases/<id>/source.pdf
cases/<id>/expected/pages/NNN.md        # one file per page (small PDFs)
cases/<id>/expected/ranges/<id>.md      # one file per quality range (large PDFs: only selected pages are scored)
cases/<id>/expected/links.json          # optional link expectations
```

The dataset starts empty. Fill it with generated cases, your own PDFs, or both:

| Suite | How to create it | Expected output |
|---|---|---|
| `synthetic` | `dataset synth`: 12 templates × (digital, scanned_noisy, photo) | Exact (the template) |
| `links` | `dataset synth`: duplicate anchors, internal GoTo links, multi-word or wrapped anchors, pre-formatted Markdown links | Exact, built by construction |
| any name you choose (`--suite`) | `dataset add` or **Add PDFs** in the UI | **Draft**, seeded from the Max tier. Review it, then mark it verified. |

```bash
bun run eval -- dataset add ~/doc.pdf --id my-case [--range income:10-16]   # copy, hash, suggest labels, draft gold
bun run eval -- dataset mark my-case --gold verified --labels verified      # after reviewing
bun run eval -- dataset synth                                               # rebuild synthetic + links suites
bun run eval -- dataset check
```

Quality is reported over **all** units and over **verified-gold** units separately, because draft gold copied from Max flatters Max.

### Everything from the CLI or the web UI

`bun run ui` serves the web UI at http://127.0.0.1:8765. Every action is available in both places. The UI runs long work (building the image, adding a PDF, runs, resume, rescore) as **jobs**: each job is the same `extractor-eval` command, started in the background. Jobs run one at a time in order, and their live log is on the Jobs page.

| Task | Web UI | CLI |
|---|---|---|
| Build the extractor image | Setup → Build image | `image build [--extractor-root ../whimsync]` |
| Add your own PDFs | Documents → Add PDFs (drag and drop, several at once) | `dataset add file.pdf --id my-doc [--range id:S-E] [--suite mine]` |
| Correct the expected Markdown | Documents → document version: source page, editor and live preview side by side (Ctrl+S) | `dataset gold my-doc p001 [--from fixed.md]` |
| Label pages (route, classifier reasons, tags, required phrases) | Documents → document version → Page labels (saves on change) | `dataset label my-doc 3 --route vlm_required --reasons scanned --tags footer --phrase "..."` |
| Mark gold or labels verified | Documents → document version → draft / verified | `dataset mark my-doc --gold verified --labels verified` |
| Change suite or description, delete a case | Documents → document version | `dataset edit …`, `dataset remove my-doc` |
| Rebuild synthetic suites, check the dataset | Dataset sidebar | `dataset synth`, `dataset check` |
| Start a run | New run in the sidebar (pick documents and versions, tiers, judge, name; image, model and groups under More settings) | `run --case … --tiers … --label … --group …` |
| Resume or rescore a run | Run page → Resume / Rescore | `run --resume <run>`, `rescore <run>` |
| Follow or cancel work | Jobs | `jobs list`, `jobs log <id>`, `jobs cancel <id>` |
| Compare runs or tiers (dashboard: verdict, pipeline step by step, what moved, by document, what changed) | Run → Compare with previous, or Runs → tick runs → Compare | `compare <runA> <runB> [--tier max] [--scope verified]` |
| Rename, group, comment, delete | Runs list and run pages | `runs rename`, `runs group --add/--remove`, `runs group-rename`, `runs comment --case --unit --tier`, `runs delete` |

**Typical loop with your own documents:**
1. Add the PDFs.
2. Fix each case's expected Markdown and labels, then mark them verified.
3. Run the cases. Pick "Verified gold only" when comparing runs.

After changing whimsync's extractor code, rebuild the image and run again. Then compare the new run with the earlier one.

Results live in `extractor/results/runs/<run-id>/`. Claims runs (`claims/results/*.json`) appear in the same list as `claims:<file>`. Names, groups and comments are stored as JSON next to each run (`meta.json`, `comments.json`). Job records and logs are in `extractor/results/jobs/`.

The UI only accepts requests addressed to `localhost` or `127.0.0.1`, because it can start Docker jobs.

## Claim extractor (`claims/`)

```bash
bun run claims -- --runs 3 --rpm 12 --label baseline
LLM_MODEL=gemini-3.5-flash bun run claims -- --runs 3 --rpm 12 --label flash
bun run eval -- compare claims:<A> claims:<B>     # or select both in the UI
```

The suite calls whimsync's `executeStructuredExtraction` directly (it needs the sibling `../whimsync` checkout). It also takes its contract from whimsync core (`@whimsync/core`) instead of copying it: claim kinds (`CLAIM_KINDS`, which mirror the `claim_kind` Postgres enum), mutation actions and the candidate-claim type. A fixture that expects something the extractor cannot produce fails on load, and `bun run typecheck` fails when the core contract changes. Metrics: claim P/R/F1 (embedding-matched), kind accuracy, entity triples, mutation accuracy, evidence validity, referential integrity, noise clean rate and latency, each as mean ± std over `--runs`.

An LLM judge (`claims/src/judge.ts`) also labels every predicted claim as `matches`, `compound`, `partial`, `valid_extra`, `noise` or `unsupported`, and every predicted entity triple as `matches`, `valid_extra` or `invalid`. It reports judge claim precision and recall, compound, noise and unsupported claim rates, valid extras, and judge entity precision, next to the embedding metrics. Skip it with `--no-judge`; override the model with `--judge-model` and pacing with `--judge-rpm`.

## Dreaming pipeline (`claims/dream.ts`)

```bash
bun run dream:list                                                  # presets, options, sessions
bun run dream -- --preset baseline-no-filter,jev-default,small-units --runs 3 --rpm 12
bun run dream -- --sweep filter.threshold=0,0.35 --sweep retrieval.strategy=hybrid,hybrid_recent
bun run dream -- --preset jev-default --set filter.threshold=0.5 --dry-run   # show the config only
```

Runs the steps of whimsync's `runDreamPipeline`, without its ingestion summaries, with an in-memory retriever over session fixtures. Each configuration (preset × sweep, then `--set`) writes one grouped results file next to the claims results, so the UI and `compare` handle it. On top of the claim metrics it reports the filter's signal recall and noise drop, retrieval target recall, `forgetAfter` accuracy, calls, tokens and cost. The Jev filter needs `TYPESAFE_API_KEY`. See [docs/dreaming.md](docs/dreaming.md).

## Memory search (`claims/search.ts`)

```bash
bun run search                      # plain and prefixed embeddings
bun run search -- --keywords-only   # BM25 alone, no API calls
```

Runs whimsync's hybrid search (`packages/retrieval`) on a labelled corpus: paraphrased lookups, exact words and codes, and queries with no answer. The session fixtures are added as distractors. It reports recall@10, MRR, how often no-answer queries return nothing, and p50 / p95 latency without the embedding call. It compares:

- **Embedding format:** plain text, the default in production, and Google's recommended prefixes, for search and for dreaming's prior-claim lookup.
- **Ranking:** production's (`searchMemories`: similarity plus a small bonus for keyword matches), vectors alone, and reciprocal-rank fusion with the vector lists joined by distance (`rrf`, production's fallback without an embedding) or fused separately (`rrf-4-lists`).
- **Minimum similarity:** recall against no-answer queries at each cutoff.

It needs `DATABASE_URL`: a migrated whimsync database, ideally with no other data because BM25 statistics cover the whole table. The corpus is written to a temporary org, which is deleted afterwards. Results go to `claims/results/search/`.

## Verify (`claims/verify.ts`)

```bash
bun run verify                      # one call per statement
bun run verify -- --runs 3          # repeat, since answers vary a little
bun run verify -- --model <model>   # another model than LLM_MODEL
```

Runs the judge of whimsync's `POST /v1/verify` (`apps/api/src/verify/judge.ts`: prompt, model call and quote check) on made-up records with labelled statements (`claims/fixtures/verify/cases.json`). It reports accuracy, recall and precision per verdict, latency and cost. Wrong `supported` verdicts are listed apart, because vouching for something false is the worst mistake.

- Search is not included: each statement gets all records of its world. `bun run search` measures search.
- Worlds with `"split": "test"` were never used to adjust the prompt. Keep it that way, and add new worlds to that split first.
- Results go to `claims/results/verify/`.

## End-to-end benchmarks (`memorybench/`)

```bash
memorybench/run.sh full memorybench/beam100k.toml memorybench/locomo.toml
```

Runs BEAM 100K (400 questions) and LoCoMo (1,540 questions) through Supermemory's [MemoryBench](https://github.com/supermemoryai/memorybench), which saves conversations to whimsync, searches, answers and judges. The script fetches a pinned MemoryBench version, adds a whimsync provider to it (`whimsync.patch`), and starts throwaway Postgres and Redis containers and whimsync's API and worker from `../whimsync`. The same run name continues an interrupted run.

It needs Docker and `GEMINI_API_KEY`. A full run of both takes about 70 minutes and costs roughly $60. For a small trial, copy a settings file and set `max_units` and `max_questions_per_unit` under `[run.subset]`. Results go to `claims/results/memorybench/<run name>-<settings name>/`.

Gemini both answers and judges, so scores are not comparable with published ones, which use other models.

## Tests

```bash
bun run test              # claims + extractor-eval (no Docker, no API calls)
bun run lint
```
