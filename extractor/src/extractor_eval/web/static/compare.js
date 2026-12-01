// Compare dashboard: pick a "before" and an "after" column (run × tier) and see what
// improved, what got worse, what changed between them, and which cases moved most.
// Uses helpers from app.js (h, get, fmt, fmtDelta, spec, verdict, seg, ...).

"use strict";

/* global h, get, overallScore, enc, fmt, fmtDelta, spec, verdict, seg, setHashParams, metricRowsTable,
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

function deltaChip(key, r, unitOverride) {
  const cls = r.verdict === "better" ? "good" : r.verdict === "worse" ? "bad" : "flat";
  const arrow = r.verdict === "better" ? "▲" : r.verdict === "worse" ? "▼" : "";
  const text =
    r.delta == null
      ? "no data"
      : r.verdict === "same"
        ? "no change"
        : fmtDelta(key, r.delta, unitOverride);
  return h(
    "span",
    { class: `delta-chip ${cls}` },
    arrow ? h("span", { "aria-hidden": "true" }, arrow + " ") : null,
    text,
  );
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

/** The run overview's overall score, for both sides, as a dashboard row. */
function overallRow(data, a, b) {
  const metricsOf = (i) => Object.fromEntries(data.rows.map((r) => [r.key, r.values[i]]));
  const before = overallScore(metricsOf(a))?.value ?? null;
  const after = overallScore(metricsOf(b))?.value ?? null;
  if (before == null && after == null) return null;
  const s = { better: "higher", unit: "ratio" };
  return {
    row: {
      key: "overall_score",
      label: "Overall score",
      better: "higher",
      unit: "ratio",
      description: "Average of the quality metrics each run measured (judge counted as score / 5)",
    },
    before,
    after,
    verdict: verdict("overall_score", before, after, s),
    delta: before != null && after != null ? after - before : null,
    overall: true,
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

function scorecard(r, isClaims) {
  const key = r.row.key;
  const unit = isClaims ? rowSpec(r.row).unit : undefined;
  return h(
    "div",
    {
      class: `scorecard ${r.verdict}${r.overall ? " overall" : ""}`,
      title: r.row.description || "",
    },
    h(
      "div",
      { class: "sc-label" },
      r.row.label,
      r.row.better === "lower" ? h("span", { class: "sc-hint" }, "lower is better") : null,
    ),
    h("div", { class: "sc-value" }, fmt(key, r.after, unit)),
    h(
      "div",
      { class: "sc-foot" },
      deltaChip(key, r, unit),
      h("span", { class: "muted" }, ` was ${fmt(key, r.before, unit)}`),
    ),
  );
}

function changeList(title, tone, list, isClaims, emptyText, onPick, pickable) {
  return h(
    "section",
    { class: `card pad change-col ${tone}` },
    h(
      "h2",
      {},
      title,
      h(
        "span",
        {
          class: "count",
          title: "Changes beyond tolerance; likely-noise judge changes are listed but not counted",
        },
        String(list.filter((r) => !maybeNoise(r)).length),
      ),
    ),
    list.length
      ? h(
          "ul",
          { class: "metric-list" },
          list.map((r) => {
            const unit = isClaims ? rowSpec(r.row).unit : undefined;
            const canPick = pickable.includes(r.row.key);
            return h(
              "li",
              canPick
                ? {
                    class: "pickable",
                    tabindex: "0",
                    title: "Show which cases moved on this metric",
                    onclick: () => onPick(r.row.key),
                    onkeydown: (e) => (e.key === "Enter" || e.key === " ") && onPick(r.row.key),
                  }
                : {},
              h(
                "div",
                { class: "ml-name" },
                h("span", { title: r.row.description || "" }, r.row.label),
                isClaims ? null : h("span", { class: "ml-group" }, spec(r.row.key).group),
              ),
              h(
                "div",
                { class: "ml-values" },
                h("span", { class: "muted" }, fmt(r.row.key, r.before, unit)),
                h("span", { class: "arrow", "aria-label": "to" }, "→"),
                h("b", {}, fmt(r.row.key, r.after, unit)),
                deltaChip(r.row.key, r, unit),
                maybeNoise(r)
                  ? h(
                      "span",
                      {
                        class: "noise-tag",
                        title: `Judge averages move by up to ~${JUDGE_NOISE} between identical runs`,
                      },
                      "may be noise",
                    )
                  : null,
              ),
            );
          }),
        )
      : h("p", { class: "muted" }, emptyText),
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
            `The runs scored different cases (${d.common} in common). The totals aren't directly comparable; use the per-case table below.`,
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

// ---- per-case movers ----

/** The unit metric on which the most cases changed beyond tolerance. */
function busiestMetric(data, a, b) {
  let best = data.unit_metrics[0];
  let bestCount = 0;
  for (const m of data.unit_metrics) {
    const s = data.kind === "claims" ? { better: "higher", unit: "ratio" } : spec(m);
    const count = data.units.filter((u) => {
      const v = verdict(m, (u.values[m] || [])[a], (u.values[m] || [])[b], s);
      return v === "better" || v === "worse";
    }).length;
    if (count > bestCount) [best, bestCount] = [m, count];
  }
  return best;
}

function movers(data, a, b, metric, onMetric, ids, tiers) {
  const isClaims = data.kind === "claims";
  const s = isClaims ? { better: "higher", unit: "ratio" } : spec(metric);
  const list = data.units
    .map((u) => {
      const vals = u.values[metric] || [];
      const before = vals[a];
      const after = vals[b];
      return {
        u,
        before,
        after,
        delta: before != null && after != null ? after - before : null,
        verdict: verdict(metric, before, after, s),
      };
    })
    .filter((m) => m.before != null || m.after != null);
  const changed = list.filter((m) => m.verdict === "better" || m.verdict === "worse");
  changed.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta));
  const same = list.length - changed.length;
  const maxAbs = Math.max(...changed.map((m) => Math.abs(m.delta)), 1e-9);
  const unitHref = (u) =>
    `#/compare/unit?ids=${enc(ids.join(","))}&case=${enc(u.case)}&unit=${enc(u.unit)}&tiers=${enc(tiers)}`;

  return h(
    "section",
    { class: "card pad", id: "cases-moved" },
    h(
      "div",
      { class: "section-head" },
      h("h2", {}, isClaims ? "Episodes that moved" : "Cases that moved"),
      isClaims
        ? null
        : h(
            "label",
            { class: "inline-field" },
            "Metric ",
            h(
              "select",
              { onchange: (e) => onMetric(e.target.value) },
              data.unit_metrics.map((m) =>
                h("option", { value: m, selected: m === metric }, spec(m).label),
              ),
            ),
          ),
    ),
    h(
      "p",
      { class: "lede" },
      changed.length
        ? `${changed.length} of ${list.length} changed beyond tolerance; ${same} stayed the same. Open one to see both outputs side by side.`
        : `All ${list.length} stayed within tolerance on this metric.`,
    ),
    changed.length
      ? h(
          "div",
          { class: "table-wrap" },
          h(
            "table",
            { class: "movers" },
            h(
              "thead",
              {},
              h(
                "tr",
                {},
                h("th", {}, isClaims ? "Episode" : "Case · unit"),
                h("th", { class: "num" }, "Before"),
                h("th", { class: "num" }, "After"),
                h("th", { class: "bar-col" }, "Change"),
              ),
            ),
            h(
              "tbody",
              {},
              changed.map((m) =>
                h(
                  "tr",
                  { class: "clickable", onclick: () => (location.hash = unitHref(m.u)) },
                  h(
                    "td",
                    {},
                    h("a", { href: unitHref(m.u) }, m.u.case),
                    m.u.unit ? h("span", { class: "muted" }, ` · ${m.u.unit}`) : null,
                  ),
                  h(
                    "td",
                    { class: "num muted" },
                    fmt(metric, m.before, isClaims ? "ratio" : undefined),
                  ),
                  h("td", { class: "num" }, fmt(metric, m.after, isClaims ? "ratio" : undefined)),
                  h(
                    "td",
                    { class: "bar-col" },
                    h(
                      "div",
                      { class: `dbar ${m.verdict}` },
                      h("span", {
                        style: `width:${Math.max(4, (Math.abs(m.delta) / maxAbs) * 100)}%`,
                      }),
                    ),
                    h(
                      "span",
                      { class: `delta-text ${m.verdict}` },
                      fmtDelta(metric, m.delta, isClaims ? "ratio" : undefined),
                    ),
                  ),
                ),
              ),
            ),
          ),
        )
      : null,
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
  let metric = params.get("metric");
  if (!data.unit_metrics.includes(metric)) metric = busiestMetric(data, a, b);

  const go = (patch) => {
    const cur = { ids: ids.join(","), scope, tiers: tiersParam, a, b, metric, focus: "" };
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
      scope === "verified"
        ? ". Quality metrics count only cases whose expected output has been reviewed."
        : ". Includes cases with draft expected output.",
    ),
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

  const pr = pairRows(data, a, b);
  const sampled = data.units.filter((u) =>
    Object.values(u.values).some((v) => v[a] != null && v[b] != null),
  ).length;
  const improved = pr.filter((r) => r.verdict === "better").sort((x, y) => weight(y) - weight(x));
  const worse = pr.filter((r) => r.verdict === "worse").sort((x, y) => weight(y) - weight(x));
  const sentence = verdictSentence(improved, worse, labels);
  const pickMetric = (m) => go({ metric: m, focus: "cases" });
  const headline = isClaims
    ? pr.slice(0, 6)
    : [
        overallRow(data, a, b),
        ...pr.filter((r) => r.row.headline && (r.before != null || r.after != null)),
      ].filter(Boolean);

  const verdictCard = h(
    "section",
    { class: `verdict-banner ${sentence.tone}`, role: "status" },
    h("div", { class: "vb-title" }, sentence.title),
    h("div", { class: "vb-text" }, sentence.text),
    h(
      "div",
      { class: "vb-counts" },
      h("span", { class: "good" }, `${improved.filter((r) => !maybeNoise(r)).length} improved`),
      h("span", { class: "bad" }, `${worse.filter((r) => !maybeNoise(r)).length} worse`),
      [...improved, ...worse].some(maybeNoise)
        ? h(
            "span",
            { class: "flat" },
            `${[...improved, ...worse].filter(maybeNoise).length} likely noise`,
          )
        : null,
      h("span", { class: "flat" }, `${pr.filter((r) => r.verdict === "same").length} unchanged`),
      sampled < SMALL_SAMPLE
        ? h(
            "span",
            { class: "sample-note" },
            `Based on ${sampled} scored unit${sampled === 1 ? "" : "s"}: one case can swing an average, so rerun or add cases to confirm.`,
          )
        : null,
      h(
        "a",
        {
          href: "#what-changed",
          class: "small",
          onclick: (e) => {
            e.preventDefault();
            document.getElementById("what-changed")?.scrollIntoView({ behavior: "smooth" });
          },
        },
        "See what changed",
      ),
    ),
  );

  const changesHost = h(
    "div",
    { class: "changes-host" },
    h("div", { class: "card pad muted" }, "Loading what changed…"),
  );

  const allMetrics = h(
    "details",
    { class: "card pad all-metrics" },
    h("summary", {}, h("h2", {}, "All metrics, every column")),
    h(
      "p",
      { class: "lede" },
      `Each column is compared with the first one (${cols[0].label}). Hover a metric name for its definition.`,
    ),
    isClaims
      ? h(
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
                h("th", {}, "Metric"),
                cols.map((c) => h("th", { class: "num" }, c.label)),
              ),
            ),
            h(
              "tbody",
              {},
              data.rows.map((r) =>
                h(
                  "tr",
                  {},
                  h("td", { title: r.description }, r.label),
                  r.values.map((v, i) =>
                    metricCell(r.key, v, r.values[0], i === 0, rowSpec(r), rowSpec(r).unit),
                  ),
                ),
              ),
            ),
          ),
        )
      : metricRowsTable(
          cols,
          (i, k) => data.rows.find((r) => r.key === k).values[i],
          data.rows.map((r) => r.key),
          { grouped: true },
        ),
  );

  const runIds = [...new Set([cols[a].run, cols[b].run])];
  const commentsHost = h("div");

  mount(
    $app,
    h(
      "div",
      { class: "dashboard" },
      header,
      verdictCard,
      headline.length
        ? h(
            "section",
            { class: "scorecards", "aria-label": "Headline metrics" },
            headline.map((r) => scorecard(r, isClaims)),
          )
        : null,
      h(
        "div",
        { class: "two-col changes" },
        changeList(
          "Improved",
          "good",
          improved,
          isClaims,
          "Nothing improved beyond its tolerance.",
          pickMetric,
          data.unit_metrics,
        ),
        changeList(
          "Got worse",
          "bad",
          worse,
          isClaims,
          "Nothing got worse.",
          pickMetric,
          data.unit_metrics,
        ),
      ),
      changesHost,
      movers(
        data,
        a,
        b,
        metric,
        (m) => {
          go({ metric: m });
        },
        runIds,
        [cols[a].tier, cols[b].tier].filter(Boolean).join(","),
      ),
      allMetrics,
      commentsHost,
    ),
  );

  if (params.get("focus") === "cases")
    document.getElementById("cases-moved")?.scrollIntoView({ block: "start" });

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
