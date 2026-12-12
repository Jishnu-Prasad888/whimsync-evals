/**
 * Production-sized dreaming sessions, built from the same two datasets.
 *
 * The short `hf-*` sessions (1-6 chunks, at most 12 prior claims) fit in one
 * extraction unit and their whole pool fits in the default top K, so they
 * can't show what batching, filtering at volume or retrieval are worth. These
 * sessions span several units and have pools many times larger than top K.
 *
 * - `longChatSessions` (LoCoMo): the last N sittings of a conversation, with
 *   every observation from its earlier sittings as prior claims. One chunk per
 *   message, as when an app ingests messages one at a time.
 * - `longTranscriptSessions`: the same chats, each sitting ingested as one
 *   document, so messages are packed into chunks of up to MAX_CHUNK_CHARS.
 * - `longUpdateSessions` (LongMemEval): full user/assistant conversations
 *   joined together, each hiding one changed fact among long assistant
 *   answers; the outdated claims sit in a pool of similar "User ..." claims.
 *
 * Nobody labelled every turn of these conversations, so chunks we can't label
 * confidently get `signal: null` and are left out of the filter metrics.
 */
import type { ClaimKind } from "@whimsync/core";
import type {
  DreamSession,
  ExpectedSessionClaim,
  PriorClaim,
  SessionChunk,
} from "../src/dream/sessions";
import {
  guessKind,
  LOCOMO_LICENSE,
  type LocomoSample,
  MAX_NOISE_CHARS,
  observations,
  parseLocomoDate,
  type Turn,
  VAGUE_RE,
} from "./locomo";
import { CURATED, type Curated, type LmeItem, LONGMEMEVAL_LICENSE } from "./longmemeval";

/** Same limit as whimsync's chunker (`CHUNK_SIZE`, raised from 600 in whimsync#63). */
export const MAX_CHUNK_CHARS = 1200;
/** Default overlap of whimsync's plain-text splitter. */
const CHUNK_OVERLAP = 100;
const UPDATES_PER_SESSION = 8;
const DISTRACTORS_PER_CONVERSATION = 12;

const DAY_MS = 86_400_000;

const tagsFor = (kind: string, index: number) => [
  "long",
  kind,
  ...(index === 0 ? ["long-min"] : []),
];

// ---------------------------------------------------------------- LoCoMo

const sessionNumbers = (sample: LocomoSample) =>
  Object.keys(sample.conversation)
    .flatMap((k) => k.match(/^session_(\d+)$/)?.[1] ?? [])
    .map(Number)
    .sort((a, b) => a - b);

/** Length of messages joined by newlines. */
const joinedLength = (messages: SessionChunk[]) =>
  messages.reduce((a, m) => a + m.text.length, 0) + Math.max(0, messages.length - 1);

/**
 * Packs one sitting's messages the way whimsync's plain-text splitter does:
 * whole messages up to MAX_CHUNK_CHARS, repeating trailing messages worth at
 * most CHUNK_OVERLAP characters at the start of the next chunk.
 */
export function packMessages(messages: SessionChunk[]): SessionChunk[] {
  const groups: SessionChunk[][] = [];
  let current: SessionChunk[] = [];
  for (const m of messages) {
    if (current.length && joinedLength([...current, m]) > MAX_CHUNK_CHARS) {
      groups.push(current);
      while (
        current.length &&
        (joinedLength(current) > CHUNK_OVERLAP || joinedLength([...current, m]) > MAX_CHUNK_CHARS)
      ) {
        current = current.slice(1);
      }
    }
    current = [...current, m];
  }
  if (current.length) groups.push(current);
  return groups.map((group) => ({
    text: group.map((m) => m.text).join("\n"),
    // Any signal makes the chunk worth keeping; it is noise only when all of it is.
    signal: group.some((m) => m.signal)
      ? true
      : group.every((m) => m.signal === false)
        ? false
        : null,
  }));
}

export function longTranscriptSessions(data: LocomoSample[], sittings: number): DreamSession[] {
  return longChatSessions(data, sittings).map((chat, index) => {
    const sample = data[index] as LocomoSample;
    const chunks: SessionChunk[] = [];
    let start = 0;
    for (const n of sessionNumbers(sample).slice(-sittings)) {
      const size = (sample.conversation[`session_${n}`] as Turn[]).length;
      chunks.push(...packMessages(chat.chunks.slice(start, start + size)));
      start += size;
    }
    const rename = (id: string) => id.replace("long-chat", "long-transcript");
    return {
      ...chat,
      id: rename(chat.id),
      tags: tagsFor("long-transcript", index),
      chunks,
      priorClaims: chat.priorClaims.map((c) => ({ ...c, id: rename(c.id) })),
    };
  });
}

