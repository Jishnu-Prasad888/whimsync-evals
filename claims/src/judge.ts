/**
 * LLM judge for what embedding matching can't decide about an extraction:
 *
 * - compound claims: one predicted claim that merges two or more expected facts
 *   (cosine similarity still pairs it with one of them);
 * - noise: small talk, questions or transient remarks stored as claims;
 * - unsupported claims: content the conversation doesn't state;
 * - valid extras: true, worth-remembering claims or entity triples the fixture
 *   simply didn't list (so a low precision isn't always the model's fault).
 *
 * One request per episode carries the conversation, the expected claims and
 * triples, the predicted ones (all numbered) and a fixed rubric, and must answer
 * with a strict JSON schema. The rubric's hash is recorded as `promptVersion`.
 * The judge's metrics sit beside the embedding metrics; they never replace them.
 */
import { createHash } from "node:crypto";
import type { CognitiveExtractionResult } from "@whimsync/core";
import { errorMessage, type RateLimiter, withRetry } from "./gemini";
import type { BenchEpisode } from "./metrics";

export const CLAIM_LABELS = [
  "matches",
  "compound",
  "partial",
  "valid_extra",
  "noise",
  "unsupported",
] as const;
export type ClaimLabel = (typeof CLAIM_LABELS)[number];

export const ENTITY_LABELS = ["matches", "valid_extra", "invalid"] as const;
export type EntityLabel = (typeof ENTITY_LABELS)[number];

export interface ClaimJudgement {
  /** Index into the predicted claims. */
  index: number;
  label: ClaimLabel;
  /** Indices of the expected claims this claim covers (empty for extras, noise, unsupported). */
  expected: number[];
  reason: string;
}

export interface EntityJudgement {
  index: number;
  label: EntityLabel;
  reason: string;
}

export interface ClaimJudgeVerdict {
  claims: ClaimJudgement[];
  entities: EntityJudgement[];
  summary: string;
}

export interface JudgeRecord {
  model: string;
  promptVersion: string;
  verdict: ClaimJudgeVerdict | null;
  /** True when the verdict was produced without a model call (nothing to judge). */
  synthetic: boolean;
  error?: string;
  latencyMs?: number;
  attempts?: number;
  /** Tokens of the successful judge call (absent for synthetic verdicts and old runs). */
  usage?: JudgeUsage;
}

export interface JudgeMetrics {
  /** Predicted claims the judge accepts: matches, compound, partial or valid_extra. */
  judgeClaimPrecision: number | null;
  /** Expected claims fully covered by a `matches` or `compound` prediction. */
  judgeClaimRecall: number | null;
  compoundRate: number | null;
  noiseRate: number | null;
  unsupportedRate: number | null;
  /** Predicted triples that match an expected one or are valid but unlisted. */
  judgeEntityPrecision: number | null;
  counts: Record<ClaimLabel, number> & { nPred: number; nRef: number; covered: number };
  entityCounts: Record<EntityLabel, number> & { nPred: number };
}

export const RUBRIC = `\
You are evaluating a memory extractor. It reads one CONVERSATION from a user and returns
CLAIMS worth storing long-term about the user (facts, preferences, decisions, goals) and
ENTITY TRIPLES (subject, predicate, object). You also get the EXPECTED claims and triples
written by a human for the same conversation.

Label every PREDICTED claim with exactly one label:
- matches: states the same fact as exactly one expected claim (wording may differ).
- compound: merges two or more expected claims into one claim. List all of them.
- partial: covers only part of one expected claim, or is vaguer in a way that loses meaning.
- valid_extra: not in the expected list, but true per the conversation and worth remembering.
- noise: small talk, a question the user asked, a transient remark (weather, greetings), or
  anything a memory system should not store.
- unsupported: not stated or implied by the conversation, contradicts it, or drops a hedge
  (states as certain what the user said was uncertain).
For matches, compound and partial, list the indices of the expected claims it covers.

Label every PREDICTED triple:
- matches: same relationship as an expected triple (predicate phrasing may differ).
- valid_extra: not expected, but a correct and useful relationship stated in the conversation.
- invalid: wrong, unsupported, redundant with another predicted triple, or not a relationship.

Judge meaning, not wording. Do not reward or penalise length. Give a short reason for each
label, quoting the conversation when it helps. Respond with JSON only, matching the schema.`;

export const PROMPT_VERSION = createHash("sha256").update(RUBRIC).digest("hex").slice(0, 12);

