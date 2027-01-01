/**
 * Runs one dreaming session through the steps of whimsync's `runDreamPipeline`
 * (the code under test) with the in-memory retriever, then scores it. The
 * summary that production writes of each ingestion first is not run.
 *
 * The per-unit extraction results are merged into one result (tempIds are
 * prefixed per unit) so the claims suite's scorer and judge apply unchanged.
 * On top, the session is scored on the filter (against chunk signal labels),
 * retrieval (were the expected mutation targets shown to the LLM?), TTLs and
 * cost inputs (calls and tokens per model).
 */
import type { CognitiveExtractionResult, DreamingConfig, ModelUsage } from "@whimsync/core";
import {
  consolidateUnit,
  type DreamDeps,
  type DreamOutcome,
  type UnitOutcome,
} from "@whimsync/worker/cognitive/consolidator";
import { buildExtractionUnits } from "@whimsync/worker/cognitive/contextPrep";
import { type DreamChunk, filterChunks } from "@whimsync/worker/cognitive/noiseGate";
import { dedupeEntityRelationships } from "@whimsync/worker/mutations/validateMutations";
import type { JevCaller } from "@whimsync/worker/services/jevClient";
import { executeStructuredExtraction } from "@whimsync/worker/services/llmService";
import { classifyError, errorMessage, type RateLimiter, withRetry } from "../gemini";
import { type ClaimJudge, judgeMetrics } from "../judge";
import { matchClaims, scoreEpisode } from "../metrics";
import { cachedEmbedder, type Embedder, type EpisodeRun } from "../runner";
import { createMutableSessionRetriever } from "./retriever";
import { asEpisode, type DreamSession, type PriorClaim, SESSION_NOW } from "./sessions";

/** A pipeline outcome without the ingestion summaries, which are not run here. */
export type SessionOutcome = Omit<DreamOutcome, "analysis">;

export interface ChunkVerdict {
  index: number;
  /** Null: unlabelled, not scored. */
  signal: boolean | null;
  score: number | null;
  kept: boolean;
}

export interface DreamMetrics {
  /** Signal chunks that reached the LLM (losing signal loses memories). */
  signalRecall: number | null;
  /** Noise chunks dropped before the LLM. */
  noiseDropRate: number | null;
  /** Labelled chunks with the right keep/drop decision. */
  filterAccuracy: number | null;
  /** Expected mutation targets present in some unit's candidates. */
  retrievalTargetRecall: number | null;
  /** Mean best 1-based candidate rank of retrieved expected mutation targets. */
  retrievalTargetMeanRank: number | null;
  /** Pre-existing prior claims mutated (update/retract) without an expected mutation. */
  unexpectedMutations: number;
  /** Mutations targeting claims committed earlier within the same session run. */
  intraSessionMutations: number;
  /** Mutation targets attempted more than once across the session. */
  repeatedMutationTargets: number;
  /** Mutations failing unit-level structural checks (bad target/replacement). */
  invalidMutationRefs: number;
  /** Matched temporary/durable claims whose forgetAfter presence is right. */
  forgetAfterAccuracy: number | null;
  units: number;
  llmCalls: number;
  filterCalls: number;
  filterErrors: number;
  unitErrors: number;
  chunksToLlm: number;
  totalChunks: number;
}

export interface DreamRunDetail {
  chunks: ChunkVerdict[];
  units: {
    chunkIndexes: number[];
    prevContextIndex: number | null;
    candidateIds: string[];
    latencyMs: number;
    error?: string;
  }[];
  usage: { filter: ModelUsage[]; consolidation: ModelUsage[] };
  filterLatencyMs: number;
  filterErrors: string[];
  metrics: DreamMetrics;
}

export interface DreamRun extends EpisodeRun {
  dream?: DreamRunDetail;
}

/**
 * Merges unit results into the final active session state (tempIds get a `u<i>_` prefix):
 * drops claims (and their entity edges) superseded by a valid later intra-session mutation,
 * and deduplicates entity quintuplets using production `dedupeEntityRelationships`.
 */
