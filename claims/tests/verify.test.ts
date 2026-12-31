import { describe, expect, test } from "bun:test";
import { VERDICTS } from "@whimsync/api/verify/judge";
import { caseProblems, loadCases } from "../src/verify/cases";
import { scoreVerify, type VerifyRun } from "../src/verify/metrics";

describe("verify cases", () => {
  test("are valid and cover every verdict", () => {
    const { cases } = loadCases();
    expect(caseProblems(cases)).toEqual([]);
    for (const verdict of VERDICTS) {
      expect(cases.filter((c) => c.expected === verdict).length).toBeGreaterThanOrEqual(10);
    }
  });
});

describe("verify scores", () => {
  const run = (expected: VerifyRun["expected"], verdict: VerifyRun["verdict"]): VerifyRun => ({
    id: "x",
    split: "test",
    statement: "x",
    expected,
    verdict,
    latencyMs: 1,
    inputTokens: 1,
    outputTokens: 1,
  });

  test("count wrong supported verdicts apart, and failures not as answers", () => {
    const score = scoreVerify([
      run("supported", "supported"),
      run("supported", "unknown"),
      run("outdated", "supported"),
      run("unknown", "unknown"),
      run("unknown", null),
    ]);
    expect(score).toMatchObject({ runs: 5, failed: 1, accuracy: 0.5, wrongSupported: 1 });
    expect(score.wrongSupportedRate).toBe(0.5);
    expect(score.byVerdict.supported).toEqual({ expected: 2, recall: 0.5, precision: 0.5 });
    expect(score.byVerdict.contradicted).toEqual({ expected: 0, recall: null, precision: null });
  });
});