export function longChatSessions(data: LocomoSample[], sittings: number): DreamSession[] {
  return data.map((sample, index) => {
    const conv = sample.conversation;
    const numbers = sessionNumbers(sample);
    if (numbers.length <= sittings) {
      throw new Error(`${sample.sample_id} has only ${numbers.length} sittings`);
    }
    const recent = new Set(numbers.slice(-sittings));
    const turns = [...recent].flatMap((n) => conv[`session_${n}`] as Turn[]);
    const turnIds = new Set(turns.map((t) => t.dia_id));
    const obs = observations(sample);
    const current = obs.filter((o) => recent.has(o.session) && o.ids.every((i) => turnIds.has(i)));
    const concrete = current.filter((o) => !VAGUE_RE.test(o.text));
    const signalIds = new Set(concrete.flatMap((o) => o.ids));
    const citedIds = new Set(obs.flatMap((o) => o.ids));

    const label = (t: Turn): boolean | null => {
      if (signalIds.has(t.dia_id)) return true;
      const image = Boolean(t.img_url || t.blip_caption);
      const noise = !citedIds.has(t.dia_id) && !image && t.text.length <= MAX_NOISE_CHARS;
      return noise ? false : null;
    };

    const dateOf = (n: number) => parseLocomoDate(conv[`session_${n}_date_time`]);
    const last = numbers.at(-1) as number;
    const ageDays = (n: number) => {
      const [end, then] = [dateOf(last), dateOf(n)];
      return end && then
        ? Math.max(1, Math.round((end.getTime() - then.getTime()) / DAY_MS))
        : (last - n) * 7;
    };
    const id = `long-chat-${sample.sample_id}`;
    const seen = new Set<string>();
    return {
      id,
      tags: tagsFor("long-chat", index),
      topic: `${conv.speaker_a} and ${conv.speaker_b} catch up`,
      chunks: turns.map((t) => ({
        text: `${t.speaker}: ${t.text}${t.blip_caption ? ` [shares ${t.blip_caption}]` : ""}`,
        signal: label(t),
      })),
      priorClaims: obs
        .filter((o) => !recent.has(o.session))
        .map((o, i) => ({
          id: `${id}-p${i}`,
          content: o.text,
          kind: guessKind(o.text),
          sameSource: true,
          ageDays: ageDays(o.session),
        })),
      expected: {
        claims: concrete
          .filter((o) => !seen.has(o.text) && seen.add(o.text))
          .map((o) => ({ content: o.text, kind: guessKind(o.text) })),
        mutations: [],
      },
      source: {
        dataset: "snap-research/locomo",
        license: LOCOMO_LICENSE,
        ref: `${sample.sample_id} sessions ${numbers.at(-sittings)}..${last}`,
      },
    };
  });
}

// ----------------------------------------------------------- LongMemEval

const fact = (content: string): ExpectedSessionClaim => ({ content, kind: "fact" });
const goal = (content: string): ExpectedSessionClaim => ({ content, kind: "goal" });
const prior = (content: string, kind: ClaimKind = "fact") => ({ content, kind });

/**
 * More hand-picked updates, on top of the short set's CURATED ones. Expected
 * claims are the changed fact plus clear facts stated elsewhere in the same
 * conversation; they are not exhaustive. No two cases contradict each other.
 */
