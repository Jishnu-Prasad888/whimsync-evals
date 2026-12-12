"use strict";

/* Dreaming benchmark (claims/dream.ts): run form generated from the CLI's own
 * option description, pipeline diagram (vendored mermaid), grouped run list,
 * per-run / per-session detail and the editable model prices.
 * Uses the shared helpers from app.js and manage.js (h, mount, get, api, ...). */

const DREAM_STEPS = ["4a filter", "4b context", "4c retrieval", "4d consolidation"];
const DREAM_HEADLINE = [
  ["claim_f1", "Claim F1"],
  ["mutation_accuracy", "Mutations"],
  ["filter_signal_recall", "Signal kept"],
  ["filter_noise_drop_rate", "Noise dropped"],
  ["retrieval_target_recall", "Target recall"],
  ["llm_calls_per_session", "LLM calls"],
];

const dreamGetPath = (obj, path) => path.split(".").reduce((o, k) => (o == null ? o : o[k]), obj);

/** Formats a dreaming metric by key (catalog units are coarse: ratio/count/ms). */
function fmtDream(key, v) {
  if (v == null || Number.isNaN(v)) return "–";
  if (key.startsWith("cost_") || key.endsWith("_usd")) return fmtUsd(v);
  if (key.endsWith("_ms")) return Math.round(v) + "ms";
  if (key.endsWith("_per_session")) return v.toFixed(v < 10 ? 2 : 0);
  return pct(v);
}

/** Token counts read as whole numbers with separators: 12345.6 -> "12,346". */
function fmtTok(v) {
  if (v == null || Number.isNaN(v)) return "–";
  return Math.round(v).toLocaleString();
}

/** "1,200 in / 300 out" for a token record, or "–". */
function inOut(t) {
  return t ? `${fmtTok(t.input_tokens)} in / ${fmtTok(t.output_tokens)} out` : "–";
}

/** Per-session pipeline tokens of a run, or null when older rows didn't record usage. */
function pipelineTokensPerSession(cost) {
  const t = cost?.tokens;
  if (!t || t.pipeline_unrecorded) return null;
  return t.per_session?.pipeline || null;
}

function fmtUsd(v) {
  if (v == null || Number.isNaN(v)) return "–";
  if (v === 0) return "$0";
  return "$" + (v < 0.01 ? v.toPrecision(2) : v < 1 ? v.toFixed(4) : v.toFixed(2));
}

/** The value the CLI form would send for a field, as text for an input. */
const fieldText = (v) => (v == null ? "" : String(v));

function parseFieldValue(field, raw) {
  if (field.type === "boolean") return raw === true || raw === "true";
  if (field.type === "number" || field.type === "integer") {
    const n = Number(raw);
    return Number.isNaN(n) ? raw : n;
  }
  return raw;
}

function deepMerge(base, over) {
  const out = structuredClone(base || {});
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = v && typeof v === "object" && !Array.isArray(v) ? deepMerge(out[k], v) : v;
  }
  return out;
}

// ---------- pipeline diagram ----------

// Runs from before core dropped the none/llm filters store `filter.strategy`,
// `context.includeTopic`, `context.maxGroupTokens` and `consolidation.grouping`;
// newer ones don't. Labels below read both.
const FILTER_NAMES = { none: "None", jev: "Jev", llm: "LLM" };
/** Threshold 0 keeps everything, so the CLI skips Jev: that is "no filter". */
const filterStrategy = (f) => f?.strategy || (f?.threshold === 0 ? "none" : "jev");
/** Top K 0 shows no prior claims. */
const retrievalStrategy = (r) => (r?.topK === 0 ? "none" : r?.strategy);
const WINDOW_NAMES = {
  curr: "chunk only",
  prev_curr: "prev + chunk",
  prev_curr_next: "prev + chunk + next",
};
const RETRIEVAL_NAMES = {
  none: "None",
  vector: "Vector",
  bm25: "BM25",
  hybrid: "Hybrid",
  hybrid_recent: "Hybrid + recent",
};

const mmText = (s) =>
  String(s).replace(/["<>#]/g, (c) => ({ '"': "'", "<": "‹", ">": "›", "#": "♯" })[c]);

/** [main choice, details] per step for one configuration. */
function stepLabels(c) {
  const f = c.filter || {};
  const x = c.context || {};
  const r = c.retrieval || {};
  const d = c.consolidation || {};
  const filter = filterStrategy(f);
  const retrieval = retrievalStrategy(r);
  const filterDetail =
    filter === "none"
      ? "every chunk passes"
      : [
          filter === "jev" ? f.jevProvider || f.jevModel || "jev" : f.llmModel || "llm",
          `keep ≥ ${f.threshold}`,
          f.window ? WINDOW_NAMES[f.window] || f.window : null,
        ]
          .filter(Boolean)
          .join(" · ");
  return {
    filter: [FILTER_NAMES[filter] || filter, filterDetail],
    context: [
      `${x.includeTopic == null ? "" : `topic ${x.includeTopic ? "on" : "off"} · `}prev chunk ${x.attachPrevChunk ? "on" : "off"}`,
      x.maxGroupChunks
        ? `≤ ${x.maxGroupChunks} chunks / call`
        : x.maxGroupTokens
          ? `≤ ${x.maxGroupTokens} tokens / call`
          : "",
    ],
    retrieval: [
      RETRIEVAL_NAMES[retrieval] || retrieval,
      retrieval === "none"
        ? "no prior claims shown"
        : `top ${r.topK}${retrieval === "hybrid_recent" ? ` + ${r.recentK} recent` : ""}`,
    ],
    consolidation: [
      d.model || "?",
      `${d.grouping === "per_chunk" || x.maxGroupChunks === 1 ? "one call per chunk" : "batched"} · ${d.promptVariant || "default"} prompt`,
    ],
  };
}

/** Mermaid flowchart of Stage 4 for one config, or the alternatives of several. */
function pipelineMermaid(configs) {
  const list = (Array.isArray(configs) ? configs : [configs]).filter(Boolean);
  const labels = list.map(stepLabels);
  const node = (step, title) => {
    const uniq = (i) => [...new Set(labels.map((l) => l[step][i]).filter(Boolean))];
    const main = uniq(0);
    const detail = uniq(1);
    const lines = [`<b>${title}</b>`, main.map(mmText).join(" | ") || "–"];
    if (detail.length === 1) lines.push(...detail[0].split(" · ").map(mmText));
    else if (detail.length > 1) lines.push(`${detail.length} variants`);
    return `"${lines.join("<br/>")}"`;
  };
  const filters = new Set(list.map((c) => filterStrategy(c.filter)));
  const dropped = [...filters].some((s) => s && s !== "none");
  return [
    "flowchart LR",
    `  C["<b>Chunks</b><br/>from each session"] --> F[${node("filter", "4a Filter")}]`,
    `  F -- ${dropped ? "kept" : "all"} --> X[${node("context", "4b Context")}]`,
    `  X --> R[${node("retrieval", "4c Retrieval")}]`,
    `  R --> D[${node("consolidation", "4d Consolidation")}]`,
    `  D --> M[("memory claims")]`,
    dropped ? `  F -. dropped .-> N["dropped as noise"]` : null,
    "  classDef emph stroke-width:2.5px",
    "  class F,R emph",
    dropped ? "  classDef gone stroke-dasharray:4 3" : null,
    dropped ? "  class N gone" : null,
  ]
    .filter(Boolean)
    .join("\n");
}

let mermaidLoad = null;
function loadMermaid() {
  mermaidLoad ||= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "/static/vendor/mermaid.min.js";
    s.onload = () => resolve(window.mermaid);
    s.onerror = () => reject(new Error("Could not load the diagram library"));
    document.head.append(s);
  });
  return mermaidLoad;
}

const isDark = () =>
  document.documentElement.dataset.theme
    ? document.documentElement.dataset.theme === "dark"
    : matchMedia("(prefers-color-scheme: dark)").matches;

let mermaidSeq = 0;
async function renderMermaid(host, code) {
  host.dataset.code = code;
  try {
    const mermaid = await loadMermaid();
    const css = getComputedStyle(document.documentElement);
    const v = (name) => css.getPropertyValue(name).trim();
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: "base",
      fontFamily: v("--sans"),
      themeVariables: {
        darkMode: isDark(),
        background: v("--surface"),
        primaryColor: v("--surface-2"),
        primaryTextColor: v("--text"),
        primaryBorderColor: v("--border-strong"),
        lineColor: v("--muted"),
        textColor: v("--text"),
        edgeLabelBackground: v("--surface"),
        fontSize: "15px",
      },
      flowchart: {
        curve: "basis",
        padding: 12,
        nodeSpacing: 30,
        rankSpacing: 40,
        htmlLabels: true,
      },
    });
    const emph = `classDef emph stroke:${v("--accent")},fill:${v("--accent-soft")},stroke-width:2.5px`;
    const { svg } = await mermaid.render(
      `mmd-${++mermaidSeq}`,
      code.replace("classDef emph stroke-width:2.5px", emph),
    );
    if (host.dataset.code !== code) return; // a newer diagram replaced this one
    host.innerHTML = svg;
  } catch (e) {
    host.replaceChildren(
      h("pre", { class: "md-raw small" }, code),
      h("p", { class: "warn-text small" }, e.message),
    );
  }
}

