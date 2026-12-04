"use strict";

/* The pipeline waterfall, run cost, and the engine inks.
 *
 * Shares globals with app.js (h, fmt, pct, kv, badge, seg, setHashParams, runLink,
 * unitIdForPage, enc). Every engine is always drawn in the same process ink:
 * native = cyan, LlamaParse = magenta, Gemini VLM = yellow (ochre), empty = key. */

const ENGINE_INK = {
  native: "native",
  pymupdf: "native",
  llamaparse: "llamaparse",
  vlm: "vlm",
  empty: "empty",
  none: "empty",
};
const ENGINE_LABEL = {
  native: "Native",
  pymupdf: "Native",
  llamaparse: "LlamaParse",
  vlm: "Gemini VLM",
  empty: "Empty",
  none: "Skipped (empty)",
  mixed: "Mixed",
};
const FINAL_ROUTES = ["native", "llamaparse", "vlm", "empty"];

function engineChip(route, extra) {
  return h(
    "span",
    { class: `ink ink-${ENGINE_INK[route] || "other"}` },
    ENGINE_LABEL[route] || route || "–",
    extra ? h("small", {}, " ", extra) : null,
  );
}

/** Dollars: cents for big numbers, more digits for the fractions of a cent pages cost. */
function usd(v) {
  if (v == null || Number.isNaN(v)) return null;
  if (v === 0) return "$0";
  if (Math.abs(v) >= 1) return "$" + v.toFixed(2);
  if (Math.abs(v) >= 0.01) return "$" + v.toFixed(3);
  return "$" + v.toFixed(4);
}

function usdCell(v, missing) {
  const s = usd(v);
  if (s != null) return h("span", { class: "num" }, s);
  return missing
    ? h(
        "span",
        { class: "price-missing", title: "Add this price to pricing.toml" },
        "price missing",
      )
    : h("span", { class: "faint" }, "–");
}

const tokens = (n) => (n == null ? "–" : Number(n).toLocaleString());

// ---------- the control strip ----------

function patchTone(v) {
  if (v == null) return "none";
  if (v >= 0.9) return "good";
  if (v >= 0.75) return "fair";
  if (v >= 0.6) return "warn";
  return "bad";
}

/**
 * Eight patches, one per pipeline step. Each patch is a tint of key ink whose density
 * is the step's score (like a press sheet's tint patches); unscored steps are hatched,
 * and steps below 60% carry a red rule.
 */
function controlStrip(strip, { large = false, onPick } = {}) {
  const items = strip || [];
  const label = items
    .map((s) => `${s.title}: ${s.value == null ? "not scored" : pct(s.value)}`)
    .join("; ");
  return h(
    "div",
    {
      class: "strip" + (large ? " strip-lg" : ""),
      role: large ? "list" : "img",
      "aria-label": label,
    },
    items.map((s, i) => {
      const tone = patchTone(s.value);
      const attrs = {
        class: `patch tone-${tone}`,
        style: s.value == null ? "" : `--density:${Math.round(Math.max(0.08, s.value) * 100)}%`,
        title: `${s.title}: ${s.value == null ? "not scored" : pct(s.value)}`,
      };
      if (!large) return h("span", attrs);
      return h(
        "button",
        {
          ...attrs,
          role: "listitem",
          type: "button",
          onclick: () => onPick && onPick(s.id),
        },
        h("span", { class: "patch-ink" }),
        h("span", { class: "patch-n" }, String(i + 1)),
        h("span", { class: "patch-v num" }, s.value == null ? "–" : pct(s.value)),
        h("span", { class: "patch-t" }, s.title.replace(/^\d+\.\s*/, "")),
      );
    }),
  );
}

// ---------- pipeline (waterfall) tab ----------

const SIGNALS = [
  ["text_coverage", "Text cov."],
  ["image_coverage", "Image cov."],
  ["raster_coverage", "Raster cov."],
  ["vg_coverage", "Vector cov."],
  ["text_length", "Text chars"],
];

function pageLink(runId, scores, caseId, page) {
  const unit = unitIdForPage(scores || [], caseId, page);
  const text = `${caseId} · p${page}`;
  return unit ? h("a", { href: runLink(runId, `/unit/${enc(caseId)}/${enc(unit)}`) }, text) : text;
}