export function mergeUnitResults(outcome: SessionOutcome): CognitiveExtractionResult {
  const merged: CognitiveExtractionResult = {
    claims: [],
    memoryRelationships: [],
    entityRelationships: [],
    mutations: [],
  };
  const claimUnit = new Map<string, number>();
  const supersededIntraIds = new Set<string>();
  const intraReplacement = new Map<string, string | null>();
  outcome.units.forEach((u, i) => {
    if (!u.result) return;
    const temp = new Set(u.result.claims.map((c) => c.tempId));
    const p = (id: string) => (temp.has(id) ? `u${i}_${id}` : id);
    for (const c of u.result.claims) {
      const id = p(c.tempId);
      claimUnit.set(id, i);
      merged.claims.push({ ...c, tempId: id });
    }
    merged.entityRelationships.push(
      ...u.result.entityRelationships.map((e) => ({ ...e, sourceTempId: p(e.sourceTempId) })),
    );
    merged.memoryRelationships.push(
      ...u.result.memoryRelationships.map((r) => ({
        ...r,
        sourceTempId: p(r.sourceTempId),
        targetIdOrTempId: p(r.targetIdOrTempId),
      })),
    );
    for (const m of u.result.mutations) {
      const replacementTempId = m.replacementTempId ? p(m.replacementTempId) : m.replacementTempId;
      const targetUnit = claimUnit.get(m.targetClaimId);
      const validRepl =
        m.action === "retract"
          ? !m.replacementTempId?.trim()
          : Boolean(m.replacementTempId?.trim() && temp.has(m.replacementTempId));
      if (targetUnit !== undefined && targetUnit < i && validRepl) {
        supersededIntraIds.add(m.targetClaimId);
        intraReplacement.set(
          m.targetClaimId,
          m.action === "update" ? (replacementTempId ?? null) : null,
        );
      }
      merged.mutations.push({
        ...m,
        replacementTempId,
      });
    }
  });
  if (supersededIntraIds.size > 0) {
    const resolveActive = (id: string | null | undefined): string | null => {
      let cur = id ?? null;
      const seen = new Set<string>();
      while (cur && intraReplacement.has(cur) && !seen.has(cur)) {
        seen.add(cur);
        cur = intraReplacement.get(cur) ?? null;
      }
      return cur;
    };
    merged.claims = merged.claims.filter((c) => !supersededIntraIds.has(c.tempId));
    merged.entityRelationships = merged.entityRelationships.filter(
      (e) => !supersededIntraIds.has(e.sourceTempId),
    );
    merged.memoryRelationships = merged.memoryRelationships.filter(
      (r) => !supersededIntraIds.has(r.sourceTempId) && !supersededIntraIds.has(r.targetIdOrTempId),
    );
    merged.mutations = merged.mutations.map((m) => {
      if (m.action !== "update" || !supersededIntraIds.has(m.replacementTempId ?? "")) return m;
      const finalRepl = resolveActive(m.replacementTempId);
      return finalRepl
        ? { ...m, replacementTempId: finalRepl }
        : { ...m, action: "retract", replacementTempId: null, retainedEvidence: [] };
    });
  }
  merged.entityRelationships = dedupeEntityRelationships(merged.entityRelationships);
  return merged;
}

function sumUsage(rows: ModelUsage[]): ModelUsage[] {
  const out = new Map<string, ModelUsage>();
  for (const r of rows) {
    const cur = out.get(r.model) ?? { model: r.model, calls: 0, inputTokens: 0, outputTokens: 0 };
    cur.calls += r.calls;
    cur.inputTokens += r.inputTokens;
    cur.outputTokens += r.outputTokens;
    out.set(r.model, cur);
  }
  return [...out.values()];
}

const ratio = (n: number, d: number) => (d ? n / d : null);