const MORE_UPDATES: Curated[] = [
  {
    questionId: "031748ae",
    topic: "Work",
    prior: prior("User leads a team of 4 engineers as Senior Software Engineer."),
    expected: [
      fact("User leads a team of five engineers as Senior Software Engineer."),
      goal("User is planning a team hike at Mount Tamalpais State Park."),
    ],
  },
  {
    questionId: "e493bb7c",
    topic: "Art",
    prior: prior(
      "User's 'Ethereal Dreams' painting by Emma Taylor hangs above the living room sofa.",
    ),
    expected: [
      fact("User moved the 'Ethereal Dreams' painting by Emma Taylor above their bed."),
      {
        content: "User is interested in exploring surrealism and lowbrow art.",
        kind: "preference",
      },
    ],
  },
  {
    questionId: "18bc8abd",
    topic: "BBQ",
    prior: prior("User's favorite BBQ sauce is Sweet Baby Ray's.", "preference"),
    expected: [
      { content: "User's favorite BBQ sauce is Kansas City Masterpiece.", kind: "preference" },
      fact("User has a new Weber gas grill."),
    ],
  },
  {
    questionId: "4d6b87c8",
    topic: "Movies and series",
    prior: prior("User has 20 titles on their to-watch list."),
    expected: [
      fact("User has 25 titles on their to-watch list."),
      fact("User finished binge-watching 'The Crown' and loved it."),
    ],
  },
  {
    questionId: "0e4e4c46",
    topic: "Board games",
    prior: prior("User's highest score in Ticket to Ride is 124 points."),
    expected: [
      fact("User's highest score in Ticket to Ride is 132 points."),
      goal("User is planning to host a game night soon."),
    ],
  },
  {
    questionId: "e61a7584",
    topic: "Pets",
    prior: prior("User has had their cat Luna for about 6 months."),
    expected: [fact("User has had their cat Luna for about 9 months.")],
  },
  {
    questionId: "50635ada",
    topic: "Flights",
    prior: prior("User has Premier Silver status on United Airlines."),
    expected: [
      fact("User has reached Premier Gold status on United Airlines."),
      goal("User is planning a trip from DC to San Francisco in a few weeks."),
    ],
  },
  {
    questionId: "dad224aa",
    topic: "Jogging",
    prior: prior("User wakes up around 8:30 am on Saturdays."),
    expected: [
      fact("User wakes up at 7:30 am on Saturdays."),
      fact("User lives in a downtown area."),
    ],
  },
  {
    questionId: "71315a70",
    topic: "Sculpture",
    prior: prior("User has spent 5-6 hours on their abstract ocean sculpture."),
    expected: [
      fact("User has spent 10-12 hours on their abstract ocean sculpture."),
      goal("User wants to create a series of sculptures inspired by the ocean."),
    ],
  },
  {
    questionId: "184da446",
    topic: "Reading and science",
    prior: prior("User is on page 200 of 'A Short History of Nearly Everything'."),
    expected: [
      fact("User is on page 220 of 'A Short History of Nearly Everything'."),
      fact("User is learning about machine learning in a Coursera course."),
    ],
  },
  {
    questionId: "f685340e",
    topic: "Weekend sports",
    prior: prior("User plays tennis with friends at the local park every week."),
    expected: [
      fact("User plays tennis with friends at the local park every other week."),
      fact("User recently signed up for swim lessons at the local pool."),
    ],
  },
  {
    questionId: "c7dc5443",
    topic: "Triathlon and leagues",
    prior: prior("User's volleyball team has a 3-2 record in the league."),
    expected: [
      fact("User's volleyball team, the Net Ninjas, has a 5-2 record."),
      goal("User is thinking of signing up for a triathlon in the fall."),
    ],
  },
  {
    questionId: "6a27ffc2",
    topic: "Learning NLP",
    prior: prior("User has completed 20 videos of Corey Schafer's Python programming series."),
    expected: [
      fact("User has completed 30 videos of Corey Schafer's Python programming series."),
      goal("User plans to start with a sentiment analysis project using IMDB or Amazon reviews."),
    ],
  },
  {
    questionId: "89941a93",
    topic: "Cycling road trip",
    prior: prior("User owns three bikes: a road bike, a mountain bike and a commuter bike."),
    expected: [
      fact("User owns four bikes: a road bike, mountain bike, commuter bike and hybrid bike."),
      goal("User is planning a 10-day road trip from San Francisco to New York City."),
    ],
  },
  {
    questionId: "affe2881",
    topic: "Birdwatching",
    prior: prior("User has spotted 27 different bird species in their local park."),
    expected: [
      fact("User has spotted 32 different bird species in their local park."),
      goal("User is planning a picnic in their local park this weekend."),
    ],
  },
  {
    questionId: "a1eacc2a",
    topic: "Writing",
    prior: prior("User has written four short stories since they started writing regularly."),
    expected: [
      fact("User has completed 7 short stories since they started writing regularly."),
      fact("Sundays are the user's dedicated writing days."),
      goal("User wants to write a memoir about their experiences with writing."),
    ],
  },
];