/** JSON schema sent as the model's response schema. */
export const VERDICT_JSON_SCHEMA = {
  type: "object",
  properties: {
    claims: {
      type: "array",
      items: {
        type: "object",
        properties: {
          index: { type: "integer" },
          label: { type: "string", enum: [...CLAIM_LABELS] },
          expected: { type: "array", items: { type: "integer" } },
          reason: { type: "string" },
        },
        required: ["index", "label", "expected", "reason"],
      },
    },
    entities: {
      type: "array",
      items: {
        type: "object",
        properties: {
          index: { type: "integer" },
          label: { type: "string", enum: [...ENTITY_LABELS] },
          reason: { type: "string" },
        },
        required: ["index", "label", "reason"],
      },
    },
    summary: { type: "string" },
  },
  required: ["claims", "entities", "summary"],
} as const;

const numbered = (items: string[]) =>
  items.length ? items.map((t, i) => `[${i}] ${t}`).join("\n") : "(none)";

const triple = (t: { subject: string; predicate: string; object: string }) =>
  `(${t.subject}, ${t.predicate}, ${t.object})`;

/** Triples the extractor returned, in the same shape as the fixtures. */
export function predictedTriples(result: CognitiveExtractionResult) {
  return result.entityRelationships.map((e) => ({
    subject: e.subject,
    predicate: e.predicate,
    object: e.object,
  }));
}

export function buildJudgePrompt(episode: BenchEpisode, result: CognitiveExtractionResult): string {
  const expectedTriples = episode.expected.entities;
  return [
    RUBRIC,
    `<CONVERSATION>\n${episode.rawText}\n</CONVERSATION>`,
    `<EXPECTED_CLAIMS>\n${numbered(episode.expected.claims.map((c) => `(${c.kind}) ${c.content}`))}\n</EXPECTED_CLAIMS>`,
    `<PREDICTED_CLAIMS>\n${numbered(result.claims.map((c) => `(${c.kind}) ${c.content}`))}\n</PREDICTED_CLAIMS>`,
    expectedTriples
      ? `<EXPECTED_TRIPLES>\n${numbered(expectedTriples.map(triple))}\n</EXPECTED_TRIPLES>`
      : "<EXPECTED_TRIPLES>\n(not specified for this conversation: judge predicted triples against the conversation alone)\n</EXPECTED_TRIPLES>",
    `<PREDICTED_TRIPLES>\n${numbered(predictedTriples(result).map(triple))}\n</PREDICTED_TRIPLES>`,
  ].join("\n\n");
}

const isInt = (v: unknown): v is number => Number.isInteger(v);

/**
 * Parses and checks a raw judge response. Every predicted claim and triple must be
 * labelled exactly once and every index must be in range; anything else throws, so
 * a sloppy verdict is recorded as an error instead of skewing the scores.
 */
export function parseVerdict(
  raw: string,
  sizes: { nPred: number; nRef: number; nEntPred: number },
): ClaimJudgeVerdict {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(`judge response is not JSON: ${errorMessage(err)}`);
  }
  const d = data as Partial<ClaimJudgeVerdict>;
  if (!d || !Array.isArray(d.claims) || !Array.isArray(d.entities)) {
    throw new Error("judge response needs `claims` and `entities` arrays");
  }

  const seen = new Set<number>();
  const claims = d.claims.map((c, i): ClaimJudgement => {
    if (!isInt(c?.index) || c.index < 0 || c.index >= sizes.nPred || seen.has(c.index)) {
      throw new Error(`claims[${i}].index ${c?.index} is out of range or repeated`);
    }
    seen.add(c.index);
    if (!(CLAIM_LABELS as readonly string[]).includes(c.label)) {
      throw new Error(`claims[${i}].label ${c.label} is not one of ${CLAIM_LABELS.join("|")}`);
    }
    const expected = Array.isArray(c.expected) ? c.expected : [];
    if (!expected.every((r) => isInt(r) && r >= 0 && r < sizes.nRef)) {
      throw new Error(`claims[${i}].expected has an index outside 0..${sizes.nRef - 1}`);
    }
    const covers = c.label === "matches" || c.label === "compound" || c.label === "partial";
    return {
      index: c.index,
      label: c.label,
      expected: covers ? [...new Set(expected)] : [],
      reason: String(c.reason ?? ""),
    };
  });
  if (seen.size !== sizes.nPred) {
    throw new Error(`judge labelled ${seen.size} of ${sizes.nPred} predicted claims`);
  }

  const seenEnt = new Set<number>();
  const entities = d.entities.map((e, i): EntityJudgement => {
    if (!isInt(e?.index) || e.index < 0 || e.index >= sizes.nEntPred || seenEnt.has(e.index)) {
      throw new Error(`entities[${i}].index ${e?.index} is out of range or repeated`);
    }
    seenEnt.add(e.index);
    if (!(ENTITY_LABELS as readonly string[]).includes(e.label)) {
      throw new Error(`entities[${i}].label ${e.label} is not one of ${ENTITY_LABELS.join("|")}`);
    }
    return { index: e.index, label: e.label, reason: String(e.reason ?? "") };
  });
  if (seenEnt.size !== sizes.nEntPred) {
    throw new Error(`judge labelled ${seenEnt.size} of ${sizes.nEntPred} predicted triples`);
  }

  return {
    claims: claims.sort((a, b) => a.index - b.index),
    entities: entities.sort((a, b) => a.index - b.index),
    summary: String(d.summary ?? ""),
  };
}

