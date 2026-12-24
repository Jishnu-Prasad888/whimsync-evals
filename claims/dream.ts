/**
 * Dreaming (Stage 4) benchmark CLI: runs whimsync's `runDreamPipeline` over
 * session fixtures under one or more pipeline configurations.
 *
 *   bun run dream -- --preset baseline-no-filter,jev-default --runs 2
 *   bun run dream -- --set filter.threshold=0.5 --set retrieval.topK=10
 *   bun run dream -- --sweep filter.threshold=0,0.2,0.35 --sweep context.maxGroupChunks=10,25
 *   bun run dream -- --list            # presets, options and sessions
 *   bun run dream -- --dry-run ...     # print resolved configs, no API calls
 *
 * Each configuration writes one results file (kind "dreaming") into
 * claims/results/, grouped by --group, so the web UI and
 * `bun run eval -- compare claims:<A> claims:<B>` compare them.
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  DEFAULT_DREAMING_CONFIG,
  type DreamingConfig,
  mergeDreamingConfig,
  resolveDreamingConfig,
} from "@whimsync/core";
import { JEV_NOISE_RUBRICS } from "@whimsync/worker/cognitive/noiseGate";
import { systemInstructionFor } from "@whimsync/worker/prompts/prompts";
import { getAiClient } from "@whimsync/worker/services/aiClient";
import { generateTextEmbeddingsBatch } from "@whimsync/worker/services/embeddingService";
import { catalogFor } from "./src/catalog";
import {
  describeConfig,
  expandSweeps,
  loadPresets,
  OPTION_FIELDS,
  overridesFromAssignments,
  type Preset,
} from "./src/dream/options";
import { createDreamRunner, type DreamRun, isFilterOff } from "./src/dream/runner";
import { loadAllSessions, selectSessions } from "./src/dream/sessions";
import {
  DREAM_CATALOG,
  formatCost,
  loadPrices,
  priceRows,
  summarizeDreamRun,
} from "./src/dream/summary";
import { classifyError, pool, RateLimiter } from "./src/gemini";
import { createClaimJudge, type JudgeModel, PROMPT_VERSION } from "./src/judge";
import { gitSha, ResultStore, readRecords, utcTimestamp } from "./src/results";
import { runKey } from "./src/runner";
import { combineRuns, formatSummary } from "./src/summary";

const sha256Short = (value: string) =>
  createHash("sha256").update(value).digest("hex").slice(0, 12);

function gitDiffHash(cwd: string): string | null {
  try {
    const proc = Bun.spawnSync(["git", "diff", "HEAD"], { cwd, stdout: "pipe", stderr: "ignore" });
    if (proc.exitCode !== 0 || !proc.stdout.length) return null;
    return createHash("sha256").update(proc.stdout).digest("hex").slice(0, 12);
  } catch {
    return null;
  }
}

const SUITE_DIR = import.meta.dir;
const WHIMSYNC_ROOT = resolve(SUITE_DIR, "../../whimsync");
const PRICING = process.env.EVAL_PRICING_FILE ?? resolve(SUITE_DIR, "../extractor/pricing.toml");
const KIND = "dreaming";
const DEFAULT_JUDGE_MODEL = "gemini-3.8-flash";

const log = (message: string) => console.error(`[dream] ${message}`);
const csv = (value: string) =>
  value
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);

function parseCli() {
  const { values, positionals } = parseArgs({
    options: {
      preset: { type: "string", multiple: true, default: [] },
      set: { type: "string", multiple: true, default: [] },
      sweep: { type: "string", multiple: true, default: [] },
      runs: { type: "string", default: "1" },
      cases: { type: "string", default: "" },
      tags: { type: "string", default: "" },
      label: { type: "string", default: "dream" },
      group: { type: "string" },
      "sim-threshold": { type: "string", default: "0.80" },
      concurrency: { type: "string", default: "2" },
      rpm: { type: "string", default: "0" },
      retries: { type: "string", default: "3" },
      fixtures: { type: "string", default: join(SUITE_DIR, "fixtures", "sessions") },
      presets: { type: "string", default: join(SUITE_DIR, "presets") },
      "out-dir": { type: "string", default: join(SUITE_DIR, "results") },
      "no-output": { type: "boolean", default: false },
      "no-judge": { type: "boolean", default: false },
      "judge-model": { type: "string" },
      "judge-rpm": { type: "string" },
      "dry-run": { type: "boolean", default: false },
      list: { type: "boolean", default: false },
      describe: { type: "boolean", default: false },
      cost: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });
  return {
    presetNames: values.preset.flatMap(csv),
    sets: values.set,
    sweeps: values.sweep,
    runs: Math.max(1, Number.parseInt(values.runs, 10)),
    ids: csv(values.cases),
    tags: csv(values.tags),
    label: values.label,
    group: values.group,
    simThreshold: Number.parseFloat(values["sim-threshold"]),
    concurrency: Math.max(1, Number.parseInt(values.concurrency, 10)),
    rpm: Math.max(0, Number.parseFloat(values.rpm)),
    retries: Math.max(0, Number.parseInt(values.retries, 10)),
    fixtures: resolve(values.fixtures),
    presetsDir: resolve(values.presets),
    outDir: resolve(values["out-dir"]),
    storeOutput: !values["no-output"],
    judge: !values["no-judge"],
    judgeModel: values["judge-model"] ?? process.env.JUDGE_MODEL ?? DEFAULT_JUDGE_MODEL,
    judgeRpm: Math.max(0, Number.parseFloat(values["judge-rpm"] ?? process.env.JUDGE_RPM ?? "12")),
    dryRun: values["dry-run"],
    list: values.list,
    describe: values.describe,
    cost: values.cost,
    files: positionals,
  };
}
type Cli = ReturnType<typeof parseCli>;

export interface Variant {
  name: string;
  preset: string | null;
  assignments: string[];
  config: DreamingConfig;
}

/** presets x sweeps, each with the --set assignments applied last. */
export function buildVariants(
  cli: Pick<Cli, "presetNames" | "sets" | "sweeps">,
  presets: Preset[],
  base: DreamingConfig,
): Variant[] {
  const byName = new Map(presets.map((p) => [p.name, p]));
  const unknown = cli.presetNames.filter((n) => !byName.has(n));
  if (unknown.length) {
    throw new Error(
      `Unknown preset(s): ${unknown.join(", ")}. Available: ${[...byName.keys()].join(", ")}`,
    );
  }
  const chosen: (Preset | null)[] = cli.presetNames.length
    ? cli.presetNames.map((n) => byName.get(n) as Preset)
    : [null];
  const setOverrides = overridesFromAssignments(cli.sets);
  return chosen.flatMap((preset) =>
    expandSweeps(cli.sweeps).map((sweep) => {
      const config = mergeDreamingConfig(
        base,
        preset?.overrides,
        overridesFromAssignments(sweep),
        setOverrides,
      );
      const name = [preset?.name, ...sweep.map((a) => a.replace(/^.*\./, ""))]
        .filter(Boolean)
        .join("+");
      return {
        name: name || (cli.sets.length ? "custom" : "defaults"),
        preset: preset?.name ?? null,
        assignments: [...sweep, ...cli.sets],
        config,
      };
    }),
  );
}

