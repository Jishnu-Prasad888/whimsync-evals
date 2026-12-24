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
  /** Expected claims covered by `matches`, `compound`, or 2+ complementary `partial` predictions. */
  judgeClaimRecallAtomic?: number | null;
  compoundRate: number | null;
  noiseRate: number | null;
  unsupportedRate: number | null;
  /** Predicted triples that match an expected one or are valid but unlisted. */
  judgeEntityPrecision: number | null;
  counts: Record<ClaimLabel, number> & {
    nPred: number;
    nRef: number;
    covered: number;
    coveredAtomic?: number;
  };
  entityCounts: Record<EntityLabel, number> & { nPred: number };
}

export const RUBRIC = `\
You are evaluating a memory extractor. It reads one CONVERSATION and returns
CLAIMS worth storing (facts, preferences, decisions, goals) with optional
occurredAt / forgetAfter timestamps, and ENTITY TRIPLES (subject, predicate,
object). You also get the EXPECTED claims and triples written by a human for
the same conversation, plus any PRIOR_CLAIMS shown to the extractor.

Retention policy (domain-agnostic):
The deciding question is whether retaining a claim would materially improve a
future response, decision, action, or understanding of the actor across
semantic/static, episodic, procedural, or dynamic/temporal memory.
- Time-bounded commitments, deadlines, upcoming events, or consequential
  temporary states with a justified forgetAfter are valid (do NOT mark them
  noise merely for being temporary).
- Adding forgetAfter does NOT make a passing remark or low-utility immediate
  detail worth storing.
- A durable fact embedded inside a casual question or request IS valid to store.

Label every PREDICTED claim with exactly one label:
- matches: states the same fact as exactly one expected claim (wording may differ).
- compound: merges two or more expected claims into one claim. List all of them.
- partial: covers only part of one expected claim, or is vaguer in a way that loses meaning.
- valid_extra: not in the expected list, but true per the conversation and worth remembering.
- noise: small talk, pure reactions/echoes, unanswered requests without durable facts,
  or low-utility ephemeral details that should not be stored.
- unsupported: not stated or implied by the conversation, contradicts it, overstates
  modality/drops a hedge (states as certain/adopted what was tentative or merely
  suggested), misattributes actor/authorship/ownership/participation, or copies an
  attribute from PRIOR_CLAIMS that conflicts with the conversation. Relative dates
  resolved accurately against <REFERENCE_TIME> (e.g. "yesterday" or "last Friday")
  are supported, not fabricated.
For matches, compound and partial, list the indices of the expected claims it covers.

Label every PREDICTED triple (which may include optional context and reason fields):
- matches: same relationship as an expected triple (predicate phrasing may differ).
- valid_extra: not expected, but a correct, complete, and useful relationship stated in the conversation (use context/reason to judge situational scope, e.g. which event or project a choice applies to).
- invalid: wrong, unsupported, tentative/unexecuted state treated as established, wrong subject/direction/semantic role, missing direct object on (subject, predicate, object) itself (reason does not excuse a broken core edge), tautological, redundant duplicate of another predicted triple, derived from a noise/transient claim, or not a useful relationship.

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

function formatPredictedEntity(
  e: CognitiveExtractionResult["entityRelationships"][number],
): string {
  const base = triple(e);
  const extra = [
    ...(e.context?.trim() ? [`context="${e.context.trim()}"`] : []),
    ...(e.reason?.trim() ? [`reason="${e.reason.trim()}"`] : []),
  ];
  return extra.length ? `${base} [${extra.join("; ")}]` : base;
}

/** Triples the extractor returned, in the same shape as the fixtures. */
export function predictedTriples(result: CognitiveExtractionResult) {
  return result.entityRelationships.map((e) => ({
    subject: e.subject,
    predicate: e.predicate,
    object: e.object,
  }));
}

function formatPredictedClaim(claim: CognitiveExtractionResult["claims"][number]): string {
  const meta = [
    claim.kind,
    ...(claim.occurredAt ? [`occurredAt=${claim.occurredAt}`] : []),
    ...(claim.forgetAfter ? [`forgetAfter=${claim.forgetAfter}`] : []),
  ];
  return `(${meta.join(", ")}) ${claim.content}`;
}

export function buildJudgePrompt(
  episode: BenchEpisode,
  result: CognitiveExtractionResult,
  options?: { now?: Date },
): string {
  const expectedTriples = episode.expected.entities;
  return [
    RUBRIC,
    ...(options?.now ? [`<REFERENCE_TIME>\n${options.now.toISOString()}\n</REFERENCE_TIME>`] : []),
    ...(episode.candidateClaims.length
      ? [
          `<PRIOR_CLAIMS>\n${numbered(episode.candidateClaims.map((c) => `[${c.id}] (${c.kind}) ${c.content}`))}\n</PRIOR_CLAIMS>`,
        ]
      : []),
    `<CONVERSATION>\n${episode.rawText}\n</CONVERSATION>`,
    `<EXPECTED_CLAIMS>\n${numbered(episode.expected.claims.map((c) => `(${c.kind}) ${c.content}`))}\n</EXPECTED_CLAIMS>`,
    `<PREDICTED_CLAIMS>\n${numbered(result.claims.map(formatPredictedClaim))}\n</PREDICTED_CLAIMS>`,
    expectedTriples
      ? `<EXPECTED_TRIPLES>\n${numbered(expectedTriples.map(triple))}\n</EXPECTED_TRIPLES>`
      : "<EXPECTED_TRIPLES>\n(not specified for this conversation: judge predicted triples against the conversation alone)\n</EXPECTED_TRIPLES>",
    `<PREDICTED_TRIPLES>\n${numbered(result.entityRelationships.map(formatPredictedEntity))}\n</PREDICTED_TRIPLES>`,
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
  const partialCounts = new Map<number, number>();
  for (const c of verdict.claims) {
    counts[c.label]++;
    if (c.label === "matches" || c.label === "compound") {
      for (const r of c.expected) covered.add(r);
    } else if (c.label === "partial") {
      for (const r of c.expected) {
        partialCounts.set(r, (partialCounts.get(r) ?? 0) + 1);
      }
    }
  }
  const coveredAtomic = new Set(covered);
  for (const [refIdx, n] of partialCounts) {
    if (n >= 2) coveredAtomic.add(refIdx);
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
    judgeClaimRecallAtomic: nRef ? coveredAtomic.size / nRef : null,
    compoundRate: rate(counts.compound),
    noiseRate: rate(counts.noise),
    unsupportedRate: rate(counts.unsupported),
    judgeEntityPrecision: nEntPred
      ? (entityCounts.matches + entityCounts.valid_extra) / nEntPred
      : null,
    counts: { ...counts, nPred, nRef, covered: covered.size, coveredAtomic: coveredAtomic.size },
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
  options?: { now?: Date },
) => Promise<JudgeRecord>;

const MAX_ERROR_CHARS = 300;

export function createClaimJudge(options: ClaimJudgeOptions): ClaimJudge {
  return async (episode, result, judgeOptions) => {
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
        () =>
          options.generate(buildJudgePrompt(episode, result, judgeOptions), VERDICT_JSON_SCHEMA),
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
