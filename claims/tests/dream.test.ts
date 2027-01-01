import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  type CognitiveExtractionResult,
  DEFAULT_DREAMING_CONFIG,
  mergeDreamingConfig,
} from "@whimsync/core";
import { buildVariants } from "../dream";
import { MAX_CHUNK_CHARS, packMessages, splitText } from "../import/long";
import {
  describeConfig,
  expandSweeps,
  loadPresets,
  overridesFromAssignments,
} from "../src/dream/options";
import { createMutableSessionRetriever, createSessionRetriever } from "../src/dream/retriever";
import { createDreamRunner, type DreamRun, scoreDream } from "../src/dream/runner";
import { type DreamSession, loadAllSessions, validateSession } from "../src/dream/sessions";
import { formatCost, priceRows, priceUsage, summarizeDreamRun } from "../src/dream/summary";

const SUITE = join(import.meta.dir, "..");

/** Identical text -> identical one-hot vector, else orthogonal. */
const vocab = new Map<string, number>();
const fakeEmbed = async (texts: string[]) =>
  texts.map((t) => {
    const key = t.toLowerCase().replace(/[^a-z ]/g, "");
    if (!vocab.has(key)) vocab.set(key, vocab.size);
    return Array.from({ length: 256 }, (_, i) => (i === vocab.get(key) ? 1 : 0));
  });

const session: DreamSession = {
  id: "db",
  tags: ["filter"],
  topic: "DB choice",
  chunks: [
    { text: "Mic check, can you hear me?", signal: false },
    { text: "Postgres or Mongo for the ledger?", signal: true },
    { text: "The first one, ACID matters.", signal: true },
    { text: "Bye!", signal: false },
  ],
  priorClaims: [
    { id: "m1", content: "Ledger prototyped on Mongo", kind: "fact", sameSource: true, ageDays: 1 },
    { id: "m2", content: "User drinks tea", kind: "preference" },
    {
      id: "m3",
      content: "Exam tomorrow",
      kind: "fact",
      forgetAfter: "2026-01-01T00:00:00Z",
    },
  ],
  expected: {
    claims: [{ content: "Ledger uses Postgres", kind: "decision" }],
    mutations: [{ targetClaimId: "m1", action: "update" }],
  },
};

describe("fixtures and presets", () => {
  test("shipped sessions and presets load", () => {
    expect(loadAllSessions(join(SUITE, "fixtures", "sessions")).length).toBeGreaterThan(5);
    const presets = loadPresets(join(SUITE, "presets"));
    expect(presets.map((p) => p.name)).toContain("baseline-no-filter");
  });

  test("validation catches bad references", () => {
    const bad = {
      ...session,
      expected: { ...session.expected, mutations: [{ targetClaimId: "nope", action: "update" }] },
    };
    expect(validateSession(bad).join()).toContain("not a prior claim id");
  });

  test("long sessions are big enough to exercise batching and retrieval", () => {
    const long = loadAllSessions(join(SUITE, "fixtures", "sessions")).filter((s) =>
      s.tags.includes("long"),
    );
    expect(long).toHaveLength(23);
    for (const s of long) {
      const size = s.chunks.reduce((a, c) => a + c.text.length, 0);
      expect(size).toBeGreaterThan(19_000);
      expect(s.chunks.length).toBeGreaterThan(15);
      expect(s.chunks.every((c) => c.text.length <= MAX_CHUNK_CHARS)).toBe(true);
      // Several times what one call is shown, so retrieval has to choose
      expect(s.priorClaims.length).toBeGreaterThan(DEFAULT_DREAMING_CONFIG.retrieval.topK * 3);
      expect(s.chunks.some((c) => c.signal === true)).toBe(true);
      // The short sets keep their own tags, so old results stay comparable.
      expect(s.tags.some((t) => ["hf", "hf-min", "min"].includes(t))).toBe(false);
    }
    expect(long.flatMap((s) => s.expected.mutations)).toHaveLength(24);
  });

  test("packMessages fills chunks, overlaps short messages and combines labels", () => {
    const msg = (length: number, signal: boolean | null) => ({ text: "x".repeat(length), signal });
    const packed = packMessages([msg(1000, null), msg(50, false), msg(600, false), msg(580, true)]);
    expect(packed.map((c) => c.text.length)).toEqual([1051, 651, 580]);
    expect(packed.map((c) => c.signal)).toEqual([null, false, true]);
  });

  test("splitText keeps every word and respects the limit", () => {
    const text = `${"One sentence here. ".repeat(20)}\n\n${"word ".repeat(100)}${"x".repeat(130)}`;
    const pieces = splitText(text, 60);
    expect(pieces.every((p) => p.length > 0 && p.length <= 60)).toBe(true);
    expect(pieces.join("").replace(/\s/g, "")).toBe(text.replace(/\s/g, ""));
  });
});