export function scoreDream(
  session: DreamSession,
  outcome: SessionOutcome,
  chunkIds: string[],
): { chunks: ChunkVerdict[]; metrics: Omit<DreamMetrics, "forgetAfterAccuracy"> } {
  const decisions = new Map(outcome.filter.decisions.map((d) => [d.chunkId, d]));
  const chunks = session.chunks.map((c, index) => {
    const d = decisions.get(chunkIds[index] as string);
    return { index, signal: c.signal, score: d?.score ?? null, kept: d?.kept ?? true };
  });
  const signal = chunks.filter((c) => c.signal);
  const noise = chunks.filter((c) => c.signal === false);
  const labelled = [...signal, ...noise];
  const candidateIds = new Set(outcome.units.flatMap((u) => u.candidates.map((c) => c.id)));
  const targets = session.expected.mutations.map((m) => m.targetClaimId);
  const targetRanks = targets
    .map((t) => {
      let best = Number.POSITIVE_INFINITY;
      for (const u of outcome.units) {
        const idx = u.candidates.findIndex((c) => c.id === t);
        if (idx !== -1 && idx + 1 < best) best = idx + 1;
      }
      return Number.isFinite(best) ? best : null;
    })
    .filter((r): r is number => r !== null);
  const priorIds = new Set(session.priorClaims.map((c) => c.id));
  const allowedTargets = new Set(
    session.expected.mutations.filter((m) => m.action !== "noop").map((m) => m.targetClaimId),
  );
  const allMutations = outcome.units.flatMap((u) => u.result?.mutations ?? []);
  const mutationCounts = new Map<string, number>();
  for (const m of allMutations) {
    mutationCounts.set(m.targetClaimId, (mutationCounts.get(m.targetClaimId) ?? 0) + 1);
  }
  const unexpectedTargets = new Set(
    allMutations
      .filter((m) => priorIds.has(m.targetClaimId) && !allowedTargets.has(m.targetClaimId))
      .map((m) => m.targetClaimId),
  );
  const intraSessionMutations = allMutations.filter((m) => !priorIds.has(m.targetClaimId)).length;
  const repeatedMutationTargets = [...mutationCounts.values()].filter((c) => c > 1).length;
  let invalidMutationRefs = 0;
  for (const u of outcome.units) {
    const unitCandidates = new Set(u.candidates.map((c) => c.id));
    const unitTemps = new Set((u.result?.claims ?? []).map((c) => c.tempId));
    for (const m of u.result?.mutations ?? []) {
      const badTarget = !unitCandidates.has(m.targetClaimId);
      const badUpdate =
        m.action === "update" &&
        (!m.replacementTempId?.trim() || !unitTemps.has(m.replacementTempId));
      const badRetract = m.action === "retract" && Boolean(m.replacementTempId?.trim());
      if (badTarget || badUpdate || badRetract) invalidMutationRefs++;
    }
  }
  return {
    chunks,
    metrics: {
      signalRecall: ratio(signal.filter((c) => c.kept).length, signal.length),
      noiseDropRate: ratio(noise.filter((c) => !c.kept).length, noise.length),
      filterAccuracy: ratio(labelled.filter((c) => c.kept === c.signal).length, labelled.length),
      retrievalTargetRecall: ratio(
        targets.filter((t) => candidateIds.has(t)).length,
        targets.length,
      ),
      retrievalTargetMeanRank: targetRanks.length
        ? targetRanks.reduce((a, b) => a + b, 0) / targetRanks.length
        : null,
      unexpectedMutations: unexpectedTargets.size,
      intraSessionMutations,
      repeatedMutationTargets,
      invalidMutationRefs,
      units: outcome.units.length,
      llmCalls: outcome.units.filter((u) => u.usage).length,
      filterCalls: outcome.filter.usage.reduce((a, u) => a + u.calls, 0),
      filterErrors: outcome.filter.errors.length,
      unitErrors: outcome.units.filter((u) => u.error).length,
      chunksToLlm: chunks.filter((c) => c.kept).length,
      totalChunks: chunks.length,
    },
  };
}

export interface DreamRunnerOptions {
  config: DreamingConfig;
  embed: Embedder;
  simThreshold: number;
  maxRetries: number;
  limiter?: RateLimiter;
  judge?: ClaimJudge;
  /** Injected for tests; default is the real Jev / Gemini calls. */
  deps?: Partial<Omit<DreamDeps, "retrieve">>;
  log?: (message: string) => void;
}

/** At threshold 0 Jev can't drop anything, so the no-filter baseline skips the calls. */
export const isFilterOff = (config: DreamingConfig) => config.filter.threshold === 0;

const keepAll: JevCaller = async (request) => ({
  answers: Object.fromEntries(Object.keys(request.questions).map((k) => [k, 1])),
  inputTokens: 0,
  outputTokens: 0,
  model: "none",
});

