import { describe, expect, test } from "bun:test";
import type { CognitiveExtractionResult } from "@whimsync/core";
import { catalogFor } from "../src/catalog";
import {
  buildJudgePrompt,
  type ClaimJudgeVerdict,
  createClaimJudge,
  judgeMetrics,
  PROMPT_VERSION,
  parseVerdict,
} from "../src/judge";
import type { BenchEpisode } from "../src/metrics";
import { createRunner, type EpisodeRun } from "../src/runner";
import { judgeSummary } from "../src/summary";

const episode: BenchEpisode = {
  id: "coffee",
  tags: ["update"],
  rawText: "I've gone off coffee completely and drink green tea in the mornings. Nice weather!",
  candidateClaims: [],
  expected: {
    claims: [
      { content: "User no longer drinks coffee.", kind: "preference" },
      { content: "User drinks green tea in the mornings.", kind: "preference" },
    ],
    entities: [{ subject: "User", predicate: "drinks", object: "green tea" }],
    mutations: [],
  },
};

const result = (claims: string[], triples = 0): CognitiveExtractionResult =>
  ({
    claims: claims.map((content, i) => ({
      tempId: `c${i}`,
      content,
      kind: "preference",
      confidence: 1,
      categories: [],
      evidence: [],
    })),
    entityRelationships: Array.from({ length: triples }, (_, i) => ({
      sourceTempId: "c0",
      subject: "User",
      predicate: `p${i}`,
      object: "green tea",
    })),
    memoryRelationships: [],
    mutations: [],
  }) as unknown as CognitiveExtractionResult;

const compoundVerdict: ClaimJudgeVerdict = {
  claims: [
    { index: 0, label: "compound", expected: [0, 1], reason: "merges both" },
    { index: 1, label: "noise", expected: [], reason: "weather" },
  ],
  entities: [
    { index: 0, label: "matches", reason: "" },
    { index: 1, label: "invalid", reason: "" },
  ],
  summary: "",
};

describe("judge prompt", () => {
  test("numbers expected and predicted items and embeds the rubric", () => {
    const prompt = buildJudgePrompt(episode, result(["User swapped coffee for green tea."], 1));
    expect(prompt).toContain("compound: merges two or more expected claims");
    expect(prompt).toContain("[1] (preference) User drinks green tea in the mornings.");
    expect(prompt).toContain("[0] (preference) User swapped coffee for green tea.");
    expect(prompt).toContain("[0] (User, p0, green tea)");
    expect(PROMPT_VERSION).toMatch(/^[0-9a-f]{12}$/);
  });

  test("says when the fixture lists no triples", () => {
    const { entities: _, ...expected } = episode.expected;
    const prompt = buildJudgePrompt({ ...episode, expected }, result(["x"]));
    expect(prompt).toContain("not specified for this conversation");
  });
});

describe("parseVerdict", () => {
  const sizes = { nPred: 2, nRef: 2, nEntPred: 2 };

  test("accepts a complete verdict and drops coverage from non-covering labels", () => {
    const raw = JSON.stringify({
      ...compoundVerdict,
      claims: [compoundVerdict.claims[0], { ...compoundVerdict.claims[1], expected: [0] }],
    });
    const v = parseVerdict(raw, sizes);
    expect(v.claims[0]?.expected).toEqual([0, 1]);
    expect(v.claims[1]?.expected).toEqual([]);
  });

  test("rejects missing, repeated or out-of-range labels", () => {
    const bad = (patch: Partial<ClaimJudgeVerdict>) => () =>
      parseVerdict(JSON.stringify({ ...compoundVerdict, ...patch }), sizes);
    expect(bad({ claims: [compoundVerdict.claims[0] as never] })).toThrow("labelled 1 of 2");
    expect(
      bad({ claims: [compoundVerdict.claims[0], compoundVerdict.claims[0]] as never }),
    ).toThrow("repeated");
    expect(
      bad({ claims: [{ index: 0, label: "matches", expected: [5], reason: "" }] as never }),
    ).toThrow("outside");
    expect(
      bad({ claims: [{ index: 0, label: "great", expected: [], reason: "" }] as never }),
    ).toThrow("not one of");
    expect(() => parseVerdict("not json", sizes)).toThrow("not JSON");
  });
});

