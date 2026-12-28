/** Writes the corpus to a temporary org, so that whimsync's own search code can query it. */
import { db, eq, schema } from "@whimsync/db";
import type { CorpusSource } from "./corpus";

export type EmbedStored = (text: string, title?: string) => number[] | null;

export interface SeededCorpus {
  workspaceId: string;
  /** Database id to corpus id. */
  idOf: Map<string, string>;
  cleanup: () => Promise<void>;
}

export async function seedCorpus(
  sources: CorpusSource[],
  embedding: EmbedStored,
): Promise<SeededCorpus> {
  const [org] = await db.insert(schema.orgs).values({ name: "search-evals" }).returning();
  const orgId = (org as { id: string }).id;
  const cleanup = async () => {
    await db.delete(schema.orgs).where(eq(schema.orgs.id, orgId));
  };
  try {
    const [workspace] = await db
      .insert(schema.workspaces)
      .values({ orgId, slug: "default", name: "Search evals", isDefault: true })
      .returning();
    const workspaceId = (workspace as { id: string }).id;
    const idOf = new Map<string, string>();

    for (const source of sources) {
      const [row] = await db
        .insert(schema.sources)
        .values({ orgId, workspaceId, title: source.title })
        .returning();
      const scope = { orgId, workspaceId, sourceId: (row as { id: string }).id };
      const chunkIds = new Map(source.chunks.map((c) => [c.id, crypto.randomUUID() as string]));
      const claims = source.claims.map((claim) => ({ claim, id: crypto.randomUUID() as string }));
      for (const [corpusId, id] of chunkIds) idOf.set(id, corpusId);
      for (const { claim, id } of claims) idOf.set(id, claim.id);

      if (source.chunks.length) {
        await db.insert(schema.chunks).values(
          source.chunks.map((chunk, i) => ({
            ...scope,
            id: chunkIds.get(chunk.id) as string,
            chunkIndex: i,
            chunkEndOffset: chunk.text.length,
            rawText: chunk.text,
            headingPath: chunk.heading,
            status: "completed" as const,
            embedding: embedding(chunk.text, chunk.heading),
          })),
        );
      }
      if (claims.length) {
        await db.insert(schema.memoryClaims).values(
          claims.map(({ claim, id }) => ({
            ...scope,
            id,
            content: claim.content,
            kind: "fact" as const,
            status: claim.status ?? ("active" as const),
            embedding: embedding(claim.content),
          })),
        );
      }
      const cited = claims.filter(({ claim }) => claim.chunk);
      if (cited.length) {
        await db.insert(schema.evidence).values(
          cited.map(({ claim, id }) => ({
            claimId: id,
            chunkId: chunkIds.get(claim.chunk as string) as string,
            excerpt: claim.content,
          })),
        );
      }
    }
    return { workspaceId, idOf, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