function reasonList(reasons) {
  return reasons && reasons.length
    ? h(
        "span",
        { class: "reasons" },
        reasons.map((r) => h("code", {}, r)),
      )
    : h("span", { class: "faint" }, "clean");
}

function simpleTable(head, rows, opts = {}) {
  return h(
    "div",
    { class: "table-wrap" },
    h(
      "table",
      { class: opts.class || "" },
      h(
        "thead",
        {},
        h(
          "tr",
          {},
          head.map((c, i) => h("th", { class: opts.numeric?.includes(i) ? "num" : "" }, c)),
        ),
      ),
      h(
        "tbody",
        {},
        rows.map((r) =>
          h(
            "tr",
            {},
            r.map((c, i) => h("td", { class: opts.numeric?.includes(i) ? "num" : "" }, c)),
          ),
        ),
      ),
    ),
  );
}

function figureRow(label, value, note) {
  return h(
    "div",
    { class: "figure-row" },
    h("span", { class: "figure-label" }, label),
    h("span", { class: "figure-value num" }, value ?? "–"),
    note ? h("span", { class: "figure-note" }, note) : null,
  );
}

function notMeasured(text) {
  return h("p", { class: "step-empty" }, text);
}

function laneQualityTable(quality) {
  const lanes = Object.entries(quality || {}).filter(([, q]) => q);
  if (!lanes.length) return notMeasured("No scored pages in this lane.");
  const keys = ["text_similarity", "table_cell_accuracy", "judge_overall"];
  return simpleTable(
    ["Lane", "Units", ...keys.map((k) => spec(k).label)],
    lanes.map(([lane, q]) => [engineChip(lane), tokens(q.units), ...keys.map((k) => fmt(k, q[k]))]),
    { numeric: [1, 2, 3, 4] },
  );
}

function stepComplexity(st, ctx) {
  const c = st.complexity;
  const seen = Object.entries(c.reasons_seen || {}).sort((a, b) => b[1] - a[1]);
  const seenLine = h(
    "p",
    { class: "small muted" },
    `Reasons the classifier gave across ${c.pages} pages: `,
    seen.map(([r, n], i) => [i ? ", " : "", h("code", {}, r), ` ×${n}`]),
  );
  if (!c.labelled_pages)
    return [
      notMeasured(
        "No page in these documents has expected classifier reasons yet, so this step can't be scored. Add them under Documents → a document → page labels.",
      ),
      seenLine,
    ];
  const policy = st.policy || {};
  const out = [
    h(
      "p",
      { class: "step-lede" },
      `${Math.round(c.exact_match * c.labelled_pages)} of ${c.labelled_pages} labelled pages got exactly the expected reasons.`,
    ),
    simpleTable(
      ["Reason", "Plans for", "Found", "Missed", "Wrongly flagged", "Precision", "Recall", "F1"],
      Object.entries(c.per_reason).map(([reason, r]) => [
        h("code", {}, reason),
        policy[reason] ? engineChip(policy[reason]) : h("span", { class: "faint" }, "–"),
        tokens(r.tp),
        r.fn ? h("b", { class: "bad-text" }, tokens(r.fn)) : "0",
        r.fp ? h("b", { class: "warn-text" }, tokens(r.fp)) : "0",
        fmt("x", r.precision),
        fmt("x", r.recall),
        fmt("x", r.f1),
      ]),
      { numeric: [2, 3, 4, 5, 6, 7] },
    ),
  ];
  if (c.confusions.length)
    out.push(
      h("h4", {}, "What it confused"),
      h(
        "ul",
        { class: "confusions" },
        c.confusions.map((x) =>
          h(
            "li",
            {},
            h("span", { class: "exp" }, x.expected),
            h("span", { class: "arrow", "aria-label": "read as" }, "→"),
            h("span", { class: "got" }, x.got),
            h("span", { class: "muted num" }, `${x.pages} page${x.pages === 1 ? "" : "s"}`),
          ),
        ),
      ),
    );
  if (c.misses.length)
    out.push(
      h("h4", {}, `Misclassified pages and their signals (${c.misses.length})`),
      simpleTable(
        ["Page", "Expected", "Got", ...SIGNALS.map(([, l]) => l)],
        c.misses.map((m) => [
          pageLink(ctx.runId, ctx.scores, m.case, m.page),
          reasonList(m.expected_reasons),
          reasonList(m.reasons),
          ...SIGNALS.map(([k]) =>
            m.signals?.[k] == null
              ? "–"
              : k === "text_length"
                ? tokens(m.signals[k])
                : pct(m.signals[k]),
          ),
        ]),
        { numeric: [3, 4, 5, 6, 7] },
      ),
    );
  out.push(seenLine);
  return out;
}