describe("options", () => {
  test("assignments are typed and validated", () => {
    expect(
      overridesFromAssignments(["filter.threshold=0.5", "context.attachPrevChunk=false"]),
    ).toEqual({
      filter: { threshold: 0.5 },
      context: { attachPrevChunk: false },
    });
    expect(() => overridesFromAssignments(["retrieval.strategy=magic"])).toThrow();
    expect(() => overridesFromAssignments(["nope.x=1"])).toThrow("Unknown option");
  });

  test("sweeps expand to the cartesian product", () => {
    expect(expandSweeps(["filter.threshold=0,0.35", "retrieval.topK=5,15"])).toHaveLength(4);
    expect(expandSweeps([])).toEqual([[]]);
  });

  test("variants combine presets, sweeps and sets", () => {
    const presets = loadPresets(join(SUITE, "presets"));
    const variants = buildVariants(
      {
        presetNames: ["baseline-no-filter", "small-units"],
        sweeps: ["retrieval.topK=5,10"],
        sets: ["consolidation.temperature=0.5"],
      },
      presets,
      DEFAULT_DREAMING_CONFIG,
    );
    expect(variants).toHaveLength(4);
    expect(variants[0]?.config.filter.threshold).toBe(0);
    expect(variants[2]?.config.context.maxGroupChunks).toBe(10);
    expect(variants.every((v) => v.config.consolidation.temperature === 0.5)).toBe(true);
    expect(describeConfig(variants[0]?.config ?? DEFAULT_DREAMING_CONFIG)).toContain(
      "filter.threshold=0",
    );
  });
});

describe("retriever", () => {
  test("never returns expired claims and pins recent same-source claims", async () => {
    const retrieve = createSessionRetriever(
      session,
      { strategy: "hybrid_recent", topK: 1, recentK: 1, rrfK: 60 },
      fakeEmbed,
    );
    const ids = (await retrieve(["tea"])).map((c) => c.id);
    expect(ids).not.toContain("m3");
    expect(ids).toContain("m1");
  });

  test("a keyword match in any chunk of the unit ranks first", async () => {
    const retrieve = createSessionRetriever(
      session,
      { strategy: "hybrid", topK: 1, recentK: 0, rrfK: 60 },
      fakeEmbed,
    );
    const ids = (await retrieve(["Anything new?", "The Mongo ledger"])).map((c) => c.id);
    expect(ids).toEqual(["m1"]);
  });

  test("mutable retriever drops superseded claims and pins newest commits first on ageDays ties", async () => {
    const retriever = createMutableSessionRetriever(
      session,
      { strategy: "hybrid_recent", topK: 1, recentK: 1, rrfK: 60 },
      fakeEmbed,
    );
    retriever.commit({
      supersededIds: ["m1"],
      added: [
        {
          id: "u0_c1",
          content: "Ledger uses Postgres",
          kind: "decision",
          sameSource: true,
          ageDays: 0,
        },
      ],
    });
    retriever.commit({
      supersededIds: [],
      added: [
        {
          id: "u1_c1",
          content: "Ledger uses Postgres 17",
          kind: "decision",
          sameSource: true,
          ageDays: 0,
        },
      ],
    });
    const ids = (await retriever.retrieve(["unrelated topic"])).map((c) => c.id);
    expect(ids).not.toContain("m1");
    expect(ids).toContain("u1_c1");
    expect(ids).not.toContain("u0_c1");
  });
});

