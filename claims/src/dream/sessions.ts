/**
 * Dreaming session fixtures (`claims/fixtures/sessions/*.json`).
 *
 * A session is one source's pending chunks at consolidation time: a topic,
 * ordered chunks labelled signal/noise/unknown (ground truth for the Step 4a filter),
 * a pool of prior active claims to retrieve from (Step 4c), and the claims,
 * entities and mutations the whole batch should produce (Step 4d).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { CLAIM_KINDS, type ClaimKind } from "@whimsync/core";
import { MUTATION_ACTIONS } from "../fixtures";
import type { BenchEpisode, ExpectedEntity, ExpectedMutation } from "../metrics";

export interface SessionChunk {
  text: string;
  /**
   * True when the chunk holds something worth remembering (or needed context),
   * false when it is noise, null when nobody can say (left out of the filter metrics).
   */
  signal: boolean | null;
}

export interface PriorClaim {
  id: string;
  content: string;
  kind: ClaimKind;
  /** Owned by the same source (eligible as a "recent source claim"). */
  sameSource?: boolean;
  /** Days before the session clock the claim was recorded (default 30). */
  ageDays?: number;
  /** ISO time after which the claim is expired and must never be retrieved. */
  forgetAfter?: string;
}

export interface ExpectedSessionClaim {
  content: string;
  kind: ClaimKind;
  /** The claim is temporary: a correct extraction sets `forgetAfter`. */
  temporary?: boolean;
}

export interface DreamSession {
  id: string;
  tags: string[];
  topic: string | null;
  chunks: SessionChunk[];
  priorClaims: PriorClaim[];
  expected: {
    claims: ExpectedSessionClaim[];
    entities?: ExpectedEntity[];
    mutations: ExpectedMutation[];
  };
  /** Where an imported session came from (dataset, licence, reference). */
  source?: { dataset: string; license: string; ref: string };
}

/** Fixed clock so prompts, ages and TTLs are identical across runs. */
export const SESSION_NOW = new Date("2026-06-01T12:00:00Z");

const isString = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const kinds = CLAIM_KINDS as readonly string[];

export function validateSession(raw: unknown): string[] {
  if (typeof raw !== "object" || raw === null) return ["session must be an object"];
  const s = raw as Partial<DreamSession>;
  const errors: string[] = [];
  if (!isString(s.id)) errors.push("id must be a non-empty string");
  if (!Array.isArray(s.tags) || !s.tags.length || !s.tags.every(isString)) {
    errors.push("tags must be a non-empty string array");
  }
  if (s.topic !== null && !isString(s.topic)) errors.push("topic must be a string or null");
  if (!Array.isArray(s.chunks) || !s.chunks.length) errors.push("chunks must be a non-empty array");
  (s.chunks ?? []).forEach((c, i) => {
    if (!isString(c?.text)) errors.push(`chunks[${i}].text is required`);
    if (c?.signal !== null && typeof c?.signal !== "boolean") {
      errors.push(`chunks[${i}].signal must be a boolean or null`);
    }
  });
  const ids = new Set<string>();
  if (!Array.isArray(s.priorClaims)) errors.push("priorClaims must be an array");
  (s.priorClaims ?? []).forEach((c, i) => {
    if (!isString(c?.id) || !isString(c?.content))
      errors.push(`priorClaims[${i}] needs id and content`);
    else if (ids.has(c.id)) errors.push(`priorClaims[${i}] duplicates id ${c.id}`);
    else ids.add(c.id);
    if (!kinds.includes(c?.kind))
      errors.push(`priorClaims[${i}].kind must be one of ${kinds.join("|")}`);
    if (c?.forgetAfter !== undefined && Number.isNaN(Date.parse(c.forgetAfter))) {
      errors.push(`priorClaims[${i}].forgetAfter must be an ISO date`);
    }
  });
  const exp = s.expected;
  if (!exp || typeof exp !== "object") return [...errors, "expected is required"];
  if (!Array.isArray(exp.claims)) errors.push("expected.claims must be an array");
  (exp.claims ?? []).forEach((c, i) => {
    if (!isString(c?.content)) errors.push(`expected.claims[${i}].content is required`);
    if (!kinds.includes(c?.kind))
      errors.push(`expected.claims[${i}].kind must be one of ${kinds.join("|")}`);
  });
  if (exp.entities !== undefined && !Array.isArray(exp.entities)) {
    errors.push("expected.entities must be an array");
  }
  if (!Array.isArray(exp.mutations)) errors.push("expected.mutations must be an array");
  (exp.mutations ?? []).forEach((m, i) => {
    if (!ids.has(m?.targetClaimId))
      errors.push(`expected.mutations[${i}].targetClaimId is not a prior claim id`);
    if (!(MUTATION_ACTIONS as readonly string[]).includes(m?.action)) {
      errors.push(`expected.mutations[${i}].action must be one of ${MUTATION_ACTIONS.join("|")}`);
    }
  });
  return errors;
}

export function loadAllSessions(path: string): DreamSession[] {
  const files = statSync(path).isDirectory()
    ? readdirSync(path)
        .filter((f) => f.endsWith(".json"))
        .sort()
        .map((f) => join(path, f))
    : [path];
  const sessions: DreamSession[] = [];
  const seen = new Map<string, string>();
  const problems: string[] = [];
  for (const file of files) {
    const data = JSON.parse(readFileSync(file, "utf-8")) as unknown;
    if (!Array.isArray(data)) {
      problems.push(`${file}: must contain a JSON array of sessions`);
      continue;
    }
    data.forEach((raw, i) => {
      const id = (raw as { id?: string })?.id ?? `#${i}`;
      const errors = validateSession(raw);
      if (seen.has(id)) errors.push(`duplicate id (also in ${seen.get(id)})`);
      seen.set(id, file);
      if (errors.length) problems.push(...errors.map((e) => `${file} [${id}]: ${e}`));
      else sessions.push(raw as DreamSession);
    });
  }
  if (problems.length) throw new Error(`Invalid sessions:\n  ${problems.join("\n  ")}`);
  return sessions.sort((a, b) => a.id.localeCompare(b.id));
}

export function selectSessions(
  all: DreamSession[],
  filter: { ids?: string[]; tags?: string[] } = {},
): DreamSession[] {
  const ids = filter.ids ?? [];
  const tags = filter.tags ?? [];
  const unknown = ids.filter((id) => !all.some((s) => s.id === id));
  if (unknown.length) throw new Error(`Unknown session id(s): ${unknown.join(", ")}`);
  return all.filter(
    (s) =>
      (!ids.length || ids.includes(s.id)) && (!tags.length || s.tags.some((t) => tags.includes(t))),
  );
}

/** Joined chunk text: what evidence excerpts are checked against. */
export const sessionText = (s: DreamSession) => s.chunks.map((c) => c.text).join("\n\n");

/** The session seen as a claims-suite episode, so its scorer and judge apply. */
export function asEpisode(
  session: DreamSession,
  candidateIds: string[],
  extraClaims: PriorClaim[] = [],
): BenchEpisode {
  const byId = new Map([...session.priorClaims, ...extraClaims].map((c) => [c.id, c]));
  return {
    id: session.id,
    tags: session.tags,
    rawText: sessionText(session),
    candidateClaims: candidateIds
      .map((id) => byId.get(id))
      .filter((c): c is PriorClaim => Boolean(c))
      .map((c) => ({ id: c.id, content: c.content, kind: c.kind })),
    expected: {
      claims: session.expected.claims.map((c) => ({ content: c.content, kind: c.kind })),
      entities: session.expected.entities,
      mutations: session.expected.mutations,
    },
  };
}