// Re-colour diagrams when the theme flips.
document.getElementById("theme-toggle")?.addEventListener("click", () =>
  setTimeout(() => {
    for (const el of document.querySelectorAll(".mermaid-host[data-code]"))
      renderMermaid(el, el.dataset.code);
  }),
);

/** A card with a live diagram; returns {el, update(configs)}. */
function pipelineCard(title, hint) {
  const host = h("div", { class: "mermaid-host", role: "img", "aria-label": "Pipeline diagram" });
  let code = "";
  const el = h(
    "section",
    { class: "card pad pipeline-card" },
    h(
      "div",
      { class: "section-head" },
      h("h2", {}, title),
      h(
        "div",
        { class: "page-actions" },
        hint ? h("span", { class: "muted small" }, hint) : null,
        h(
          "button",
          {
            class: "ghost small",
            title: "Copy the diagram's mermaid source",
            onclick: () => attempt(() => navigator.clipboard.writeText(code), "Mermaid copied"),
          },
          "Copy mermaid",
        ),
      ),
    ),
    host,
  );
  return {
    el,
    update(configs) {
      const next = pipelineMermaid(configs);
      if (next === code) return;
      code = next;
      renderMermaid(host, code);
    },
  };
}

// ---------- prices ----------

let PRICING = null;
async function loadPricing(refresh) {
  if (!PRICING || refresh) PRICING = await get("/api/pricing");
  return PRICING;
}

function rateFor(model, pricing) {
  if (!model || !pricing) return null;
  const table = { ...pricing.sections.gemini, ...pricing.sections.jev };
  const bare = model.replace(/^models\//, "").replace(/^typesafe\//, "");
  for (const c of [model, bare, `typesafe/${bare}`, `models/${bare}`])
    if (table[c]) return table[c];
  return null;
}

/** Editable [gemini]/[jev] price table; costs everywhere are priced from it on read. */
function pricesPanel() {
  const body = h("div", {}, h("p", { class: "muted small" }, "Loading prices…"));
  let rows = [];
  let data = null;

  const draw = () => {
    const known = new Set(rows.map((r) => r.model));
    const addRow = (section, model) => {
      rows.push({ section, model: model || "", input: 0, output: 0, fresh: true });
      draw();
      body.querySelector("tr.fresh input[data-k=model]")?.focus();
    };
    const num = (r, key) =>
      h("input", {
        type: "number",
        min: 0,
        step: "any",
        value: r[key],
        "aria-label": `${r.model || "new model"} ${key} price`,
        oninput: (e) => (r[key] = e.target.value === "" ? null : Number(e.target.value)),
      });
    const missing = (data.missing || []).filter((m) => !known.has(m));
    mount(
      body,
      missing.length
        ? h(
            "div",
            { class: "notice warn price-missing" },
            h("b", {}, "Used in runs but not priced: "),
            "their cost shows as – until you add a price. ",
            missing.map((m) =>
              h(
                "button",
                { class: "small", onclick: () => addRow(/jev/i.test(m) ? "jev" : "gemini", m) },
                `+ ${m}`,
              ),
            ),
          )
        : null,
      h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          { class: "price-table" },
          h(
            "thead",
            {},
            h(
              "tr",
              {},
              h("th", {}, "Provider"),
              h("th", {}, "Model"),
              h("th", { class: "num" }, "Input $ / 1M tokens"),
              h("th", { class: "num" }, "Output $ / 1M tokens"),
              h("th", {}, ""),
            ),
          ),
          h(
            "tbody",
            {},
            rows.length
              ? rows.map((r, i) =>
                  h(
                    "tr",
                    { class: r.fresh ? "fresh" : "" },
                    h(
                      "td",
                      {},
                      h(
                        "select",
                        { "aria-label": "Provider", onchange: (e) => (r.section = e.target.value) },
                        ["gemini", "jev"].map((s) =>
                          h("option", { value: s, selected: s === r.section }, s),
                        ),
                      ),
                    ),
                    h(
                      "td",
                      {},
                      h("input", {
                        type: "text",
                        "data-k": "model",
                        value: r.model,
                        placeholder: "model name, e.g. gemini-3.5-flash",
                        "aria-label": "Model name",
                        oninput: (e) => (r.model = e.target.value.trim()),
                      }),
                    ),
                    h("td", { class: "num" }, num(r, "input")),
                    h("td", { class: "num" }, num(r, "output")),
                    h(
                      "td",
                      {},
                      h(
                        "button",
                        {
                          class: "ghost small",
                          "aria-label": `Remove ${r.model}`,
                          onclick: () => {
                            rows.splice(i, 1);
                            draw();
                          },
                        },
                        "Remove",
                      ),
                    ),
                  ),
                )
              : h(
                  "tr",
                  {},
                  h(
                    "td",
                    { colspan: 5, class: "muted small" },
                    "No prices yet. Add the models your runs use.",
                  ),
                ),
          ),
        ),
      ),
      h(
        "div",
        { class: "page-actions price-actions" },
        h("button", { onclick: () => addRow("gemini") }, "Add model"),
        h("button", { class: "primary", onclick: save }, "Save prices"),
        h(
          "span",
          { class: "muted small" },
          `Saved to ${data.path}. Every run's cost is recalculated from these prices.`,
        ),
      ),
      data.llamaparse && Object.keys(data.llamaparse.tiers || {}).length
        ? h(
            "details",
            { class: "more" },
            h("summary", {}, "LlamaParse (read-only, $ per page)"),
            kv(
              Object.entries(data.llamaparse.tiers).map(([tier, usd]) => [
                tier + (tier === data.llamaparse.default_tier ? " (default)" : ""),
                fmtUsd(usd),
              ]),
            ),
          )
        : null,
    );
  };

  const load = (d) => {
    data = d;
    PRICING = d;
    rows = Object.entries(d.sections).flatMap(([section, models]) =>
      Object.entries(models).map(([model, r]) => ({
        section,
        model,
        input: r.input_per_million,
        output: r.output_per_million,
      })),
    );
    draw();
  };

  async function save() {
    const sections = { gemini: {}, jev: {} };
    for (const r of rows) {
      if (!r.model) return toast("Every row needs a model name", true);
      if (r.input == null || r.output == null || r.input < 0 || r.output < 0)
        return toast(`${r.model}: prices must be numbers ≥ 0`, true);
      if (sections.gemini[r.model] || sections.jev[r.model])
        return toast(`${r.model} is listed twice`, true);
      sections[r.section][r.model] = { input_per_million: r.input, output_per_million: r.output };
    }
    const d = await attempt(() => api("PUT", "/api/pricing", { sections }), "Prices saved");
    if (d) load(d);
  }

  get("/api/pricing")
    .then(load)
    .catch((e) => mount(body, h("div", { class: "notice" }, e.message)));

  return h(
    "section",
    { class: "card pad", id: "prices" },
    h(
      "div",
      { class: "section-head" },
      h("h2", {}, "Model prices"),
      h("span", { class: "muted small" }, "USD per million tokens, from pricing.toml"),
    ),
    body,
  );
}

// ---------- page ----------

async function viewDreaming(params) {
  const tab = params.get("tab") || "run";
  const head = h(
    "header",
    { class: "page-head" },
    h(
      "div",
      {},
      h("h1", {}, "Dreaming"),
      h(
        "p",
        { class: "lede" },
        "Test whimsync's memory pipeline (Stage 4): pick what each step does, run it on sample conversations, and compare quality and cost.",
      ),
    ),
    seg(
      [
        ["run", "New run"],
        ["runs", "Runs"],
        ["prices", "Prices"],
      ],
      tab,
      (t) => setHashParams("#/dreaming", { tab: t }),
    ),
  );
  if (tab === "runs") return viewDreamRuns(head, params);
  if (tab === "prices") return mount($app, head, pricesPanel());
  return viewDreamForm(head, params);
}

/** The main control of each step (the rest sits under "Advanced"). */
const MAIN_FIELDS = new Set([
  "filter.threshold",
  "context.maxGroupChunks",
  "context.attachPrevChunk",
  "retrieval.strategy",
  "consolidation.model",
]);

const STEP_CARDS = [
  {
    step: "4a filter",
    title: "4a · Noise filter",
    help: "Drops small talk before the expensive LLM step. Threshold 0 turns it off: every chunk goes on.",
  },
  {
    step: "4b context",
    title: "4b · Context",
    help: "How many chunks share one consolidation call, and the context they get.",
  },
  {
    step: "4c retrieval",
    title: "4c · Prior claims",
    help: "Which existing memories are shown so the LLM can update or delete them.",
  },
  {
    step: "4d consolidation",
    title: "4d · Consolidation",
    help: "The LLM that writes memory claims.",
  },
];

const SESSION_SETS = [
  { key: "min", label: "min", hint: "6 varied sessions, cheapest useful check", tags: ["min"] },
  { key: "hf-min", label: "hf-min", hint: "6 sessions from public datasets", tags: ["hf-min"] },
  { key: "hf", label: "hf", hint: "LoCoMo + LongMemEval sessions", tags: ["hf"] },
  { key: "hand", label: "hand-written", hint: "targeted cases per step", notTags: ["hf", "long"] },
  { key: "long-min", label: "long-min", hint: "3 production-sized sessions", tags: ["long-min"] },
  {
    key: "long",
    label: "long",
    hint: "23 production-sized sessions",
    tags: ["long"],
  },
  { key: "all", label: "all", hint: "every session" },
  { key: "custom", label: "Custom…", hint: "pick sessions or tags" },
];