function missingEnv(variants: Variant[], judge: boolean): string[] {
  const need = new Set(["GEMINI_API_KEY", "EMBEDDING_MODEL"]);
  if (variants.some((v) => !isFilterOff(v.config))) need.add("TYPESAFE_API_KEY");
  if (judge) need.add("GEMINI_API_KEY");
  return [...need].filter((k) => !process.env[k]);
}

function geminiJudge(model: string): JudgeModel {
  return async (prompt, schema) => {
    const response = await getAiClient().models.generateContent({
      model,
      contents: prompt,
      config: { responseMimeType: "application/json", responseJsonSchema: schema, temperature: 0 },
    });
    if (!response.text) throw new Error("Received empty text response from the judge.");
    return {
      text: response.text,
      usage: {
        model,
        calls: 1,
        inputTokens: response.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: response.usageMetadata?.candidatesTokenCount ?? 0,
      },
    };
  };
}

function describe(cli: Cli, presets: Preset[]) {
  const sessions = loadAllSessions(cli.fixtures);
  return {
    defaults: resolveDreamingConfig(process.env),
    builtinDefaults: DEFAULT_DREAMING_CONFIG,
    fields: OPTION_FIELDS,
    presets,
    sessions: sessions.map((s) => ({
      id: s.id,
      tags: s.tags,
      topic: s.topic,
      chunks: s.chunks.length,
      signal: s.chunks.filter((c) => c.signal).length,
      noise: s.chunks.filter((c) => c.signal === false).length,
      chars: s.chunks.reduce((a, c) => a + c.text.length, 0),
      priorClaims: s.priorClaims.length,
    })),
    tags: [...new Set(sessions.flatMap((s) => s.tags))].sort(),
  };
}

