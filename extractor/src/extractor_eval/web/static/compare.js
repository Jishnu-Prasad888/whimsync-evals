// Compare dashboard: pick a "before" and an "after" column (run × tier) and see what
// improved, what got worse, what changed between them, and which cases moved most.
// Uses helpers from app.js (h, get, fmt, fmtDelta, spec, verdict, seg, ...).

"use strict";

/* global h, get, overallScore, pct, patchTone, startJob, enc, fmt, fmtDelta, spec, verdict, seg, setHashParams, metricRowsTable,
   metricCell, runLink, fmtDate, commentsPanel, local, selection, $app, mount */

// The judge isn't perfectly repeatable even at temperature 0: average differences
// below this are usually run-to-run variation (see docs/framework.md).
const JUDGE_NOISE = 0.3;
// Fewer scored units than this and a single case can swing an average.
const SMALL_SAMPLE = 20;

function maybeNoise(r) {
  return rowSpec(r.row).unit === "score5" && r.delta != null && Math.abs(r.delta) < JUDGE_NOISE;
}

function defaultPair(columns) {
  if (columns.length < 2) return [0, 0];
  const firstRun = columns[0].run;
  const other = columns.findIndex((c, i) => i > 0 && c.run !== firstRun);
  if (other > 0) {
    // two runs: same tier on both sides when possible
    const same = columns.findIndex((c) => c.run !== firstRun && c.tier === columns[0].tier);
    return [0, same > 0 ? same : other];
  }
  return [0, 1];
}

function rowSpec(row) {
  // extractor rows carry the catalog spec; claims rows carry their own
  return { better: row.better || "none", unit: row.unit === "ms" ? "ms" : row.unit || "ratio" };
}

function pairRows(data, a, b) {
  return data.rows.map((row) => {
    const before = row.values[a];
    const after = row.values[b];
    const s = rowSpec(row);
    const v = verdict(row.key, before, after, s);
    return {
      row,
      before,
      after,
      verdict: v,
      delta: before != null && after != null ? after - before : null,
    };
  });
}

/** How big a change is relative to its tolerance, so lists sort by significance. */
function weight(r) {
  if (r.delta == null) return 0;
  const s = rowSpec(r.row);
  const tol = { ratio: 0.02, score5: 0.1, flag: 0.02 }[s.unit];
  return tol != null
    ? Math.abs(r.delta) / tol
    : Math.abs(r.delta) / (0.25 * Math.max(Math.abs(r.before), 1e-9));
}

function verdictSentence(improved, worse, labels) {
  const solidUp = improved.filter((r) => !maybeNoise(r));
  const solidDown = worse.filter((r) => !maybeNoise(r));
  const noisy = improved.length + worse.length - solidUp.length - solidDown.length;
  const n = solidUp.length;
  const m = solidDown.length;
  const plural = (k, w) => `${k} ${w}${k === 1 ? "" : "s"}`;
  const noiseNote = noisy
    ? ` ${plural(noisy, "judge score")} moved by less than ${JUDGE_NOISE}, which is within the judge's normal variation.`
    : "";
  if (!n && !m)
    return {
      tone: "flat",
      title: "No meaningful change",
      text: `${labels.b} scores the same as ${labels.a} within each metric's tolerance.${noiseNote}`,
    };
  if (n && !m)
    return {
      tone: "good",
      title: `${labels.b} is better`,
      text: `${plural(n, "metric")} improved and nothing got worse.${noiseNote}`,
    };
  if (!n && m)
    return {
      tone: "bad",
      title: `${labels.b} is worse`,
      text: `${plural(m, "metric")} got worse and nothing improved.${noiseNote}`,
    };
  return {
    tone: "mixed",
    title: "Mixed result",
    text: `${plural(n, "metric")} improved and ${plural(m, "metric")} got worse. Check the regressions before you ship.${noiseNote}`,
  };
}

