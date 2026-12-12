/**
 * LongMemEval (xiaowu0162/longmemeval, MIT) knowledge-update cases -> sessions.
 *
 * Each case has two sessions: an older one stating a fact and a newer one
 * changing it. The newer session's evidence turn (`has_answer`, user role) is
 * the chunk; the older fact, written as a claim, is the prior claim the
 * consolidation call must update. The other curated cases' prior claims are
 * the distractor pool, so retrieval has to find the right one.
 *
 * Cases are hand-picked (short, unambiguous updates); claims are hand-written
 * from the evidence turns. Turn text is taken verbatim from the dataset.
 */
import type { ClaimKind } from "@whimsync/core";
import type { DreamSession, ExpectedSessionClaim, PriorClaim } from "../src/dream/sessions";

export const LONGMEMEVAL_URL =
  "https://huggingface.co/datasets/xiaowu0162/longmemeval/resolve/main/longmemeval_oracle";
export const LONGMEMEVAL_LICENSE = "MIT";

export interface Curated {
  questionId: string;
  topic: string;
  prior: { content: string; kind: ClaimKind };
  expected: ExpectedSessionClaim[];
}

export const CURATED: Curated[] = [
  {
    questionId: "6a1eabeb",
    topic: "Running",
    prior: { content: "User's personal best in a charity 5K run is 27:12.", kind: "fact" },
    expected: [
      { content: "User's personal best time in a charity 5K run is 25:50.", kind: "fact" },
      { content: "User is training for another charity 5K run.", kind: "goal" },
    ],
  },
  {
    questionId: "852ce960",
    topic: "Buying a home",
    prior: {
      content: "User was pre-approved for a $350,000 mortgage from Wells Fargo.",
      kind: "fact",
    },
    expected: [
      { content: "User was pre-approved for $400,000 from Wells Fargo.", kind: "fact" },
      { content: "User is moving into a new home soon.", kind: "fact" },
    ],
  },
  {
    questionId: "d7c942c3",
    topic: "Groceries",
    prior: { content: "User's mom still uses a paper grocery list.", kind: "fact" },
    expected: [
      { content: "User's mom now uses the same grocery list app as the user.", kind: "fact" },
    ],
  },
  {
    questionId: "ce6d2d27",
    topic: "Cocktails",
    prior: { content: "User has a cocktail-making class on Thursday.", kind: "fact" },
    expected: [{ content: "User has a cocktail-making class on Fridays.", kind: "fact" }],
  },
  {
    questionId: "2698e78f",
    topic: "Planning and wellbeing",
    prior: { content: "User sees their therapist Dr. Smith every two weeks.", kind: "fact" },
    expected: [
      { content: "User sees their therapist Dr. Smith every week.", kind: "fact" },
      { content: "User prefers a flexible schedule over a strict one.", kind: "preference" },
    ],
  },
  {
    questionId: "6071bd76",
    topic: "Coffee",
    prior: {
      content: "User's French press ratio is 1 tablespoon of coffee per 6 ounces of water.",
      kind: "preference",
    },
    expected: [
      {
        content: "User's French press ratio is 1 tablespoon of coffee per 5 ounces of water.",
        kind: "preference",
      },
    ],
  },
  {
    questionId: "830ce83f",
    topic: "Travel ideas",
    prior: { content: "User's friend Rachel moved to Chicago.", kind: "fact" },
    expected: [
      { content: "User's friend Rachel moved back to the suburbs.", kind: "fact" },
      { content: "User has been to Miami Beach before.", kind: "fact" },
    ],
  },
  {
    questionId: "c4ea545c",
    topic: "Fitness",
    prior: { content: "User goes to the gym on Tuesdays, Thursdays and Saturdays.", kind: "fact" },
    expected: [{ content: "User goes to the gym four times a week.", kind: "fact" }],
  },
];

interface LmeTurn {
  role: string;
  content: string;
  has_answer?: boolean;
}

export interface LmeItem {
  question_id: string;
  question_type: string;
  haystack_sessions: LmeTurn[][];
  haystack_dates: string[];
}

export function longMemEvalSessions(data: LmeItem[]): DreamSession[] {
  const byId = new Map(data.map((d) => [d.question_id, d]));
  const priorId = (c: Curated) => `lme-${c.questionId}-prior`;
  const pool: PriorClaim[] = CURATED.map((c) => ({
    id: priorId(c),
    content: c.prior.content,
    kind: c.prior.kind,
    ageDays: 30,
  }));

  return CURATED.map((c) => {
    const item = byId.get(c.questionId);
    if (!item || item.question_type !== "knowledge-update") {
      throw new Error(`LongMemEval case ${c.questionId} missing or not a knowledge-update case`);
    }
    const latest = item.haystack_sessions.at(-1) ?? [];
    const turn = latest.find((t) => t.has_answer && t.role === "user");
    if (!turn) throw new Error(`LongMemEval case ${c.questionId} has no user evidence turn`);
    return {
      id: `lme-${c.questionId}`,
      tags: ["hf", "longmemeval", "retrieval", "mutation"],
      topic: c.topic,
      chunks: [{ text: turn.content, signal: true }],
      priorClaims: pool,
      expected: {
        claims: c.expected,
        mutations: [{ targetClaimId: priorId(c), action: "update" as const }],
      },
      source: {
        dataset: "xiaowu0162/longmemeval (longmemeval_oracle)",
        license: LONGMEMEVAL_LICENSE,
        ref: `${c.questionId} (sessions ${item.haystack_dates.join(" -> ")})`,
      },
    };
  });
}