function stepPlan(st, ctx) {
  const p = st.plan;
  if (!p.measured)
    return notMeasured(
      "Only the balanced tier plans an engine per page; max sends every page to the VLM.",
    );
  const out = [
    h(
      "div",
      { class: "figures" },
      Object.entries(p.planned).map(([e, n]) =>
        figureRow(engineChip(e), tokens(n), "pages planned"),
      ),
    ),
  ];
  if (!p.scored_pages)
    out.push(
      notMeasured(
        "No page has a route label (vlm_required / native_acceptable), so the plan can't be scored.",
      ),
    );
  else
    out.push(
      h(
        "p",
        { class: "step-lede" },
        `${pct(p.accuracy)} of ${p.scored_pages} route-labelled pages were planned for the right kind of engine. `,
        p.false_native
          ? h(
              "b",
              { class: "bad-text" },
              `${p.false_native} needed a paid engine but were planned native. `,
            )
          : null,
        p.false_paid
          ? h(
              "b",
              { class: "warn-text" },
              `${p.false_paid} were planned for LlamaParse without needing it.`,
            )
          : null,
      ),
    );
  if (p.wrong?.length)
    out.push(
      simpleTable(
        ["Page", "Label", "Planned", "Reasons"],
        p.wrong.map((w) => [
          pageLink(ctx.runId, ctx.scores, w.case, w.page),
          w.expected_route.replace("_", " "),
          engineChip(w.planned),
          reasonList(w.reasons),
        ]),
      ),
    );
  return out;
}

function stepFigures(st) {
  const f = st.figures || {};
  const rows = Object.entries(f).filter(([, v]) => typeof v === "number");
  const nested = Object.entries(f).filter(([, v]) => v && typeof v === "object");
  if (!rows.length) return notMeasured("This extractor version doesn't report figure counters.");
  const sent = f.crops_sent || 0;
  const described = f.crops_described ?? f.images_enriched ?? 0;
  const failing =
    sent > 0 && described < sent
      ? h(
          "div",
          { class: "notice warn" },
          h(
            "b",
            {},
            `${sent - described} of ${sent} figures sent to Gemini came back without a description. `,
          ),
          "Usually a VLM error (bad or revoked API key, quota, timeout); the document's output.log in the run folder has the error.",
        )
      : null;
  return [
    failing,
    h(
      "div",
      { class: "figures" },
      rows.map(([k, v]) =>
        figureRow(k.replace(/^crops_/, "figures ").replaceAll("_", " "), tokens(v)),
      ),
    ),
    nested.map(([k, v]) =>
      h(
        "p",
        { class: "small" },
        h("b", {}, k.replace(/^crops_/, "figures ").replaceAll("_", " "), ": "),
        Object.entries(v).map(([r, n], i) => [i ? ", " : "", h("code", {}, r), ` ×${n}`]),
      ),
    ),
    h(
      "p",
      { class: "small muted" },
      "Figures have no expected output yet, so this step shows counts and isn't scored.",
    ),
  ];
}