const zeros = <K extends string>(keys: readonly K[]) =>
  Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;

export function judgeMetrics(verdict: ClaimJudgeVerdict, nRef: number): JudgeMetrics {
  const counts = zeros(CLAIM_LABELS);
  const covered = new Set<number>();
  for (const c of verdict.claims) {
    counts[c.label]++;
    if (c.label === "matches" || c.label === "compound") {
      for (const r of c.expected) covered.add(r);
    }
  }
  const entityCounts = zeros(ENTITY_LABELS);
  for (const e of verdict.entities) entityCounts[e.label]++;

  const nPred = verdict.claims.length;
  const nEntPred = verdict.entities.length;
  const rate = (n: number) => (nPred ? n / nPred : null);
  return {
    judgeClaimPrecision: rate(
      counts.matches + counts.compound + counts.partial + counts.valid_extra,
    ),
    judgeClaimRecall: nRef ? covered.size / nRef : null,
    compoundRate: rate(counts.compound),
    noiseRate: rate(counts.noise),
    unsupportedRate: rate(counts.unsupported),
    judgeEntityPrecision: nEntPred
      ? (entityCounts.matches + entityCounts.valid_extra) / nEntPred
      : null,
    counts: { ...counts, nPred, nRef, covered: covered.size },
    entityCounts: { ...entityCounts, nPred: nEntPred },
  };
}

/** Token usage of judge calls (same shape as whimsync core's ModelUsage). */
export interface JudgeUsage {
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
}

/**
 * Sends one prompt with a response schema; returns the raw response text, or
 * the text plus token usage so the judge's cost can be priced.
 */
export type JudgeModel = (
  prompt: string,
  schema: object,
) => Promise<string | { text: string; usage?: JudgeUsage }>;

export interface ClaimJudgeOptions {
  generate: JudgeModel;
  model: string;
  maxRetries: number;
  /** Paces judge calls (the judge model's own quota). */
  limiter?: RateLimiter;
}

export type ClaimJudge = (
  episode: BenchEpisode,
  result: CognitiveExtractionResult,
) => Promise<JudgeRecord>;

const MAX_ERROR_CHARS = 300;

export function createClaimJudge(options: ClaimJudgeOptions): ClaimJudge {
  return async (episode, result) => {
    const base = { model: options.model, promptVersion: PROMPT_VERSION };
    const sizes = {
      nPred: result.claims.length,
      nRef: episode.expected.claims.length,
      nEntPred: result.entityRelationships.length,
    };
    // Nothing predicted: there is nothing to label, so don't spend a call on it.
    if (!sizes.nPred && !sizes.nEntPred) {
      return {
        ...base,
        synthetic: true,
        verdict: { claims: [], entities: [], summary: "Extractor returned nothing to judge." },
      };
    }
    try {
      const { value, attempts, latencyMs } = await withRetry(
        () => options.generate(buildJudgePrompt(episode, result), VERDICT_JSON_SCHEMA),
        { limiter: options.limiter, maxRetries: options.maxRetries },
      );
      const text = typeof value === "string" ? value : value.text;
      const usage = typeof value === "string" ? undefined : value.usage;
      return {
        ...base,
        synthetic: false,
        verdict: parseVerdict(text, sizes),
        attempts,
        latencyMs,
        ...(usage && { usage }),
      };
    } catch (err) {
      return {
        ...base,
        synthetic: false,
        verdict: null,
        error: errorMessage(err).slice(0, MAX_ERROR_CHARS),
      };
    }
  };
}
