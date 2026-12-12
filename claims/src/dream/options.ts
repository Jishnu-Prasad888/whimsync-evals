/**
 * Every tunable of the dreaming pipeline, described once for the CLI
 * (`--set path=value`, `--sweep path=a,b`) and the web UI (form fields).
 * Values come from whimsync core's DreamingConfig, so a new core option only
 * needs a line here to show up in both places.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_DREAMING_CONFIG,
  type DreamingConfig,
  type DreamingConfigOverrides,
  mergeDreamingConfig,
  PROMPT_VARIANTS,
  RETRIEVAL_STRATEGIES,
} from "@whimsync/core";

export interface OptionField {
  /** Dotted path into DreamingConfig, e.g. "filter.threshold". */
  path: string;
  step: "4a filter" | "4b context" | "4c retrieval" | "4d consolidation";
  label: string;
  type: "enum" | "number" | "integer" | "boolean" | "string";
  options?: readonly string[];
  min?: number;
  max?: number;
  stepSize?: number;
  help: string;
  /** Only relevant when another option has one of these values. */
  when?: { path: string; in: string[] };
}

export const OPTION_FIELDS: OptionField[] = [
  {
    path: "filter.threshold",
    step: "4a filter",
    label: "Keep threshold",
    type: "number",
    min: 0,
    max: 1,
    stepSize: 0.05,
    help: "Chunks Jev scores below this are dropped. 0 turns the filter off (Jev is not called).",
  },
  {
    path: "filter.batchSize",
    step: "4a filter",
    label: "Batch size",
    type: "integer",
    min: 1,
    max: 64,
    help: "Chunks scored per Jev request.",
  },
  {
    path: "filter.timeoutMs",
    step: "4a filter",
    label: "Timeout (ms)",
    type: "integer",
    min: 100,
    help: "Per-request timeout before failing open.",
  },
  {
    path: "filter.failOpen",
    step: "4a filter",
    label: "Fail open",
    type: "boolean",
    help: "Keep a batch's chunks when the filter errors or times out.",
  },
  {
    path: "filter.concurrency",
    step: "4a filter",
    label: "Concurrency",
    type: "integer",
    min: 1,
    max: 32,
    help: "Jev requests in flight at once.",
  },
  {
    path: "filter.jevModel",
    step: "4a filter",
    label: "Jev model",
    type: "string",
    help: "Jev build, e.g. jev-latest.",
  },
  {
    path: "context.attachPrevChunk",
    step: "4b context",
    label: "Read-only prev chunk",
    type: "boolean",
    help: "Attach a filtered predecessor so references like 'the first one' resolve.",
  },
  {
    path: "context.maxGroupChunks",
    step: "4b context",
    label: "Max chunks per call",
    type: "integer",
    min: 1,
    max: 64,
    help: "Kept chunks grouped into one consolidation call (1 = one call per chunk).",
  },
  {
    path: "retrieval.strategy",
    step: "4c retrieval",
    label: "Retrieval",
    type: "enum",
    options: RETRIEVAL_STRATEGIES,
    help: "Prior claims shown to the LLM: vector + BM25 (hybrid), or that plus recent same-source claims.",
  },
  {
    path: "retrieval.topK",
    step: "4c retrieval",
    label: "Top K",
    type: "integer",
    min: 0,
    max: 100,
    help: "Candidate prior claims per call. 0 shows none.",
  },
  {
    path: "retrieval.recentK",
    step: "4c retrieval",
    label: "Recent K",
    type: "integer",
    min: 0,
    max: 50,
    help: "Most recent same-source claims always included.",
    when: { path: "retrieval.strategy", in: ["hybrid_recent"] },
  },
  {
    path: "retrieval.rrfK",
    step: "4c retrieval",
    label: "RRF k",
    type: "integer",
    min: 1,
    help: "Reciprocal-rank-fusion constant.",
  },
  {
    path: "consolidation.model",
    step: "4d consolidation",
    label: "Model",
    type: "string",
    help: "Gemini model for the single structured extraction call.",
  },
  {
    path: "consolidation.promptVariant",
    step: "4d consolidation",
    label: "Prompt",
    type: "enum",
    options: PROMPT_VARIANTS,
    help: "strict adds atomicity, no-small-talk and no-duplicate rules.",
  },
  {
    path: "consolidation.temperature",
    step: "4d consolidation",
    label: "Temperature",
    type: "number",
    min: 0,
    max: 2,
    stepSize: 0.1,
    help: "Sampling temperature.",
  },
  {
    path: "consolidation.maxOutputTokens",
    step: "4d consolidation",
    label: "Max output tokens",
    type: "integer",
    min: 256,
    help: "Output budget per call.",
  },
];