/** Rough calls and tokens for one session under a config (an estimate, not a measurement). */
function estimateSession(c, s, judge) {
  const n = s.chunks || 1;
  const filtered = filterStrategy(c.filter) !== "none";
  const noise = s.noise ?? n - (s.signal || 0);
  const kept = filtered ? Math.max(1, n - noise) : n;
  const chunkTokens = Math.max(150, Math.ceil((s.chars || 0) / 4 / n));
  const out = [];
  if (filtered) {
    const calls = Math.ceil(n / (c.filter.batchSize || 25));
    out.push({
      model: c.filter.jevModel,
      calls,
      llm: false,
      input: n * (chunkTokens + 60) + calls * 300,
      output: 0,
    });
  }
  const consCalls = Math.ceil(kept / (c.context.maxGroupChunks || 25));
  const prior = (c.retrieval.topK || 0) * 30;
  out.push({
    model: c.consolidation.model,
    calls: consCalls,
    llm: true,
    input: consCalls * (1800 + prior) + kept * chunkTokens,
    output: consCalls * 450,
  });
  if (judge)
    out.push({
      model: "gemini-3.5-flash",
      calls: 1,
      llm: true,
      judge: true,
      input: 2500 + Math.ceil((s.chars || 0) / 4),
      output: 350,
    });
  return out;
}

