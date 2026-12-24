/**
 * Hand-verified Jev-only sanity benchmark (zero Gemini cost).
 *
 *   bun --env-file=.env claims/jev-sanity.ts
 *   bun --env-file=.env claims/jev-sanity.ts --model jev-latest
 *
 * Calls production `filterChunks` directly so `JEV_NOISE_RUBRICS` and the
 * exact batch payload are evaluated against clean, hand-labelled chunks
 * spanning semantic, episodic, actor-owned procedural (incl. team SOPs),
 * temporal/bi-temporal, filler, cheerleading, media captions, assistant
 * advice/continuations, bare requests, and document metadata.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_DREAMING_CONFIG } from "@whimsync/core";
import { filterChunks } from "@whimsync/worker/cognitive/noiseGate";

interface SanityChunk {
  id: string;
  category: string;
  signal: boolean;
  text: string;
}

const { values } = parseArgs({
  options: {
    model: {
      type: "string",
      default: process.env.JEV_MODEL || DEFAULT_DREAMING_CONFIG.filter.jevModel,
    },
    fixture: {
      type: "string",
      default: join(import.meta.dir, "fixtures", "filter-sanity.json"),
    },
  },
});

const items = JSON.parse(readFileSync(values.fixture, "utf8")) as SanityChunk[];
const res = await filterChunks(
  {
    chunks: items.map((item, index) => ({
      id: item.id,
      index,
      text: item.text,
    })),
  },
  {
    ...DEFAULT_DREAMING_CONFIG.filter,
    jevModel: values.model,
    threshold: 0.35,
  },
);

if (res.errors.length) {
  console.error("Jev errors:", res.errors);
}

const byId = new Map(res.decisions.map((d) => [d.chunkId, d]));
const scored = items.map((item) => ({
  ...item,
  score: byId.get(item.id)?.score ?? null,
}));

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : Number.NaN);
const sigScores = scored
  .filter((x) => x.signal && typeof x.score === "number")
  .map((x) => x.score as number);
const noiScores = scored
  .filter((x) => !x.signal && typeof x.score === "number")
  .map((x) => x.score as number);

console.log(
  `model=${res.usage.map((u) => u.model).join(",")} n=${items.length} latency=${Math.round(res.latencyMs)}ms usage=${JSON.stringify(res.usage)}`,
);
console.log(
  `mean true=${mean(sigScores).toFixed(3)} (n=${sigScores.length}) | mean false=${mean(noiScores).toFixed(3)} (n=${noiScores.length}) | gap=${(mean(sigScores) - mean(noiScores)).toFixed(3)}`,
);

console.log("\n=== PER CATEGORY ===");
const cats = [...new Set(items.map((x) => x.category))];
for (const cat of cats) {
  const rows = scored.filter((x) => x.category === cat);
  const scores = rows.filter((x) => typeof x.score === "number").map((x) => x.score as number);
  const expected = rows[0]?.signal ? "true " : "false";
  const min = scores.length ? Math.min(...scores).toFixed(2) : "-";
  const max = scores.length ? Math.max(...scores).toFixed(2) : "-";
  console.log(
    `${cat.padEnd(18)} exp=${expected} n=${String(rows.length).padStart(2)} mean=${mean(scores).toFixed(3)} range=[${min}, ${max}]`,
  );
}

console.log("\n=== THRESHOLD SWEEP ===");
for (const th of [0.25, 0.35, 0.5, 0.65]) {
  let tp = 0;
  let fn = 0;
  let tn = 0;
  let fp = 0;
  for (const x of scored) {
    const keep = typeof x.score === "number" ? x.score >= th : true;
    if (x.signal && keep) tp++;
    else if (x.signal && !keep) fn++;
    else if (!x.signal && !keep) tn++;
    else fp++;
  }
  const recall = tp / (tp + fn);
  const spec = tn / (tn + fp);
  const prec = tp / Math.max(1, tp + fp);
  const acc = (tp + tn) / scored.length;
  console.log(
    `th=${th.toFixed(2)} | recall=${(recall * 100).toFixed(1)}% (${tp}/${tp + fn}) | noiseDrop=${(spec * 100).toFixed(1)}% (${tn}/${tn + fp}) | prec=${(prec * 100).toFixed(1)}% | acc=${(acc * 100).toFixed(1)}%`,
  );
}

console.log("\n=== MISCLASSIFIED AT th=0.35 ===");
const fnRows = scored.filter((x) => x.signal && (x.score ?? 1) < 0.35);
const fpRows = scored.filter((x) => !x.signal && (x.score ?? 0) >= 0.35);
console.log(`Dropped TRUE (${fnRows.length}):`);
for (const x of fnRows)
  console.log(
    `  [${x.id}] ${x.category} score=${x.score?.toFixed(2)}: ${x.text.slice(0, 120).replace(/\n/g, " ")}`,
  );
console.log(`Kept FALSE (${fpRows.length}):`);
for (const x of fpRows.sort((a, b) => (b.score ?? 0) - (a.score ?? 0))) {
  console.log(
    `  [${x.id}] ${x.category} score=${x.score?.toFixed(2)}: ${x.text.slice(0, 120).replace(/\n/g, " ")}`,
  );
}