function stepLanes(st, ctx) {
  const l = st.lanes;
  if (!l.measured)
    return notMeasured("Only the balanced tier resolves planned engines into lanes.");
  const planned = Object.keys(l.matrix);
  const out = [
    h(
      "p",
      { class: "step-lede" },
      `${pct(l.kept_plan)} of pages ended in the lane they were planned for.`,
      l.degraded_pages ? ` ${l.degraded_pages} were moved by the cost guard.` : "",
    ),
    h(
      "div",
      { class: "table-wrap" },
      h(
        "table",
        { class: "matrix" },
        h(
          "thead",
          {},
          h(
            "tr",
            {},
            h("th", {}, "Planned ↓ / ended in →"),
            FINAL_ROUTES.map((r) => h("th", { class: "num" }, engineChip(r))),
          ),
        ),
        h(
          "tbody",
          {},
          planned.map((p) =>
            h(
              "tr",
              {},
              h("th", {}, engineChip(p)),
              FINAL_ROUTES.map((r) => {
                const n = l.matrix[p][r] || 0;
                const kept = ENGINE_INK[p] === ENGINE_INK[r];
                return h(
                  "td",
                  { class: "num" + (n ? (kept ? " kept" : " drift") : " zero") },
                  n ? tokens(n) : "·",
                );
              }),
            ),
          ),
        ),
      ),
    ),
  ];
  const causes = Object.entries(l.drift_by_cause || {});
  if (causes.length)
    out.push(
      h("h4", {}, "Why pages changed lane"),
      h(
        "div",
        { class: "figures" },
        causes.map(([c, n]) => figureRow(c, tokens(n), "pages")),
      ),
      simpleTable(
        ["Page", "Planned", "Ended in", "Cause"],
        l.drift.map((d) => [
          pageLink(ctx.runId, ctx.scores, d.case, d.page),
          engineChip(d.planned),
          engineChip(d.route),
          d.cause,
        ]),
      ),
    );
  return out;
}

function stepDigital(st) {
  const d = st.digital;
  return [
    h(
      "div",
      { class: "figures" },
      figureRow(engineChip("native"), tokens(d.pages), "pages extracted natively"),
      figureRow(
        "Re-routed",
        tokens(d.rerouted_short_output),
        "short digital output sent to a paid engine",
      ),
    ),
    laneQualityTable(d.quality ? { native: d.quality } : {}),
  ];
}

function stepPaid(st) {
  const p = st.paid;
  return [
    h(
      "div",
      { class: "figures" },
      figureRow(engineChip("llamaparse"), tokens(p.llamaparse_pages), "pages"),
      figureRow(
        "Cached",
        tokens(p.llamaparse_cached_pages),
        "LlamaParse pages served from cache (not billed)",
      ),
      figureRow("LlamaParse failed", tokens(p.llamaparse_failed_pages), "pages"),
      figureRow(engineChip("vlm"), tokens(p.vlm_pages), "pages"),
      figureRow("VLM failed", tokens(p.vlm_failed_pages), "pages"),
    ),
    laneQualityTable(p.quality),
  ];
}

function stepFallbacks(st) {
  const f = st.fallbacks;
  if (!st.lanes.measured) return notMeasured("Fallbacks are only traced on the balanced tier.");
  return h(
    "div",
    { class: "figures" },
    figureRow("VLM second pass", tokens(f.vlm_second_pass), "LlamaParse failed or was unavailable"),
    figureRow("Digital safety net", tokens(f.digital_safety_net), "paid lane returned no text"),
    figureRow(
      "Cost guard",
      tokens(f.cost_guard),
      "pages kept off paid engines by the per-document limits",
    ),
  );
}

function stepMerge(st) {
  const m = st.merge || {};
  const keys = Object.keys(m).filter((k) => m[k] != null);
  if (!keys.length) return notMeasured("No merge metrics were scored.");
  return h(
    "div",
    { class: "figures" },
    keys.map((k) => figureRow(spec(k).label, fmt(k, m[k]), spec(k).description)),
  );
}

const STEP_BODIES = {
  complexity: stepComplexity,
  plan: stepPlan,
  figures: stepFigures,
  lanes: stepLanes,
  digital: stepDigital,
  paid: stepPaid,
  fallbacks: stepFallbacks,
  merge: stepMerge,
};