const FIELD_BY_PATH = new Map(OPTION_FIELDS.map((f) => [f.path, f]));

/** Parses a CLI/UI string into the field's type (throws on a bad value). */
export function parseOptionValue(path: string, raw: string): unknown {
  const field = FIELD_BY_PATH.get(path);
  if (!field) {
    throw new Error(
      `Unknown option "${path}". Options: ${OPTION_FIELDS.map((f) => f.path).join(", ")}`,
    );
  }
  switch (field.type) {
    case "number":
    case "integer": {
      const n = Number(raw);
      if (Number.isNaN(n) || (field.type === "integer" && !Number.isInteger(n))) {
        throw new Error(
          `${path} expects ${field.type === "integer" ? "an integer" : "a number"}, got "${raw}"`,
        );
      }
      return n;
    }
    case "boolean":
      if (!["true", "false", "1", "0", "on", "off"].includes(raw)) {
        throw new Error(`${path} expects true/false, got "${raw}"`);
      }
      return ["true", "1", "on"].includes(raw);
    case "enum":
      if (!field.options?.includes(raw)) {
        throw new Error(`${path} must be one of ${field.options?.join("|")}, got "${raw}"`);
      }
      return raw;
    default:
      return raw;
  }
}

export function setPath(target: Record<string, unknown>, path: string, value: unknown) {
  const keys = path.split(".");
  let node = target;
  for (const key of keys.slice(0, -1)) {
    node[key] = (node[key] as Record<string, unknown>) ?? {};
    node = node[key] as Record<string, unknown>;
  }
  node[keys.at(-1) as string] = value;
}

export function getPath(source: unknown, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>((node, key) => (node as Record<string, unknown>)?.[key], source);
}

/** `["filter.threshold=0.5", ...]` -> overrides object. */
export function overridesFromAssignments(assignments: string[]): DreamingConfigOverrides {
  const out: Record<string, unknown> = {};
  for (const a of assignments) {
    const eq = a.indexOf("=");
    if (eq < 1) throw new Error(`Expected path=value, got "${a}"`);
    const path = a.slice(0, eq).trim();
    setPath(out, path, parseOptionValue(path, a.slice(eq + 1).trim()));
  }
  return out as DreamingConfigOverrides;
}

/**
 * Cartesian product of sweeps: `["filter.threshold=0,0.35", "retrieval.topK=5,15"]`
 * -> 4 assignment lists. No sweeps -> one empty list.
 */
export function expandSweeps(sweeps: string[]): string[][] {
  return sweeps.reduce<string[][]>(
    (combos, sweep) => {
      const eq = sweep.indexOf("=");
      if (eq < 1) throw new Error(`Expected path=a,b,c, got "${sweep}"`);
      const path = sweep.slice(0, eq).trim();
      const values = sweep
        .slice(eq + 1)
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean);
      for (const v of values) parseOptionValue(path, v);
      return combos.flatMap((c) => values.map((v) => [...c, `${path}=${v}`]));
    },
    [[]],
  );
}

export interface Preset {
  name: string;
  description: string;
  overrides: DreamingConfigOverrides;
}

export function loadPresets(dir: string): Preset[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => {
      const preset = JSON.parse(readFileSync(join(dir, f), "utf-8")) as Preset;
      if (!preset.name || typeof preset.overrides !== "object") {
        throw new Error(`${f}: a preset needs "name" and "overrides"`);
      }
      // Fail on load, not mid-run, when a preset holds an invalid value.
      mergeDreamingConfig(DEFAULT_DREAMING_CONFIG, preset.overrides);
      return preset;
    });
}

/** Short human tag for a config's non-default choices (used in labels). */
export function describeConfig(config: DreamingConfig): string {
  const parts: string[] = [];
  for (const field of OPTION_FIELDS) {
    const value = getPath(config, field.path);
    if (value === getPath(DEFAULT_DREAMING_CONFIG, field.path)) continue;
    if (field.when && !field.when.in.includes(String(getPath(config, field.when.path)))) continue;
    parts.push(`${field.path}=${value}`);
  }
  return parts.join(" ") || "defaults";
}
