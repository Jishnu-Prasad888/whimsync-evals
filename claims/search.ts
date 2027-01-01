/**
 * Memory search benchmark CLI.
 *
 *   bun run search                      # plain and prefixed embeddings (needs GEMINI_API_KEY)
 *   bun run search -- --keywords-only   # BM25 alone, no API calls
 *
 * Seeds the corpus into a temporary org of DATABASE_URL (a migrated whimsync database), runs
 * whimsync's own search code (`@whimsync/retrieval`) on it, and deletes the org again. BM25
 * statistics cover the whole table, so use a database with no other data for a baseline.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { generateTextEmbeddingsBatch } from "@whimsync/ai";
import { queryClient } from "@whimsync/db";
import {
  claimVectorHits,
  findCandidates,
  fuseCandidates,
  loadRanked,
  reciprocalRankScores,
  type SearchCandidates,
  searchMemories,
  searchQueryText,
} from "@whimsync/retrieval";
import { errorMessage } from "./src/gemini";
import { gitSha, utcTimestamp } from "./src/results";
import { type Corpus, loadCorpus, loadDistractors } from "./src/search/corpus";
import { seedCorpus } from "./src/search/database";
import { embedCached } from "./src/search/embeddings";
import { FORMATS } from "./src/search/formats";
import {
  answerSeparation,
  type Difference,
  isAnswerable,
  mean,
  pairedDifference,
  percentile,
  type QueryRun,
  recallAt10,
  reciprocalRank,
  scoreRuns,
  withMinSimilarity,
} from "./src/search/metrics";

const WHIMSYNC_ROOT = resolve(import.meta.dir, "../../whimsync");
/** Enough rows to see every candidate, so a similarity cutoff can be applied afterwards. */
const ALL_ROWS = 200;
/** Dreaming's default number of prior claims (`DREAM_RETRIEVAL_TOP_K`). */
const DREAMING_TOP_K = 25;
const LATENCY_SAMPLES = 150;
const CUTOFFS = Array.from({ length: 41 }, (_, i) => (45 + i) / 100);
/** Recall a cutoff may cost when one is chosen. */
const MAX_RECALL_LOSS = 0.02;
const log = (message: string) => console.error(`[search] ${message}`);

const claimKeys = (ids: string[]) => ids.map((id) => `claim:${id}`);
const chunkKeys = (ids: string[]) => ids.map((id) => `chunk:${id}`);
const idsOf = (hits: { id: string }[]) => hits.map((h) => h.id);

// The formats add their own prefixes, so whimsync must not add any
process.env.EMBEDDING_FORMAT = "raw";

/**
 * Alternatives to `production`, which is `searchMemories` itself: similarity plus a small bonus
 * for keyword matches. `rrf` fuses by rank, with the vector lists joined by distance. Production
 * uses it only when the query could not be embedded.
 */
const FUSIONS: Record<string, (c: SearchCandidates) => Map<string, number>> = {
  rrf: fuseCandidates,
  "rrf-4-lists": (c) =>
    reciprocalRankScores(
      [
        claimKeys(idsOf(c.claimVector)),
        chunkKeys(idsOf(c.chunkVector)),
        claimKeys(c.claimBm25),
        chunkKeys(c.chunkBm25),
      ],
      60,
    ),
  "vector-only": (c) => fuseCandidates({ ...c, claimBm25: [], chunkBm25: [] }),
};

interface FormatResult {
  runs: Record<string, QueryRun[]>;
  latencyMs: { p50: number; p95: number };
  /**
   * Dreaming's prior-claim lookup: recall@25 of the claims citing a chunk, when searching with the
   * chunk's stored vector (as today) or with its text embedded as a query.
   */
  dreaming?: { storedVector: number[]; asQuery: number[] };
}