function runPipeline(runId, summary, scores, tiers, params) {
  const tier = tiers.includes(params.get("tier")) ? params.get("tier") : tiers[0];
  const ts = summary[tier];
  const st = ts.stages || {};
  const tierPick =
    tiers.length > 1
      ? seg(
          tiers.map((t) => [t, t]),
          tier,
          (t) => setHashParams(runLink(runId), { tab: "pipeline", tier: t }),
        )
      : null;
  if (!st.measured)
    return h(
      "div",
      { class: "card pad empty-state" },
      tierPick,
      h("h2", {}, "No pipeline steps for this run yet"),
      h(
        "p",
        { class: "lede" },
        "It was scored before steps were recorded, or the extractor wrote no trace. Re-score it from saved artifacts (no API calls):",
      ),
      h("pre", { class: "cmd" }, `uv run extractor-eval rescore ${runId}`),
    );
  const stepTitles = Object.fromEntries(
    (st.stages || []).map(([id, title, desc]) => [id, { title, desc }]),
  );
  const values = Object.fromEntries((ts.strip || []).map((s) => [s.id, s.value]));
  const ctx = { runId, scores: scores[tier] };
  const sections = Object.keys(STEP_BODIES).map((id, i) => {
    const v = values[id];
    return h(
      "section",
      { class: "step", id: `step-${id}` },
      h(
        "header",
        { class: "step-head" },
        h(
          "span",
          {
            class: `patch tone-${patchTone(v)}`,
            style: v == null ? "" : `--density:${Math.round(Math.max(0.08, v) * 100)}%`,
            "aria-hidden": "true",
          },
          h("span", { class: "patch-ink" }),
          h("span", { class: "patch-n" }, String(i + 1)),
        ),
        h(
          "div",
          { class: "step-title" },
          h("h3", {}, (stepTitles[id]?.title || id).replace(/^\d+\.\s*/, "")),
          h("p", {}, stepTitles[id]?.desc || ""),
        ),
        h(
          "span",
          { class: "step-score num" },
          v == null ? h("span", { class: "faint" }, "not scored") : pct(v),
        ),
      ),
      h("div", { class: "step-body" }, STEP_BODIES[id](st, ctx)),
    );
  });
  return h(
    "div",
    { class: "pipeline" },
    h(
      "div",
      { class: "pipeline-head" },
      h(
        "div",
        {},
        h("h2", {}, "Pipeline, step by step"),
        h(
          "p",
          { class: "muted" },
          "Start at step 1: a wrong reason changes the plan, and everything after it. Each patch is that step's score; hatched steps aren't scored.",
        ),
      ),
      tierPick,
    ),
    controlStrip(ts.strip, {
      large: true,
      onPick: (id) =>
        document
          .getElementById(`step-${id}`)
          ?.scrollIntoView({ behavior: "smooth", block: "start" }),
    }),
    h("div", { class: "steps" }, sections),
  );
}

// ---------- cost tab ----------

function costRows(rows, missing, kind) {
  return rows.map((r) => {
    const key = kind === "llamaparse" ? `llamaparse:${r.tier}` : `gemini:${r.model}`;
    const isMissing = missing.includes(key);
    if (kind === "llamaparse")
      return [
        h("code", {}, r.tier),
        tokens(r.pages),
        r.usd_per_page == null ? h("span", { class: "faint" }, "–") : usd(r.usd_per_page),
        usdCell(r.usd, isMissing),
      ];
    return [
      h("code", {}, r.model),
      tokens(r.calls),
      tokens(r.input_tokens),
      tokens(r.output_tokens),
      r.input_per_million == null
        ? h("span", { class: "faint" }, "–")
        : `$${r.input_per_million} / $${r.output_per_million}`,
      usdCell(r.usd, isMissing),
    ];
  });
}

function missingPricesNotice(missing, file) {
  if (!missing.length) return null;
  const gem = missing.filter((m) => m.startsWith("gemini:")).map((m) => m.slice(7));
  const lp = missing.filter((m) => m.startsWith("llamaparse:")).map((m) => m.slice(11));
  const snippet = [
    ...gem.map((m) => `[gemini."${m}"]\ninput_per_million = 0.00\noutput_per_million = 0.00`),
    ...(lp.length ? ["[llamaparse.tiers]", ...lp.map((t) => `${t} = 0.0000`)] : []),
  ].join("\n");
  return h(
    "div",
    { class: "notice warn" },
    h("b", {}, "Some prices are missing, so totals that include them are blank (not $0). "),
    `Add them to ${file || "pricing.toml"}; every run updates on the next load, no re-score needed.`,
    h("pre", { class: "cmd" }, snippet),
  );
}

