"use strict";

/* What the LLM judge found wrong, per session and per run. Shared by the
 * dreaming and claims-suite views. Uses h/badge/mount from app.js. */

/** Problem kinds, in the order they're shown. */
const JUDGE_PROBLEMS = [
  { kind: "unsupported", label: "Unsupported", meaning: "not in the conversation", tone: "bad" },
  { kind: "noise", label: "Noise", meaning: "shouldn't be stored", tone: "warn" },
  { kind: "compound", label: "Compound", meaning: "merges several facts", tone: "warn" },
  { kind: "partial", label: "Partial", meaning: "vaguer or incomplete", tone: "warn" },
  { kind: "missed", label: "Missed", meaning: "never extracted", tone: "bad" },
  { kind: "invalid", label: "Invalid entity", meaning: "relationship is wrong", tone: "bad" },
];
const JUDGE_PROBLEM = Object.fromEntries(JUDGE_PROBLEMS.map((p) => [p.kind, p]));
const COVERING = new Set(["matches", "compound", "partial"]);

const tripleText = (x) => (x ? `${x.subject} → ${x.predicate} → ${x.object}` : "(missing triple)");

/**
 * Findings for one result row: `state` is "off" (no judge), "error",
 * "nothing" (extractor returned nothing; every expected claim is missed) or
 * "judged". Problems and good items carry display text, never indices.
 */
function judgeFindings(e, r) {
  const judge = r?.judge;
  const expected = e?.expected?.claims || [];
  const claims = r?.result?.claims || [];
  const entities = r?.result?.entityRelationships || [];
  const expText = (i) => expected[i]?.content ?? `(expected #${i})`;
  const out = { state: "judged", problems: [], good: [], summary: "", error: null };
  if (!judge) return { ...out, state: "off" };
  if (judge.error || !judge.verdict)
    return { ...out, state: "error", error: judge.error || "No verdict." };
  const v = judge.verdict;
  out.summary = v.summary || "";
  if (judge.synthetic) out.state = "nothing";
  const covered = new Set();
  for (const c of v.claims || []) {
    const text = claims[c.index]?.content ?? `(claim #${c.index})`;
    const item = {
      kind: c.label,
      text,
      reason: c.reason,
      expected: (c.expected || []).map(expText),
    };
    if (COVERING.has(c.label)) for (const i of c.expected || []) covered.add(i);
    if (JUDGE_PROBLEM[c.label]) out.problems.push(item);
    else out.good.push(item);
  }
  expected.forEach((x, i) => {
    if (!covered.has(i))
      out.problems.push({ kind: "missed", text: x.content, reason: null, expected: [] });
  });
  for (const x of v.entities || []) {
    const item = {
      kind: x.label,
      text: tripleText(entities[x.index]),
      reason: x.reason,
      expected: [],
      entity: true,
    };
    if (x.label === "invalid") out.problems.push(item);
    else out.good.push(item);
  }
  const order = Object.fromEntries(JUDGE_PROBLEMS.map((p, i) => [p.kind, i]));
  out.problems.sort((a, b) => order[a.kind] - order[b.kind]);
  return out;
}

/** Problems a row has, or null when it can't be counted (judge off or failed). */
function judgeIssueCount(e, r) {
  const f = judgeFindings(e, r);
  return f.state === "off" || f.state === "error" ? null : f.problems.length;
}

function problemItem(p, extra) {
  return h(
    "li",
    { class: `jf-item jf-${p.kind}` },
    h("div", { class: "jf-line" }, extra, h("span", { class: "jf-text" }, p.text)),
    p.reason ? h("blockquote", { class: "jf-reason" }, p.reason) : null,
    p.expected.length
      ? h(
          "div",
          { class: "jf-expected small" },
          h(
            "span",
            { class: "muted" },
            p.kind === "compound"
              ? "Merges expected: "
              : p.kind === "partial"
                ? "Only partly covers: "
                : "Covers: ",
          ),
          p.expected.length > 1
            ? h(
                "ul",
                { class: "plain" },
                p.expected.map((x) => h("li", {}, x)),
              )
            : p.expected[0],
        )
      : null,
  );
}

function kindHead(kind, n) {
  const k = JUDGE_PROBLEM[kind];
  return h(
    "div",
    { class: "jf-group-head" },
    badge(`${k.label} · ${n}`, k.tone),
    h("span", { class: "muted small" }, k.meaning),
  );
}

/** The findings card body for one result row. */
function judgeFindingsBody(e, r) {
  const f = judgeFindings(e, r);
  if (f.state === "off")
    return h(
      "p",
      { class: "muted small" },
      "The judge was off for this run, so claims weren't checked. Turn on LLM judge in the run form to see what's wrong.",
    );
  if (f.state === "error")
    return h("div", { class: "notice" }, h("b", {}, "The judge failed: "), f.error);
  const groups = JUDGE_PROBLEMS.map((k) => [
    k.kind,
    f.problems.filter((p) => p.kind === k.kind),
  ]).filter(([, items]) => items.length);
  const goodClaims = f.good.filter((g) => !g.entity);
  const goodEntities = f.good.filter((g) => g.entity);
  return h(
    "div",
    { class: "jf" },
    f.state === "nothing"
      ? h(
          "p",
          { class: "warn-text small" },
          "The extractor returned nothing, so there was nothing to judge.",
        )
      : null,
    f.summary && f.state !== "nothing" ? h("p", { class: "jf-summary" }, f.summary) : null,
    groups.length
      ? groups.map(([kind, items]) =>
          h(
            "section",
            { class: "jf-group" },
            kindHead(kind, items.length),
            h(
              "ul",
              { class: "plain jf-list" },
              items.map((p) => problemItem(p)),
            ),
          ),
        )
      : h("p", { class: "jf-ok" }, "✓ No problems found"),
    f.good.length
      ? h(
          "details",
          { class: "more jf-good" },
          h("summary", {}, `Looks right · ${f.good.length}`),
          h(
            "ul",
            { class: "plain jf-list" },
            [...goodClaims, ...goodEntities].map((g) =>
              problemItem(g, [
                badge(
                  g.kind === "valid_extra"
                    ? "correct but not in the fixture"
                    : g.entity
                      ? "entity matches"
                      : "matches",
                  g.kind === "valid_extra" ? "info" : "good",
                ),
                " ",
              ]),
            ),
          ),
        )
      : null,
  );
}