async function runFormat(name: string, corpus: Corpus): Promise<FormatResult> {
  const format = FORMATS[name];
  const { sources, queries } = corpus;
  const citedChunks = sources.flatMap((s) =>
    s.chunks.flatMap((chunk) => {
      const claims = s.claims.filter((c) => c.chunk === chunk.id && c.status !== "superseded");
      return claims.length ? [{ chunk, claims: claims.map((c) => c.id) }] : [];
    }),
  );
  const vectors = format
    ? await embedCached(
        [
          ...sources.flatMap((s) => [
            ...s.chunks.map((c) => format.stored(c.text, c.heading)),
            ...s.claims.map((c) => format.stored(c.content)),
          ]),
          ...queries.map((q) => format.query(q.query)),
          ...citedChunks.map(({ chunk }) => format.query(chunk.text)),
        ],
        generateTextEmbeddingsBatch,
        process.env.EMBEDDING_MODEL as string,
      )
    : null;
  const vectorOf = (text: string) => vectors?.get(text) ?? null;

  const seeded = await seedCorpus(sources, (text, title) =>
    format ? vectorOf(format.stored(text, title)) : null,
  );
  try {
    const { workspaceId, idOf } = seeded;
    const corpusId = (id: string) => idOf.get(id) as string;
    const prepare = (query: string) => {
      const queryEmbedding = format ? vectorOf(format.query(query)) : null;
      const candidates = findCandidates({
        workspaceId,
        bm25Query: searchQueryText(query),
        queryEmbedding: Promise.resolve(queryEmbedding),
      });
      return { queryEmbedding, candidates };
    };

    const searchProduction = async (query: string, limit: number) => {
      const queryEmbedding = format ? vectorOf(format.query(query)) : null;
      if (!queryEmbedding) throw new Error(`No embedding of "${query}"`);
      return (await searchMemories({ workspaceId, query, limit }, async () => queryEmbedding))
        .results;
    };
    const asRows = (rows: { id: string; similarity: number | null }[]) =>
      rows.map((r) => ({ id: corpusId(r.id), similarity: r.similarity }));

    const runs: FormatResult["runs"] = format ? { production: [] } : {};
    for (const query of queries) {
      runs.production?.push({
        query,
        rows: asRows(await searchProduction(query.query, ALL_ROWS)),
      });
      const { queryEmbedding, candidates } = prepare(query.query);
      for (const [fusion, fuse] of Object.entries(FUSIONS)) {
        if (!format && fusion === "vector-only") continue;
        const rows = await loadRanked(fuse(await candidates), {
          workspaceId,
          limit: ALL_ROWS,
          queryEmbedding,
        });
        runs[fusion] ??= [];
        runs[fusion].push({ query, rows: asRows(rows) });
      }
    }

    const latencies: number[] = [];
    for (let i = 0; i < LATENCY_SAMPLES; i++) {
      const start = performance.now();
      const query = queries[i % queries.length]?.query as string;
      if (format) await searchProduction(query, 10);
      else {
        // What production does without an embedding
        const { queryEmbedding, candidates } = prepare(query);
        await loadRanked(fuseCandidates(await candidates), {
          workspaceId,
          limit: 10,
          queryEmbedding,
        });
      }
      latencies.push(performance.now() - start);
    }

    const dreamingRecall = async (
      textOf: (chunk: { text: string; heading?: string }) => string,
    ) => {
      const recalls: number[] = [];
      for (const { chunk, claims } of citedChunks) {
        const hits = await claimVectorHits({
          workspaceId,
          queryEmbedding: vectorOf(textOf(chunk)) as number[],
          limit: DREAMING_TOP_K,
        });
        const found = new Set(hits.map((h) => corpusId(h.id)));
        recalls.push(mean(claims.map((id) => (found.has(id) ? 1 : 0))));
      }
      return recalls;
    };

    return {
      runs,
      latencyMs: { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95) },
      dreaming: format && {
        storedVector: await dreamingRecall((c) => format.stored(c.text, c.heading)),
        asQuery: await dreamingRecall((c) => format.query(c.text)),
      },
    };
  } finally {
    await seeded.cleanup();
  }
}

/** The highest cutoff that costs little recall on one half of the queries, scored on the other. */
function chooseCutoff(runs: QueryRun[]) {
  const half = (rest: number) =>
    // Answerable and no-answer queries are each split evenly
    [runs.filter(isAnswerable), runs.filter((r) => !isAnswerable(r))].flatMap((group) =>
      group.filter((_, i) => i % 2 === rest),
    );
  const [tuning, test] = [half(0), half(1)];
  const target = scoreRuns(tuning).recallAt10 - MAX_RECALL_LOSS;
  const cutoff = CUTOFFS.findLast(
    (min) => scoreRuns(withMinSimilarity(tuning, min)).recallAt10 >= target,
  );
  if (cutoff === undefined) return undefined;
  const before = scoreRuns(test);
  const after = scoreRuns(withMinSimilarity(test, cutoff));
  return {
    cutoff,
    recallBefore: before.recallAt10,
    recallAfter: after.recallAt10,
    noAnswerEmpty: after.noAnswerEmpty,
  };
}

interface Comparison {
  recallAt10: Difference;
  mrr: Difference;
}