async function viewDreamForm(head, params) {
  let info;
  try {
    [info] = await Promise.all([get("/api/dreaming/options"), loadPricing().catch(() => null)]);
  } catch (e) {
    mount($app, head, h("div", { class: "notice" }, e.message));
    return;
  }
  const saved = local.get("dream-form-v3", {});
  const defaults = info.defaults;
  const fields = info.fields;
  const fieldOf = Object.fromEntries(fields.map((f) => [f.path, f]));
  const state = {
    values: Object.fromEntries(
      fields.map((f) => [f.path, saved.values?.[f.path] ?? dreamGetPath(defaults, f.path)]),
    ),
    compare: saved.compare ?? false,
    multi: saved.multi || {},
    sweep: new Set(saved.sweep || []),
    sweepValues: saved.sweepValues || {},
    base: saved.base || "",
    presets: new Set((saved.presets || []).filter((p) => info.presets.some((x) => x.name === p))),
    sessionSet: saved.sessionSet || "min",
    cases: new Set((saved.cases || []).filter((c) => info.sessions.some((s) => s.id === c))),
    tags: new Set((saved.tags || []).filter((t) => info.tags.includes(t))),
    sessionQuery: "",
    runs: saved.runs || 1,
    judge: saved.judge ?? false,
    rpm: saved.rpm ?? 0,
    concurrency: saved.concurrency ?? 2,
    label: params.get("label") || saved.label || "",
    group: saved.group || "",
  };
  const persist = () =>
    local.set("dream-form-v3", {
      ...state,
      sessionQuery: undefined,
      sweep: [...state.sweep],
      presets: [...state.presets],
      cases: [...state.cases],
      tags: [...state.tags],
    });

  const isMulti = (path) => state.compare && MAIN_FIELDS.has(path);
  const multiOf = (path) => {
    const vals = state.multi[path];
    return vals?.length ? vals : [fieldText(state.values[path])];
  };
  /** Values that matter for `field.when`: the set value, or every compared/swept value. */
  const liveValues = (path) =>
    isMulti(path)
      ? multiOf(path)
      : state.sweep.has(path)
        ? state.sweepValues[path] || []
        : [state.values[path]];
  const visible = (f) =>
    !f.when || liveValues(f.when.path).some((v) => f.when.in.includes(String(v)));

  const sessionSet = () => SESSION_SETS.find((s) => s.key === state.sessionSet) || SESSION_SETS[0];
  const pickedSessions = () => {
    const set = sessionSet();
    if (set.key === "all") return info.sessions;
    if (set.tags) return info.sessions.filter((s) => set.tags.some((t) => s.tags.includes(t)));
    if (set.notTags)
      return info.sessions.filter((s) => !set.notTags.some((t) => s.tags.includes(t)));
    if (!state.cases.size && !state.tags.size) return info.sessions;
    return info.sessions.filter(
      (s) => state.cases.has(s.id) || s.tags.some((t) => state.tags.has(t)),
    );
  };

  const request = () => {
    const sets = {};
    const sweeps = {};
    for (const f of fields) {
      if (!visible(f)) continue;
      const vals = isMulti(f.path)
        ? multiOf(f.path)
        : state.sweep.has(f.path)
          ? state.sweepValues[f.path] || []
          : null;
      if (vals && vals.length > 1) sweeps[f.path] = vals.map((v) => parseFieldValue(f, v));
      else {
        const v = vals?.length ? parseFieldValue(f, vals[0]) : state.values[f.path];
        if (fieldText(v) !== fieldText(dreamGetPath(defaults, f.path)))
          sets[f.path] = parseFieldValue(f, v);
      }
    }
    const set = sessionSet();
    let cases = [];
    let tags = [];
    if (set.tags) tags = set.tags;
    else if (set.notTags) cases = pickedSessions().map((s) => s.id);
    else if (set.key === "custom") {
      cases = [...state.cases];
      tags = [...state.tags];
    }
    return {
      presets: [...state.presets],
      sets,
      sweeps,
      runs: Number(state.runs) || 1,
      cases,
      tags,
      label: state.label.trim() || null,
      group: state.group.trim() || null,
      judge: state.judge,
      rpm: Number(state.rpm) || 0,
      concurrency: Number(state.concurrency) || 1,
    };
  };

  const diagram = pipelineCard("Pipeline", "4a and 4c highlighted");
  const toolbarHost = h("div", { class: "dream-toolbar" });
  const stepsHost = h("div", { class: "dream-steps" });
  const sessionsHost = h("div", {});
  const preview = h("div", { class: "run-summary" });
  const runBtn = h("button", { class: "primary big" }, "Start run");

  // ---- controls ----
  const setValue = (path, v) => {
    state.values[path] = v;
    changed();
  };

  /** The step's main choice: a segmented control, or a multi-select in compare mode. */
  function choice(path, opts, ariaLabel) {
    const f = fieldOf[path];
    if (!isMulti(path))
      return h(
        "div",
        { class: "seg-wrap", "aria-label": ariaLabel },
        seg(opts, fieldText(state.values[path]), (v) => setValue(path, parseFieldValue(f, v))),
      );
    const cur = new Set(multiOf(path));
    return h(
      "div",
      { class: "seg multi", role: "group", "aria-label": `${ariaLabel} (pick several)` },
      opts.map(([value, label]) =>
        h(
          "button",
          {
            class: cur.has(value) ? "on" : "",
            "aria-pressed": String(cur.has(value)),
            onclick: () => {
              const next = new Set(cur);
              next.has(value) ? next.delete(value) : next.add(value);
              if (!next.size) return toast("Keep at least one option", true);
              state.multi[path] = opts.map((o) => o[0]).filter((o) => next.has(o));
              state.values[path] = parseFieldValue(f, state.multi[path][0]);
              changed();
            },
          },
          cur.has(value) ? "✓ " : "",
          label,
        ),
      ),
    );
  }

  const enumOpts = (path, names) => fieldOf[path].options.map((o) => [o, names?.[o] || o]);
  const onOff = [
    ["true", "On"],
    ["false", "Off"],
  ];

  function toggle(path, title, hint) {
    if (isMulti(path))
      return h(
        "div",
        { class: "field" },
        h("span", { class: "field-label" }, title),
        choice(path, onOff, title),
        h("small", { class: "muted" }, hint),
      );
    return h(
      "label",
      { class: "switch-row" },
      h("input", {
        type: "checkbox",
        role: "switch",
        checked: state.values[path] === true,
        onchange: (e) => setValue(path, e.target.checked),
      }),
      h("span", {}, h("b", {}, title), h("small", {}, hint)),
    );
  }

  const knownModels = () => {
    const set = new Set([
      dreamGetPath(defaults, "consolidation.model"),
      ...info.presets.map((p) => p.overrides?.consolidation?.model).filter(Boolean),
      ...Object.keys(PRICING?.sections?.gemini || {}),
      ...multiOf("consolidation.model"),
      state.values["consolidation.model"],
    ]);
    return [...set].filter(Boolean);
  };

  function modelControl() {
    const path = "consolidation.model";
    const list = h(
      "datalist",
      { id: "dream-models" },
      knownModels().map((m) => h("option", { value: m })),
    );
    if (!isMulti(path))
      return h(
        "div",
        {},
        h("input", {
          type: "text",
          list: "dream-models",
          value: fieldText(state.values[path]),
          "aria-label": "Consolidation model",
          onchange: (e) => setValue(path, e.target.value.trim()),
        }),
        list,
      );
    const add = h("input", {
      type: "text",
      list: "dream-models",
      placeholder: "add a model…",
      "aria-label": "Add a model to compare",
    });
    return h(
      "div",
      {},
      choice(
        path,
        knownModels().map((m) => [m, m]),
        "Consolidation model",
      ),
      h(
        "div",
        { class: "inline-add" },
        add,
        list,
        h(
          "button",
          {
            class: "small",
            onclick: () => {
              const m = add.value.trim();
              if (!m) return;
              state.multi[path] = [...new Set([...multiOf(path), m])];
              changed();
            },
          },
          "Add",
        ),
      ),
    );
  }

  function sweepControl(f) {
    const cur = new Set((state.sweepValues[f.path] || []).map(String));
    const setVals = (vals) => {
      state.sweepValues[f.path] = vals;
      changed();
    };
    const choices = f.type === "enum" ? f.options : f.type === "boolean" ? ["true", "false"] : null;
    if (choices)
      return h(
        "div",
        { class: "seg multi", role: "group" },
        choices.map((o) =>
          h(
            "button",
            {
              class: cur.has(o) ? "on" : "",
              "aria-pressed": String(cur.has(o)),
              onclick: () => {
                const next = new Set(cur);
                next.has(o) ? next.delete(o) : next.add(o);
                setVals(choices.filter((c) => next.has(c)));
              },
            },
            cur.has(o) ? "✓ " : "",
            o,
          ),
        ),
      );
    return h("input", {
      type: "text",
      value: [...cur].join(", "),
      placeholder: "comma separated, e.g. 0.2, 0.35, 0.5",
      "aria-label": `${f.label} values`,
      onchange: (e) => setVals(csvList(e.target.value)),
    });
  }

  function control(f) {
    const v = state.values[f.path];
    if (f.type === "enum")
      return h(
        "select",
        { "aria-label": f.label, onchange: (e) => setValue(f.path, e.target.value) },
        f.options.map((o) => h("option", { value: o, selected: o === v }, o)),
      );
    if (f.type === "boolean")
      return h("input", {
        type: "checkbox",
        role: "switch",
        "aria-label": f.label,
        checked: v === true,
        onchange: (e) => setValue(f.path, e.target.checked),
      });
    if (f.type === "number" || f.type === "integer")
      return h("input", {
        type: "number",
        "aria-label": f.label,
        value: fieldText(v),
        min: f.min,
        max: f.max,
        step: f.type === "integer" ? 1 : f.stepSize || "any",
        onchange: (e) => setValue(f.path, e.target.value === "" ? null : Number(e.target.value)),
      });
    return h("input", {
      type: "text",
      "aria-label": f.label,
      value: fieldText(v),
      onchange: (e) => setValue(f.path, e.target.value),
    });
  }

  function advancedRow(f) {
    const swept = state.sweep.has(f.path);
    const def = dreamGetPath(defaults, f.path);
    const isDefault = !swept && fieldText(state.values[f.path]) === fieldText(def);
    return h(
      "div",
      { class: "field dream-field" + (isDefault ? "" : " changed") },
      h(
        "div",
        { class: "dream-field-head" },
        h("span", { class: "field-label", title: f.path }, f.label),
        h(
          "button",
          {
            class: "linkish small",
            onclick: () => {
              if (swept) state.sweep.delete(f.path);
              else {
                state.sweep.add(f.path);
                if (!state.sweepValues[f.path]?.length)
                  state.sweepValues[f.path] = [fieldText(state.values[f.path])];
              }
              changed();
            },
          },
          swept ? "use one value" : "try several values",
        ),
        isDefault
          ? null
          : h(
              "button",
              {
                class: "linkish small",
                title: `Default: ${fieldText(def)}`,
                onclick: () => {
                  state.sweep.delete(f.path);
                  state.values[f.path] = def;
                  changed();
                },
              },
              "reset",
            ),
      ),
      swept ? sweepControl(f) : control(f),
      h(
        "small",
        { class: "muted" },
        f.help,
        swept ? " Each value becomes its own configuration." : ` Default: ${fieldText(def)}.`,
      ),
    );
  }

  const openAdvanced = new Set(saved.openAdvanced || []);
  function stepCard({ step, title, help }) {
    let main;
    if (step === "4a filter") main = advancedRow(fieldOf["filter.threshold"]);
    else if (step === "4b context")
      main = h(
        "div",
        { class: "stack tight" },
        advancedRow(fieldOf["context.maxGroupChunks"]),
        toggle("context.attachPrevChunk", "Previous chunk", "Shown read-only for context."),
      );
    else if (step === "4c retrieval")
      main = choice(
        "retrieval.strategy",
        enumOpts("retrieval.strategy", RETRIEVAL_NAMES),
        "Retrieval",
      );
    else main = h("div", { class: "stack tight" }, modelControl());
    const advanced = fields.filter(
      (f) => f.step === step && !MAIN_FIELDS.has(f.path) && visible(f),
    );
    const changedCount = advanced.filter(
      (f) =>
        state.sweep.has(f.path) ||
        fieldText(state.values[f.path]) !== fieldText(dreamGetPath(defaults, f.path)),
    ).length;
    const emph = step === "4a filter" || step === "4c retrieval";
    return h(
      "section",
      { class: "card pad step-card" + (emph ? " emph" : "") },
      h("h3", {}, title),
      h("p", { class: "muted small step-help" }, help),
      main,
      advanced.length
        ? h(
            "details",
            {
              class: "more step-advanced",
              open: openAdvanced.has(step),
              ontoggle: (e) => {
                e.target.open ? openAdvanced.add(step) : openAdvanced.delete(step);
                local.set("dream-form-v3", {
                  ...local.get("dream-form-v3", {}),
                  openAdvanced: [...openAdvanced],
                });
              },
            },
            h(
              "summary",
              {},
              "Advanced",
              changedCount ? h("span", { class: "badge info" }, `${changedCount} changed`) : null,
            ),
            advanced.map(advancedRow),
          )
        : null,
    );
  }

  function applyBase(name) {
    const p = info.presets.find((x) => x.name === name);
    const cfg = deepMerge(defaults, p?.overrides);
    for (const f of fields) state.values[f.path] = dreamGetPath(cfg, f.path);
    state.base = name;
    state.multi = {};
    state.sweep.clear();
    changed();
  }

  function drawToolbar() {
    mount(
      toolbarHost,
      h(
        "label",
        { class: "field inline" },
        h("span", { class: "field-label" }, "Start from a preset"),
        h(
          "select",
          { onchange: (e) => applyBase(e.target.value) },
          h("option", { value: "", selected: !state.base }, "Defaults"),
          info.presets.map((p) =>
            h(
              "option",
              { value: p.name, selected: p.name === state.base, title: p.description },
              p.name,
            ),
          ),
        ),
      ),
      h(
        "label",
        {
          class: "switch-row compact",
          title: "Pick several options per step; every combination runs",
        },
        h("input", {
          type: "checkbox",
          role: "switch",
          checked: state.compare,
          onchange: (e) => {
            state.compare = e.target.checked;
            if (!state.compare)
              for (const path of MAIN_FIELDS) {
                if (state.multi[path]?.length)
                  state.values[path] = parseFieldValue(fieldOf[path], state.multi[path][0]);
              }
            changed();
          },
        }),
        h("span", {}, h("b", {}, "Compare options"), h("small", {}, "pick several per step")),
      ),
      h(
        "details",
        { class: "more preset-compare", open: state.presets.size > 0 },
        h(
          "summary",
          {},
          "Compare presets",
          state.presets.size
            ? h("span", { class: "badge info" }, `${state.presets.size} picked`)
            : null,
        ),
        h(
          "p",
          { class: "muted small" },
          "Each picked preset runs as its own configuration. Settings you changed below apply on top of every preset.",
        ),
        h(
          "div",
          { class: "chips" },
          info.presets.map((p) =>
            h(
              "label",
              { class: "chip" + (state.presets.has(p.name) ? " on" : ""), title: p.description },
              h("input", {
                type: "checkbox",
                checked: state.presets.has(p.name),
                onchange: (e) => {
                  e.target.checked ? state.presets.add(p.name) : state.presets.delete(p.name);
                  changed();
                },
              }),
              " ",
              p.name,
            ),
          ),
        ),
      ),
    );
  }

  function drawSteps() {
    mount(stepsHost, STEP_CARDS.map(stepCard));
  }

  function drawSessions() {
    const set = sessionSet();
    const count = (s) =>
      s.key === "custom"
        ? null
        : s.key === "all"
          ? info.sessions.length
          : info.sessions.filter((x) =>
              s.tags
                ? s.tags.some((t) => x.tags.includes(t))
                : !s.notTags?.some((t) => x.tags.includes(t)),
            ).length;
    const quick = h(
      "div",
      { class: "seg session-sets", role: "group", "aria-label": "Sessions" },
      SESSION_SETS.map((s) =>
        h(
          "button",
          {
            class: s.key === set.key ? "on" : "",
            "aria-pressed": String(s.key === set.key),
            title: s.hint,
            onclick: () => {
              state.sessionSet = s.key;
              changed();
            },
          },
          s.label,
          count(s) != null ? h("span", { class: "count" }, count(s)) : null,
          s.key === "min" ? h("span", { class: "rec" }, "recommended") : null,
        ),
      ),
    );
    let custom = null;
    if (set.key === "custom") {
      const toggleIn = (s, key) => (e) => {
        e.target.checked ? s.add(key) : s.delete(key);
        changed();
      };
      const q = state.sessionQuery.toLowerCase();
      const list = info.sessions.filter(
        (s) =>
          !q ||
          s.id.toLowerCase().includes(q) ||
          (s.topic || "").toLowerCase().includes(q) ||
          s.tags.some((t) => t.includes(q)),
      );
      const search = h("input", {
        type: "search",
        placeholder: "Search sessions, topics or tags",
        value: state.sessionQuery,
        "aria-label": "Search sessions",
        oninput: (e) => {
          state.sessionQuery = e.target.value;
          drawSessions();
          const el = sessionsHost.querySelector("input[type=search]");
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        },
      });
      custom = h(
        "div",
        { class: "stack tight", style: "margin-top:12px" },
        h(
          "div",
          { class: "field" },
          h("span", { class: "field-label" }, "Tags (sessions with any picked tag)"),
          h(
            "div",
            { class: "chips" },
            info.tags.map((t) =>
              h(
                "label",
                { class: "chip" + (state.tags.has(t) ? " on" : "") },
                h("input", {
                  type: "checkbox",
                  checked: state.tags.has(t),
                  onchange: toggleIn(state.tags, t),
                }),
                " ",
                t,
              ),
            ),
          ),
        ),
        search,
        h(
          "div",
          { class: "pick-list" },
          list.map((s) =>
            h(
              "label",
              { class: "pick-item" },
              h("input", {
                type: "checkbox",
                checked: state.cases.has(s.id),
                onchange: toggleIn(state.cases, s.id),
              }),
              h(
                "span",
                {},
                h("b", {}, s.id),
                h(
                  "small",
                  {},
                  `${s.topic || "(no topic)"} · ${s.signal}/${s.chunks} signal chunks · ${s.tags.join(", ")}`,
                ),
              ),
            ),
          ),
        ),
        h("p", { class: "muted small" }, "Nothing picked = all sessions."),
      );
    }
    mount(
      sessionsHost,
      quick,
      h("p", { class: "muted small", style: "margin:8px 0 0" }, set.hint, "."),
      custom,
    );
  }

  let previewSeq = 0;
  let previewTimer = null;
  function schedulePreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(drawPreview, 300);
  }
  async function drawPreview() {
    const seq = ++previewSeq;
    try {
      const out = await api("POST", "/api/dreaming/dry-run", request());
      if (seq !== previewSeq) return;
      diagram.update(out.variants.map((v) => v.config));
      const sessions = pickedSessions();
      let calls = 0;
      let jevCalls = 0;
      let usd = 0;
      const missing = new Set();
      for (const v of out.variants)
        for (const s of sessions)
          for (const e of estimateSession(v.config, s, state.judge)) {
            if (e.llm) calls += e.calls * out.runs;
            else jevCalls += e.calls * out.runs;
            const rate = rateFor(e.model, PRICING);
            if (!rate) missing.add(e.model);
            else
              usd +=
                ((e.input / 1e6) * rate.input_per_million +
                  (e.output / 1e6) * rate.output_per_million) *
                out.runs;
          }
      const scale = sessions.length ? out.sessions / sessions.length : 1;
      calls = Math.round(calls * scale);
      jevCalls = Math.round(jevCalls * scale);
      usd *= scale;
      const n = out.variants.length;
      const stat = (v, text) =>
        h("div", { class: "rs-stat" }, h("b", {}, String(v)), h("span", {}, text));
      mount(
        preview,
        h(
          "div",
          { class: "rs-stats" },
          stat(n, n === 1 ? "configuration" : "configurations"),
          stat(out.sessions, "sessions"),
          stat(out.runs, out.runs === 1 ? "repeat" : "repeats"),
        ),
        h(
          "p",
          { class: "small dream-math" },
          `${n} × ${out.sessions} × ${out.runs} ≈ `,
          h("b", {}, `${calls.toLocaleString()} LLM calls`),
          jevCalls ? ` + ${jevCalls.toLocaleString()} Jev calls` : "",
          state.judge ? " (incl. judge)" : "",
        ),
        h(
          "p",
          { class: "small dream-estimate" },
          "Estimated cost ",
          h("b", {}, missing.size ? "–" : `≈ ${fmtUsd(usd)}`),
          h(
            "span",
            { class: "muted" },
            missing.size
              ? [
                  ` (no price for ${[...missing].join(", ")}; `,
                  h("a", { href: "#/dreaming?tab=prices" }, "add prices"),
                  ")",
                ]
              : " — a rough guess from typical token counts. The real cost is measured after the run.",
          ),
        ),
        n > 1
          ? h(
              "details",
              { class: "more" },
              h("summary", {}, `${n} configurations`),
              h(
                "ul",
                { class: "plain small dream-variants" },
                out.variants.map((v) =>
                  h("li", {}, h("b", {}, v.name), " ", h("code", {}, v.description)),
                ),
              ),
            )
          : null,
        h(
          "details",
          { class: "more" },
          h("summary", {}, "CLI command"),
          h("pre", { class: "md-raw" }, out.argv.slice(1).join(" ")),
        ),
      );
      runBtn.disabled = !out.sessions;
    } catch (e) {
      if (seq !== previewSeq) return;
      mount(preview, h("p", { class: "warn-text small" }, e.message));
      runBtn.disabled = true;
    }
  }

  function changed() {
    persist();
    drawToolbar();
    drawSteps();
    drawSessions();
    schedulePreview();
  }

  const input = (key, attrs) =>
    h("input", {
      ...attrs,
      value: fieldText(state[key]),
      oninput: (e) => {
        state[key] = attrs.type === "number" ? Number(e.target.value) : e.target.value;
        persist();
        schedulePreview();
      },
    });
  const judge = h("input", {
    type: "checkbox",
    role: "switch",
    checked: state.judge,
    onchange: (e) => {
      state.judge = e.target.checked;
      persist();
      schedulePreview();
    },
  });

  runBtn.addEventListener("click", () =>
    startJob("POST", "/api/dreaming/run", request(), "Dreaming run queued"),
  );

  drawToolbar();
  drawSteps();
  drawSessions();
  drawPreview();

  mount(
    $app,
    head,
    diagram.el,
    h(
      "div",
      { class: "run-form" },
      h(
        "div",
        { class: "stack" },
        h(
          "section",
          { class: "card pad" },
          h(
            "div",
            { class: "section-head" },
            h("h2", {}, "Steps"),
            h(
              "span",
              { class: "muted small" },
              state.compare
                ? "Every combination of the picked options runs."
                : "One choice per step. Turn on Compare options to test several.",
            ),
          ),
          toolbarHost,
          stepsHost,
        ),
        h(
          "section",
          { class: "card pad" },
          h(
            "div",
            { class: "section-head" },
            h("h2", {}, "Sessions"),
            h("span", { class: "muted small" }, "Sample conversations with known right answers."),
          ),
          sessionsHost,
        ),
      ),
      h(
        "aside",
        { class: "card pad run-settings" },
        h("h2", {}, "Run"),
        field("Name", input("label", { type: "text", placeholder: "e.g. jev vs no filter" })),
        field(
          "Repeats",
          input("runs", { type: "number", min: 1, max: 20 }),
          "Run each session this many times to see how much results vary.",
        ),
        h(
          "label",
          { class: "switch-row" },
          judge,
          h(
            "span",
            {},
            h("b", {}, "LLM judge"),
            h("small", {}, "Grades claim quality. Adds one LLM call per session."),
          ),
        ),
        h(
          "details",
          { class: "more" },
          h("summary", {}, "More settings"),
          field(
            "Group",
            input("group", { type: "text", placeholder: "default: <name>-<time>" }),
            "All configurations of this run share it.",
          ),
          field(
            "Requests / minute",
            input("rpm", { type: "number", min: 0 }),
            "0 = unlimited. Use 12 on free-tier keys.",
          ),
          field("Concurrency", input("concurrency", { type: "number", min: 1, max: 16 })),
          h(
            "button",
            {
              class: "ghost small",
              onclick: () => {
                local.set("dream-form-v3", {});
                route();
              },
            },
            "Reset everything to defaults",
          ),
          h(
            "button",
            {
              class: "ghost small",
              onclick: async () => {
                await attempt(() => get("/api/dreaming/options?refresh=true"), "Options reloaded");
                route();
              },
            },
            "Reload options from dream.ts",
          ),
        ),
        preview,
        runBtn,
      ),
    ),
  );
}