describe("dream runner", () => {
  const result: CognitiveExtractionResult = {
    claims: [
      {
        tempId: "c1",
        content: "Ledger uses Postgres",
        kind: "decision",
        confidence: 1,
        categories: [],
        occurredAt: null,
        forgetAfter: null,
        evidence: [{ chunkIndex: 2, excerpt: "ACID matters" }],
      },
    ],
    memoryRelationships: [],
    entityRelationships: [],
    mutations: [
      { targetClaimId: "m1", action: "update", replacementTempId: "c1", reason: "switched" },
    ],
  };
  const jev = async (req: { questions: Record<string, unknown> }) => ({
    answers: Object.fromEntries(
      Object.keys(req.questions).map((k) => [k, k === "chunk_1" || k === "chunk_2" ? 0.9 : 0.05]),
    ),
    inputTokens: 1000,
    outputTokens: 0,
    model: "typesafe/jev-1.14.0",
  });

  async function run(overrides = {}) {
    const runSession = createDreamRunner({
      config: mergeDreamingConfig(DEFAULT_DREAMING_CONFIG, overrides),
      embed: fakeEmbed,
      simThreshold: 0.8,
      maxRetries: 0,
      deps: {
        jev,
        extract: async (_t, _c, options) => {
          options.onUsage?.({
            model: "gemini-test",
            calls: 1,
            inputTokens: 500,
            outputTokens: 100,
          });
          return result;
        },
      },
    });
    return runSession(session, 0);
  }

  test("scores filter, retrieval and claims end to end", async () => {
    const row = await run();
    expect(row.error).toBeUndefined();
    expect(row.metrics?.claims.f1).toBe(1);
    expect(row.metrics?.mutationAccuracy).toBe(1);
    expect(row.metrics?.evidenceValidity).toBe(1);
    expect(row.metrics?.referentialIntegrity).toBe(1);
    const d = row.dream?.metrics;
    expect(d?.signalRecall).toBe(1);
    expect(d?.noiseDropRate).toBe(1);
    expect(d?.retrievalTargetRecall).toBe(1);
    expect(d?.unexpectedMutations).toBe(0);
    expect(d?.llmCalls).toBe(1);
    expect(row.dream?.units[0]?.prevContextIndex).toBe(0);
  });

  test("counts unexpected mutations on prior claims and commits sequentially between units", async () => {
    const seenCandidates: string[][] = [];
    let call = 0;
    const runSession = createDreamRunner({
      config: mergeDreamingConfig(DEFAULT_DREAMING_CONFIG, {
        context: { maxGroupChunks: 1 },
        retrieval: { strategy: "hybrid_recent", topK: 5, recentK: 5 },
      }),
      embed: fakeEmbed,
      simThreshold: 0.8,
      maxRetries: 0,
      deps: {
        jev,
        extract: async (_t, candidates) => {
          seenCandidates.push(candidates.map((c) => c.id));
          call++;
          if (call === 1) {
            return {
              ...result,
              // This unit only holds chunk 1, and uncited claims are dropped
              claims: result.claims.map((c) => ({
                ...c,
                evidence: [{ chunkIndex: 1, excerpt: "Postgres or Mongo" }],
              })),
              entityRelationships: [
                {
                  sourceTempId: "c1",
                  subject: "Ledger",
                  predicate: "uses",
                  object: "Old DB",
                  context: "billing",
                  reason: "superseded draft",
                },
              ],
              mutations: [
                {
                  targetClaimId: "m1",
                  action: "update",
                  replacementTempId: "c1",
                  reason: "switched",
                },
                {
                  targetClaimId: "m2",
                  action: "retract",
                  replacementTempId: null,
                  reason: "false positive",
                },
              ],
            };
          }
          return {
            claims: [
              {
                tempId: "c2",
                content: "Ledger stays on Postgres",
                kind: "decision",
                confidence: 1,
                categories: [],
                occurredAt: null,
                forgetAfter: null,
                evidence: [{ chunkIndex: 2, excerpt: "ACID matters" }],
              },
            ],
            memoryRelationships: [],
            entityRelationships: [
              {
                sourceTempId: "c2",
                subject: "Ledger",
                predicate: "uses",
                object: "Postgres",
                context: "billing",
                reason: "final choice",
              },
              {
                sourceTempId: "c2",
                subject: "ledger",
                predicate: "USES",
                object: " postgres ",
                context: "billing",
                reason: "duplicate casing",
              },
            ],
            mutations: [
              {
                targetClaimId: "u0_c1",
                action: "update",
                replacementTempId: "c2",
                reason: "intra-session refinement",
              },
            ],
          };
        },
      },
    });
    const row = await runSession(session, 0);
    expect(row.error).toBeUndefined();
    expect(seenCandidates[0]).toContain("m1");
    expect(seenCandidates[0]).toContain("m2");
    expect(seenCandidates[1]).not.toContain("m1");
    expect(seenCandidates[1]).not.toContain("m2");
    expect(seenCandidates[1]).toContain("u0_c1");
    // Only m2 is an unexpected mutation on a pre-existing prior claim; u0_c1 is intra-session.
    expect(row.dream?.metrics.unexpectedMutations).toBe(1);
    expect(row.dream?.metrics.intraSessionMutations).toBe(1);
    expect(row.dream?.metrics.repeatedMutationTargets).toBe(0);
    expect(row.dream?.metrics.invalidMutationRefs).toBe(0);
    expect(row.dream?.metrics.retrievalTargetMeanRank).toBeGreaterThanOrEqual(1);
    expect(row.metrics?.referentialIntegrity).toBe(1);
    // Final active state drops superseded intra-session claim + its edge and dedupes triples.
    expect(row.result?.claims.map((c) => c.tempId)).toEqual(["u1_c2"]);
    expect(row.result?.entityRelationships).toHaveLength(1);
    expect(row.result?.entityRelationships[0]?.object).toBe("Postgres");
    expect(row.result?.mutations.find((m) => m.targetClaimId === "m1")?.replacementTempId).toBe(
      "u1_c2",
    );
  });

  test("unlabelled chunks are not scored", () => {
    const chunks = [true, false, null, null].map((signal, i) => ({ text: `c${i}`, signal }));
    const decisions = [true, true, false, true].map((kept, i) => ({
      chunkId: String(i),
      score: null,
      kept,
    }));
    const { metrics } = scoreDream(
      { ...session, chunks },
      { filter: { decisions, usage: [], errors: [], latencyMs: 0 }, units: [], latencyMs: 0 },
      ["0", "1", "2", "3"],
    );
    expect(metrics.signalRecall).toBe(1);
    expect(metrics.noiseDropRate).toBe(0);
    expect(metrics.filterAccuracy).toBe(0.5);
    expect(metrics.chunksToLlm).toBe(3);
  });

  test("no filter sends every chunk", async () => {
    const row = await run({ filter: { threshold: 0 } });
    expect(row.dream?.metrics.filterCalls).toBe(0);
    expect(row.dream?.usage.filter).toEqual([]);
    expect(row.dream?.metrics.chunksToLlm).toBe(4);
    expect(row.dream?.metrics.noiseDropRate).toBe(0);
  });

  test("summary prices usage and reports dream metrics", async () => {
    const rows: DreamRun[] = [await run()];
    const prices = {
      "typesafe/jev-1.14.0": { input_per_million: 0.042, output_per_million: 0 },
      "gemini-test": { input_per_million: 0.1, output_per_million: 0.4 },
    };
    const summary = summarizeDreamRun(rows, new Map([[session.id, session]]), prices);
    expect(summary.filter_signal_recall).toBe(1);
    expect(summary.unexpected_mutations_per_session).toBe(0);
    expect(summary.llm_calls_per_session).toBe(1);
    expect(summary.cost_usd_per_1k_sessions).toBeCloseTo(
      ((1000 * 0.042 + 500 * 0.1 + 100 * 0.4) / 1e6) * 1000,
    );
    expect(
      priceUsage([{ model: "unpriced", calls: 1, inputTokens: 1, outputTokens: 0 }], prices),
    ).toBeNull();
  });
});