/** "Judge findings" card for a session: one block per repeat. */
function judgeFindingsCard(e, results) {
  const rows = results.length ? results : [null];
  return h(
    "section",
    { class: "card pad jf-card" },
    h(
      "div",
      { class: "section-head" },
      h("h3", {}, "Judge findings"),
      h(
        "span",
        { class: "muted small" },
        "Problems first. The judge compares each extracted claim with the expected ones.",
      ),
    ),
    rows.map((r) =>
      rows.length > 1
        ? h(
            "div",
            { class: "jf-run" },
            h("h4", {}, `Run ${r?.run ?? "?"}`),
            judgeFindingsBody(e, r),
          )
        : judgeFindingsBody(e, r),
    ),
  );
}

/** Run-level card: counts per problem kind (filter chips) and every problem across sessions. */
function judgeRunFindings(data, sessionHref) {
  const all = [];
  let judged = 0;
  let errors = 0;
  let off = 0;
  for (const r of data.results || []) {
    const e = data.episodes?.[r.episodeId];
    const f = judgeFindings(e, r);
    if (f.state === "off") off++;
    else if (f.state === "error") errors++;
    else judged++;
    for (const p of f.problems) all.push({ ...p, session: r.episodeId, run: r.run });
  }
  const body = h("div", {});
  const multiRun = (data.runs || 1) > 1;
  let pick = null;
  const draw = () => {
    const counts = Object.fromEntries(
      JUDGE_PROBLEMS.map((k) => [k.kind, all.filter((p) => p.kind === k.kind).length]),
    );
    const shown = pick ? all.filter((p) => p.kind === pick) : all;
    mount(
      body,
      h(
        "div",
        { class: "chips jf-chips", role: "group", "aria-label": "Filter by problem" },
        h(
          "button",
          {
            class: "chip" + (pick ? "" : " on"),
            "aria-pressed": String(!pick),
            onclick: () => ((pick = null), draw()),
          },
          `All problems · ${all.length}`,
        ),
        JUDGE_PROBLEMS.map((k) =>
          h(
            "button",
            {
              class: `chip jf-chip-${k.tone}` + (pick === k.kind ? " on" : ""),
              "aria-pressed": String(pick === k.kind),
              disabled: !counts[k.kind],
              title: k.meaning,
              onclick: () => ((pick = pick === k.kind ? null : k.kind), draw()),
            },
            `${k.label} · ${counts[k.kind]}`,
          ),
        ),
      ),
      shown.length
        ? h(
            "div",
            { class: "table-wrap jf-table" },
            h(
              "table",
              {},
              h(
                "thead",
                {},
                h(
                  "tr",
                  {},
                  h("th", {}, "Session"),
                  h("th", {}, "Problem"),
                  h("th", {}, "Claim / entity"),
                  h("th", {}, "Judge's reason"),
                ),
              ),
              h(
                "tbody",
                {},
                shown.map((p) =>
                  h(
                    "tr",
                    {},
                    h(
                      "td",
                      { class: "nowrap" },
                      h("a", { href: sessionHref(p.session) }, p.session),
                      multiRun ? h("div", { class: "small muted" }, `run ${p.run}`) : null,
                    ),
                    h(
                      "td",
                      { class: "nowrap" },
                      badge(JUDGE_PROBLEM[p.kind].label, JUDGE_PROBLEM[p.kind].tone),
                    ),
                    h(
                      "td",
                      {},
                      p.text,
                      p.expected.length
                        ? h(
                            "div",
                            { class: "small muted" },
                            (p.kind === "compound" ? "merges: " : "expected: ") +
                              p.expected.join(" · "),
                          )
                        : null,
                    ),
                    h(
                      "td",
                      { class: "small" },
                      p.reason || h("span", { class: "muted" }, "no claim covers it"),
                    ),
                  ),
                ),
              ),
            ),
          )
        : h("p", { class: "jf-ok" }, judged ? "✓ No problems found" : "Nothing was judged."),
    );
  };
  draw();
  const notes = [
    `${judged} judged`,
    errors ? `${errors} judge error${errors === 1 ? "" : "s"}` : null,
    off ? `${off} without judge` : null,
  ].filter(Boolean);
  return h(
    "section",
    { class: "card pad", style: "margin-top:14px" },
    h(
      "div",
      { class: "section-head" },
      h("h3", {}, "Judge findings"),
      h("span", { class: "muted small" }, notes.join(" · ")),
    ),
    judged || errors
      ? body
      : h(
          "p",
          { class: "muted small" },
          "The judge was off for this run. Turn on LLM judge in the run form to see what the extractor got wrong.",
        ),
  );
}