describe("judgeMetrics", () => {
  test("a compound claim covers its expected claims but is counted as compound", () => {
    const m = judgeMetrics(compoundVerdict, 2);
    expect(m.judgeClaimRecall).toBe(1);
    expect(m.judgeClaimPrecision).toBe(0.5);
    expect(m.compoundRate).toBe(0.5);
    expect(m.noiseRate).toBe(0.5);
    expect(m.judgeEntityPrecision).toBe(0.5);
  });

  test("partial claims are accepted but don't count toward recall", () => {
    const m = judgeMetrics(
      {
        claims: [{ index: 0, label: "partial", expected: [0], reason: "" }],
        entities: [],
        summary: "",
      },
      2,
    );
    expect(m.judgeClaimPrecision).toBe(1);
    expect(m.judgeClaimRecall).toBe(0);
    expect(m.judgeEntityPrecision).toBeNull();
  });
});

describe("createClaimJudge", () => {
  test("skips the call when nothing was predicted", async () => {
    let calls = 0;
    const judge = createClaimJudge({
      generate: async () => {
        calls++;
        return "{}";
      },
      model: "m",
      maxRetries: 0,
    });
    const record = await judge(episode, result([]));
    expect(calls).toBe(0);
    expect(record.synthetic).toBe(true);
    expect(judgeMetrics(record.verdict as ClaimJudgeVerdict, 2).judgeClaimRecall).toBe(0);
  });

  test("an invalid response becomes an error record", async () => {
    const judge = createClaimJudge({
      generate: async () => JSON.stringify({ claims: [], entities: [], summary: "" }),
      model: "m",
      maxRetries: 0,
    });
    const record = await judge(episode, result(["a"]));
    expect(record.verdict).toBeNull();
    expect(record.error).toContain("labelled 0 of 1");
    expect(record.promptVersion).toBe(PROMPT_VERSION);
  });
});

describe("judge usage", () => {
  test("usage returned by the model is kept on the record", async () => {
    const judge = createClaimJudge({
      generate: async () => ({
        text: JSON.stringify(compoundVerdict),
        usage: { model: "m", calls: 1, inputTokens: 900, outputTokens: 120 },
      }),
      model: "m",
      maxRetries: 0,
    });
    const record = await judge(episode, result(["User swapped coffee for green tea.", "x"], 2));
    expect(record.usage?.inputTokens).toBe(900);
    expect(record.verdict).not.toBeNull();
  });
});

describe("runner + summary with a judge", () => {
  const fakeEmbed = async (texts: string[]) => texts.map(() => [1, 0]);

  test("judge metrics land on the row and pool into the summary", async () => {
    const run = createRunner({
      extract: async () => result(["User swapped coffee for green tea.", "It is nice out."], 2),
      embed: fakeEmbed,
      simThreshold: 0.8,
      maxRetries: 0,
      judge: createClaimJudge({
        generate: async () => JSON.stringify(compoundVerdict),
        model: "m",
        maxRetries: 0,
      }),
    });
    const row = await run(episode, 0);
    expect(row.error).toBeUndefined();
    expect(row.judgeMetrics?.compoundRate).toBe(0.5);

    const failed: EpisodeRun = {
      ...row,
      episodeId: "other",
      judge: {
        model: "m",
        promptVersion: PROMPT_VERSION,
        verdict: null,
        synthetic: false,
        error: "x",
      },
      judgeMetrics: undefined,
    };
    const s = judgeSummary([row, failed]);
    expect(s.compound_claim_rate).toBe(0.5);
    expect(s.judge_claim_recall).toBe(1);
    expect(s.judge_failure_rate).toBe(0.5);
    const keys = new Set(catalogFor([]).map((spec) => spec.key));
    for (const key of Object.keys(s)) expect(keys.has(key)).toBe(true);
  });

  test("a failing judge doesn't fail the episode", async () => {
    const run = createRunner({
      extract: async () => result(["a"]),
      embed: fakeEmbed,
      simThreshold: 0.8,
      maxRetries: 0,
      judge: createClaimJudge({
        generate: async () => {
          throw new Error("schema mismatch");
        },
        model: "m",
        maxRetries: 0,
      }),
    });
    const row = await run(episode, 0);
    expect(row.error).toBeUndefined();
    expect(row.metrics?.claims.nPred).toBe(1);
    expect(row.judge?.error).toBe("schema mismatch");
  });

  test("no judge leaves the summary unchanged", () => {
    expect(judgeSummary([{ episodeId: "a", run: 0, latencyMs: 1 }])).toEqual({});
  });
});
