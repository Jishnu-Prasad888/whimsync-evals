import { VERDICTS, type Verdict } from "@whimsync/api/verify/judge";

export interface VerifyRun {
  id: string;
  split: "tune" | "test";
  statement: string;
  expected: Verdict;
  /** Null when the call failed. */
  verdict: Verdict | null;
  explanation?: string;
  quotes?: string[];
  error?: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
}

const share = (part: number, whole: number) => (whole ? part / whole : null);

export function scoreVerify(runs: VerifyRun[]) {
  const answered = runs.filter((r) => r.verdict !== null);
  const correct = answered.filter((r) => r.verdict === r.expected);
  const saidSupported = answered.filter((r) => r.verdict === "supported");
  const wrongSupported = saidSupported.filter((r) => r.expected !== "supported");
  return {
    runs: runs.length,
    failed: runs.length - answered.length,
    accuracy: share(correct.length, answered.length),
    /** The harmful mistake: vouching for a statement that is not backed. */
    wrongSupported: wrongSupported.length,
    wrongSupportedRate: share(
      wrongSupported.length,
      answered.filter((r) => r.expected !== "supported").length,
    ),
    byVerdict: Object.fromEntries(
      VERDICTS.map((verdict) => {
        const expected = answered.filter((r) => r.expected === verdict);
        const said = answered.filter((r) => r.verdict === verdict);
        const right = expected.filter((r) => r.verdict === verdict).length;
        return [
          verdict,
          {
            expected: expected.length,
            recall: share(right, expected.length),
            precision: share(right, said.length),
          },
        ];
      }),
    ),
  };
}