export function createDreamRunner(options: DreamRunnerOptions) {
  const filterOff = isFilterOff(options.config);
  const embed = cachedEmbedder((texts) =>
    withRetry(() => options.embed(texts), { maxRetries: options.maxRetries }).then((r) => r.value),
  );

  return async function runSession(session: DreamSession, run: number): Promise<DreamRun> {
    const start = performance.now();
    const chunkIds = session.chunks.map((_, i) => `${session.id}:${i}`);
    const chunks: DreamChunk[] = session.chunks.map((c, i) => ({
      id: chunkIds[i] as string,
      index: i,
      text: c.text,
    }));
    try {
      const baseExtract = options.deps?.extract;
      const {
        value: { outcome, committedClaims },
        attempts,
      } = await withRetry(
        async () => {
          const pipelineStart = performance.now();
          const filter = await filterChunks({ chunks }, options.config.filter, {
            ...options.deps,
            ...(filterOff && { jev: keepAll }),
          });
          if (filterOff) filter.usage = [];

          const units = buildExtractionUnits(
            { chunks, decisions: filter.decisions },
            options.config.context,
          );
          const sessionRetriever = createMutableSessionRetriever(
            session,
            options.config.retrieval,
            embed,
          );
          const unitDeps: DreamDeps = {
            now: SESSION_NOW,
            retrieve: (unit) => sessionRetriever.retrieve(unit.chunks.map((c) => c.text)),
            extract: async (text, candidates, extractOptions) => {
              // Pace every consolidation call against the model's RPM.
              await options.limiter?.acquire();
              return (baseExtract ?? executeStructuredExtraction)(text, candidates, extractOptions);
            },
          };

          // Run units sequentially and commit each result into the live pool, matching dreamRun.ts.
          const unitOutcomes: UnitOutcome[] = [];
          const committedClaims: PriorClaim[] = [];
          for (let i = 0; i < units.length; i++) {
            const unitOutcome = await consolidateUnit(
              units[i] as (typeof units)[number],
              options.config,
              unitDeps,
            );
            unitOutcomes.push(unitOutcome);
            if (unitOutcome.result) {
              const added: PriorClaim[] = unitOutcome.result.claims.map((c) => ({
                id: `u${i}_${c.tempId}`,
                content: c.content,
                kind: c.kind,
                sameSource: true,
                ageDays: 0,
                ...(c.forgetAfter &&
                  !Number.isNaN(Date.parse(c.forgetAfter)) && { forgetAfter: c.forgetAfter }),
              }));
              sessionRetriever.commit({
                added,
                supersededIds: unitOutcome.result.mutations.map((m) => m.targetClaimId),
              });
              committedClaims.push(...added);
            }
          }

          const outcome: SessionOutcome = {
            filter,
            units: unitOutcomes,
            latencyMs: performance.now() - pipelineStart,
          };
          // Retry the whole session when a unit hit a transient model error.
          const transient = outcome.units.find(
            (u) => u.error && classifyError(u.error) === "transient",
          );
          if (transient) throw new Error(transient.error);
          return { outcome, committedClaims };
        },
        {
          maxRetries: options.maxRetries,
          onRetry: ({ attempt, waitMs }) =>
            options.log?.(
              `${session.id}: transient error, retrying in ${(waitMs / 1000).toFixed(1)}s (${attempt}/${options.maxRetries})`,
            ),
        },
      );

      const result = mergeUnitResults(outcome);
      const candidateIds = [
        ...new Set(outcome.units.flatMap((u) => u.candidates.map((c) => c.id))),
      ];
      const episode = asEpisode(session, candidateIds, committedClaims);
      const [pred, ref, judge] = await Promise.all([
        embed(result.claims.map((c) => c.content)),
        embed(episode.expected.claims.map((c) => c.content)),
        options.judge?.(episode, result, { now: SESSION_NOW }),
      ]);
      if (judge?.error) options.log?.(`${session.id}: judge failed: ${judge.error}`);
      const metrics = scoreEpisode({
        episode,
        result,
        predClaimEmbeddings: pred,
        refClaimEmbeddings: ref,
        simThreshold: options.simThreshold,
      });

      const matches = matchClaims(pred, ref, options.simThreshold);
      const ttl = matches.map(
        (m) =>
          Boolean(result.claims[m.predIndex]?.forgetAfter) ===
          Boolean(session.expected.claims[m.refIndex]?.temporary),
      );
      const scored = scoreDream(session, outcome, chunkIds);
      const indexOf = (id: string) => chunkIds.indexOf(id);

      return {
        episodeId: session.id,
        run,
        latencyMs: performance.now() - start,
        attempts,
        result,
        metrics,
        ...(judge && {
          judge,
          judgeMetrics: judge.verdict
            ? judgeMetrics(judge.verdict, episode.expected.claims.length)
            : undefined,
        }),
        dream: {
          chunks: scored.chunks,
          units: outcome.units.map((u) => ({
            chunkIndexes: u.unit.chunks.map((c) => indexOf(c.id)),
            prevContextIndex: u.unit.prevContext ? indexOf(u.unit.prevContext.id) : null,
            candidateIds: u.candidates.map((c) => c.id),
            latencyMs: u.latencyMs,
            ...(u.error && { error: u.error }),
          })),
          usage: {
            filter: outcome.filter.usage,
            consolidation: sumUsage(outcome.units.flatMap((u) => (u.usage ? [u.usage] : []))),
          },
          filterLatencyMs: outcome.filter.latencyMs,
          filterErrors: outcome.filter.errors,
          metrics: {
            ...scored.metrics,
            forgetAfterAccuracy: ttl.length ? ttl.filter(Boolean).length / ttl.length : null,
          },
        },
        ...(outcome.units.some((u) => u.error) && {
          error: outcome.units.find((u) => u.error)?.error?.slice(0, 300),
        }),
      };
    } catch (err) {
      return {
        episodeId: session.id,
        run,
        latencyMs: performance.now() - start,
        error: errorMessage(err).slice(0, 300),
      };
    }
  };
}