function compare(formats: Record<string, FormatResult>): Record<string, Comparison> {
  const scores = (runs: QueryRun[] | undefined, score: (run: QueryRun) => number) =>
    (runs ?? []).filter(isAnswerable).map(score);
  const between = (a: QueryRun[] | undefined, b: QueryRun[] | undefined) => ({
    recallAt10: pairedDifference(scores(a, recallAt10), scores(b, recallAt10)),
    mrr: pairedDifference(scores(a, reciprocalRank), scores(b, reciprocalRank)),
  });
  const { plain, prefixed } = formats;
  if (!plain || !prefixed) return {};
  return {
    "prefixed - plain (production)": between(plain.runs.production, prefixed.runs.production),
    "prefixed - plain (vector-only)": between(
      plain.runs["vector-only"],
      prefixed.runs["vector-only"],
    ),
    ...Object.fromEntries(
      Object.entries({ plain, prefixed }).flatMap(([format, { runs }]) =>
        Object.keys(FUSIONS).map((fusion) => [
          `production - ${fusion} (${format})`,
          between(runs[fusion], runs.production),
        ]),
      ),
    ),
  };
}

function report(formats: Record<string, FormatResult>) {
  const n = (v: number) => v.toFixed(3);
  const interval = (d: Difference) => `${n(d.mean)} [${n(d.low)}, ${n(d.high)}]`;
  const summary = Object.entries(formats).flatMap(([format, result]) =>
    Object.entries(result.runs).map(([fusion, runs]) => ({
      format,
      fusion,
      ...scoreRuns(runs),
      separation: answerSeparation(runs),
      cutoff: format in FORMATS ? chooseCutoff(runs) : undefined,
    })),
  );
  const comparisons = compare(formats);

  console.table(
    summary.map((s) => ({
      format: s.format,
      fusion: s.fusion,
      "recall@10": n(s.recallAt10),
      MRR: n(s.mrr),
      ...Object.fromEntries(Object.entries(s.recallByKind).map(([k, v]) => [k, n(v)])),
      outdated: s.outdatedReturned,
      separation: n(s.separation),
    })),
  );
  console.log("Cutoff chosen on half of the queries, scored on the other half:");
  console.table(
    summary.flatMap(({ format, fusion, cutoff }) =>
      cutoff
        ? [
            {
              format,
              fusion,
              cutoff: cutoff.cutoff,
              "recall before": n(cutoff.recallBefore),
              "recall after": n(cutoff.recallAfter),
              "no-answer empty": n(cutoff.noAnswerEmpty),
            },
          ]
        : [],
    ),
  );
  console.log("Differences with 95% intervals:");
  console.table(
    Object.entries(comparisons).map(([comparison, d]) => ({
      comparison,
      "recall@10": interval(d.recallAt10),
      MRR: interval(d.mrr),
    })),
  );
  for (const [format, { latencyMs, dreaming }] of Object.entries(formats)) {
    console.log(
      `${format}: p50 ${latencyMs.p50.toFixed(1)} ms, p95 ${latencyMs.p95.toFixed(1)} ms` +
        (dreaming
          ? `; dreaming recall@${DREAMING_TOP_K}: stored vector ${n(mean(dreaming.storedVector))}, as query ${n(mean(dreaming.asQuery))}`
          : ""),
    );
  }
  return { summary, comparisons };
}

async function main() {
  const { values } = parseArgs({
    options: {
      "keywords-only": { type: "boolean", default: false },
      label: { type: "string", default: "run" },
    },
  });

  const handwritten = loadCorpus();
  const corpus = { ...handwritten, sources: [...handwritten.sources, ...loadDistractors()] };
  const count = (key: "chunks" | "claims") =>
    corpus.sources.reduce((sum, s) => sum + s[key].length, 0);
  const size = {
    chunks: count("chunks"),
    claims: count("claims"),
    queries: corpus.queries.length,
    noAnswer: corpus.queries.filter((q) => q.kind === "none").length,
  };
  log(JSON.stringify(size));

  const formats: Record<string, FormatResult> = {};
  for (const format of values["keywords-only"] ? ["keywords-only"] : Object.keys(FORMATS)) {
    formats[format] = await runFormat(format, corpus);
  }

  const dir = join(import.meta.dir, "results/search");
  mkdirSync(dir, { recursive: true });
  const out = join(dir, `${utcTimestamp()}-${values.label}.json`);
  const run = {
    label: values.label,
    whimsyncCommit: gitSha(WHIMSYNC_ROOT),
    embeddingModel: values["keywords-only"] ? null : process.env.EMBEDDING_MODEL,
    size,
    ...report(formats),
    formats,
  };
  writeFileSync(out, JSON.stringify(run));
  log(`wrote ${out}`);
}

try {
  await main();
} catch (error) {
  log(errorMessage(error));
  process.exitCode = 1;
} finally {
  await queryClient.end();
}