function columnPicker(label, columns, index, onPick) {
  const id = `pick-${label.toLowerCase()}`;
  return h(
    "label",
    { class: "pick", for: id },
    h("span", { class: "pick-label" }, label),
    h(
      "select",
      { id, onchange: (e) => onPick(Number(e.target.value)) },
      columns.map((c, i) => h("option", { value: i, selected: i === index }, c.label)),
    ),
  );
}

// ---- what changed ----

function shortValue(v) {
  if (v == null) return "–";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function codeBlock(code) {
  if (code.same_commit && code.same_image)
    return h(
      "div",
      { class: "wc-row" },
      h("div", { class: "wc-area" }, "Extractor code"),
      h(
        "div",
        {},
        "Same image ",
        h("code", {}, code.from || "–"),
        ". Any score difference comes from run-to-run variance.",
      ),
    );
  if (code.same_commit) return null; // reported as an item ("Same commit, rebuilt image")
  const direction = {
    forward: null,
    backward: h(
      "p",
      { class: "warn-text small" },
      "Before is the newer code: the commits below are what After doesn't have.",
    ),
    diverged: h(
      "p",
      { class: "warn-text small" },
      "The two commits are on different branches: these are the commits on either side.",
    ),
  }[code.direction];
  const commits = code.commits.length
    ? h(
        "ol",
        { class: "commit-list" },
        code.commits.map((c) =>
          h(
            "li",
            {},
            h("code", {}, c.sha),
            h("span", { class: "subject" }, c.subject),
            h("span", { class: "muted small" }, `${c.author} · ${fmtDate(c.date)}`),
          ),
        ),
      )
    : code.available
      ? h(
          "p",
          { class: "muted small" },
          "No commits touch apps/extractor between these two images.",
        )
      : null;
  const files = code.files.length
    ? h(
        "details",
        { class: "files", open: code.files.length <= 8 },
        h(
          "summary",
          {},
          `${code.files.length} file${code.files.length === 1 ? "" : "s"} changed in apps/extractor`,
        ),
        h(
          "ul",
          { class: "file-list" },
          code.files.map((f) =>
            h(
              "li",
              {},
              h("code", {}, f.path),
              h("span", { class: "ins" }, f.added == null ? "bin" : `+${f.added}`),
              h("span", { class: "del" }, f.deleted == null ? "" : `−${f.deleted}`),
            ),
          ),
        ),
      )
    : null;
  return h(
    "div",
    { class: "wc-row" },
    h("div", { class: "wc-area" }, "Extractor code"),
    h(
      "div",
      {},
      h(
        "div",
        { class: "wc-change" },
        h("code", {}, code.from + (code.from_dirty ? " (uncommitted changes)" : "")),
        h("span", { class: "arrow" }, "→"),
        h("code", {}, code.to + (code.to_dirty ? " (uncommitted changes)" : "")),
        code.commits.length
          ? h(
              "span",
              { class: "muted small" },
              `${code.commits.length}${code.truncated ? "+" : ""} commit${code.commits.length === 1 ? "" : "s"}`,
            )
          : null,
      ),
      direction,
      commits,
      files,
      code.note ? h("p", { class: "muted small" }, code.note) : null,
    ),
  );
}

function datasetBlock(d, labels) {
  const parts = [];
  if (d.added.length) parts.push(h("li", {}, `Only in ${labels.b}: `, d.added.join(", ")));
  if (d.removed.length) parts.push(h("li", {}, `Only in ${labels.a}: `, d.removed.join(", ")));
  for (const e of d.edited) parts.push(h("li", {}, h("b", {}, e.case), ": ", e.changes.join(", ")));
  if (!parts.length) return null;
  return h(
    "div",
    { class: "wc-row" },
    h("div", { class: "wc-area" }, "Dataset"),
    h(
      "div",
      {},
      d.added.length || d.removed.length
        ? h(
            "p",
            { class: "warn-text small" },
            `The runs scored different cases (${d.common} in common). The totals aren't directly comparable; compare the common documents (toggle at the top).`,
          )
        : null,
      h("ul", { class: "plain" }, parts),
    ),
  );
}

function whatChanged(changes, labels) {
  const byArea = {};
  for (const item of changes.items) (byArea[item.area] ||= []).push(item);
  const rows = [
    codeBlock(changes.code),
    ...Object.entries(byArea).map(([area, items]) =>
      h(
        "div",
        { class: "wc-row" },
        h("div", { class: "wc-area" }, area),
        h(
          "ul",
          { class: "plain" },
          items.map((i) =>
            h(
              "li",
              { class: "wc-change" },
              h("span", { class: "wc-label" }, i.label),
              h("code", {}, shortValue(i.before)),
              h("span", { class: "arrow" }, "→"),
              h("code", {}, shortValue(i.after)),
              i.detail ? h("span", { class: "muted small" }, i.detail) : null,
            ),
          ),
        ),
      ),
    ),
    datasetBlock(changes.dataset, labels),
  ].filter(Boolean);
  return h(
    "section",
    { class: "card pad", id: "what-changed" },
    h("h2", {}, "What changed"),
    h(
      "p",
      { class: "lede" },
      `Everything that differs between ${labels.a} and ${labels.b}. A score change should be explained by one of these.`,
    ),
    rows,
    changes.unchanged.length
      ? h(
          "p",
          { class: "unchanged" },
          h("span", { class: "muted" }, "Unchanged: "),
          changes.unchanged.join(", "),
        )
      : null,
  );
}

function settingsDiff(data, a, b, labels) {
  const rows = data.consistency.filter((d) => shortValue(d.values[a]) !== shortValue(d.values[b]));
  return h(
    "section",
    { class: "card pad" },
    h("h2", {}, "What changed"),
    rows.length
      ? h(
          "ul",
          { class: "plain" },
          rows.map((d) =>
            h(
              "li",
              { class: "wc-change" },
              h("span", { class: "wc-label" }, d.key),
              h("code", {}, shortValue(d.values[a])),
              h("span", { class: "arrow" }, "→"),
              h("code", {}, shortValue(d.values[b])),
            ),
          ),
        )
      : h("p", { class: "muted" }, `${labels.a} and ${labels.b} used the same recorded settings.`),
  );
}

// ---- difference views ----

const GROUP_TITLES = {
  stages: "Pipeline steps",
  quality: "Text, structure and tables",
  links: "Links",
  judge: "Judge",
  routing: "Routing",
  operational: "Speed, tokens and cost",
  performance: "Speed (repeated parses)",
  cost: "Cost",
  tokens: "Tokens",
};
const GROUP_ORDER = Object.keys(GROUP_TITLES);

/** Before and after control strips, step aligned, with the change under each step. */
function stepCompare(colA, colB) {
  const sa = colA.strip || [];
  const sb = colB.strip || [];
  if (!sa.length && !sb.length) return null;
  const steps = (sa.length ? sa : sb).map((s, i) => ({ s, va: sa[i]?.value, vb: sb[i]?.value }));
  const cell = (v) =>
    h("span", {
      class: `patch tone-${patchTone(v)}`,
      style: v == null ? "" : `--density:${Math.round(Math.max(0.08, v) * 100)}%`,
      title: v == null ? "not scored" : pct(v),
    });
  const unscored = [
    [colA, sa],
    [colB, sb],
  ].filter(([, st]) => st.every((x) => x.value == null));
  return h(
    "section",
    { class: "card pad step-compare" },
    h(
      "div",
      { class: "section-head" },
      h("h2", {}, "Pipeline, step by step"),
      h("span", { class: "small muted" }, "Darker patch = higher score. Hatched = not scored."),
    ),
    unscored.map(([c]) =>
      h(
        "p",
        { class: "notice step-missing" },
        `${c.name} (${c.tier}) was scored before pipeline steps were recorded. `,
        h(
          "button",
          {
            class: "small",
            onclick: () =>
              startJob("POST", `/api/runs/${enc(c.run)}/rescore`, null, "Rescore started"),
          },
          "Rescore it",
        ),
        " (from saved outputs, no API calls), then reload.",
      ),
    ),
    h(
      "div",
      { class: "sc-grid" },
      h("span", { class: "sc-side" }, "Before"),
      steps.map((x) => cell(x.va)),
      h("span", { class: "sc-side" }, "After"),
      steps.map((x) => cell(x.vb)),
      h("span"),
      steps.map((x, i) => {
        const d = x.va != null && x.vb != null ? x.vb - x.va : null;
        const tone = d == null || Math.abs(d) < 0.02 ? "same" : d > 0 ? "better" : "worse";
        return h(
          "a",
          {
            class: `sc-step ${tone}`,
            href: runLink(colB.run) + `?tab=pipeline&tier=${enc(colB.tier)}`,
            title: `Open ${colB.name} at step ${i + 1}`,
          },
          h("span", { class: "sc-n" }, `${i + 1}. ${x.s.title.replace(/^\d+\.\s*/, "")}`),
          h(
            "span",
            { class: "sc-vals num" },
            x.va == null && x.vb == null
              ? h("span", { class: "faint" }, "not scored")
              : [
                  h("span", { class: "muted" }, x.va == null ? "–" : pct(x.va)),
                  " → ",
                  h("b", {}, x.vb == null ? "–" : pct(x.vb)),
                ],
          ),
          d == null || tone === "same"
            ? h("span", { class: "sc-d faint" }, d == null ? "" : "same")
            : h("span", { class: `sc-d delta-text ${tone}` }, fmtDelta("x", d)),
        );
      }),
    ),
  );
}

/** Every metric as Before | After | Change, with a bar that grows right when better. */
function diffTable(pr, filter, onFilter, recomputed) {
  const rows = pr.filter((r) => r.before != null || r.after != null);
  const visible = rows.filter((r) =>
    filter === "all"
      ? true
      : filter === "better"
        ? r.verdict === "better"
        : filter === "worse"
          ? r.verdict === "worse"
          : r.verdict === "better" || r.verdict === "worse",
  );
  const maxW = Math.max(...visible.map(weight), 1e-9);
  const groups = {};
  for (const r of visible) (groups[r.row.group || "metrics"] ||= []).push(r);
  const ordered = Object.keys(groups).sort(
    (x, y) => ((GROUP_ORDER.indexOf(x) + 99) % 99) - ((GROUP_ORDER.indexOf(y) + 99) % 99),
  );
  const count = (v) => rows.filter((r) => r.verdict === v).length;
  const bar = (r) => {
    if (r.verdict !== "better" && r.verdict !== "worse") return h("div", { class: "div-bar" });
    const w = Math.max(6, Math.sqrt(weight(r) / maxW) * 50);
    return h(
      "div",
      { class: "div-bar" },
      h("span", { class: `div-fill ${r.verdict}`, style: `width:${w}%` }),
    );
  };
  return h(
    "section",
    { class: "card pad diff" },
    h(
      "div",
      { class: "section-head" },
      h("h2", {}, "What moved"),
      seg(
        [
          ["changed", `Changed (${count("better") + count("worse")})`],
          ["worse", `Worse (${count("worse")})`],
          ["better", `Better (${count("better")})`],
          ["all", `All (${rows.length})`],
        ],
        filter,
        onFilter,
      ),
    ),
    recomputed
      ? h(
          "p",
          { class: "small muted" },
          "Per-page quality metrics (marked •) are averaged over the documents both runs scored. The rest are run totals.",
        )
      : null,
    visible.length
      ? h(
          "div",
          { class: "table-wrap" },
          h(
            "table",
            { class: "diff-table" },
            h(
              "thead",
              {},
              h(
                "tr",
                {},
                h("th", {}, "Metric"),
                h("th", { class: "num" }, "Before"),
                h("th", { class: "num" }, "After"),
                h("th", { class: "num" }, "Change"),
                h("th", { class: "bar-head" }, h("span", {}, "worse"), h("span", {}, "better")),
              ),
            ),
            ordered.map((g) =>
              h(
                "tbody",
                {},
                h("tr", { class: "group-row" }, h("td", { colspan: "5" }, GROUP_TITLES[g] || g)),
                groups[g]
                  .sort((x, y) => weight(y) - weight(x))
                  .map((r) => {
                    const u = rowSpec(r.row).unit;
                    const unit = ["ms", "usd", "tokens", "count"].includes(u) ? u : undefined;
                    return h(
                      "tr",
                      { class: `dt-${r.verdict}` },
                      h(
                        "td",
                        { title: r.row.description || "" },
                        r.row.label,
                        r.recomputed ? h("span", { class: "faint" }, " •") : null,
                        r.row.better === "lower"
                          ? h("small", { class: "muted" }, " lower is better")
                          : null,
                        maybeNoise(r) ? h("small", { class: "muted" }, " likely noise") : null,
                      ),
                      h("td", { class: "num muted" }, fmt(r.row.key, r.before, unit)),
                      h("td", { class: "num" }, h("b", {}, fmt(r.row.key, r.after, unit))),
                      h(
                        "td",
                        { class: `num delta-text ${r.verdict}` },
                        r.delta == null
                          ? "–"
                          : r.verdict === "same"
                            ? "same"
                            : fmtDelta(r.row.key, r.delta, unit),
                      ),
                      h("td", { class: "bar-cell" }, bar(r)),
                    );
                  }),
              ),
            ),
          ),
        )
      : h(
          "p",
          { class: "muted" },
          filter === "worse"
            ? "Nothing got worse."
            : filter === "better"
              ? "Nothing got better."
              : "Nothing changed beyond its tolerance.",
        ),
  );
}

/** One row per document unit both sides scored: each key metric's change at a glance. */
function perDocument(data, a, b, runIds, tiers, isClaims) {
  const metrics = data.unit_metrics.filter((m) =>
    data.units.some((u) => (u.values[m] || [])[a] != null && (u.values[m] || [])[b] != null),
  );
  const units = data.units.filter((u) =>
    metrics.some((m) => (u.values[m] || [])[a] != null && (u.values[m] || [])[b] != null),
  );
  if (!units.length) return null;
  const sOf = (m) =>
    m === "judge_issues"
      ? { better: "lower", unit: "count" }
      : isClaims
        ? { better: "higher", unit: "ratio" }
        : spec(m);
  const unitHref = (u) =>
    `#/compare/unit?ids=${enc(runIds.join(","))}&case=${enc(u.case)}&unit=${enc(u.unit)}&tiers=${enc(tiers)}`;
  const score = (u) =>
    metrics.reduce((n, m) => {
      const v = u.values[m] || [];
      return n + (v[a] != null && v[b] != null ? Math.abs(v[b] - v[a]) : 0);
    }, 0);
  return h(
    "section",
    { class: "card pad per-doc" },
    h(
      "div",
      { class: "section-head" },
      h("h2", {}, isClaims ? "By episode" : "By document"),
      h(
        "span",
        { class: "small muted" },
        "Biggest movers first. Open a row to see both outputs side by side.",
      ),
    ),
    h(
      "div",
      { class: "table-wrap" },
      h(
        "table",
        { class: "doc-diff" },
        h(
          "thead",
          {},
          h(
            "tr",
            {},
            h("th", {}, isClaims ? "Episode" : "Document · unit"),
            metrics.map((m) =>
              m === "judge_issues"
                ? h(
                    "th",
                    { class: "num", title: "Problems the LLM judge found (fewer is better)" },
                    "judge issues",
                  )
                : h("th", { class: "num", title: spec(m).description || "" }, spec(m).label),
            ),
          ),
        ),
        h(
          "tbody",
          {},
          units
            .sort((x, y) => score(y) - score(x))
            .map((u) =>
              h(
                "tr",
                { class: "clickable", onclick: () => (location.hash = unitHref(u)) },
                h(
                  "td",
                  {},
                  h("a", { href: unitHref(u) }, u.case),
                  u.unit ? h("span", { class: "muted" }, ` · ${u.unit}`) : null,
                ),
                metrics.map((m) => {
                  const v = u.values[m] || [];
                  if (v[a] == null || v[b] == null) return h("td", { class: "num faint" }, "–");
                  const vd = verdict(m, v[a], v[b], sOf(m));
                  const unit = m === "judge_issues" ? "count" : isClaims ? "ratio" : undefined;
                  return h(
                    "td",
                    {
                      class: `num cell-${vd}`,
                      title: `${fmt(m, v[a], unit)} → ${fmt(m, v[b], unit)}`,
                    },
                    h("span", { class: "cell-after" }, fmt(m, v[b], unit)),
                    vd === "better" || vd === "worse"
                      ? h(
                          "span",
                          { class: `cell-d delta-text ${vd}` },
                          fmtDelta(m, v[b] - v[a], unit),
                        )
                      : h("span", { class: "cell-d faint" }, "same"),
                  );
                }),
              ),
            ),
        ),
      ),
    ),
  );
}

// ---- page ----

async function viewCompare(params) {
  const ids = (params.get("ids") || selection.ids().join(",")).split(",").filter(Boolean);
  if (!ids.length) {
    mount(
      $app,
      h(
        "div",
        { class: "card pad empty-state" },
        h("h1", {}, "Compare runs"),
        h(
          "p",
          {},
          "Pick runs on the ",
          h("a", { href: "#/runs" }, "Runs"),
          " page with their checkboxes, then press Compare. Pick one run to compare its tiers with each other.",
        ),
      ),
    );
    return;
  }
  const scope = params.get("scope") || "all";
  const tiersParam = params.get("tiers") || "";
  const data = await get(
    `/api/compare?ids=${enc(ids.join(","))}&scope=${scope}&tiers=${enc(tiersParam)}`,
  );
  const isClaims = data.kind === "claims";
  const cols = data.columns;
  const [defA, defB] = defaultPair(cols);
  const clamp = (v, d) => (Number.isInteger(v) && v >= 0 && v < cols.length ? v : d);
  const a = clamp(Number.parseInt(params.get("a"), 10), defA);
  const b = clamp(Number.parseInt(params.get("b"), 10), defB);

  const go = (patch) => {
    const cur = {
      ids: ids.join(","),
      scope,
      tiers: tiersParam,
      a,
      b,
      docs: params.get("docs") || "",
      show: params.get("show") || "",
    };
    setHashParams("#/compare", { ...cur, ...patch });
  };
  const labels = {
    a: cols[a] ? "Before" : "",
    b: cols[b] ? "After" : "",
  };

  const header = h(
    "header",
    { class: "dash-head" },
    h("div", { class: "crumbs" }, h("a", { href: "#/runs" }, "Runs"), " / Compare"),
    h("h1", {}, "Compare runs"),
    h(
      "div",
      { class: "pair" },
      columnPicker("Before", cols, a, (i) => go({ a: i })),
      h(
        "button",
        {
          class: "ghost swap",
          title: "Swap before and after",
          "aria-label": "Swap before and after",
          onclick: () => go({ a: b, b: a }),
        },
        "⇄",
      ),
      columnPicker("After", cols, b, (i) => go({ b: i })),
      isClaims
        ? null
        : h(
            "div",
            { class: "scope" },
            seg(
              [
                ["all", "All cases"],
                ["verified", "Reviewed cases only"],
              ],
              scope,
              (s) => go({ scope: s }),
            ),
          ),
    ),
    h(
      "p",
      { class: "pair-meta muted small" },
      h("a", { href: runLink(cols[a].run) }, cols[a].name),
      cols[a].tier ? ` (${cols[a].tier})` : "",
      " vs ",
      h("a", { href: runLink(cols[b].run) }, cols[b].name),
      cols[b].tier ? ` (${cols[b].tier})` : "",
      isClaims
        ? "."
        : scope === "verified"
          ? ". Quality metrics count only cases whose expected output has been reviewed."
          : ". Includes cases with draft expected output.",
    ),
    data.suite === "dreaming"
      ? h(
          "p",
          { class: "pair-meta muted small" },
          h("b", {}, "Before: "),
          h("code", {}, cols[a].description || "defaults"),
          " · ",
          h("b", {}, "After: "),
          h("code", {}, cols[b].description || "defaults"),
        )
      : null,
  );

  if (a === b) {
    mount(
      $app,
      header,
      h(
        "div",
        { class: "card pad empty-state" },
        cols.length < 2
          ? [
              h("h2", {}, "Only one column to compare"),
              h(
                "p",
                {},
                "This run has a single tier. Go back to Runs and select a second run to compare against.",
              ),
            ]
          : [
              h("h2", {}, "Pick two different columns"),
              h("p", {}, "Before and After are the same. Choose another run or tier for one side."),
            ],
      ),
    );
    return;
  }

  // ---- which documents each side scored ----
  const casesA = new Set(cols[a].cases || []);
  const casesB = new Set(cols[b].cases || []);
  const common = [...casesA].filter((c) => casesB.has(c));
  const onlyA = [...casesA].filter((c) => !casesB.has(c));
  const onlyB = [...casesB].filter((c) => !casesA.has(c));
  const setsDiffer = !isClaims && (onlyA.length > 0 || onlyB.length > 0);
  const docs = setsDiffer ? params.get("docs") || "common" : "all";

  // In "common documents" mode, per-unit metrics are re-averaged over the units both
  // sides scored, so a document only one side has can't move the totals.
  const pr = pairRows(data, a, b).map((r) => {
    if (docs !== "common" || !data.unit_metrics.includes(r.row.key)) return r;
    const both = data.units
      .filter((u) => casesA.has(u.case) && casesB.has(u.case))
      .map((u) => u.values[r.row.key] || [])
      .filter((v) => v[a] != null && v[b] != null);
    if (!both.length) return { ...r, before: null, after: null, delta: null, verdict: "n/a" };
    const before = both.reduce((n, v) => n + v[a], 0) / both.length;
    const after = both.reduce((n, v) => n + v[b], 0) / both.length;
    return {
      ...r,
      before,
      after,
      delta: after - before,
      verdict: verdict(r.row.key, before, after, rowSpec(r.row)),
      recomputed: true,
    };
  });
  const sampled = data.units.filter((u) =>
    Object.values(u.values).some((v) => v[a] != null && v[b] != null),
  ).length;
  const improved = pr.filter((r) => r.verdict === "better").sort((x, y) => weight(y) - weight(x));
  const worse = pr.filter((r) => r.verdict === "worse").sort((x, y) => weight(y) - weight(x));
  const same = pr.filter((r) => r.verdict === "same");
  const sentence = verdictSentence(improved, worse, labels);
  const overall = isClaims
    ? null
    : (() => {
        const metricsOf = (side) =>
          Object.fromEntries(pr.map((r) => [r.row.key, side === "a" ? r.before : r.after]));
        const before = overallScore(metricsOf("a"))?.value ?? null;
        const after = overallScore(metricsOf("b"))?.value ?? null;
        return before == null || after == null ? null : { before, after, d: after - before };
      })();

  const docsBanner = setsDiffer
    ? h(
        "section",
        { class: "notice warn docs-banner" },
        h(
          "div",
          {},
          h("b", {}, "These runs scored different documents. "),
          `Before: ${casesA.size}, After: ${casesB.size}, ${common.length} in common.`,
          onlyA.length ? h("div", { class: "small" }, "Only in Before: ", onlyA.join(", ")) : null,
          onlyB.length ? h("div", { class: "small" }, "Only in After: ", onlyB.join(", ")) : null,
        ),
        seg(
          [
            ["common", `Compare the ${common.length} common`],
            ["all", "Compare everything"],
          ],
          docs,
          (d) => go({ docs: d }),
        ),
      )
    : null;

  const verdictLine = h(
    "section",
    { class: `verdict-line ${sentence.tone}`, role: "status" },
    h("h2", {}, sentence.title),
    overall
      ? h(
          "span",
          { class: "vl-overall" },
          "Overall ",
          h("span", { class: "muted num" }, pct(overall.before)),
          " → ",
          h("b", { class: "num" }, pct(overall.after)),
          " ",
          h(
            "span",
            {
              class: `delta-text ${overall.d > 0.005 ? "better" : overall.d < -0.005 ? "worse" : "same"}`,
            },
            fmtDelta("x", overall.d),
          ),
        )
      : null,
    h(
      "span",
      { class: "vl-counts" },
      h("b", { class: "good-text" }, `${improved.length} better`),
      h("b", { class: "bad-text" }, `${worse.length} worse`),
      h("span", { class: "muted" }, `${same.length} same`),
    ),
    sampled < SMALL_SAMPLE
      ? h(
          "p",
          { class: "small muted" },
          `Based on ${sampled} scored unit${sampled === 1 ? "" : "s"}: one document can swing an average.`,
          [...improved, ...worse].some(maybeNoise)
            ? ` Judge moves under ${JUDGE_NOISE} are within its normal variation.`
            : "",
        )
      : null,
  );

  const changesHost = h(
    "div",
    { class: "changes-host" },
    h("div", { class: "card pad muted" }, "Loading what changed…"),
  );
  const runIds = [...new Set([cols[a].run, cols[b].run])];
  const commentsHost = h("div");
  const filter = params.get("show") || "changed";

  const allMetrics = h(
    "details",
    { class: "card pad all-metrics" },
    h("summary", {}, h("h2", {}, "Every column, every metric")),
    h(
      "p",
      { class: "lede" },
      `Each column is compared with the first one (${cols[0].label}), over all documents.`,
    ),
    metricRowsTable(
      cols,
      (i, k) => data.rows.find((r) => r.key === k).values[i],
      data.rows.map((r) => r.key),
      { grouped: !isClaims },
    ),
  );

  mount(
    $app,
    h(
      "div",
      { class: "dashboard compare2" },
      header,
      docsBanner,
      verdictLine,
      isClaims ? null : stepCompare(cols[a], cols[b]),
      diffTable(pr, filter, (f) => go({ show: f }), docs === "common"),
      perDocument(
        data,
        a,
        b,
        runIds,
        [cols[a].tier, cols[b].tier].filter(Boolean).join(","),
        isClaims,
      ),
      changesHost,
      allMetrics,
      commentsHost,
    ),
  );

  // slower parts: git history and comments
  if (isClaims) {
    mount(changesHost, settingsDiff(data, a, b, labels));
  } else {
    get(
      `/api/compare/changes?a_run=${enc(cols[a].run)}&a_tier=${enc(cols[a].tier)}&b_run=${enc(cols[b].run)}&b_tier=${enc(cols[b].tier)}`,
    )
      .then((c) => mount(changesHost, whatChanged(c, labels)))
      .catch((e) =>
        mount(
          changesHost,
          h("div", { class: "card pad bad-text" }, `Couldn't load what changed: ${e.message}`),
        ),
      );
  }
  Promise.all(runIds.map((id) => get(`/api/runs/${enc(id)}`)))
    .then((details) => {
      const total = details.reduce((n, d) => n + d.comments.length, 0);
      mount(
        commentsHost,
        h(
          "details",
          { class: "card pad" },
          h("summary", {}, h("h2", {}, "Comments", h("span", { class: "count" }, String(total)))),
          details.map((d) =>
            h(
              "div",
              { class: "comment-run" },
              h(
                "div",
                { class: "small muted" },
                h("a", { href: runLink(d.record.id) }, d.record.name),
              ),
              commentsPanel({
                runId: d.record.id,
                comments: d.comments,
                target: null,
                tiers: d.record.tiers,
                linkFor: (t) =>
                  t.case && t.unit
                    ? runLink(d.record.id, `/unit/${enc(t.case)}/${enc(t.unit)}`)
                    : runLink(d.record.id),
              }),
            ),
          ),
        ),
      );
    })
    .catch(() => {});
}
