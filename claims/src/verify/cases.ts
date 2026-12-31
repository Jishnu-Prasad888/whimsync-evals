/** Labelled statements for `POST /v1/verify`, each with the records search would find. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { VERDICTS, type Verdict, type VerifyRecord } from "@whimsync/api/verify/judge";

interface FixtureRecord {
  id: string;
  kind: "memory" | "chunk";
  state: VerifyRecord["state"];
  text: string;
  date: string;
  /** Quotes behind a memory. */
  sourceText?: string[];
  /** Parts of a chunk that no longer hold. */
  outdatedText?: string[];
}

interface World {
  id: string;
  /** `test` was never used to adjust the prompt. Keep it that way. */
  split: Split;
  records: FixtureRecord[];
  statements: { statement: string; expected: Verdict }[];
}

export type Split = "tune" | "test";

export interface VerifyCase {
  id: string;
  split: Split;
  statement: string;
  expected: Verdict;
  records: VerifyRecord[];
}

const FIXTURE = join(import.meta.dir, "../../fixtures/verify/cases.json");

function toRecord(r: FixtureRecord): VerifyRecord {
  const place = { sourceId: "source", sourceTitle: null };
  const passage = (text: string, chunkId: string) => ({ text, chunkId, startOffset: 0, ...place });
  const isMemory = r.kind === "memory";
  return {
    ...place,
    memoryId: isMemory ? r.id : null,
    state: r.state,
    content: isMemory ? r.text : null,
    occurredAt: null,
    recordedAt: new Date(r.date),
    passages: isMemory
      ? (r.sourceText ?? []).map((text) => passage(text, `${r.id}-source`))
      : [passage(r.text, r.id)],
    outdated: r.outdatedText?.map((text) => ({ text, memoryId: `${r.id}-old` })),
  };
}

export function loadCases(): { now: Date; cases: VerifyCase[] } {
  const { now, worlds } = JSON.parse(readFileSync(FIXTURE, "utf-8")) as {
    now: string;
    worlds: World[];
  };
  const cases = worlds.flatMap(({ id, split, records, statements }) =>
    statements.map((s, i) => ({
      ...s,
      split,
      id: `${id}-${i + 1}`,
      records: records.map(toRecord),
    })),
  );
  return { now: new Date(now), cases };
}

/** What is wrong with the cases, if anything. */
export function caseProblems(cases: VerifyCase[]): string[] {
  const problems: string[] = [];
  for (const c of cases) {
    if (!VERDICTS.includes(c.expected)) problems.push(`${c.id}: unknown verdict ${c.expected}`);
    for (const r of c.records) {
      for (const part of r.outdated ?? []) {
        if (!r.passages[0]?.text.includes(part.text))
          problems.push(`${c.id}: outdated text is not in its chunk`);
      }
    }
  }
  const statements = cases.map((c) => c.statement);
  if (new Set(statements).size !== statements.length) problems.push("a statement is repeated");
  return problems;
}