// ---------- run list ----------

async function viewDreamRuns(head) {
  const runs = await get("/api/dreaming/runs");
  const groups = new Map();
  for (const r of runs) {
    const g = r.dreaming?.group || r.groups[0] || "(ungrouped)";
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(r);
  }
  if (!runs.length) {
    mount(
      $app,
      head,
      h(
        "div",
        { class: "card pad empty-state" },
        h("h2", {}, "No dreaming runs yet"),
        h(
          "p",
          {},
          "Start one from the ",
          h("a", { href: "#/dreaming" }, "New dreaming run"),
          " tab, or run ",
          h("code", {}, "bun run dream"),
          ".",
        ),
      ),
    );
    return;
  }
  mount(
    $app,
    head,
    [...groups].map(([group, items]) =>
      h(
        "section",
        { class: "card pad", style: "margin-top:14px" },
        h(
          "div",
          { class: "section-head" },
          h("h2", {}, group),
          h(
            "div",
            { class: "page-actions" },
            h(
              "span",
              { class: "muted small" },
              `${items.length} configuration${items.length === 1 ? "" : "s"}`,
            ),
            items.length > 1
              ? h(
                  "a",
                  { class: "btn", href: `#/compare?ids=${enc(items.map((r) => r.id).join(","))}` },
                  "Compare group",
                )
              : null,
          ),
        ),
        h(
          "div",
          { class: "table-wrap" },
          h(
            "table",
            {},
            h(
              "thead",
              {},
              h(
                "tr",
                {},
                h("th", {}, ""),
                h("th", {}, "Run"),
                h("th", {}, "Configuration"),
                DREAM_HEADLINE.map(([, label]) => h("th", { class: "num" }, label)),
                h(
                  "th",
                  { class: "num", title: "Filter + consolidation, priced now from pricing.toml" },
                  "Pipeline $",
                ),
                h("th", { class: "num", title: "LLM judge calls (evaluation only)" }, "Judge $"),
                h("th", { class: "num" }, "Total $"),
                h(
                  "th",
                  {
                    class: "num",
                    title:
                      "Filter + consolidation tokens per session (in + out). Hover a cell for the split.",
                  },
                  "Tokens",
                ),
              ),
            ),
            h(
              "tbody",
              {},
              items.map((r) => {
                const best = (key) => {
                  const vals = items.map((x) => x.headline.all[key]).filter((v) => v != null);
                  return vals.length > 1 ? vals : null;
                };
                return h(
                  "tr",
                  {},
                  h(
                    "td",
                    {},
                    h("input", {
                      type: "checkbox",
                      "aria-label": `Add ${r.name} to compare`,
                      checked: selection.has(r.id),
                      onchange: (e) => selection.toggle(r.id, e.target.checked),
                    }),
                  ),
                  h(
                    "td",
                    { class: "nowrap" },
                    h("a", { href: runLink(r.id) }, r.name),
                    h("div", { class: "small muted" }, fmtDate(r.created_at)),
                  ),
                  h(
                    "td",
                    { class: "small dream-config-cell" },
                    (r.dreaming?.description || "defaults")
                      .split(" ")
                      .map((part) => h("code", {}, part)),
                  ),
                  DREAM_HEADLINE.map(([key]) => {
                    const v = r.headline.all[key];
                    const vals = best(key);
                    const lowerBetter = /cost|calls|latency|to_llm/.test(key);
                    const top =
                      vals &&
                      v != null &&
                      v === (lowerBetter ? Math.min(...vals) : Math.max(...vals));
                    return h("td", { class: "num" + (top ? " better" : "") }, fmtDream(key, v));
                  }),
                  costCells(r.cost),
                  tokensCell(r.cost),
                );
              }),
            ),
          ),
        ),
      ),
    ),
  );
}