async function runVariant(
  cli: Cli,
  variant: Variant,
  group: string,
  timestamp: string,
): Promise<{ path: string; failed: boolean }> {
  const sessions = selectSessions(loadAllSessions(cli.fixtures), { ids: cli.ids, tags: cli.tags });
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const label = `${cli.label}-${variant.name}`;
  const stem = `${timestamp}-${slug(label)}`;
  const outPath = join(cli.outDir, `${stem}.json`);
  const store = new ResultStore<DreamRun>(outPath, runKey, { keep: (r) => !r.error });
  const prices = loadPrices(PRICING);

  const runSession = createDreamRunner({
    config: variant.config,
    embed: generateTextEmbeddingsBatch,
    simThreshold: cli.simThreshold,
    maxRetries: cli.retries,
    limiter: new RateLimiter(cli.rpm),
    judge: cli.judge
      ? createClaimJudge({
          generate: geminiJudge(cli.judgeModel),
          model: cli.judgeModel,
          maxRetries: cli.retries,
          limiter: new RateLimiter(cli.judgeRpm),
        })
      : undefined,
    log,
  });

  const jobs = Array.from({ length: cli.runs }, (_, run) =>
    sessions.map((session) => ({ session, run })),
  ).flat();
  log(
    `variant ${variant.name}: ${describeConfig(variant.config)} | sessions=${sessions.length} runs=${cli.runs}`,
  );

  let done = 0;
  const record = (row: DreamRun) => {
    store.add(row);
    done++;
    const d = row.dream?.metrics;
    const status = row.error
      ? `ERROR ${row.error.slice(0, 80)}`
      : `claimF1=${row.metrics?.claims.f1.toFixed(2)} kept=${d?.chunksToLlm}/${d?.totalChunks} calls=${d?.llmCalls}`;
    log(`(${done}/${jobs.length}) ${row.episodeId} run ${row.run} ${status}`);
  };
  const [first, ...rest] = jobs;
  if (first) {
    const preflight = await runSession(first.session, first.run);
    if (preflight.error && classifyError(preflight.error) === "fatal") {
      throw new Error(`Aborting: ${preflight.error}`);
    }
    record(preflight);
  }
  await pool(rest, cli.concurrency, async ({ session, run }) =>
    record(await runSession(session, run)),
  );

  const rows = [...store.records].sort(
    (a, b) => a.run - b.run || a.episodeId.localeCompare(b.episodeId),
  );
  const perRun = Array.from({ length: cli.runs }, (_, run) =>
    summarizeDreamRun(
      rows.filter((r) => r.run === run),
      byId,
      prices,
    ),
  );
  const summary = combineRuns(perRun);
  console.log(`\n=== ${variant.name} (${describeConfig(variant.config)}) ===`);
  console.log(formatSummary(summary, rows, DREAM_CATALOG));
  console.log(`\n${formatCost(priceRows(rows, prices))}`);

  const path = store.finalize(
    {
      kind: KIND,
      label,
      group,
      timestamp,
      gitSha: gitSha(WHIMSYNC_ROOT),
      evalsSha: gitSha(SUITE_DIR),
      reproducibility: {
        promptDefaultHash: sha256Short(systemInstructionFor("default")),
        promptStrictHash: sha256Short(systemInstructionFor("strict")),
        jevRubricHash: sha256Short(JSON.stringify(JEV_NOISE_RUBRICS)),
        judgePromptVersion: cli.judge ? PROMPT_VERSION : null,
        fixturesHash: sha256Short(JSON.stringify(sessions)),
        whimsyncDiffHash: gitDiffHash(WHIMSYNC_ROOT),
        evalsDiffHash: gitDiffHash(SUITE_DIR),
      },
      model: variant.config.consolidation.model,
      embeddingModel: process.env.EMBEDDING_MODEL,
      simThreshold: cli.simThreshold,
      runs: cli.runs,
      rpm: cli.rpm || null,
      judge: cli.judge
        ? { model: cli.judgeModel, promptVersion: PROMPT_VERSION, temperature: 0 }
        : null,
      dreaming: {
        variant: variant.name,
        preset: variant.preset,
        assignments: variant.assignments,
        description: describeConfig(variant.config),
        config: variant.config,
      },
      config: { ...cli, sets: variant.assignments },
      catalog: catalogFor(Object.keys(summary), DREAM_CATALOG),
      episodes: Object.fromEntries(
        sessions.map((s) => [
          s.id,
          {
            tags: s.tags,
            topic: s.topic,
            rawText: s.chunks.map((c) => c.text).join("\n\n"),
            chunks: s.chunks,
            priorClaims: s.priorClaims,
            expected: s.expected,
          },
        ]),
      ),
      summary,
      perRun,
    },
    rows.map((r) => (cli.storeOutput ? r : { ...r, result: undefined })),
  );
  // Name and group the run for the web UI (sidecar read by extractor-eval's store).
  writeFileSync(
    join(cli.outDir, `${stem}.meta.json`),
    JSON.stringify({ name: label, groups: [group] }, null, 2),
  );
  log(`Results written to ${path}`);
  return { path, failed: rows.some((r) => r.error) };
}

