/**
 * Verify benchmark CLI: how well `POST /v1/verify` judges statements.
 *
 *   bun run verify                          # needs GEMINI_API_KEY and LLM_MODEL
 *   bun run verify -- --runs 3 --model <m>  # repeat every statement, try another model
 *
 * Runs whimsync's own judge, with its prompt and quote check, on labelled records. Search is not
 * part of it (`bun run search` measures that), so every statement has what it needs.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { judgeStatement } from "@whimsync/api/verify/judge";
import type { ModelUsage } from "@whimsync/core";
import { loadPrices, priceUsage } from "./src/dream/summary";
import { classifyError, errorMessage, RateLimiter, withRetry } from "./src/gemini";
import { gitSha, utcTimestamp } from "./src/results";
import { percentile } from "./src/search/metrics";
import { loadCases, type VerifyCase } from "./src/verify/cases";
import { scoreVerify, type VerifyRun } from "./src/verify/metrics";

const WHIMSYNC_ROOT = resolve(import.meta.dir, "../../whimsync");
const PRICING = resolve(import.meta.dir, "../extractor/pricing.toml");
/** The API's own limit for the whole request. */
const TIMEOUT_MS = 15_000;
const log = (message: string) => console.error(`[verify] ${message}`);

const { values } = parseArgs({
  options: {
    label: { type: "string", default: "run" },
    model: { type: "string", default: process.env.LLM_MODEL },
    runs: { type: "string", default: "1" },
    rpm: { type: "string", default: "0" },
    concurrency: { type: "string", default: "6" },
  },
});
const model = values.model;
if (!model) throw new Error("Set LLM_MODEL or --model");

function numberOption(name: "runs" | "rpm" | "concurrency", valid: (n: number) => boolean) {
  const n = values[name].trim() ? Number(values[name]) : Number.NaN;
  if (!valid(n)) throw new Error(`--${name} cannot be "${values[name]}"`);
  return n;
}
const isCount = (n: number) => Number.isInteger(n) && n > 0;
const repeats = numberOption("runs", isCount);
const concurrency = numberOption("concurrency", isCount);
const rpm = numberOption("rpm", (n) => Number.isFinite(n) && n >= 0);

const { now, cases } = loadCases();
const limiter = new RateLimiter(rpm);

async function runCase(c: VerifyCase): Promise<VerifyRun> {
  const { id, split, statement, expected } = c;
  let usage: ModelUsage | undefined;
  const tokens = () => ({
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
  });
  try {
    const { value, latencyMs } = await withRetry(
      () =>
        judgeStatement(statement, c.records, {
          model: model as string,
          now,
          abortSignal: AbortSignal.timeout(TIMEOUT_MS),
          onUsage: (u) => {
            usage = u;
          },
        }),
      { limiter, maxRetries: 3 },
    );
    return {
      id,
      split,
      statement,
      expected,
      verdict: value.verdict,
      explanation: value.explanation,
      quotes: value.quotes.map((q) => q.text),
      latencyMs,
      ...tokens(),
    };
  } catch (error) {
    const message = errorMessage(error);
    if (classifyError(message) === "fatal") throw error;
    return {
      id,
      split,
      statement,
      expected,
      verdict: null,
      error: message,
      latencyMs: 0,
      ...tokens(),
    };
  }
}

const queue = Array.from({ length: repeats }, () => cases).flat();
const total = queue.length;
const runs: VerifyRun[] = [];
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) runs.push(await runCase(next));
  }),
);
runs.sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));

const score = {
  ...scoreVerify(runs),
  bySplit: Object.fromEntries(
    (["tune", "test"] as const).map((split) => {
      const { accuracy, wrongSupported } = scoreVerify(runs.filter((r) => r.split === split));
      return [split, { accuracy, wrongSupported }];
    }),
  ),
};
const latencies = runs.filter((r) => r.verdict).map((r) => r.latencyMs);
const latencyMs = { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95) };
const costUsd = priceUsage(
  runs.map(({ inputTokens, outputTokens }) => ({ model, calls: 1, inputTokens, outputTokens })),
  loadPrices(PRICING),
);

const percent = (v: number | null) => (v === null ? "-" : `${(v * 100).toFixed(1)}%`);
console.table(
  Object.entries(score.byVerdict).map(([verdict, v]) => ({
    verdict,
    statements: v.expected,
    recall: percent(v.recall),
    precision: percent(v.precision),
  })),
);
for (const r of runs.filter((r) => r.verdict !== r.expected)) {
  console.log(`✗ ${r.id} "${r.statement}"`);
  console.log(
    `    expected ${r.expected}, got ${r.verdict ?? "an error"}: ${r.explanation ?? r.error}`,
  );
}
console.log(
  `\nAccuracy: ${percent(score.accuracy)} of ${total - score.failed} answered, ${score.failed} failed`,
);
console.log(
  `Wrong "supported": ${score.wrongSupported} (${percent(score.wrongSupportedRate)} of statements that are not)`,
);
for (const [split, { accuracy, wrongSupported }] of Object.entries(score.bySplit)) {
  console.log(`  ${split}: ${percent(accuracy)}, wrong "supported": ${wrongSupported}`);
}
console.log(`Latency: p50 ${Math.round(latencyMs.p50)} ms, p95 ${Math.round(latencyMs.p95)} ms`);
console.log(
  `Cost: ${costUsd === null ? "price missing" : `$${((costUsd / total) * 1000).toFixed(2)} per 1,000 statements`}`,
);

const dir = join(import.meta.dir, "results/verify");
mkdirSync(dir, { recursive: true });
const out = join(dir, `${utcTimestamp()}-${values.label}.json`);
writeFileSync(
  out,
  JSON.stringify(
    {
      label: values.label,
      model,
      whimsyncCommit: gitSha(WHIMSYNC_ROOT),
      score,
      latencyMs,
      costUsd,
      runs,
    },
    null,
    2,
  ),
);
log(`wrote ${out}`);