/** Pipeline / judge / total cells; "–" with the reason when a figure is unknown. */
function costCells(cost) {
  if (!cost)
    return [
      h("td", { class: "num muted" }, "–"),
      h("td", { class: "num muted" }, "–"),
      h("td", { class: "num muted" }, "–"),
    ];
  const noPrice = cost.missing_prices.length
    ? `No price for ${cost.missing_prices.join(", ")}`
    : null;
  const cell = (v, why) =>
    v == null
      ? h(
          "td",
          { class: "num muted", title: why || noPrice || "" },
          why ? "not recorded" : h("a", { href: "#/dreaming?tab=prices" }, "no price"),
        )
      : h("td", { class: "num" }, fmtUsd(v));
  const judgeWhy =
    cost.judge_status === "not_recorded" ? "This run predates judge usage tracking" : null;
  return [
    cell(cost.pipeline_usd),
    cost.judge_status === "off"
      ? h("td", { class: "num muted", title: "Judge was off" }, "off")
      : cell(cost.judge_usd, judgeWhy),
    cell(
      cost.total_usd,
      cost.pipeline_usd != null && cost.judge_status === "not_recorded"
        ? "Judge cost not recorded"
        : null,
    ),
  ];
}

/** Pipeline tokens per session for the runs list; the split and judge tokens on hover. */
function tokensCell(cost) {
  const per = pipelineTokensPerSession(cost);
  if (!per)
    return h(
      "td",
      { class: "num muted", title: cost ? "This run predates token tracking" : "" },
      cost ? "not recorded" : "–",
    );
  const judge = cost.tokens.per_session?.judge;
  return h(
    "td",
    {
      class: "num",
      title:
        `Pipeline per session: ${inOut(per)}` +
        (judge ? `\nJudge per session: ${inOut(judge)}` : "\nJudge: off or not recorded"),
    },
    fmtTok(per.total_tokens),
  );
}

/** Tokens card for a run: per step, per session and per model, next to what each cost. */
function tokensCard(cost) {
  const t = cost?.tokens;
  if (!t) return null;
  const unrecorded = t.pipeline_unrecorded > 0;
  const judgeNote =
    t.judge_status === "off" ? "off" : t.judge_status === "not_recorded" ? "not recorded" : null;
  const cells = [
    ["Filter", unrecorded ? null : t.filter, "Jev or LLM filter"],
    ["Consolidation", unrecorded ? null : t.consolidation, "memory-writing LLM"],
    ["Pipeline", unrecorded ? null : t.pipeline, "filter + consolidation"],
    ["Judge", judgeNote ? null : t.judge, "evaluation only", judgeNote],
    ["Total", unrecorded || t.judge_status === "not_recorded" ? null : t.total, "pipeline + judge"],
    ["Per session", unrecorded ? null : t.per_session?.pipeline, "pipeline, what production uses"],
  ];
  const stepLabel = { filter: "Filter", consolidation: "Consolidation", judge: "Judge" };
  return h(
    "div",
    { class: "card pad" },
    h(
      "div",
      { class: "section-head" },
      h("h3", {}, "Tokens"),
      h("span", { class: "muted small" }, "in + out, from recorded usage"),
    ),
    h(
      "div",
      { class: "cost-grid" },
      cells.map(([label, x, hint, note]) =>
        h(
          "div",
          { class: "cost-cell" },
          h("span", { class: "muted small" }, label),
          h("b", {}, x ? fmtTok(x.total_tokens) : note || (unrecorded ? "not recorded" : "–")),
          h("small", { class: "muted" }, x ? `${inOut(x)} · ${fmtTok(x.calls)} calls` : hint),
          x ? h("small", { class: "muted" }, hint) : null,
        ),
      ),
    ),
    unrecorded
      ? h(
          "p",
          { class: "warn-text small" },
          `${t.pipeline_unrecorded} session run(s) predate token tracking, so pipeline totals are unknown.`,
        )
      : null,
    t.by_model?.length
      ? h(
          "div",
          { class: "table-wrap" },
          h(
            "table",
            { class: "token-table" },
            h(
              "thead",
              {},
              h(
                "tr",
                {},
                ["Step", "Model", "Calls", "Input", "Output", "Total", "Cost"].map((x, i) =>
                  h("th", { class: i > 1 ? "num" : "" }, x),
                ),
              ),
            ),
            h(
              "tbody",
              {},
              t.by_model.map((m) =>
                h(
                  "tr",
                  {},
                  h("td", {}, stepLabel[m.step] || m.step),
                  h("td", {}, h("code", {}, m.model)),
                  h("td", { class: "num" }, fmtTok(m.calls)),
                  h("td", { class: "num" }, fmtTok(m.input_tokens)),
                  h("td", { class: "num" }, fmtTok(m.output_tokens)),
                  h("td", { class: "num" }, h("b", {}, fmtTok(m.total_tokens))),
                  m.usd == null
                    ? h(
                        "td",
                        { class: "num muted" },
                        h("a", { href: "#/dreaming?tab=prices" }, "no price"),
                      )
                    : h("td", { class: "num" }, fmtUsd(m.usd)),
                ),
              ),
            ),
          ),
        )
      : null,
  );
}

/** Cost card for a run: what production would pay vs what the evaluation cost. */
function costBreakdown(cost) {
  if (!cost) return null;
  const judge =
    cost.judge_status === "off"
      ? "off"
      : cost.judge_status === "not_recorded"
        ? "not recorded"
        : fmtUsd(cost.judge_usd);
  return h(
    "div",
    { class: "card pad" },
    h(
      "div",
      { class: "section-head" },
      h("h3", {}, "Cost"),
      h("a", { class: "small", href: "#/dreaming?tab=prices" }, "Edit prices"),
    ),
    h(
      "div",
      { class: "cost-grid" },
      [
        ["Pipeline", fmtUsd(cost.pipeline_usd), "filter + consolidation"],
        [
          "Judge",
          judge,
          cost.judge_status === "not_recorded" ? "older run, evaluation only" : "evaluation only",
        ],
        ["Total", fmtUsd(cost.total_usd), "pipeline + judge"],
        ["Per session", fmtUsd(cost.usd_per_session), "pipeline, what production pays"],
        [
          "Per 1k sessions",
          fmtUsd(cost.usd_per_session == null ? null : cost.usd_per_session * 1000),
          "pipeline",
        ],
      ].map(([label, value, hint]) =>
        h(
          "div",
          { class: "cost-cell" },
          h("span", { class: "muted small" }, label),
          h("b", {}, value),
          h("small", { class: "muted" }, hint),
        ),
      ),
    ),
    cost.missing_prices.length
      ? h(
          "p",
          { class: "warn-text small" },
          `No price for ${cost.missing_prices.join(", ")}, so totals that include it show –. `,
          h("a", { href: "#/dreaming?tab=prices" }, "Add a price"),
        )
      : null,
    h(
      "p",
      { class: "muted small" },
      "Priced now from pricing.toml and the tokens below, so price edits apply to past runs.",
    ),
  );
}

// ---------- run detail ----------

