/**
 * LoCoMo (snap-research/locomo, CC BY-NC 4.0) -> dreaming sessions.
 *
 * LoCoMo's per-session "observations" are extracted facts that cite the turns
 * they come from (`D1:3`). A window of consecutive turns becomes a session:
 * cited turns are signal, expected claims are the observations whose cited
 * turns all fall inside the window, and earlier sessions' observations of the
 * same conversation are the prior claims (recent same-source memory), with
 * observations from other conversations as distractors.
 *
 * Quality filter (only windows we can label confidently):
 * - no image turns (their content is not in the text);
 * - every turn under MAX_TURN_CHARS;
 * - an uncited turn counts as noise only when it is short (<= MAX_NOISE_CHARS);
 *   a longer uncited turn may hold unlisted facts, so the window is skipped;
 * - at least one noise and one signal turn, 1..4 expected claims;
 * - no vague expected claims (feelings/attitudes, see VAGUE_RE).
 * LoCoMo has no explicit updates, so these sessions expect no mutations.
 */
import type { ClaimKind } from "@whimsync/core";
import type { DreamSession, PriorClaim } from "../src/dream/sessions";

export const LOCOMO_URL =
  "https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json";
export const LOCOMO_LICENSE = "CC BY-NC 4.0";

const WINDOW = 6;
const MAX_TURN_CHARS = 280;
export const MAX_NOISE_CHARS = 140;
const PRIOR_RECENT = 8;
const DISTRACTORS = 4;

export interface Turn {
  speaker: string;
  dia_id: string;
  text: string;
  img_url?: unknown;
  blip_caption?: unknown;
}

export interface LocomoSample {
  sample_id: string;
  conversation: Record<string, unknown> & { speaker_a: string; speaker_b: string };
  observation: Record<string, Record<string, [string, string | string[]][]>>;
}

interface Observation {
  text: string;
  ids: string[];
  session: number;
}

const ID_RE = /D\d+:\d+/g;

/**
 * Observations about feelings and attitudes ("appreciates", "believes in")
 * are hard to score and rarely worth remembering; windows that expect one
 * are skipped so the set stays concrete.
 */
export const VAGUE_RE =
  /\b(believes?|appreciates?|values?|feels?|felt|grateful|thankful|expresses|encourag\w*|supportive|inspir\w*|motivat\w*|cherish\w*|proud|admires?|excited|happy|glad|positive impact|empower\w*|humorous\w*|competitive|anticipation|finds|pondered|joy)\b/i;

/** Keyword heuristic: LoCoMo has no claim kinds (kind accuracy is approximate). */
export function guessKind(text: string): ClaimKind {
  const t = text.toLowerCase();
  if (
    /\b(plans?|planning|wants?|hopes?|aims?|goal|intends?|aspires?|dreams? of|looking forward)\b/.test(
      t,
    )
  ) {
    return "goal";
  }
  if (/\b(decided|chose|will (start|use|go)|signed up|committed)\b/.test(t)) return "decision";
  if (
    /\b(loves?|likes?|enjoys?|prefers?|favou?rite|fan of|passionate|hates?|dislikes?)\b/.test(t)
  ) {
    return "preference";
  }
  return "fact";
}