async function main(): Promise<number> {
  const cli = parseCli();
  const presets = loadPresets(cli.presetsDir);

  if (cli.cost) {
    // Reprice finished runs with the current pricing.toml.
    if (!cli.files.length) throw new Error("--cost needs one or more results files");
    const prices = loadPrices(PRICING);
    for (const file of cli.files) {
      console.log(`\n${file}`);
      console.log(formatCost(priceRows(readRecords<DreamRun>(resolve(file)), prices)));
    }
    return 0;
  }
  if (cli.describe) {
    console.log(JSON.stringify(describe(cli, presets), null, 2));
    return 0;
  }
  if (cli.list) {
    const d = describe(cli, presets);
    console.log("Presets:");
    for (const p of presets) console.log(`  ${p.name.padEnd(26)} ${p.description}`);
    console.log("\nOptions (--set path=value, --sweep path=a,b):");
    for (const f of OPTION_FIELDS) {
      const values = f.options ? f.options.join("|") : f.type;
      console.log(`  ${f.path.padEnd(30)} ${values.padEnd(34)} ${f.help}`);
    }
    console.log(`\nSessions (${d.sessions.length}):`);
    for (const s of d.sessions)
      console.log(
        `  ${s.id.padEnd(30)} ${s.signal}/${s.chunks} signal, ${s.priorClaims} priors  [${s.tags.join(", ")}]`,
      );
    return 0;
  }

  const base = resolveDreamingConfig(process.env);
  const variants = buildVariants(cli, presets, base);
  if (cli.dryRun) {
    for (const v of variants) {
      console.log(`# ${v.name}: ${describeConfig(v.config)}`);
      console.log(JSON.stringify(v.config, null, 2));
    }
    return 0;
  }
  const missing = missingEnv(variants, cli.judge);
  if (missing.length) {
    log(`${missing.join(", ")} must be set (see .env.example in whimsync-evals).`);
    return 1;
  }

  const timestamp = utcTimestamp();
  const group = cli.group ?? `${cli.label}-${timestamp}`;
  log(`${variants.length} configuration(s), group "${group}"`);
  let failed = false;
  for (const variant of variants) {
    const out = await runVariant(cli, variant, group, timestamp);
    failed ||= out.failed;
  }
  if (variants.length > 1) {
    log(`Compare them in the UI (bun run ui) or: bun run eval -- compare <claims:A> <claims:B>`);
  }
  return failed ? 1 : 0;
}

if (import.meta.main) {
  process.exit(
    await main().catch((err: unknown) => {
      log(err instanceof Error ? err.message : String(err));
      return 1;
    }),
  );
}
