/**
 * Dreaming summary: the claims-suite summary (claim/entity/mutation/judge
 * metrics) plus filter, retrieval, TTL and cost metrics per session.
 * Results files store token usage per row (filter, consolidation, judge);
 * `priceRows` turns it into dollars with the current extractor/pricing.toml,
 * so old runs can be repriced (`bun run dream -- --cost <file>`, and the UI).
 */
import { readFileSync } from "node:fs";
import type { ModelUsage } from "@whimsync/core";
import { CATALOG, type MetricSpec } from "../catalog";
import { mean } from "../metrics";
import { type RunSummary, summarizeRun } from "../summary";
import type { DreamMetrics, DreamRun } from "./runner";
import type { DreamSession } from "./sessions";

export type Prices = Record<string, { input_per_million: number; output_per_million: number }>;

/** Reads `[gemini]` and `[jev]` model prices from a pricing.toml. */
export function loadPrices(path: string): Prices {
  try {
    const toml = Bun.TOML.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    return { ...(toml.gemini as Prices), ...(toml.jev as Prices) };
  } catch {
    return {};
  }
}

/** Same lookup as the UI (extractor_eval/dreaming.py): bare, typesafe/ and models/ names. */
function priceFor(prices: Prices, model: string) {
  const bare = model.replace(/^(models|typesafe)\//, "");
  for (const name of [model, bare, `typesafe/${bare}`, `models/${bare}`]) {
    if (prices[name]) return prices[name];
  }
  return undefined;
}

/** USD for usage rows, or null when any model has no price. */
export function priceUsage(rows: ModelUsage[], prices: Prices): number | null {
  let total = 0;
  for (const r of rows) {
    const p = priceFor(prices, r.model);
    if (!p) return null;
    total += (r.inputTokens * p.input_per_million + r.outputTokens * p.output_per_million) / 1e6;
  }
  return total;
}

export interface TokenCount {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export function countTokens(rows: ModelUsage[]): TokenCount {
  const t = { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  for (const u of rows) {
    t.calls += u.calls;
    t.inputTokens += u.inputTokens;
    t.outputTokens += u.outputTokens;
  }
  t.totalTokens = t.inputTokens + t.outputTokens;
  return t;
}

export interface CostBreakdown {
  /** Filter + consolidation (the pipeline under test). */
  pipelineUsd: number | null;
  /** LLM judge; null when a price is missing or the run recorded no judge usage. */
  judgeUsd: number | null;
  totalUsd: number | null;
  sessions: number;
  /** Judged rows whose judge usage wasn't recorded (runs before usage tracking). */
  judgeUnrecorded: number;
  /** No row was judged (--no-judge). */
  judgeOff: boolean;
  missingPrices: string[];
  /** Tokens behind the cost; judge is null when off or not recorded. */
  tokens: {
    filter: TokenCount;
    consolidation: TokenCount;
    pipeline: TokenCount;
    judge: TokenCount | null;
    total: TokenCount | null;
    /** Session runs from before usage was recorded (their tokens are unknown). */
    pipelineUnrecorded: number;
  };
}

/** Prices every row of a run (all repeats) with the given prices. */
export function priceRows(rows: DreamRun[], prices: Prices): CostBreakdown {
  // Rows from before usage tracking have no dream.usage: unknown, not zero.
  const filter = rows.flatMap((r) => r.dream?.usage?.filter ?? []);
  const consolidation = rows.flatMap((r) => r.dream?.usage?.consolidation ?? []);
  const pipeline = [...filter, ...consolidation];
  const pipelineUnrecorded = rows.filter((r) => r.dream && !r.dream.usage).length;
  const judged = rows.filter((r) => r.judge && !r.judge.synthetic && !r.judge.error);
  const judge = judged.flatMap((r) => (r.judge?.usage ? [r.judge.usage] : []));
  const judgeUnrecorded = judged.length - judge.length;
  const missingPrices = [
    ...new Set([...pipeline, ...judge].map((u) => u.model).filter((m) => !priceFor(prices, m))),
  ].sort();
  const pipelineUsd = priceUsage(pipeline, prices);
  // No judged rows: the judge was off, which is not the same as $0.
  const judgeUsd = !judged.length || judgeUnrecorded ? null : priceUsage(judge, prices);
  return {
    pipelineUsd,
    judgeUsd,
    totalUsd:
      pipelineUsd === null || (judged.length && judgeUsd === null)
        ? null
        : pipelineUsd + (judgeUsd ?? 0),
    sessions: rows.length,
    judgeUnrecorded,
    judgeOff: !judged.length,
    missingPrices,
    tokens: {
      filter: countTokens(filter),
      consolidation: countTokens(consolidation),
      pipeline: countTokens(pipeline),
      judge: judged.length && !judgeUnrecorded ? countTokens(judge) : null,
      total: judged.length && judgeUnrecorded ? null : countTokens([...pipeline, ...judge]),
      pipelineUnrecorded,
    },
  };
}

const usd = (v: number | null) => (v === null ? "-" : `$${v.toFixed(v < 1 ? 4 : 2)}`);

export function formatCost(cost: CostBreakdown): string {
  const lines = [
    `Cost (${cost.sessions} session runs, current pricing.toml):`,
    `  pipeline (filter + consolidation)  ${usd(cost.pipelineUsd)}`,
    `  judge                              ${cost.judgeOff ? "off" : cost.judgeUnrecorded ? "not recorded" : usd(cost.judgeUsd)}`,
    `  total                              ${usd(cost.totalUsd)}`,
  ];
  const t = cost.tokens;
  const n = Math.max(1, cost.sessions);
  const num = (v: number) => Math.round(v).toLocaleString("en-US");
  const tok = (x: TokenCount | null) =>
    x
      ? `${num(x.totalTokens).padStart(9)}  (${num(x.inputTokens)} in / ${num(x.outputTokens)} out, ${x.calls} calls)`
      : "";
  if (t.pipelineUnrecorded) {
    lines.push(`Tokens: not recorded for ${t.pipelineUnrecorded} session run(s) (older results)`);
  } else {
    lines.push(
      "Tokens (in + out):",
      `  filter                             ${tok(t.filter)}`,
      `  consolidation                      ${tok(t.consolidation)}`,
      `  pipeline                           ${tok(t.pipeline)}`,
      `  judge                              ${cost.judgeOff ? "off" : t.judge ? tok(t.judge) : "not recorded"}`,
      `  total                              ${t.total ? tok(t.total) : "not recorded"}`,
      `  pipeline per session               ${num(t.pipeline.totalTokens / n).padStart(9)}`,
    );
  }
  if (cost.missingPrices.length) {
    lines.push(
      `  missing prices: ${cost.missingPrices.join(", ")} (add them to extractor/pricing.toml)`,
    );
  }
  return lines.join("\n");
}

export const DREAM_CATALOG: MetricSpec[] = [
  ...CATALOG,
  ...(
    [
      ["filter_signal_recall", "Signal kept", "higher", "Signal chunks that reached the LLM"],
      ["filter_noise_drop_rate", "Noise dropped", "higher", "Noise chunks dropped before the LLM"],
      [
        "filter_accuracy",
        "Filter accuracy",
        "higher",
        "Labelled chunks with the right keep/drop decision",
      ],
      [
        "retrieval_target_recall",
        "Retrieval target recall",
        "higher",
        "Expected mutation targets shown to the LLM",
      ],
      [
        "forget_after_accuracy",
        "forgetAfter accuracy",
        "higher",
        "Matched claims with the right TTL presence",
      ],
      ["chunks_to_llm_rate", "Chunks to LLM", "lower", "Share of chunks sent to consolidation"],
      ["filter_error_rate", "Filter errors", "lower", "Filter batches that failed open"],
    ] as const
  ).map(
    ([key, label, better, description]): MetricSpec => ({
      key,
      label,
      better,
      unit: "ratio",
      tolerance: "absolute",
      summary: true,
      description,
    }),
  ),
  ...(
    [
      ["llm_calls_per_session", "LLM calls / session", "Consolidation calls"],
      ["filter_calls_per_session", "Filter calls / session", "Jev or LLM filter requests"],
      [
        "unexpected_mutations_per_session",
        "Unexpected mutations / session",
        "Pre-existing prior claims updated/retracted without an expected mutation",
      ],
      [
        "repeated_mutation_targets_per_session",
        "Repeated mutation targets / session",
        "Targets mutated more than once across the session",
      ],
      [
        "invalid_mutation_refs_per_session",
        "Invalid mutation refs / session",
        "Mutations with missing/non-candidate targets or invalid replacement references",
      ],
      [
        "retrieval_target_mean_rank",
        "Retrieval target rank",
        "Mean best 1-based candidate rank of expected mutation targets",
      ],
      ["input_tokens_per_session", "Input tokens / session", "Filter + consolidation input tokens"],
      [
        "output_tokens_per_session",
        "Output tokens / session",
        "Filter + consolidation output tokens",
      ],
      ["tokens_per_session", "Tokens / session", "Filter + consolidation tokens, in + out"],
      ["judge_tokens_per_session", "Judge tokens / session", "LLM judge tokens, in + out"],
    ] as const
  ).map(
    ([key, label, description]): MetricSpec => ({
      key,
      label,
      better: "lower",
      unit: "count",
      tolerance: "relative",
      summary: true,
      description,
    }),
  ),
  {
    key: "intra_session_mutations_per_session",
    label: "Intra-session mutations / session",
    better: "none",
    unit: "count",
    tolerance: "relative",
    summary: true,
    description: "Mutations targeting claims committed earlier in the same session",
  },
  {
    key: "cost_usd_per_1k_sessions",
    label: "Cost / 1k sessions (USD)",
    better: "lower",
    unit: "count",
    tolerance: "relative",
    summary: true,
    description:
      "Filter + consolidation cost from extractor/pricing.toml (null when a price is missing)",
  },
];

DREAM_CATALOG.push(
  ...(
    [
      [
        "pipeline_cost_usd",
        "Pipeline cost (USD)",
        "Filter + consolidation cost of one pass over the sessions",
      ],
      ["judge_cost_usd", "Judge cost (USD)", "LLM judge cost of one pass over the sessions"],
      ["total_cost_usd", "Total cost (USD)", "Pipeline + judge cost of one pass over the sessions"],
    ] as const
  ).map(
    ([key, label, description]): MetricSpec => ({
      key,
      label,
      better: "lower",
      unit: "count",
      tolerance: "relative",
      summary: true,
      description,
    }),
  ),
);

const nonNull = (v: (number | null)[]) => v.filter((x): x is number => x !== null);

export function summarizeDreamRun(
  rows: DreamRun[],
  sessions: Map<string, DreamSession>,
  prices: Prices,
): RunSummary {
  const base = summarizeRun(
    rows,
    new Map([...sessions].map(([id, s]) => [id, { id, tags: s.tags } as never])),
  );
  const dreams = rows.flatMap((r) => (r.dream ? [r.dream] : []));
  if (!dreams.length) return base;
  const m = dreams.map((d) => d.metrics);
  const usage = dreams.map((d) => [...(d.usage?.filter ?? []), ...(d.usage?.consolidation ?? [])]);
  const costs = usage.map((u) => priceUsage(u, prices));
  const sumTokens = (k: "inputTokens" | "outputTokens") =>
    mean(usage.map((u) => u.reduce((a, r) => a + r[k], 0)));
  const pick = (f: (x: DreamMetrics) => number | null) => mean(nonNull(m.map(f)));
  const cost = priceRows(rows, prices);
  return {
    ...base,
    filter_signal_recall: pick((x) => x.signalRecall),
    filter_noise_drop_rate: pick((x) => x.noiseDropRate),
    filter_accuracy: pick((x) => x.filterAccuracy),
    retrieval_target_recall: pick((x) => x.retrievalTargetRecall),
    forget_after_accuracy: pick((x) => x.forgetAfterAccuracy),
    chunks_to_llm_rate:
      m.reduce((a, x) => a + x.chunksToLlm, 0) /
      Math.max(
        1,
        m.reduce((a, x) => a + x.totalChunks, 0),
      ),
    filter_error_rate: pick((x) => (x.filterCalls ? x.filterErrors / x.filterCalls : null)),
    llm_calls_per_session: pick((x) => x.llmCalls),
    filter_calls_per_session: pick((x) => x.filterCalls),
    unexpected_mutations_per_session: pick((x) =>
      typeof x.unexpectedMutations === "number" ? x.unexpectedMutations : null,
    ),
    repeated_mutation_targets_per_session: pick((x) =>
      typeof x.repeatedMutationTargets === "number" ? x.repeatedMutationTargets : null,
    ),
    invalid_mutation_refs_per_session: pick((x) =>
      typeof x.invalidMutationRefs === "number" ? x.invalidMutationRefs : null,
    ),
    intra_session_mutations_per_session: pick((x) =>
      typeof x.intraSessionMutations === "number" ? x.intraSessionMutations : null,
    ),
    retrieval_target_mean_rank: pick((x) =>
      typeof x.retrievalTargetMeanRank === "number" ? x.retrievalTargetMeanRank : null,
    ),
    input_tokens_per_session: sumTokens("inputTokens"),
    output_tokens_per_session: sumTokens("outputTokens"),
    tokens_per_session: mean(usage.map((u) => countTokens(u).totalTokens)),
    judge_tokens_per_session: mean(
      rows.flatMap((r) =>
        r.judge?.usage && !r.judge.synthetic && !r.judge.error
          ? [r.judge.usage.inputTokens + r.judge.usage.outputTokens]
          : [],
      ),
    ),
    cost_usd_per_1k_sessions: costs.some((c) => c === null)
      ? null
      : (mean(costs as number[]) ?? 0) * 1000,
    pipeline_cost_usd: cost.pipelineUsd,
    judge_cost_usd: cost.judgeUsd,
    total_cost_usd: cost.totalUsd,
  };
}