/** "1:56 pm on 8 May, 2023" -> Date (null when unparseable). */
export function parseLocomoDate(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const m = value.match(/(\d{1,2}:\d{2})\s*(am|pm)\s+on\s+(\d{1,2})\s+(\w+),?\s+(\d{4})/i);
  if (!m) return null;
  const date = new Date(`${m[3]} ${m[4]} ${m[5]} ${m[1]} ${m[2]} UTC`);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function observations(sample: LocomoSample): Observation[] {
  const out: Observation[] = [];
  for (const [key, bySpeaker] of Object.entries(sample.observation)) {
    const session = Number(key.match(/session_(\d+)/)?.[1]);
    for (const list of Object.values(bySpeaker)) {
      for (const [text, evidence] of list) {
        const ids =
          (Array.isArray(evidence) ? evidence.join(" ") : String(evidence)).match(ID_RE) ?? [];
        if (text && ids.length) out.push({ text: text.trim(), ids, session });
      }
    }
  }
  return out;
}

export interface Candidate {
  session: DreamSession;
  /** Higher = better balanced and easier to trust. */
  quality: number;
}

function windowsOf<T>(items: T[], size: number): { start: number; items: T[] }[] {
  if (items.length <= size) return [{ start: 0, items }];
  // Session openings and closings carry the greetings (noise) we want.
  return [
    { start: 0, items: items.slice(0, size) },
    { start: items.length - size, items: items.slice(-size) },
  ];
}

export function locomoCandidates(data: LocomoSample[]): Candidate[] {
  const all = data.map((s) => ({ sample: s, obs: observations(s) }));
  const candidates: Candidate[] = [];

  all.forEach(({ sample, obs }, sampleIndex) => {
    const conv = sample.conversation;
    const sessionKeys = Object.keys(conv)
      .filter((k) => /^session_\d+$/.test(k))
      .sort((a, b) => Number(a.split("_")[1]) - Number(b.split("_")[1]));

    for (const key of sessionKeys) {
      const n = Number(key.split("_")[1]);
      const turns = conv[key] as Turn[];
      const sessionDate = parseLocomoDate(conv[`${key}_date_time`]);
      const cited = new Set(obs.filter((o) => o.session === n).flatMap((o) => o.ids));

      for (const win of windowsOf(turns, WINDOW)) {
        if (win.items.some((t) => t.img_url || t.blip_caption)) continue;
        if (win.items.some((t) => t.text.length > MAX_TURN_CHARS)) continue;
        const ids = new Set(win.items.map((t) => t.dia_id));
        const signal = win.items.map((t) => cited.has(t.dia_id));
        if (win.items.some((t, i) => !signal[i] && t.text.length > MAX_NOISE_CHARS)) continue;
        const nSignal = signal.filter(Boolean).length;
        if (!nSignal || nSignal === win.items.length) continue;
        const expected = obs.filter((o) => o.session === n && o.ids.every((id) => ids.has(id)));
        if (expected.length < 1 || expected.length > 4) continue;
        if (expected.some((o) => VAGUE_RE.test(o.text))) continue;

        const ageDays = (o: Observation) => {
          const then = parseLocomoDate(conv[`session_${o.session}_date_time`]);
          return sessionDate && then
            ? Math.max(1, Math.round((sessionDate.getTime() - then.getTime()) / 86_400_000))
            : (n - o.session) * 7;
        };
        const recent: PriorClaim[] = obs
          .filter((o) => o.session < n)
          .slice(-PRIOR_RECENT)
          .map((o, i) => ({
            id: `locomo-${sample.sample_id}-p${i}`,
            content: o.text,
            kind: guessKind(o.text),
            sameSource: true,
            ageDays: ageDays(o),
          }));
        const other = all[(sampleIndex + 1) % all.length]?.obs ?? [];
        const distractors: PriorClaim[] = other.slice(0, DISTRACTORS).map((o, i) => ({
          id: `locomo-${sample.sample_id}-x${i}`,
          content: o.text,
          kind: guessKind(o.text),
          ageDays: 60,
        }));

        const balance = Math.min(nSignal, win.items.length - nSignal);
        candidates.push({
          quality: balance * 2 + (recent.length ? 1 : 0) - expected.length * 0.25,
          session: {
            id: `locomo-${sample.sample_id}-s${n}-t${win.start}`,
            tags: ["hf", "locomo", "filter", ...(recent.length ? ["recent"] : [])],
            topic: `${conv.speaker_a} and ${conv.speaker_b} catch up`,
            chunks: win.items.map((t, i) => ({
              text: `${t.speaker}: ${t.text}`,
              signal: signal[i] as boolean,
            })),
            priorClaims: [...recent, ...distractors],
            expected: {
              claims: expected.map((o) => ({ content: o.text, kind: guessKind(o.text) })),
              mutations: [],
            },
            source: {
              dataset: "snap-research/locomo",
              license: LOCOMO_LICENSE,
              ref: `${sample.sample_id} ${key} turns ${win.items[0]?.dia_id}..${win.items.at(-1)?.dia_id}`,
            },
          },
        });
      }
    }
  });
  return candidates;
}

/** Best window per conversation first, then the next best, up to `limit`. */
export function selectLocomo(candidates: Candidate[], limit: number): DreamSession[] {
  const byConv = new Map<string, Candidate[]>();
  for (const c of candidates) {
    const conv = c.session.id.split("-s")[0] as string;
    byConv.set(conv, [...(byConv.get(conv) ?? []), c]);
  }
  for (const list of byConv.values()) list.sort((a, b) => b.quality - a.quality);
  const picked: DreamSession[] = [];
  for (let round = 0; picked.length < limit; round++) {
    const next = [...byConv.values()]
      .map((l) => l[round])
      .filter((c): c is Candidate => Boolean(c));
    if (!next.length) break;
    picked.push(...next.slice(0, limit - picked.length).map((c) => c.session));
  }
  return picked;
}
