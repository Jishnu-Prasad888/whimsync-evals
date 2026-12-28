import { describe, expect, test } from "bun:test";
import { corpusProblems, loadCorpus, loadDistractors } from "../src/search/corpus";
import { embedCached } from "../src/search/embeddings";
import { FORMATS } from "../src/search/formats";
import {
  answerSeparation,
  pairedDifference,
  percentile,
  type QueryRun,
  scoreRuns,
  withMinSimilarity,
} from "../src/search/metrics";

const run = (
  kind: "lookup" | "exact" | "none",
  evidence: string[][],
  rows: [string, number | null][],
  never?: string[],
): QueryRun => ({
  query: { id: "q", kind, query: "q", evidence, never },
  rows: rows.map(([id, similarity]) => ({ id, similarity })),
});

describe("search corpus", () => {
  test("is valid, with every kind of query and enough distractors", () => {
    const corpus = loadCorpus();
    expect(new Set(corpus.queries.map((q) => q.kind))).toEqual(
      new Set(["lookup", "exact", "none"]),
    );
    const distractors = loadDistractors();
    expect(corpusProblems({ ...corpus, sources: [...corpus.sources, ...distractors] })).toEqual([]);
    expect(distractors.flatMap((s) => [...s.chunks, ...s.claims]).length).toBeGreaterThan(300);
  });

  test("reports broken labels", () => {
    expect(
      corpusProblems({
        sources: [{ title: "s", chunks: [], claims: [{ id: "a", content: "x", chunk: "gone" }] }],
        queries: [
          { id: "q1", kind: "lookup", query: "x", evidence: [["missing"]] },
          { id: "q2", kind: "none", query: "x", evidence: [["a"]] },
        ],
      }),
    ).toHaveLength(3);
  });
});

describe("search metrics", () => {
  test("scores recall, MRR, no-answer queries and outdated rows", () => {
    const metrics = scoreRuns([
      run(
        "lookup",
        [["a"], ["b"]],
        [
          ["x", 0.9],
          ["a", 0.8],
          ["old", 0.1],
        ],
        ["old"],
      ),
      // Either row states the fact
      run("exact", [["c", "c-claim"]], [["c-claim", 0.9]]),
      run("none", [], [["x", 0.2]]),
      run("none", [], []),
    ]);
    expect(metrics).toEqual({
      recallAt10: 0.75,
      mrr: 0.75,
      recallByKind: { lookup: 0.5, exact: 1 },
      noAnswerEmpty: 0.5,
      outdatedReturned: 1,
    });
  });

  test("ignores relevant rows below rank 10", () => {
    const filler = Array.from({ length: 10 }, (_, i): [string, number] => [`x${i}`, 0.5]);
    expect(scoreRuns([run("lookup", [["a"]], [...filler, ["a", 0.5]])])).toMatchObject({
      recallAt10: 0,
      mrr: 0,
    });
  });

  test("applies a minimum similarity but keeps rows without one", () => {
    const [cut] = withMinSimilarity(
      [
        run(
          "lookup",
          [["a"]],
          [
            ["a", 0.4],
            ["b", null],
          ],
        ),
      ],
      0.5,
    );
    expect(cut?.rows.map((r) => r.id)).toEqual(["b"]);
  });

  test("measures how well similarity separates answerable queries", () => {
    const answerable = run("lookup", [["a"]], [["a", 0.8]]);
    expect(answerSeparation([answerable, run("none", [], [["x", 0.5]])])).toBe(1);
    expect(answerSeparation([answerable, run("none", [], [["x", 0.8]])])).toBe(0.5);
  });

  test("gives an interval that tells a clear difference from noise", () => {
    const zeros = new Array<number>(100).fill(0);
    const clear = pairedDifference(
      zeros,
      zeros.map((_, i) => (i % 2 ? 1 : 0)),
    );
    expect(clear.mean).toBe(0.5);
    expect(clear.low).toBeGreaterThan(0.35);
    expect(clear.high).toBeLessThan(0.65);
    const noise = pairedDifference(
      zeros,
      zeros.map((_, i) => (i % 2 ? 1 : -1)),
    );
    expect(noise.low).toBeLessThan(0);
    expect(noise.high).toBeGreaterThan(0);
  });

  test("percentile", () => {
    expect(percentile([4, 1, 3, 2], 0.5)).toBe(2);
    expect(percentile([4, 1, 3, 2], 0.95)).toBe(4);
  });
});

test("embeddings are requested once per model and text", async () => {
  const path = `${process.env.TMPDIR ?? "/tmp"}/search-embeddings-${crypto.randomUUID()}.sqlite`;
  const requested: string[][] = [];
  const embed = async (texts: string[]) => {
    requested.push(texts);
    return texts.map((t) => [t.length, 0.5]);
  };
  try {
    await embedCached(["a", "bb", "a"], embed, "m1", path);
    const again = await embedCached(["bb", "ccc"], embed, "m1", path);
    expect(again.get("bb")).toEqual([2, 0.5]);
    await embedCached(["a"], embed, "m2", path);
    expect(requested).toEqual([["a", "bb"], ["ccc"], ["a"]]);
  } finally {
    await Bun.file(path).delete();
  }
});

test("prefixed format follows Google's retrieval format", () => {
  expect(FORMATS.prefixed?.query("q")).toBe("task: search result | query: q");
  expect(FORMATS.prefixed?.stored("t")).toBe("title: none | text: t");
  expect(FORMATS.prefixed?.stored("t", "Setup")).toBe("title: Setup | text: t");
});
