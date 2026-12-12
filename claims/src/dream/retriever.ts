/**
 * In-memory Step 4c retriever over a session's prior claims, mirroring the
 * production Postgres retriever: vector (cosine against the mean of the unit's
 * chunk embeddings), BM25 (Okapi, whimsync's `bm25Rank` on `bm25QueryText`), each
 * cut to top K, then fused with whimsync's `reciprocalRankFusion`, plus recent
 * same-source claims. Expired claims are never returned.
 */
import type { CandidateClaim, DreamingConfig } from "@whimsync/core";
import {
  bm25QueryText,
  bm25Rank,
  meanPoolNormalized,
  reciprocalRankFusion,
  retrievalSignals,
} from "@whimsync/worker/cognitive/retrieval";
import { cosine } from "../metrics";
import type { Embedder } from "../runner";
import { type DreamSession, type PriorClaim, SESSION_NOW } from "./sessions";

const DAY_MS = 86_400_000;

export function recordedAt(claim: PriorClaim, now = SESSION_NOW): Date {
  return new Date(now.getTime() - (claim.ageDays ?? 30) * DAY_MS);
}

export function liveClaims(session: DreamSession, now = SESSION_NOW): PriorClaim[] {
  return session.priorClaims.filter(
    (c) => !c.forgetAfter || new Date(c.forgetAfter).getTime() > now.getTime(),
  );
}

export function createSessionRetriever(
  session: DreamSession,
  config: DreamingConfig["retrieval"],
  embed: Embedder,
  now = SESSION_NOW,
) {
  const pool = liveClaims(session, now);
  const byId = new Map(pool.map((c) => [c.id, c]));
  const signals = retrievalSignals(config.strategy);

  return async (chunkTexts: string[]): Promise<CandidateClaim[]> => {
    if (!pool.length || config.topK === 0) return [];
    const lists: string[][] = [];
    if (signals.vector) {
      const vectors = await embed([...chunkTexts, ...pool.map((c) => c.content)]);
      const query = meanPoolNormalized(vectors.slice(0, chunkTexts.length));
      const docs = vectors.slice(chunkTexts.length);
      lists.push(
        pool
          .map((c, i) => ({ id: c.id, sim: cosine(query as number[], docs[i] as number[]) }))
          .sort((a, b) => b.sim - a.sim)
          .slice(0, config.topK)
          .map((d) => d.id),
      );
    }
    if (signals.bm25) {
      lists.push(
        bm25Rank(
          bm25QueryText(chunkTexts.join("\n\n")),
          pool.map((c) => ({ id: c.id, text: c.content })),
        ).slice(0, config.topK),
      );
    }
    const pinned = signals.recent
      ? pool
          .filter((c) => c.sameSource)
          .sort((a, b) => (a.ageDays ?? 30) - (b.ageDays ?? 30))
          .slice(0, config.recentK)
          .map((c) => c.id)
      : [];
    const ids = reciprocalRankFusion(lists, { k: config.rrfK, topK: config.topK, pinned });
    return ids
      .map((id) => byId.get(id))
      .filter((c): c is PriorClaim => Boolean(c))
      .map((c) => ({ id: c.id, content: c.content, kind: c.kind, recordedAt: recordedAt(c, now) }));
  };
}