/** Tokens a result row used (same rules as dreaming.session_tokens in Python). */
function rowTokens(r) {
  const sum = (rows) => {
    const t = { calls: 0, input_tokens: 0, output_tokens: 0 };
    for (const u of rows) {
      t.calls += u.calls || 0;
      t.input_tokens += u.inputTokens || 0;
      t.output_tokens += u.outputTokens || 0;
    }
    t.total_tokens = t.input_tokens + t.output_tokens;
    return t;
  };
  const usage = r.dream?.usage;
  return {
    filter: usage ? sum(usage.filter || []) : null,
    consolidation: usage ? sum(usage.consolidation || []) : null,
    pipeline: usage ? sum([...(usage.filter || []), ...(usage.consolidation || [])]) : null,
    judge: r.judge?.usage ? sum([r.judge.usage]) : null,
  };
}

function meanTokens(list) {
  const out = {};
  for (const k of ["calls", "input_tokens", "output_tokens", "total_tokens"])
    out[k] = list.reduce((a, t) => a + t[k], 0) / list.length;
  return out;
}

function dreamSessionStats(data) {
  const stats = {};
  for (const r of data.results || []) {
    const s = (stats[r.episodeId] ||= {
      f1: [],
      kept: [],
      noise: [],
      calls: [],
      tokens: [],
      judgeTokens: [],
      errors: 0,
    });
    const tok = rowTokens(r);
    if (tok.pipeline) s.tokens.push(tok.pipeline);
    if (tok.judge) s.judgeTokens.push(tok.judge);
    if (r.error) s.errors++;
    if (r.metrics) s.f1.push(r.metrics.claims.f1);
    const m = r.dream?.metrics;
    if (m) {
      if (m.signalRecall != null) s.kept.push(m.signalRecall);
      if (m.noiseDropRate != null) s.noise.push(m.noiseDropRate);
      s.calls.push(m.llmCalls);
    }
  }
  const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  return Object.fromEntries(
    Object.entries(stats).map(([k, s]) => [
      k,
      {
        f1: mean(s.f1),
        kept: mean(s.kept),
        noise: mean(s.noise),
        calls: mean(s.calls),
        tokens: s.tokens.length ? meanTokens(s.tokens) : null,
        judgeTokens: s.judgeTokens.length ? meanTokens(s.judgeTokens) : null,
        errors: s.errors,
      },
    ]),
  );
}

async function viewDreamRun(runId, d, params) {
  const data = d.claims;
  let comments = d.comments;
  const session = params.get("session");
  const allGroups = Object.keys(await get("/api/groups"));
  const catalog = Object.fromEntries((data.catalog || []).map((c) => [c.key, c]));
  const cfg = data.dreaming || {};
  const header = h(
    "div",
    {},
    h(
      "div",
      { class: "crumbs" },
      h("a", { href: "#/dreaming?tab=runs" }, "Dreaming runs"),
      " / ",
      session ? h("a", { href: runLink(runId) }, d.record.name) : d.record.name,
      session ? ` / ${session}` : "",
    ),
    h(
      "div",
      { class: "page-head" },
      h(
        "h1",
        {},
        editableName(d.record, () => {}),
      ),
      h(
        "div",
        { class: "page-actions" },
        h(
          "a",
          {
            class: "btn",
            href: `#/dreaming?label=${enc(data.label || "")}`,
            title: "Open the form (your saved form settings are kept)",
          },
          "New run",
        ),
        h(
          "button",
          {
            onclick: () => {
              selection.toggle(runId, !selection.has(runId));
              route();
            },
          },
          selection.has(runId) ? "✓ In compare" : "Add to compare",
        ),
      ),
    ),
    h(
      "div",
      { class: "meta-line" },
      badge("dreaming", "info"),
      h("span", {}, "created ", h("b", {}, fmtDate(d.record.created_at))),
      h("span", {}, "consolidation ", h("b", {}, data.model)),
      h("span", {}, "filter ", h("b", {}, filterStrategy(cfg.config?.filter))),
      h("span", {}, "retrieval ", h("b", {}, retrievalStrategy(cfg.config?.retrieval) || "–")),
      h("span", {}, "runs ", h("b", {}, data.runs)),
      h("span", {}, "commit ", h("b", { class: "mono" }, data.gitSha)),
    ),
    h("p", { class: "small" }, "Configuration: ", h("code", {}, cfg.description || "defaults")),
    groupEditor(d.record, null, allGroups),
  );
  if (session) {
    mount($app, header, dreamSession(runId, data, session, comments));
    return;
  }
  const summaryTable = h(
    "table",
    {},
    h(
      "thead",
      {},
      h(
        "tr",
        {},
        ["Metric", "Mean", "Std"].map((x) => h("th", { class: x === "Metric" ? "" : "num" }, x)),
      ),
    ),
    h(
      "tbody",
      {},
      Object.entries(data.summary || {}).map(([k, v]) => {
        const now = k === "cost_usd_per_1k_sessions" && d.cost;
        const mean = now
          ? d.cost.usd_per_session == null
            ? null
            : d.cost.usd_per_session * 1000
          : v.mean;
        return h(
          "tr",
          {},
          h(
            "td",
            { title: catalog[k]?.description || "" },
            catalog[k]?.label || k,
            now ? h("small", { class: "muted" }, " (current prices)") : null,
          ),
          h("td", { class: "num" }, fmtDream(k, mean)),
          h("td", { class: "num muted" }, now || v.std == null ? "–" : fmtDream(k, v.std)),
        );
      }),
    ),
  );
  const stats = dreamSessionStats(data);
  const sessions = h(
    "table",
    {},
    h(
      "thead",
      {},
      h(
        "tr",
        {},
        [
          "Session",
          "Tags",
          "Claim F1",
          "Signal kept",
          "Noise dropped",
          "LLM calls",
          "Tokens",
          "Judge issues",
          "",
        ].map((x, i) =>
          h(
            "th",
            {
              class: i > 1 && i < 8 ? "num" : "",
              title: x === "Tokens" ? "Pipeline tokens (in + out), mean over repeats" : "",
            },
            x,
          ),
        ),
      ),
    ),
    h(
      "tbody",
      {},
      Object.entries(data.episodes || {}).map(([id, e]) => {
        const s = stats[id] || {};
        const n = comments.filter((c) => c.target && c.target.case === id).length;
        const href = runLink(runId, `?session=${enc(id)}`);
        return h(
          "tr",
          { class: "clickable", onclick: () => (location.hash = href) },
          h(
            "td",
            {},
            h("a", { href }, id),
            s.errors ? [" ", badge(`${s.errors} error`, "bad")] : null,
          ),
          h("td", { class: "small" }, (e.tags || []).join(", ")),
          h("td", { class: "num" }, fmtDream("x", s.f1)),
          h(
            "td",
            { class: "num" + (s.kept != null && s.kept < 1 ? " worse" : "") },
            fmtDream("x", s.kept),
          ),
          h("td", { class: "num" }, fmtDream("x", s.noise)),
          h("td", { class: "num" }, s.calls == null ? "–" : s.calls.toFixed(1)),
          s.tokens
            ? h(
                "td",
                {
                  class: "num",
                  title:
                    `Pipeline: ${inOut(s.tokens)}` +
                    (s.judgeTokens ? `\nJudge: ${inOut(s.judgeTokens)}` : ""),
                },
                fmtTok(s.tokens.total_tokens),
              )
            : h("td", { class: "num muted", title: "Not recorded" }, "–"),
          issuesCell(data, id),
          h("td", {}, n ? badge(`💬 ${n}`, "info") : null),
        );
      }),
    ),
  );
  const diagram = pipelineCard("Pipeline");
  diagram.update(cfg.config || {});
  mount(
    $app,
    header,
    h("div", { class: "detail-top" }, diagram.el, costBreakdown(d.cost), tokensCard(d.cost)),
    h(
      "div",
      { class: "two-col", style: "margin-top:14px" },
      h("div", { class: "card pad" }, h("h3", {}, "Summary"), summaryTable),
      h(
        "div",
        { class: "stack" },
        h(
          "div",
          { class: "card pad" },
          h("h3", {}, "Pipeline config"),
          jsonBlock(cfg.config || {}),
        ),
        h(
          "div",
          { class: "card pad" },
          h("h3", {}, "Comments"),
          commentsPanel({
            runId,
            comments,
            target: null,
            linkFor: (t) => runLink(runId, `?session=${enc(t.case)}`),
            onChange: (c) => (comments = c),
          }),
        ),
      ),
    ),
    h(
      "div",
      { class: "card pad", style: "margin-top:14px" },
      h("h3", {}, "Sessions"),
      h("div", { class: "table-wrap" }, sessions),
    ),
    judgeRunFindings(data, (id) => runLink(runId, `?session=${enc(id)}`)),
  );
}

/** Judge problems for a session (mean over repeats); – when not judged. */
function issuesCell(data, id) {
  const e = data.episodes?.[id];
  const counts = (data.results || [])
    .filter((r) => r.episodeId === id)
    .map((r) => judgeIssueCount(e, r))
    .filter((n) => n != null);
  if (!counts.length) return h("td", { class: "num muted", title: "Not judged" }, "–");
  const n = counts.reduce((a, b) => a + b, 0) / counts.length;
  return h(
    "td",
    {
      class: "num" + (n ? " worse" : " better"),
      title: counts.length > 1 ? "Mean over repeats" : "",
    },
    Number.isInteger(n) ? String(n) : n.toFixed(1),
  );
}

