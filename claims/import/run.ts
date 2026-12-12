/**
 * Imports public conversational-memory datasets as dreaming sessions.
 *
 *   bun run dream:import                     # LoCoMo + LongMemEval -> claims/fixtures/sessions/{hf,long}-*.json
 *   bun run dream:import -- --locomo 12      # number of LoCoMo windows (default 10)
 *   bun run dream:import -- --sittings 12    # sittings per long LoCoMo chat (default 8)
 *   bun run dream:import -- --refresh        # re-download instead of using claims/.cache
 *
 * Downloads are cached in claims/.cache (gitignored). Output sessions carry a
 * `source` (dataset, licence, reference) and the tag `hf`; the smallest
 * balanced subset is also tagged `hf-min`. The production-sized sessions (see
 * long.ts) are tagged `long` instead, so the two sets never mix by tag.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type DreamSession, validateSession } from "../src/dream/sessions";
import { LOCOMO_URL, locomoCandidates, selectLocomo } from "./locomo";
import { longChatSessions, longTranscriptSessions, longUpdateSessions } from "./long";
import { LONGMEMEVAL_URL, longMemEvalSessions } from "./longmemeval";

const SUITE_DIR = join(import.meta.dir, "..");
const CACHE = join(SUITE_DIR, ".cache");
const OUT = join(SUITE_DIR, "fixtures", "sessions");
const HF_MIN_PER_SOURCE = 3;

const log = (m: string) => console.error(`[import] ${m}`);

async function cached(url: string, name: string, refresh: boolean): Promise<unknown> {
  mkdirSync(CACHE, { recursive: true });
  const path = join(CACHE, name);
  if (refresh || !existsSync(path)) {
    log(`downloading ${url}`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    writeFileSync(path, await res.text());
  }
  return JSON.parse(readFileSync(path, "utf-8"));
}

function write(name: string, sessions: DreamSession[]) {
  const problems = sessions.flatMap((s) => validateSession(s).map((e) => `${s.id}: ${e}`));
  if (problems.length) throw new Error(`Generated invalid sessions:\n  ${problems.join("\n  ")}`);
  const path = join(OUT, name);
  writeFileSync(path, `${JSON.stringify(sessions, null, 2)}\n`);
  const chunks = sessions.reduce((a, s) => a + s.chunks.length, 0);
  const chars = sessions.reduce((a, s) => a + s.chunks.reduce((b, c) => b + c.text.length, 0), 0);
  log(`${path}: ${sessions.length} sessions, ${chunks} chunks, ${chars} chars of chunk text`);
}

const tagMin = (sessions: DreamSession[]) =>
  sessions.map((s, i) => (i < HF_MIN_PER_SOURCE ? { ...s, tags: [...s.tags, "hf-min"] } : s));

async function main() {
  const { values } = parseArgs({
    options: {
      locomo: { type: "string", default: "10" },
      sittings: { type: "string", default: "8" },
      refresh: { type: "boolean", default: false },
    },
  });
  const locomoData = (await cached(LOCOMO_URL, "locomo10.json", values.refresh)) as never[];
  const candidates = locomoCandidates(locomoData);
  log(`LoCoMo: ${candidates.length} windows passed the quality filter`);
  write("hf-locomo.json", tagMin(selectLocomo(candidates, Number(values.locomo))));

  const lme = (await cached(LONGMEMEVAL_URL, "longmemeval_oracle.json", values.refresh)) as never[];
  write("hf-longmemeval.json", tagMin(longMemEvalSessions(lme)));

  const sittings = Number(values.sittings);
  if (!Number.isInteger(sittings) || sittings < 1) throw new Error("--sittings must be >= 1");
  write("long-chat.json", longChatSessions(locomoData, sittings));
  write("long-transcript.json", longTranscriptSessions(locomoData, sittings));
  write("long-updates.json", longUpdateSessions(lme, locomoData));
}

await main();