describe("cost breakdown", () => {
  const prices = {
    "jev-1.14.0": { input_per_million: 0.042, output_per_million: 0 },
    "gemini-test": { input_per_million: 0.1, output_per_million: 0.4 },
    judge: { input_per_million: 1, output_per_million: 2 },
  };
  const usage = (model: string, inputTokens: number, outputTokens = 0) => ({
    model,
    calls: 1,
    inputTokens,
    outputTokens,
  });
  const row = (judgeUsage?: ReturnType<typeof usage>): DreamRun =>
    ({
      episodeId: "s",
      run: 0,
      latencyMs: 1,
      dream: {
        usage: {
          filter: [usage("typesafe/jev-1.14.0", 1000)],
          consolidation: [usage("gemini-test", 500, 100)],
        },
      },
      judge: {
        model: "judge",
        promptVersion: "x",
        verdict: null,
        synthetic: false,
        usage: judgeUsage,
      },
    }) as unknown as DreamRun;

  test("prices pipeline and judge separately", () => {
    const cost = priceRows([row(usage("judge", 2000, 500))], prices);
    expect(cost.pipelineUsd).toBeCloseTo((1000 * 0.042 + 500 * 0.1 + 100 * 0.4) / 1e6);
    expect(cost.judgeUsd).toBeCloseTo((2000 * 1 + 500 * 2) / 1e6);
    expect(cost.totalUsd).toBeCloseTo((cost.pipelineUsd ?? 0) + (cost.judgeUsd ?? 0));
    expect(cost.missingPrices).toEqual([]);
  });

  test("unrecorded judge usage and missing prices give null, never $0", () => {
    const old = priceRows([row(undefined)], prices);
    expect(old.judgeUnrecorded).toBe(1);
    expect(old.judgeUsd).toBeNull();
    expect(old.totalUsd).toBeNull();
    const missing = priceRows([row(usage("judge", 1))], { judge: prices.judge });
    expect(missing.pipelineUsd).toBeNull();
    expect(missing.missingPrices).toEqual(["gemini-test", "typesafe/jev-1.14.0"]);
  });

  test("counts tokens by step, judge separate", () => {
    const t = priceRows(
      [row(usage("judge", 2000, 500)), row(usage("judge", 2000, 500))],
      prices,
    ).tokens;
    expect(t.filter.totalTokens).toBe(2000);
    expect(t.consolidation).toEqual({
      calls: 2,
      inputTokens: 1000,
      outputTokens: 200,
      totalTokens: 1200,
    });
    expect(t.pipeline.totalTokens).toBe(3200);
    expect(t.judge?.totalTokens).toBe(5000);
    expect(t.total?.totalTokens).toBe(8200);
    expect(formatCost(priceRows([row(usage("judge", 2000, 500))], prices))).toContain(
      "pipeline per session",
    );
  });

  test("tokens of old rows are unknown, not zero", () => {
    const old = row(undefined);
    (old.dream as unknown as { usage?: unknown }).usage = undefined;
    const cost = priceRows([old], prices);
    expect(cost.tokens.pipelineUnrecorded).toBe(1);
    expect(cost.tokens.judge).toBeNull();
    expect(cost.tokens.total).toBeNull();
    expect(formatCost(cost)).toContain("not recorded");
  });
});