function runCost(runId, summary, tiers) {
  const missing = [...new Set(tiers.flatMap((t) => summary[t].cost?.missing_prices || []))];
  const file = tiers.map((t) => summary[t].cost?.pricing_file).find(Boolean);
  const ledger = simpleTable(
    ["Tier", "Pages", "Extraction", "Per page", "Gemini", "LlamaParse", "Judge", "Total"],
    tiers.map((t) => {
      const c = summary[t].cost || {};
      const miss = (c.missing_prices || []).length > 0;
      return [
        h("b", {}, t),
        tokens(c.pages),
        h("b", {}, usdCell(c.extraction_usd, miss)),
        usdCell(c.usd_per_page, miss),
        usdCell(
          c.gemini_usd,
          c.missing_prices?.some((m) => m.startsWith("gemini:")),
        ),
        usdCell(
          c.llamaparse_usd,
          c.missing_prices?.some((m) => m.startsWith("llamaparse:")),
        ),
        usdCell(
          c.judge_usd,
          (c.judge || []).some((r) => r.usd == null),
        ),
        usdCell(c.total_usd, miss),
      ];
    }),
    { numeric: [1, 2, 3, 4, 5, 6, 7], class: "ledger" },
  );
  const detail = tiers.map((t) => {
    const c = summary[t].cost || {};
    const miss = c.missing_prices || [];
    const byCase = Object.entries(summary[t].operational_by_case || {}).filter(([, op]) => op.cost);
    return h(
      "div",
      { class: "card pad cost-tier" },
      h("h3", {}, `${t}: where the money went`),
      h("h4", {}, engineChip("vlm"), " tokens by model"),
      c.gemini?.length
        ? simpleTable(
            ["Model", "Calls", "Input tokens", "Output tokens", "Rate in / out per 1M", "Cost"],
            costRows(c.gemini, miss, "gemini"),
            { numeric: [1, 2, 3, 5] },
          )
        : notMeasured("No Gemini calls."),
      h("h4", {}, engineChip("llamaparse"), " pages by tier"),
      c.llamaparse?.length
        ? simpleTable(
            ["Tier", "Pages billed", "Per page", "Cost"],
            costRows(c.llamaparse, miss, "llamaparse"),
            { numeric: [1, 2, 3] },
          )
        : notMeasured("No LlamaParse pages billed."),
      h("h4", {}, "Judge (evaluation cost, not counted in extraction)"),
      c.judge?.length
        ? simpleTable(
            ["Model", "Calls", "Input tokens", "Output tokens", "Rate in / out per 1M", "Cost"],
            costRows(c.judge, miss, "gemini"),
            { numeric: [1, 2, 3, 5] },
          )
        : notMeasured("No judge calls."),
      byCase.length
        ? [
            h("h4", {}, "By document"),
            simpleTable(
              ["Document", "Pages", "Gemini", "LlamaParse", "Extraction", "Per page"],
              byCase
                .sort(
                  (a, b) =>
                    (b[1].cost.extraction_usd ?? Infinity) - (a[1].cost.extraction_usd ?? Infinity),
                )
                .map(([caseId, op]) => {
                  const cc = op.cost;
                  const m = cc.missing_prices.length > 0;
                  return [
                    h("a", { href: `#/dataset/${enc(caseId)}` }, caseId),
                    tokens(cc.pages),
                    usdCell(
                      cc.gemini_usd,
                      cc.missing_prices.some((x) => x.startsWith("gemini:")),
                    ),
                    usdCell(
                      cc.llamaparse_usd,
                      cc.missing_prices.some((x) => x.startsWith("llamaparse:")),
                    ),
                    usdCell(cc.extraction_usd, m),
                    usdCell(cc.usd_per_page, m),
                  ];
                }),
              { numeric: [1, 2, 3, 4, 5] },
            ),
          ]
        : null,
    );
  });
  return h(
    "div",
    { class: "cost" },
    missingPricesNotice(missing, file),
    h(
      "div",
      { class: "card pad" },
      h("h3", { class: "flush" }, "Cost per tier"),
      ledger,
      h(
        "p",
        { class: "small muted" },
        `Prices from ${file || "no pricing file"}. Usage is recorded at scoring time; dollars are applied when you open the run.`,
      ),
    ),
    detail,
  );
}

/** Compact cost for list rows and headers: "$0.042 · $0.0021/page" or a missing-price flag. */
function costSummary(c) {
  if (!c) return null;
  if (c.missing_prices?.length)
    return h(
      "span",
      { class: "price-missing", title: `Missing: ${c.missing_prices.join(", ")}` },
      "price missing",
    );
  if (c.extraction_usd == null) return h("span", { class: "faint" }, "–");
  return h(
    "span",
    { class: "cost-sum num" },
    usd(c.extraction_usd),
    c.usd_per_page ? h("small", {}, ` ${usd(c.usd_per_page)}/page`) : null,
  );
}
