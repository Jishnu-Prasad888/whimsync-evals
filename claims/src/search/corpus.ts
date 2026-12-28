/**
 * The hand-written corpus of the search benchmark, `fixtures/search/corpus.json`, plus the chunks and
 * prior claims of the session fixtures as distractors, so that a top 10 is not trivial.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const FIXTURES = join(import.meta.dir, "../../fixtures");

export interface CorpusChunk {
  id: string;
  text: string;
  heading?: string;
}
export interface CorpusClaim {
  id: string;
  content: string;
  /** The chunk that is its evidence. */
  chunk?: string;
  status?: "active" | "superseded";
}
export interface CorpusSource {
  title: string;
  chunks: CorpusChunk[];
  claims: CorpusClaim[];
}
export interface SearchQuery {
  id: string;
  /** `lookup` paraphrases, `exact` repeats words or codes, `none` has no answer. */
  kind: "lookup" | "exact" | "none";
  query: string;
  /** Each fact needed for the answer, as the rows that state it. Any one of them will do. */
  evidence: string[][];
  /** Outdated rows that must not be returned at any rank. */
  never?: string[];
}
export interface Corpus {
  sources: CorpusSource[];
  queries: SearchQuery[];
}

export function loadCorpus(): Corpus {
  const corpus: Corpus = JSON.parse(readFileSync(join(FIXTURES, "search/corpus.json"), "utf-8"));
  const problems = corpusProblems(corpus);
  if (problems.length) throw new Error(`Invalid search corpus:\n${problems.join("\n")}`);
  return corpus;
}

export function corpusProblems({ sources, queries }: Corpus): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  const add = (id: string) => {
    if (seen.has(id)) problems.push(`duplicate id ${id}`);
    seen.add(id);
  };
  for (const source of sources) {
    const chunks = new Set(source.chunks.map((c) => c.id));
    for (const row of [...source.chunks, ...source.claims]) add(row.id);
    for (const claim of source.claims) {
      if (claim.chunk && !chunks.has(claim.chunk)) problems.push(`${claim.id}: unknown chunk`);
    }
  }
  const rows = new Set(seen);
  for (const q of queries) {
    add(q.id);
    for (const id of [...q.evidence.flat(), ...(q.never ?? [])]) {
      if (!rows.has(id)) problems.push(`${q.id}: unknown row ${id}`);
    }
    if ((q.kind === "none") !== (q.evidence.length === 0)) {
      problems.push(`${q.id}: only 'none' queries have no evidence`);
    }
  }
  return problems;
}

export function loadDistractors(): CorpusSource[] {
  const dir = join(FIXTURES, "sessions");
  const seen = new Set<string>();
  const fresh = (text: string) => !seen.has(text) && Boolean(seen.add(text));
  return readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .flatMap((file) => {
      const sessions: {
        id: string;
        chunks: { text: string }[];
        priorClaims?: { content: string }[];
      }[] = JSON.parse(readFileSync(join(dir, file), "utf-8"));
      return sessions.map((s) => ({
        title: s.id,
        chunks: s.chunks
          .filter((c) => fresh(c.text))
          .map((c, i) => ({ id: `${s.id}/chunk-${i}`, text: c.text })),
        claims: (s.priorClaims ?? [])
          .filter((c) => fresh(c.content))
          .map((c, i) => ({ id: `${s.id}/claim-${i}`, content: c.content })),
      }));
    });
}