/** One row per chunk: signal label vs the filter's decision. */
function chunkStrip(e, r) {
  const verdicts = r?.dream?.chunks || [];
  const units = r?.dream?.units || [];
  const unitOf = new Map();
  const prevOf = new Set();
  units.forEach((u, i) => {
    for (const idx of u.chunkIndexes) unitOf.set(idx, i);
    if (u.prevContextIndex != null) prevOf.add(u.prevContextIndex);
  });
  return h(
    "div",
    { class: "dream-chunks" },
    e.chunks.map((c, i) => {
      const v = verdicts[i] || { kept: true, score: null };
      const lost = c.signal === true && !v.kept;
      const leaked = c.signal === false && v.kept;
      const cls = lost ? "lost" : leaked ? "leaked" : v.kept ? "kept" : "dropped";
      return h(
        "div",
        { class: `dream-chunk ${cls}` },
        h(
          "div",
          { class: "dream-chunk-head small" },
          h("b", {}, `#${i}`),
          badge(
            c.signal == null ? "unlabelled" : c.signal ? "signal" : "noise",
            c.signal ? "good" : "",
          ),
          badge(v.kept ? "kept" : "dropped", lost ? "bad" : leaked ? "warn" : v.kept ? "info" : ""),
          h(
            "span",
            { class: "muted" },
            v.score == null ? "score –" : `score ${v.score.toFixed(2)}`,
          ),
          unitOf.has(i) ? badge(`unit ${unitOf.get(i) + 1}`, "info") : null,
          prevOf.has(i) ? badge("read-only context", "warn") : null,
          lost ? h("span", { class: "worse" }, "lost signal") : null,
          leaked ? h("span", { class: "warn-text" }, "noise sent to LLM") : null,
        ),
        h("div", { class: "small" }, c.text),
      );
    }),
  );
}

function dreamRunPane(e, r) {
  if (!r) return h("div", { class: "muted small" }, "No result.");
  const res = r.result || {};
  const targets = new Set((e.expected.mutations || []).map((m) => m.targetClaimId));
  const prior = Object.fromEntries((e.priorClaims || []).map((c) => [c.id, c]));
  const usage = [
    ...(r.dream?.usage?.filter || []).map((u) => ({ ...u, step: "Filter" })),
    ...(r.dream?.usage?.consolidation || []).map((u) => ({ ...u, step: "Consolidation" })),
    ...(r.judge?.usage ? [{ ...r.judge.usage, step: "Judge" }] : []),
  ];
  const m = r.dream?.metrics || {};
  return h(
    "div",
    {},
    h(
      "div",
      { class: "small muted" },
      `run ${r.run} · ${Math.round(r.latencyMs)} ms · claim F1 ${fmtDream("x", r.metrics?.claims?.f1)} · ${m.chunksToLlm ?? "?"}/${m.totalChunks ?? "?"} chunks to LLM · ${m.llmCalls ?? 0} LLM calls`,
    ),
    r.error ? h("div", { class: "notice" }, r.error) : null,
    h("h3", {}, "Tokens"),
    usageTable(usage, r),
    h("h3", {}, "Chunks"),
    chunkStrip(e, r),
    h("h3", {}, "Extraction units"),
    claimList(r.dream?.units || [], (u) => [
      `chunks ${u.chunkIndexes.map((x) => "#" + x).join(", ")}`,
      u.prevContextIndex != null
        ? [" ", badge(`+ read-only #${u.prevContextIndex}`, "warn")]
        : null,
      ` · ${Math.round(u.latencyMs)} ms · candidates: `,
      u.candidateIds.length
        ? u.candidateIds.map((id) => [badge(id, targets.has(id) ? "good" : ""), " "])
        : h("span", { class: "muted" }, "none"),
      u.error ? [" ", badge("error", "bad"), " ", u.error] : null,
    ]),
    targets.size
      ? h(
          "p",
          { class: "small" },
          "Expected mutation targets: ",
          [...targets].map((id) => {
            const hit = (r.dream?.units || []).some((u) => u.candidateIds.includes(id));
            return [badge(`${id} ${hit ? "retrieved" : "missed"}`, hit ? "good" : "bad"), " "];
          }),
          h(
            "span",
            { class: "muted" },
            [...targets]
              .map((id) => prior[id]?.content)
              .filter(Boolean)
              .join(" · "),
          ),
        )
      : null,
    h("h3", {}, "Claims"),
    claimList(res.claims, (c) => [
      badge(c.kind || "?"),
      " ",
      c.content,
      c.forgetAfter ? [" ", badge(`forget after ${c.forgetAfter}`, "warn")] : null,
    ]),
    h("h3", {}, "Entities"),
    claimList(res.entityRelationships, (x) => `${x.subject} —${x.predicate}→ ${x.object}`),
    h("h3", {}, "Mutations"),
    claimList(res.mutations, (x) => [
      badge(x.action, x.action === "noop" ? "" : "warn"),
      ` ${x.targetClaimId}${replacementText(x, res.claims)}`,
    ]),
  );
}

/** Old runs store the replacement's text, newer ones the new claim's tempId. */
function replacementText(m, claims) {
  const text =
    m.replacementContent || claims?.find((c) => c.tempId === m.replacementTempId)?.content;
  return text ? ` → ${text}` : "";
}

/** Tokens per step and model for one session run, with a pipeline total row. */
function usageTable(usage, r) {
  if (!usage.length)
    return h(
      "p",
      { class: "muted small" },
      r.dream?.usage ? "No model calls." : "Not recorded (run predates token tracking).",
    );
  const t = rowTokens(r);
  const row = (cells, cls) =>
    h(
      "tr",
      { class: cls || "" },
      cells.map((c, i) => h("td", { class: i > 1 ? "num" : "" }, c)),
    );
  return h(
    "table",
    { class: "token-table small" },
    h(
      "thead",
      {},
      h(
        "tr",
        {},
        ["Step", "Model", "Calls", "Input", "Output", "Total"].map((x, i) =>
          h("th", { class: i > 1 ? "num" : "" }, x),
        ),
      ),
    ),
    h(
      "tbody",
      {},
      usage.map((u) =>
        row([
          u.step,
          h("code", {}, u.model),
          fmtTok(u.calls),
          fmtTok(u.inputTokens),
          fmtTok(u.outputTokens),
          fmtTok((u.inputTokens || 0) + (u.outputTokens || 0)),
        ]),
      ),
      t.pipeline
        ? row(
            [
              h("b", {}, "Pipeline"),
              "",
              fmtTok(t.pipeline.calls),
              fmtTok(t.pipeline.input_tokens),
              fmtTok(t.pipeline.output_tokens),
              h("b", {}, fmtTok(t.pipeline.total_tokens)),
            ],
            "total-row",
          )
        : null,
      r.judge && !r.judge.usage && !r.judge.synthetic && !r.judge.error
        ? row(["Judge", h("span", { class: "muted" }, "not recorded"), "", "", "", ""])
        : null,
    ),
  );
}

function dreamExpected(e) {
  return h(
    "div",
    {},
    h("div", { class: "small" }, h("b", {}, "Topic: "), e.topic || "(none)"),
    h("h3", {}, "Expected claims"),
    claimList(e.expected.claims, (c) => [
      badge(c.kind || "?"),
      " ",
      c.content,
      c.temporary ? [" ", badge("temporary", "warn")] : null,
    ]),
    h("h3", {}, "Expected entities"),
    claimList(e.expected.entities, (x) => `${x.subject} —${x.predicate}→ ${x.object}`),
    h("h3", {}, "Expected mutations"),
    claimList(e.expected.mutations, (x) => [badge(x.action), " ", x.targetClaimId]),
    h("h3", {}, "Prior claims"),
    claimList(e.priorClaims, (c) => [
      h("code", {}, c.id),
      " ",
      c.content,
      c.sameSource ? [" ", badge("same source", "info")] : null,
      c.forgetAfter ? [" ", badge(`expires ${c.forgetAfter.slice(0, 10)}`, "warn")] : null,
    ]),
  );
}

function dreamSession(runId, data, sessionId, comments) {
  const e = data.episodes[sessionId];
  if (!e) return h("div", { class: "notice" }, `No session ${sessionId} in this run.`);
  const results = (data.results || []).filter((r) => r.episodeId === sessionId);
  return h(
    "div",
    {},
    h("h2", {}, sessionId, " ", h("a", { class: "small", href: runLink(runId) }, "← all sessions")),
    judgeFindingsCard(e, results),
    h(
      "div",
      { class: "sbs", style: `--cols:${1 + Math.max(1, results.length)}`, "data-gap": "" },
      h(
        "div",
        { class: "card pane" },
        h("div", { class: "pane-head" }, h("span", { class: "title" }, "Expected")),
        h("div", { class: "pane-body" }, dreamExpected(e)),
      ),
      (results.length ? results : [null]).map((r) =>
        h(
          "div",
          { class: "card pane" },
          h(
            "div",
            { class: "pane-head" },
            h("span", { class: "title" }, r ? `Run ${r.run}` : "Result"),
          ),
          h("div", { class: "pane-body" }, dreamRunPane(e, r)),
        ),
      ),
    ),
    h(
      "div",
      { class: "card pad", style: "margin-top:14px" },
      h("h3", {}, "Comments on this session"),
      commentsPanel({
        runId,
        comments,
        target: { case: sessionId },
        filter: (c) => c.target && c.target.case === sessionId,
      }),
    ),
  );
}