export const LONG_UPDATES: Curated[] = [...CURATED, ...MORE_UPDATES];

/**
 * Splits text into pieces of at most `max` characters, at the last paragraph,
 * line, sentence or word boundary that fits (a hard cut when there is none).
 */
export function splitText(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const head = rest.slice(0, max + 1);
    // A boundary in the first half would leave a needlessly small piece.
    const cut =
      ["\n\n", "\n", ". ", " "]
        .map((sep) => ({ at: head.lastIndexOf(sep), keep: sep === ". " ? 1 : 0 }))
        .filter((b) => b.at >= max / 2)
        .map((b) => b.at + b.keep)[0] ?? max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * Labels: the evidence turn is signal. Assistant text is generic advice, so
 * noise, except the opening of each answer, which often repeats what the user
 * said. Other user turns may hold facts nobody listed, so they are unlabelled.
 */
function updateChunks(item: LmeItem): SessionChunk[] {
  const turns = item.haystack_sessions.at(-1) ?? [];
  const evidence = turns.find((t) => t.has_answer && t.role === "user");
  if (!evidence) throw new Error(`LongMemEval case ${item.question_id} has no user evidence turn`);
  return turns.flatMap((t) => {
    const speaker = t.role === "user" ? "User" : "Assistant";
    const pieces = splitText(t.content, MAX_CHUNK_CHARS - speaker.length - 2);
    if (t === evidence && pieces.length > 1) {
      throw new Error(`LongMemEval case ${item.question_id}: evidence turn spans several chunks`);
    }
    return pieces.map((piece, i) => ({
      text: `${speaker}: ${piece}`,
      signal: t === evidence ? true : t.role === "assistant" && i > 0 ? false : null,
    }));
  });
}

/** LoCoMo facts rewritten as "User ..." so they compete with the real targets. */
function userDistractors(data: LocomoSample[]): PriorClaim[] {
  return data.flatMap((sample) =>
    observations(sample)
      .filter((o) => !VAGUE_RE.test(o.text))
      .flatMap((o) => {
        const { speaker_a, speaker_b } = sample.conversation;
        const name = [speaker_a, speaker_b].find((n) => o.text.startsWith(`${n} `));
        return name ? [`User${o.text.slice(name.length)}`] : [];
      })
      .slice(0, DISTRACTORS_PER_CONVERSATION)
      .map((content, i) => ({
        id: `long-updates-${sample.sample_id}-x${i}`,
        content,
        kind: guessKind(content),
        ageDays: 30,
      })),
  );
}

export function longUpdateSessions(lme: LmeItem[], locomo: LocomoSample[]): DreamSession[] {
  const byId = new Map(lme.map((d) => [d.question_id, d]));
  const priorId = (c: Curated) => `long-updates-${c.questionId}-prior`;
  const pool: PriorClaim[] = [
    ...LONG_UPDATES.map((c) => ({ id: priorId(c), ...c.prior, ageDays: 30 })),
    ...userDistractors(locomo),
  ];
  const sessions: DreamSession[] = [];
  for (let i = 0; i < LONG_UPDATES.length; i += UPDATES_PER_SESSION) {
    const cases = LONG_UPDATES.slice(i, i + UPDATES_PER_SESSION);
    const index = sessions.length;
    sessions.push({
      id: `long-updates-${index + 1}`,
      tags: tagsFor("long-updates", index),
      topic: "Chats with the assistant",
      chunks: cases.flatMap((c) => {
        const item = byId.get(c.questionId);
        if (item?.question_type !== "knowledge-update") {
          throw new Error(
            `LongMemEval case ${c.questionId} missing or not a knowledge-update case`,
          );
        }
        return updateChunks(item);
      }),
      priorClaims: pool,
      expected: {
        claims: cases.flatMap((c) => c.expected),
        mutations: cases.map((c) => ({ targetClaimId: priorId(c), action: "update" as const })),
      },
      source: {
        dataset:
          "xiaowu0162/longmemeval (longmemeval_oracle); distractor claims from snap-research/locomo",
        license: `${LONGMEMEVAL_LICENSE}; distractor claims ${LOCOMO_LICENSE}`,
        ref: `latest session of ${cases.map((c) => c.questionId).join(", ")}`,
      },
    });
  }
  return sessions;
}
