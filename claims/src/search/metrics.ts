import type { SearchQuery } from "./corpus";

export interface RankedRow {
  id: string;
  similarity: number | null;
}
export interface QueryRun {
  query: SearchQuery;
  /** Every returned row, best first. */
  rows: RankedRow[];
}

const TOP_K = 10;
export const mean = (values: number[]) =>
  values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : 0;

export function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? 0;
}

export const isAnswerable = (run: QueryRun) => run.query.kind !== "none";

/** Share of the query's evidence stated by at least one of the top 10 rows. */
export function recallAt10({ query, rows }: QueryRun): number {
  const top = new Set(rows.slice(0, TOP_K).map((r) => r.id));
  return mean(query.evidence.map((ids) => (ids.some((id) => top.has(id)) ? 1 : 0)));
}

export function reciprocalRank({ query, rows }: QueryRun): number {
  const relevant = new Set(query.evidence.flat());
  const index = rows.slice(0, TOP_K).findIndex((r) => relevant.has(r.id));
  return index < 0 ? 0 : 1 / (index + 1);
}

export interface SearchMetrics {
  recallAt10: number;
  mrr: number;
  recallByKind: Record<string, number>;
  /** Share of no-answer queries that return nothing. */
  noAnswerEmpty: number;
  /** Outdated rows returned at any rank. Must be 0. */
  outdatedReturned: number;
}

export function scoreRuns(runs: QueryRun[]): SearchMetrics {
  const answerable = runs.filter(isAnswerable);
  const kinds = [...new Set(answerable.map((r) => r.query.kind))].sort();
  return {
    recallAt10: mean(answerable.map(recallAt10)),
    mrr: mean(answerable.map(reciprocalRank)),
    recallByKind: Object.fromEntries(
      kinds.map((kind) => [
        kind,
        mean(answerable.filter((r) => r.query.kind === kind).map(recallAt10)),
      ]),
    ),
    noAnswerEmpty: mean(
      runs.filter((r) => !isAnswerable(r)).map((r) => (r.rows.length === 0 ? 1 : 0)),
    ),
    outdatedReturned: runs.reduce(
      (sum, { query, rows }) => sum + rows.filter((r) => query.never?.includes(r.id)).length,
      0,
    ),
  };
}

/** The runs as they would be with a minimum similarity (rows without one are kept). */
export function withMinSimilarity(runs: QueryRun[], min: number): QueryRun[] {
  return runs.map((run) => ({
    ...run,
    rows: run.rows.filter((r) => r.similarity === null || r.similarity >= min),
  }));
}

/**
 * How well the best similarity tells answerable queries from the others, whatever the cutoff:
 * the chance that an answerable query has the higher one (AUROC). 0.5 is a coin toss.
 */
export function answerSeparation(runs: QueryRun[]): number {
  const best = (run: QueryRun) => Math.max(0, ...run.rows.map((r) => r.similarity ?? 0));
  const none = runs.filter((r) => !isAnswerable(r)).map(best);
  return mean(
    runs
      .filter(isAnswerable)
      .map(best)
      .flatMap((a) => none.map((n) => (a > n ? 1 : a === n ? 0.5 : 0))),
  );
}

export interface Difference {
  mean: number;
  /** 95% confidence interval. The difference is only clear when it excludes 0. */
  low: number;
  high: number;
}

/** Mean difference `b - a` over the same queries, with a bootstrap interval (fixed seed). */
export function pairedDifference(a: number[], b: number[], rounds = 5000): Difference {
  const differences = b.map((value, i) => value - (a[i] as number));
  let state = 42;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const means = Array.from({ length: rounds }, () =>
    mean(differences.map(() => differences[Math.floor(random() * differences.length)] as number)),
  );
  return {
    mean: mean(differences),
    low: percentile(means, 0.025),
    high: percentile(means, 0.975),
  };
}
