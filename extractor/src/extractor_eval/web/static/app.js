"use strict";

/* extractor-eval results UI. Plain DOM, no build step, no external libraries.
 * Every piece of run data is inserted as text (never innerHTML) except Markdown
 * rendered by the server with raw HTML disabled. */

const $app = document.getElementById("app");
let CATALOG = {};
let CATALOG_LIST = [];

// ---------- utilities ----------

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "style") el.style.cssText = v;
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const local = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem("xe:" + key);
      return v == null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem("xe:" + key, JSON.stringify(value));
    } catch {
      /* storage unavailable: per-viewer convenience only */
    }
  },
};

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = res.statusText;
    try {
      msg = (await res.json()).detail || msg;
    } catch {
      /* not JSON */
    }
    throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
  }
  return res.json();
}
const get = (p) => api("GET", p);

function toast(message, isError) {
  const el = h("div", { class: "toast" + (isError ? " error" : ""), role: "status" }, message);
  document.body.append(el);
  setTimeout(() => el.remove(), isError ? 5000 : 2200);
}

async function attempt(fn, okMessage) {
  try {
    const out = await fn();
    if (okMessage) toast(okMessage);
    return out;
  } catch (e) {
    toast(e.message, true);
    throw e;
  }
}

const enc = encodeURIComponent;
const runLink = (id, rest = "") => `#/run/${enc(id)}${rest}`;

function fmtDate(iso) {
  if (!iso) return "–";
  const d = new Date(iso);
  return isNaN(d) ? iso : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function spec(key) {
  return CATALOG[key] || { key, label: key, better: "none", unit: "ratio", group: "other" };
}

function fmt(key, v, unitOverride) {
  if (v == null || Number.isNaN(v)) return "–";
  if (typeof v === "boolean") return v ? "yes" : "no";
  const unit = unitOverride || spec(key).unit;
  if (unit === "seconds") return v.toFixed(2) + "s";
  if (unit === "usd") return "$" + v.toFixed(4);
  if (unit === "tokens") return Math.round(v).toLocaleString();
  if (unit === "count") return Number.isInteger(v) ? v.toLocaleString() : v.toFixed(1);
  if (unit === "score5") return v.toFixed(2);
  if (unit === "ms") return Math.round(v) + "ms";
  return pct(v);
}

/** Ratios read as percentages: 0.875 -> "87.5%", 1 -> "100%". */
function pct(v) {
  const p = v * 100;
  return (Math.abs(p - Math.round(p)) < 0.05 ? Math.round(p) : p.toFixed(1)) + "%";
}

/** A signed change in the metric's unit; ratios as percentage points. */
function fmtDelta(key, d, unitOverride) {
  if (d == null || Number.isNaN(d)) return "–";
  const unit = unitOverride || spec(key).unit;
  const sign = d > 0 ? "+" : d < 0 ? "−" : "±";
  const a = Math.abs(d);
  if (unit === "ratio" || unit === "flag") {
    const p = a * 100;
    return sign + (Math.abs(p - Math.round(p)) < 0.05 ? Math.round(p) : p.toFixed(1)) + " pts";
  }
  return sign + fmt(key, a, unitOverride);
}

/** Client-side verdict for unit-level cells (summary rows use the server's). */
function verdict(key, base, other, specOverride) {
  if (base == null || other == null) return "n/a";
  const s = specOverride || spec(key);
  if (s.better === "none") return "same";
  const d = other - base;
  const tol = { ratio: 0.02, score5: 0.1, flag: 0.02 }[s.unit];
  const significant =
    tol != null ? Math.abs(d) > tol : Math.abs(d) > 0.25 * Math.max(Math.abs(base), 1e-9);
  if (!significant) return "same";
  return d > 0 === (s.better === "higher") ? "better" : "worse";
}

function metricCell(key, value, base, isBase, specOverride, unitOverride) {
  const v = isBase ? "same" : verdict(key, base, value, specOverride);
  const cls = "num" + (v === "better" ? " better" : v === "worse" ? " worse" : "");
  const delta =
    !isBase && value != null && base != null && v !== "same"
      ? h("span", { class: "delta" }, fmtDelta(key, value - base, unitOverride))
      : null;
  return h("td", { class: cls }, fmt(key, value, unitOverride), delta);
}

function badge(text, kind) {
  return h("span", { class: "badge" + (kind ? " " + kind : "") }, text);
}

function statusBadge(status) {
  const kind = {
    complete: "good",
    running: "info",
    interrupted: "warn",
    complete_with_errors: "warn",
    failed: "bad",
    success: "good",
    timeout: "bad",
  }[status];
  return badge((status || "unknown").replaceAll("_", " "), kind);
}

function seg(options, current, onPick) {
  return h(
    "div",
    { class: "seg", role: "group" },
    options.map(([value, label]) =>
      h(
        "button",
        {
          class: value === current ? "on" : "",
          "aria-pressed": String(value === current),
          onclick: () => onPick(value),
        },
        label,
      ),
    ),
  );
}

function setHashParams(path, params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null && v !== "") q.set(k, v);
  const s = q.toString();
  location.hash = path + (s ? "?" + s : "");
}

function kv(pairs) {
  return h(
    "dl",
    { class: "kv" },
    pairs.filter(Boolean).map(([k, v]) => [h("dt", {}, k), h("dd", {}, v ?? "–")]),
  );
}

function jsonBlock(obj) {
  return h("pre", { class: "md-raw" }, JSON.stringify(obj, null, 2));
}

// ---------- selection (compare basket) ----------

const selection = {
  ids() {
    return local.get("selected", []);
  },
  has(id) {
    return this.ids().includes(id);
  },
  toggle(id, on) {
    const set = new Set(this.ids());
    const add = on ?? !set.has(id);
    if (add) set.add(id);
    else set.delete(id);
    local.set("selected", [...set]);
    updateNav();
  },
  clear() {
    local.set("selected", []);
    updateNav();
  },
};

function updateNav() {
  const n = selection.ids().length;
  mount(
    document.getElementById("nav-compare"),
    "Compare",
    n ? h("span", { class: "nav-count", title: `${n} runs picked` }, String(n)) : null,
  );
  const route = location.hash.split("?")[0];
  for (const a of document.querySelectorAll("[data-nav]")) {
    a.classList.toggle(
      "active",
      route.startsWith("#/" + a.dataset.nav) ||
        (a.dataset.nav === "runs" && (route === "" || route === "#/" || route.startsWith("#/run"))),
    );
  }
}

// ---------- shared editors ----------

function groupEditor(record, onChange, allGroups) {
  const wrap = h("span", { class: "chips" });
  const render = (groups) => {
    mount(
      wrap,
      ...groups.map((g) =>
        h(
          "span",
          { class: "chip" },
          g,
          h(
            "button",
            {
              title: `Remove from ${g}`,
              "aria-label": `Remove group ${g}`,
              onclick: async (e) => {
                e.stopPropagation();
                const rec = await attempt(() =>
                  api("PATCH", `/api/runs/${enc(record.id)}`, { remove_groups: [g] }),
                );
                render(rec.groups);
                onChange && onChange(rec);
              },
            },
            "×",
          ),
        ),
      ),
      h(
        "button",
        {
          class: "chip-add",
          title: "Add to a group",
          onclick: (e) => {
            e.stopPropagation();
            const input = h("input", {
              type: "text",
              list: "group-list",
              placeholder: "group",
              style: "width:110px;padding:1px 6px",
              "aria-label": "Group name",
            });
            const list = h(
              "datalist",
              { id: "group-list" },
              (allGroups || []).map((g) => h("option", { value: g })),
            );
            const save = async () => {
              const name = input.value.trim();
              if (!name) return render(groups);
              const rec = await attempt(() =>
                api("PATCH", `/api/runs/${enc(record.id)}`, { add_groups: [name] }),
              );
              render(rec.groups);
              onChange && onChange(rec);
            };
            input.addEventListener("keydown", (ev) => {
              if (ev.key === "Enter") save();
              if (ev.key === "Escape") render(groups);
            });
            input.addEventListener("blur", save);
            e.target.replaceWith(input, list);
            input.focus();
          },
        },
        "+ group",
      ),
    );
  };
  render(record.groups || []);
  return wrap;
}

function editableName(record, onSaved, tag = "span") {
  const el = h(tag, { class: "editable", title: "Click to rename", tabindex: "0" }, record.name);
  const start = () => {
    const input = h("input", {
      type: "text",
      value: record.name,
      style: "min-width:260px;font-size:inherit;font-weight:inherit",
      "aria-label": "Run name",
    });
    const finish = async (save) => {
      if (save && input.value.trim() && input.value.trim() !== record.name) {
        const rec = await attempt(
          () => api("PATCH", `/api/runs/${enc(record.id)}`, { name: input.value.trim() }),
          "Renamed",
        );
        record.name = rec.name;
        onSaved && onSaved(rec);
      }
      el.textContent = record.name;
      input.replaceWith(el);
    };
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") finish(true);
      if (ev.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(true));
    el.replaceWith(input);
    input.focus();
    input.select();
  };
  el.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    start();
  });
  el.addEventListener("keydown", (e) => e.key === "Enter" && start());
  return el;
}

function targetLabel(t) {
  if (!t) return "whole run";
  return [t.case, t.unit, t.tier].filter(Boolean).join(" / ");
}

/** Comment list + form. `filter(c)` picks which comments show; `target` is attached to new ones. */
function commentsPanel({ runId, comments, target, filter, tiers, linkFor, onChange }) {
  const wrap = h("div", { class: "comments" });
  let items = comments.slice();
  const draw = () => {
    const shown = items.filter(filter || (() => true));
    const list = shown.length
      ? shown.map((c) => commentView(c))
      : [h("div", { class: "muted small" }, "No comments yet.")];
    mount(wrap, ...list, form());
  };
  const commentView = (c) => {
    const body = h("div", { class: "body" }, c.text);
    const link =
      linkFor && c.target
        ? h("a", { href: linkFor(c.target) }, targetLabel(c.target))
        : h("span", {}, targetLabel(c.target));
    return h(
      "div",
      { class: "comment" },
      h(
        "div",
        { class: "who" },
        h("b", {}, c.author),
        h("span", {}, fmtDate(c.created_at) + (c.updated_at ? " (edited)" : "")),
        h("span", {}, "on ", link),
        h("span", { style: "flex:1" }),
        h(
          "button",
          {
            class: "ghost small",
            onclick: () => {
              const ta = h("textarea", { "aria-label": "Edit comment" }, c.text);
              const save = h(
                "button",
                {
                  class: "primary",
                  onclick: async () => {
                    const upd = await attempt(
                      () =>
                        api("PATCH", `/api/runs/${enc(runId)}/comments/${c.id}`, {
                          text: ta.value,
                        }),
                      "Saved",
                    );
                    items = items.map((x) => (x.id === c.id ? upd : x));
                    onChange && onChange(items);
                    draw();
                  },
                },
                "Save",
              );
              body.replaceWith(
                h(
                  "div",
                  { class: "comment-form" },
                  ta,
                  h("div", { class: "row" }, save, h("button", { onclick: draw }, "Cancel")),
                ),
              );
            },
          },
          "Edit",
        ),
        h(
          "button",
          {
            class: "ghost small danger",
            onclick: async () => {
              if (!confirm("Delete this comment?")) return;
              await attempt(
                () => api("DELETE", `/api/runs/${enc(runId)}/comments/${c.id}`),
                "Deleted",
              );
              items = items.filter((x) => x.id !== c.id);
              onChange && onChange(items);
              draw();
            },
          },
          "Delete",
        ),
      ),
      body,
    );
  };
  const form = () => {
    const ta = h("textarea", {
      placeholder: "Add a comment… (Ctrl+Enter to post)",
      "aria-label": "New comment",
    });
    const author = h("input", {
      type: "text",
      value: local.get("author", ""),
      placeholder: "your name",
      style: "width:140px",
      "aria-label": "Your name",
    });
    const tierSel =
      tiers && tiers.length
        ? h(
            "select",
            { "aria-label": "Tier" },
            h("option", { value: "" }, "all tiers"),
            tiers.map((t) => h("option", { value: t }, t)),
          )
        : null;
    const post = async () => {
      if (!ta.value.trim()) return;
      local.set("author", author.value.trim());
      const tgt = { ...(target || {}) };
      if (tierSel && tierSel.value) tgt.tier = tierSel.value;
      const c = await attempt(
        () =>
          api("POST", `/api/runs/${enc(runId)}/comments`, {
            text: ta.value,
            author: author.value,
            target: Object.keys(tgt).length ? tgt : null,
          }),
        "Comment added",
      );
      items.push(c);
      onChange && onChange(items);
      draw();
    };
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) post();
    });
    return h(
      "div",
      { class: "comment-form" },
      ta,
      h(
        "div",
        { class: "row" },
        author,
        tierSel,
        h("span", { class: "muted small" }, "on " + targetLabel(target)),
        h("span", { style: "flex:1" }),
        h("button", { class: "primary", onclick: post }, "Comment"),
      ),
    );
  };
  draw();
  return wrap;
}

// ---------- Markdown panes ----------

const renderCache = new Map();
async function renderMarkdown(md) {
  if (renderCache.has(md)) return renderCache.get(md);
  const out = (await api("POST", "/api/render", { markdown: md })).html;
  renderCache.set(md, out);
  return out;
}

async function diffNodes(a, b) {
  const ops = await api("POST", "/api/diff", { a, b });
  return ops.map(([op, text]) =>
    op === "=" ? document.createTextNode(text) : h(op === "+" ? "ins" : "del", {}, text),
  );
}

/** Fills `body` with text in the given mode: raw | rendered | diff (against `base`). */
async function fillPane(body, text, mode, base) {
  mount(body, h("div", { class: "muted small" }, "…"));
  if (!text) {
    mount(body, h("div", { class: "empty" }, "(empty)"));
    return;
  }
  if (mode === "rendered") {
    const div = h("div", { class: "md-render" });
    div.innerHTML = await renderMarkdown(text); // server renders with raw HTML disabled
    mount(body, div);
  } else if (mode === "diff" && base != null) {
    mount(body, h("pre", { class: "md-raw" }, await diffNodes(base, text)));
  } else {
    mount(body, h("pre", { class: "md-raw" }, text));
  }
}

function pagesStrip(caseId, pages) {
  return h(
    "div",
    { class: "pages-strip" },
    pages.slice(0, 12).map((p) =>
      h(
        "figure",
        {},
        h("img", {
          src: `/api/cases/${enc(caseId)}/pages/${p}.png`,
          alt: `Source page ${p}`,
          loading: "lazy",
          onclick: (e) => e.target.classList.toggle("zoom"),
        }),
        h("figcaption", {}, `page ${p}`),
      ),
    ),
    pages.length > 12
      ? h("div", { class: "muted small" }, `+${pages.length - 12} more pages`)
      : null,
  );
}

function judgeView(record) {
  if (!record) return h("div", { class: "muted small" }, "Not judged.");
  if (record.error && !record.verdict)
    return h("div", { class: "notice" }, "Judge error: " + record.error);
  const v = record.verdict;
  return h(
    "div",
    {},
    kv([
      ["overall", fmt("judge_overall", v.overall_score)],
      ["text", fmt("judge_text", v.text_fidelity)],
      ["reading order", fmt("judge_reading_order", v.reading_order)],
      ["tables", fmt("judge_table", v.table_fidelity)],
      ["visuals", fmt("judge_visual", v.visual_fidelity)],
      ["model", record.model + (record.synthetic ? " (not called: empty candidate)" : "")],
    ]),
    v.critical_errors && v.critical_errors.length
      ? h(
          "ul",
          { class: "errors small" },
          v.critical_errors.map((e) =>
            h("li", {}, badge(e.type.replaceAll("_", " "), "bad"), " ", e.evidence),
          ),
        )
      : h("div", { class: "small muted", style: "margin-top:6px" }, "No critical errors."),
    h("p", { class: "small" }, v.summary),
  );
}

function traceView(t) {
  if (!t) return null;
  return h(
    "div",
    { class: "small" },
    t.trace_pages.map((p) =>
      h(
        "div",
        { style: "margin-bottom:6px" },
        h("b", {}, `p${p.page_number} `),
        engineChip(p.route),
        p.vlm_failed ? [" ", badge("VLM failed → native", "bad")] : null,
        " ",
        h(
          "span",
          { class: "muted" },
          (p.complexity?.reasons || []).join(", ") || "no classifier reasons",
        ),
        p.duration_ms != null
          ? h("span", { class: "muted" }, ` · ${Math.round(p.duration_ms)} ms VLM`)
          : null,
      ),
    ),
    t.vlm_calls.length
      ? h(
          "table",
          {},
          h(
            "thead",
            {},
            h(
              "tr",
              {},
              ["page", "kind", "ok", "attempts", "tokens in/out", "finish", "ms"].map((x) =>
                h("th", {}, x),
              ),
            ),
          ),
          h(
            "tbody",
            {},
            t.vlm_calls.map((c) =>
              h(
                "tr",
                {},
                h("td", {}, c.page_number ?? "?"),
                h("td", {}, c.kind),
                h("td", {}, c.ok ? badge("ok", "good") : badge("empty", "bad")),
                h("td", { class: "num" }, c.attempts),
                h("td", { class: "num" }, `${c.input_tokens ?? "–"} / ${c.output_tokens ?? "–"}`),
                h("td", {}, c.finish_reason || (c.errors?.length ? "error" : "–")),
                h("td", { class: "num" }, Math.round(c.api_ms)),
              ),
            ),
          ),
        )
      : null,
  );
}

// ---------- views: runs list ----------

async function viewRuns(params) {
  const [runs, groups] = await Promise.all([get("/api/runs"), get("/api/groups")]);
  const allGroups = Object.keys(groups);
  const group = params.get("group") || "";
  const kind = params.get("kind") || "";
  let q = params.get("q") || "";
  const hasClaims = runs.some((r) => r.kind === "claims");

  const listHost = h("div");
  const bar = h("div");
  const search = h("input", {
    type: "search",
    class: "grow",
    placeholder: "Search runs by name, commit or model",
    value: q,
    "aria-label": "Search runs",
  });
  search.addEventListener("input", () => {
    q = search.value;
    draw();
  });
  const groupSel = h(
    "select",
    {
      "aria-label": "Group",
      onchange: (e) => setHashParams("#/runs", { group: e.target.value, kind, q }),
    },
    h("option", { value: "", selected: !group }, `All groups (${runs.length})`),
    allGroups.map((g) => h("option", { value: g, selected: group === g }, `${g} (${groups[g]})`)),
    h("option", { value: "__none", selected: group === "__none" }, "Not in a group"),
  );
  const renameGroup =
    group && group !== "__none"
      ? h(
          "button",
          {
            class: "ghost small",
            onclick: async () => {
              const name = prompt(`Rename group "${group}" to:`, group);
              if (!name || name === group) return;
              await attempt(
                () => api("POST", "/api/groups/rename", { old: group, new: name }),
                "Group renamed",
              );
              setHashParams("#/runs", { group: name, kind, q });
            },
          },
          "Rename group",
        )
      : null;

  const visible = () =>
    runs.filter(
      (r) =>
        (!kind || r.kind === kind) &&
        (!group || (group === "__none" ? !r.groups.length : r.groups.includes(group))) &&
        (!q ||
          [r.name, r.id, r.model, r.commit, r.label, ...r.groups]
            .join(" ")
            .toLowerCase()
            .includes(q.toLowerCase())),
    );

  const RUN_SCORES = [
    ["text_similarity", "Text"],
    ["judge_overall", "Judge"],
    ["duration_seconds", "Time / doc"],
  ];

  /** The next older run of the same kind: what "compare with previous" compares against. */
  function previousRun(r) {
    return runs
      .filter(
        (x) => x.kind === r.kind && x.id !== r.id && (x.created_at || "") < (r.created_at || ""),
      )
      .sort((x, y) => (y.created_at || "").localeCompare(x.created_at || ""))[0];
  }

  function tierLines(r) {
    if (r.kind === "claims") {
      const m = r.headline.all || {};
      return h(
        "div",
        { class: "tier-line" },
        h("span", { class: "tier-tag" }, "claims"),
        [
          ["claim_f1", "Claims F1"],
          ["entity_f1", "Entities F1"],
          ["mutation_accuracy", "Mutations"],
        ].map(([k, label]) => h("span", { class: "score" }, h("small", {}, label), fmt("x", m[k]))),
      );
    }
    const tiers = Object.entries(r.headline);
    if (!tiers.length) return h("p", { class: "muted small" }, "No scores yet");
    return tiers.map(([t, m]) => {
      const overall = overallScore(m);
      const g = grade(overall?.value);
      return h(
        "div",
        { class: "tier-line" },
        h("span", { class: "tier-tag" }, t),
        h(
          "span",
          { class: `overall-chip ${g.tone}`, title: `Overall score: ${g.label}` },
          overall ? pct(overall.value) : "–",
        ),
        h(
          "a",
          {
            class: "strip-link",
            href: runLink(r.id) + `?tab=pipeline&tier=${enc(t)}`,
            title: "Pipeline steps 1–8",
          },
          controlStrip((r.strip || {})[t]),
        ),
        h(
          "span",
          { class: "score" },
          h("small", {}, "Cost"),
          costSummary((r.cost || {})[t]) || "–",
        ),
        RUN_SCORES.map(([k, label]) =>
          h(
            "span",
            { class: "score", title: spec(k).description || "" },
            h("small", {}, label),
            m[k] == null ? h("span", { class: "faint" }, "–") : fmt(k, m[k]),
          ),
        ),
      );
    });
  }

  function draw() {
    const rows = visible();
    const sel = new Set(selection.ids());
    mount(
      listHost,
      rows.length
        ? h(
            "ul",
            { class: "run-list card" },
            rows.map((r) => {
              const prev = previousRun(r);
              const meta = [
                fmtDate(r.created_at),
                r.kind === "claims"
                  ? `${r.cases} episodes × ${r.runs ?? 1}`
                  : `${r.cases} test case${r.cases === 1 ? "" : "s"}`,
                r.kind === "claims" ? "claims suite" : r.commit ? `code ${r.commit}` : null,
                r.model,
              ].filter(Boolean);
              return h(
                "li",
                { class: `run-row${sel.has(r.id) ? " selected" : ""}` },
                h("input", {
                  type: "checkbox",
                  class: "run-check",
                  "aria-label": `Pick ${r.name} for comparing`,
                  checked: sel.has(r.id),
                  onchange: (e) => {
                    selection.toggle(r.id, e.target.checked);
                    draw();
                  },
                }),
                h(
                  "div",
                  { class: "run-main" },
                  h(
                    "div",
                    { class: "run-name" },
                    h("a", { href: runLink(r.id) }, r.name),
                    r.kind === "extractor" && r.status !== "complete"
                      ? statusBadge(r.status)
                      : null,
                    r.errors ? badge(`${r.errors} errors`, "bad") : null,
                    r.draft_gold ? badge("draft expected output", "warn") : null,
                    r.comments ? badge(`${r.comments} comments`, "info") : null,
                  ),
                  h("div", { class: "run-meta" }, meta.join("  ·  ")),
                  h(
                    "div",
                    { class: "run-groups" },
                    groupEditor(
                      r,
                      (rec) => {
                        r.groups = rec.groups;
                      },
                      allGroups,
                    ),
                  ),
                ),
                h("div", { class: "run-scores" }, tierLines(r)),
                h(
                  "div",
                  { class: "run-actions" },
                  prev
                    ? h(
                        "a",
                        {
                          class: "btn small",
                          href: `#/compare?ids=${enc(prev.id)},${enc(r.id)}`,
                          title: `Before: ${prev.name}. After: ${r.name}.`,
                        },
                        "Compare with previous",
                      )
                    : r.kind === "extractor" && r.tiers.length > 1
                      ? h(
                          "a",
                          { class: "btn small", href: `#/compare?ids=${enc(r.id)}` },
                          "Compare tiers",
                        )
                      : null,
                ),
              );
            }),
          )
        : h(
            "div",
            { class: "card pad empty-state big" },
            runs.length
              ? [
                  h("h2", {}, "No runs match"),
                  h("p", { class: "lede" }, "Try another search or group."),
                ]
              : [
                  h("h2", {}, "No runs yet"),
                  h(
                    "p",
                    { class: "lede" },
                    "A run parses documents with the extractor and scores the output. Start one to see scores here.",
                  ),
                  h("a", { class: "btn primary", href: "#/new-run" }, "New run"),
                ],
          ),
    );
    drawBar();
  }

  function drawBar() {
    const ids = selection.ids();
    if (!ids.length) return mount(bar);
    const kinds = new Set(ids.map((id) => (id.startsWith("claims:") ? "claims" : "extractor")));
    mount(
      bar,
      h(
        "div",
        { class: "selection-bar" },
        h(
          "span",
          {},
          ids.length === 1
            ? "1 run picked. Pick another to compare, or compare its tiers."
            : `${ids.length} runs picked`,
        ),
        h(
          "button",
          {
            class: "primary",
            disabled: kinds.size > 1,
            title: kinds.size > 1 ? "Pick runs of one kind" : "",
            onclick: () => setHashParams("#/compare", { ids: ids.join(",") }),
          },
          ids.length === 1 ? "Compare its tiers" : "Compare",
        ),
        h(
          "button",
          {
            onclick: async () => {
              const g = prompt("Add the picked runs to group:");
              if (!g) return;
              await attempt(
                () =>
                  Promise.all(
                    ids.map((id) => api("PATCH", `/api/runs/${enc(id)}`, { add_groups: [g] })),
                  ),
                "Grouped",
              );
              route();
            },
          },
          "Add to group",
        ),
        h("span", { style: "flex:1" }),
        h(
          "button",
          {
            class: "danger ghost",
            onclick: async () => {
              if (!confirm(`Permanently delete ${ids.length} run(s) and their result files?`))
                return;
              await attempt(
                () => Promise.all(ids.map((id) => api("DELETE", `/api/runs/${enc(id)}`))),
                "Deleted",
              );
              selection.clear();
              route();
            },
          },
          "Delete",
        ),
        h(
          "button",
          {
            class: "ghost",
            onclick: () => {
              selection.clear();
              draw();
            },
          },
          "Clear",
        ),
      ),
    );
  }

  draw();
  mount(
    $app,
    h(
      "div",
      {},
      runsHeader(runs),
      runs.length
        ? h(
            "div",
            { class: "toolbar" },
            search,
            allGroups.length ? groupSel : null,
            renameGroup,
            hasClaims
              ? seg(
                  [
                    ["", "All"],
                    ["extractor", "Extractor"],
                    ["claims", "Claims"],
                  ],
                  kind,
                  (k) => setHashParams("#/runs", { group, kind: k, q }),
                )
              : null,
          )
        : null,
      listHost,
      bar,
    ),
  );
}

function sideItem(label, count, active, onclick, onEdit) {
  return h(
    "div",
    {
      class: "side-item" + (active ? " active" : ""),
      role: "button",
      tabindex: "0",
      onclick,
      onkeydown: (e) => e.key === "Enter" && onclick(),
    },
    h("span", {}, label),
    h(
      "span",
      {},
      onEdit
        ? h(
            "span",
            {
              class: "edit",
              title: "Rename group",
              onclick: (e) => {
                e.stopPropagation();
                onEdit();
              },
            },
            "✎ ",
          )
        : null,
      h("span", { class: "count" }, count),
    ),
  );
}

// ---------- views: extractor run ----------

const UNIT_COLS = [
  "text_similarity",
  "numeric_recall",
  "table_cell_accuracy",
  "heading_f1",
  "link_recall",
  "judge_overall",
];

function unitIdForPage(scores, caseId, page) {
  const s = scores.find((x) => x.case === caseId);
  const u = s && s.units.find((u) => u.pages.includes(page));
  return u ? u.id : null;
}

/** "Compare with previous": this run (after) against the next older run of its kind. */
function previousRunButton(record) {
  const host = h("span", { class: "prev-host" });
  get("/api/runs")
    .then((runs) => {
      const prev = runs
        .filter(
          (x) =>
            x.kind === record.kind &&
            x.id !== record.id &&
            (x.created_at || "") < (record.created_at || ""),
        )
        .sort((x, y) => (y.created_at || "").localeCompare(x.created_at || ""))[0];
      if (prev)
        mount(
          host,
          h(
            "a",
            {
              class: "btn primary",
              href: `#/compare?ids=${enc(prev.id)},${enc(record.id)}`,
              title: `Before: ${prev.name}. After: this run.`,
            },
            "Compare with previous",
          ),
        );
    })
    .catch(() => {});
  return host;
}

async function viewRun(runId, params) {
  const data = await get(`/api/runs/${enc(runId)}`);
  if (data.record.suite === "dreaming") return viewDreamRun(runId, data, params);
  if (data.record.kind === "claims") return viewClaimsRun(runId, data, params);
  const { record, run, summary, scores } = data;
  let comments = data.comments;
  const tiers = Object.keys(summary || {});
  const tab = params.get("tab") || "pipeline";
  const allGroups = Object.keys(await get("/api/groups"));

  const header = h(
    "div",
    {},
    h("div", { class: "crumbs" }, h("a", { href: "#/runs" }, "Runs"), " / ", record.id),
    h(
      "div",
      { class: "page-head" },
      h(
        "div",
        {},
        h(
          "h1",
          {},
          editableName(record, () => {}),
        ),
        h(
          "div",
          { class: "meta-line" },
          record.status !== "complete" ? statusBadge(record.status) : null,
          record.draft_gold ? badge("includes draft expected output", "warn") : null,
          run.errors.length ? badge(`${run.errors.length} errors`, "bad") : null,
          h("span", {}, fmtDate(record.created_at)),
          h("span", {}, `${run.config.cases.length} test cases`),
          h("span", {}, "code ", h("b", { class: "mono" }, run.image.tag)),
          h("span", {}, record.model || "default model"),
          h("span", {}, run.config.judge_model ? `judge ${run.config.judge_model}` : "no judge"),
          tiers.map((t) =>
            h(
              "a",
              {
                class: "meta-cost",
                href: runLink(runId) + "?tab=cost",
                title: `${t} extraction cost`,
              },
              `${t} `,
              costSummary(summary[t].cost),
            ),
          ),
          groupEditor(record, null, allGroups),
        ),
      ),
      h(
        "div",
        { class: "page-actions" },
        h(
          "details",
          { class: "menu" },
          h("summary", { class: "btn" }, "More"),
          h(
            "div",
            { class: "menu-body card" },
            h(
              "button",
              {
                class: "ghost",
                onclick: () => {
                  selection.toggle(runId, !selection.has(runId));
                  route();
                },
              },
              selection.has(runId) ? "Remove from compare list" : "Add to compare list",
            ),
            tiers.length > 1
              ? h(
                  "button",
                  { class: "ghost", onclick: () => setHashParams("#/compare", { ids: runId }) },
                  "Compare its tiers",
                )
              : null,
            runActions(runId, record.status, run, record.name)[1],
          ),
        ),
        runActions(runId, record.status, run, record.name)[0],
        previousRunButton(record),
      ),
    ),
  );

  const tabs = [
    ["pipeline", "Pipeline"],
    ["overview", "Scores"],
    ["cases", "Cases"],
    ["routing", "Routing"],
    ["cost", "Cost"],
    ["operational", "Speed & tokens"],
    ["settings", "Settings"],
    ["comments", `Comments (${comments.length})`],
  ];
  const tabBar = h(
    "div",
    { class: "tabs", role: "tablist" },
    tabs.map(([k, label]) =>
      h(
        "button",
        {
          role: "tab",
          class: k === tab ? "on" : "",
          "aria-selected": String(k === tab),
          onclick: () => setHashParams(runLink(runId), { tab: k }),
        },
        label,
      ),
    ),
  );

  let body;
  if (!tiers.length)
    body = h(
      "div",
      { class: "empty card" },
      "This run has no summary yet (still running or interrupted). Resume with `extractor-eval run --resume " +
        runId +
        "`.",
    );
  else if (tab === "pipeline") body = runPipeline(runId, summary, scores, tiers, params);
  else if (tab === "cost") body = runCost(runId, summary, tiers);
  else if (tab === "overview") body = runOverview(summary, tiers);
  else if (tab === "cases") body = runCases(runId, scores, tiers, comments);
  else if (tab === "routing") body = runRouting(runId, summary, scores, tiers);
  else if (tab === "operational") body = runOperational(summary, tiers);
  else if (tab === "settings")
    body = h(
      "div",
      { class: "two-col" },
      h(
        "div",
        { class: "card pad" },
        h("h3", {}, "Run configuration"),
        jsonBlock({
          image: run.image,
          config: run.config,
          evals_commit: run.evals_commit,
          errors: run.errors,
        }),
      ),
      h(
        "div",
        { class: "card pad" },
        h("h3", {}, "Parser fingerprint per tier"),
        jsonBlock(Object.fromEntries(tiers.map((t) => [t, summary[t].fingerprint]))),
        h("h3", {}, "Dataset"),
        jsonBlock(run.dataset),
      ),
    );
  else
    body = h(
      "div",
      { class: "card pad" },
      commentsPanel({
        runId,
        comments,
        target: null,
        tiers,
        linkFor: (t) =>
          t.case && t.unit ? runLink(runId, `/unit/${enc(t.case)}/${enc(t.unit)}`) : runLink(runId),
        onChange: (c) => (comments = c),
      }),
    );

  mount($app, header, runBanner(runId, record.status), tabBar, body);
}

function metricRowsTable(columns, getValue, keys, opts = {}) {
  // columns: [{label}], getValue(colIndex, key)
  let lastGroup = null;
  const rows = [];
  for (const key of keys) {
    const s = spec(key);
    if (opts.grouped && s.group !== lastGroup) {
      lastGroup = s.group;
      rows.push(h("tr", { class: "group-row" }, h("td", { colspan: columns.length + 1 }, s.group)));
    }
    const base = getValue(0, key);
    rows.push(
      h(
        "tr",
        {},
        h(
          "td",
          { title: s.description || "" },
          s.label,
          s.better === "lower" ? h("span", { class: "muted small" }, " ↓") : null,
        ),
        columns.map((_, i) => metricCell(key, getValue(i, key), base, i === 0)),
      ),
    );
  }
  return h(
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
          columns.map((c) => h("th", { class: "num" }, c.label)),
        ),
      ),
      h("tbody", {}, rows),
    ),
  );
}

// ---------- overall score ----------

/** Quality metrics averaged into the overall score; each counts only when the run measured it. */
const OVERALL_PARTS = [
  "text_similarity",
  "reading_order",
  "heading_f1",
  "table_cell_accuracy",
  "numeric_recall",
  "required_phrase_recall",
  "link_recall",
  "judge_overall",
];

/** 0..1: the mean of the quality metrics present (judge scores out of 5 count as score/5). */
function overallScore(metrics) {
  const parts = OVERALL_PARTS.filter((k) => metrics?.[k] != null).map((k) => ({
    key: k,
    value: spec(k).unit === "score5" ? metrics[k] / 5 : metrics[k],
  }));
  if (!parts.length) return null;
  return { value: parts.reduce((n, p) => n + p.value, 0) / parts.length, parts };
}

function grade(v) {
  if (v == null) return { label: "No score", tone: "flat" };
  if (v >= 0.9) return { label: "Excellent", tone: "good" };
  if (v >= 0.75) return { label: "Good", tone: "good" };
  if (v >= 0.6) return { label: "Fair", tone: "warn" };
  return { label: "Poor", tone: "bad" };
}

/** Colour a bar by how healthy the value is, honouring the metric's direction. */
function health(key, v) {
  const s = spec(key);
  if (v == null || s.better === "none") return "flat";
  const x = s.unit === "score5" ? v / 5 : v;
  if (s.better === "lower") return x <= 0.05 ? "good" : x <= 0.15 ? "warn" : "bad";
  return x >= 0.9 ? "good" : x >= 0.7 ? "warn" : "bad";
}

const OVERVIEW_SECTIONS = [
  {
    title: "Text",
    note: "Did the words come through, in the right order?",
    keys: [
      "text_similarity",
      "char_similarity",
      "word_f1",
      "reading_order",
      "required_phrase_recall",
    ],
  },
  {
    title: "Structure",
    note: "Headings, tables and numbers kept intact.",
    keys: [
      "heading_f1",
      "heading_sequence",
      "table_detection",
      "table_shape_match",
      "table_cell_accuracy",
      "numeric_recall",
    ],
  },
  {
    title: "Links",
    note: "Exact [anchor](url) matches against the expected links.",
    keys: ["link_precision", "link_recall", "link_target_recall"],
  },
  {
    title: "Gemini judge",
    note: "Scores out of 5 from the judge, which compares the output with the page image.",
    keys: ["judge_overall", "judge_text", "judge_reading_order", "judge_table", "judge_visual"],
    extra: ["judge_critical_errors"],
  },
  {
    title: "Routing",
    note: "Whether each page went to the right parser (native or VLM).",
    keys: ["routing_recall", "routing_precision", "false_native_rate", "false_vlm_rate"],
  },
];

const OVERVIEW_OPS = [
  "success_rate",
  "duration_seconds",
  "seconds_per_page",
  "vlm_page_ratio",
  "vlm_failures",
  "input_tokens",
  "output_tokens",
  "cost_usd",
];

function metricBar(key, v) {
  const s = spec(key);
  const width = v == null ? 0 : Math.max(0, Math.min(1, s.unit === "score5" ? v / 5 : v));
  return h(
    "li",
    { class: "mbar", title: s.description || "" },
    h(
      "div",
      { class: "mbar-head" },
      h("span", {}, s.label, s.better === "lower" ? h("small", {}, " lower is better") : null),
      h(
        "b",
        { class: `mbar-value ${health(key, v)}` },
        fmt(key, v),
        s.unit === "score5" ? h("small", {}, " / 5") : null,
      ),
    ),
    h(
      "div",
      { class: "mbar-track", role: "presentation" },
      h("span", { class: health(key, v), style: `width:${(width * 100).toFixed(1)}%` }),
    ),
  );
}

function runOverview(summary, tiers) {
  const host = h("div", { class: "overview" });
  const hasVerified = tiers.some((t) => Object.keys(summary[t].metrics_verified || {}).length);

  const draw = () => {
    let tier = local.get("overviewTier", tiers[tiers.length - 1]);
    if (!tiers.includes(tier)) tier = tiers[tiers.length - 1];
    let scope = local.get("overviewScope", "all");
    if (!hasVerified) scope = "all";
    const t = summary[tier];
    const metrics =
      scope === "verified" ? { ...t.metrics, ...(t.metrics_verified || {}) } : t.metrics;
    const overall = overallScore(metrics);
    const g = grade(overall?.value);
    const m = t.metrics;
    const succeeded = m.success_rate != null ? Math.round(m.success_rate * t.cases) : null;

    const controls = h(
      "div",
      { class: "overview-controls" },
      tiers.length > 1
        ? seg(
            tiers.map((x) => [x, x]),
            tier,
            (x) => {
              local.set("overviewTier", x);
              draw();
            },
          )
        : null,
      hasVerified
        ? seg(
            [
              ["all", "All cases"],
              ["verified", "Reviewed only"],
            ],
            scope,
            (x) => {
              local.set("overviewScope", x);
              draw();
            },
          )
        : h(
            "span",
            { class: "muted small" },
            "No reviewed cases yet: scores include draft expected output.",
          ),
    );

    const hero = h(
      "section",
      { class: `grade-hero ${g.tone}` },
      h("div", { class: "gh-kicker" }, `Overall score · ${tier}`),
      h("div", { class: "gh-value" }, overall ? pct(overall.value) : "–"),
      h("div", { class: "gh-grade" }, g.label),
      h(
        "div",
        { class: "gh-meta" },
        [
          succeeded != null
            ? `${succeeded} of ${t.cases} documents parsed`
            : `${t.cases} documents`,
          `${t.units.all} unit${t.units.all === 1 ? "" : "s"} scored (${t.units.verified} reviewed)`,
          m.duration_seconds != null
            ? `${fmt("duration_seconds", m.duration_seconds)} per document`
            : null,
          m.cost_usd != null ? `${fmt("cost_usd", m.cost_usd)} per document` : null,
        ]
          .filter(Boolean)
          .join("  ·  "),
      ),
      overall
        ? h(
            "div",
            { class: "gh-parts" },
            "Average of ",
            overall.parts.map((p, i) => [i ? ", " : "", spec(p.key).label.toLowerCase()]),
            ".",
          )
        : null,
    );

    const allVlm = m.vlm_page_ratio === 1;
    const sections = OVERVIEW_SECTIONS.map((sec) => {
      if (sec.title === "Routing" && allVlm)
        return h(
          "section",
          { class: "card pad metric-section" },
          h("h2", {}, sec.title),
          h(
            "p",
            { class: "lede" },
            `Every page went to the VLM in ${tier}, so there was no routing decision to score.`,
          ),
        );
      const present = sec.keys.filter((k) => metrics[k] != null);
      if (!present.length) return null;
      const extras = (sec.extra || []).filter((k) => metrics[k] != null);
      return h(
        "section",
        { class: "card pad metric-section" },
        h("h2", {}, sec.title),
        h("p", { class: "lede" }, sec.note),
        h(
          "ul",
          { class: "mbars" },
          present.map((k) => metricBar(k, metrics[k])),
        ),
        extras.length
          ? h(
              "div",
              { class: "mextras" },
              extras.map((k) =>
                h(
                  "span",
                  { title: spec(k).description || "" },
                  `${spec(k).label}: `,
                  h("b", {}, fmt(k, metrics[k])),
                ),
              ),
            )
          : null,
      );
    });

    const ops = OVERVIEW_OPS.filter((k) => m[k] != null);
    const opsCard = ops.length
      ? h(
          "section",
          { class: "card pad metric-section" },
          h("h2", {}, "Speed and cost"),
          h("p", { class: "lede" }, "Per document, averaged over the run."),
          h(
            "dl",
            { class: "ops-grid" },
            ops.map((k) =>
              h(
                "div",
                { title: spec(k).description || "" },
                h("dt", {}, spec(k).label),
                h("dd", {}, fmt(k, m[k])),
              ),
            ),
          ),
        )
      : null;

    mount(
      host,
      controls,
      hero,
      h("div", { class: "metric-sections" }, sections, opsCard),
      fullDetails(summary, tiers, hasVerified),
    );
  };
  draw();
  return host;
}

function fullDetails(summary, tiers, hasVerified) {
  const keys = CATALOG_LIST.map((m) => m.key).filter((k) =>
    tiers.some((t) => summary[t].metrics[k] != null),
  );
  const cols = [];
  for (const t of tiers) cols.push({ label: t, tier: t, scope: "all" });
  if (hasVerified)
    for (const t of tiers) cols.push({ label: `${t} (reviewed)`, tier: t, scope: "verified" });
  const value = (i, key) => {
    const c = cols[i];
    return c.scope === "verified"
      ? (summary[c.tier].metrics_verified || {})[key]
      : summary[c.tier].metrics[key];
  };
  const tagKeys = ["text_similarity", "table_cell_accuracy", "link_recall", "judge_overall"];
  const breakdown = (title, obj) =>
    h(
      "div",
      {},
      h("h3", {}, title),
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
              h("th", {}, "Name"),
              h("th", { class: "num" }, "Units"),
              tiers.flatMap((t) =>
                tagKeys.map((k) => h("th", { class: "num" }, `${spec(k).label} (${t})`)),
              ),
            ),
          ),
          h(
            "tbody",
            {},
            Object.keys(obj(tiers[0])).map((name) =>
              h(
                "tr",
                {},
                h("td", {}, name),
                h("td", { class: "num" }, obj(tiers[0])[name].units),
                tiers.flatMap((t) =>
                  tagKeys.map((k) => h("td", { class: "num" }, fmt(k, (obj(t)[name] || {})[k]))),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  return [
    h(
      "details",
      { class: "card pad" },
      h("summary", {}, h("h2", {}, "By suite and tag")),
      breakdown("By suite", (t) => summary[t].by_suite),
      breakdown("By tag", (t) => summary[t].by_tag),
    ),
    h(
      "details",
      { class: "card pad" },
      h("summary", {}, h("h2", {}, "Every metric")),
      h(
        "p",
        { class: "lede" },
        tiers.length > 1 ? `Coloured against the first column (${cols[0].label}).` : "",
      ),
      metricRowsTable(cols, value, keys, { grouped: true }),
    ),
  ];
}

function runCases(runId, scores, tiers, comments) {
  const filter = h("input", {
    type: "search",
    class: "grow",
    placeholder: "Filter cases, units, tags…",
    "aria-label": "Filter cases",
  });
  const host = h("div", { class: "card" });
  const byCase = {};
  for (const t of tiers)
    for (const s of scores[t]) (byCase[s.case] ||= { s, tiers: {} }).tiers[t] = s;
  const draw = () => {
    const q = filter.value.toLowerCase();
    const rows = [];
    for (const [caseId, entry] of Object.entries(byCase)) {
      for (const unit of entry.s.units) {
        const text = `${caseId} ${unit.id} ${unit.tags.join(" ")} ${entry.s.suite}`.toLowerCase();
        if (q && !text.includes(q)) continue;
        const n = comments.filter(
          (c) => c.target && c.target.case === caseId && c.target.unit === unit.id,
        ).length;
        rows.push(
          h(
            "tr",
            {
              class: "clickable",
              onclick: () =>
                (location.hash = runLink(runId, `/unit/${enc(caseId)}/${enc(unit.id)}`)),
            },
            h(
              "td",
              {},
              h("a", { href: runLink(runId, `/unit/${enc(caseId)}/${enc(unit.id)}`) }, caseId),
              " ",
              entry.s.gold_status !== "verified" ? badge("draft", "warn") : null,
              h("div", { class: "muted small" }, entry.s.suite),
            ),
            h(
              "td",
              { class: "mono" },
              unit.id,
              h(
                "div",
                { class: "muted small" },
                `p${unit.pages[0]}${unit.pages.length > 1 ? "–" + unit.pages[unit.pages.length - 1] : ""}`,
              ),
            ),
            h("td", { class: "small" }, unit.tags.join(", ")),
            tiers.flatMap((t, ti) => {
              const u = (entry.tiers[t]?.units || []).find((x) => x.id === unit.id);
              const base = (entry.tiers[tiers[0]]?.units || []).find((x) => x.id === unit.id);
              return UNIT_COLS.map((k) => metricCell(k, u?.metrics[k], base?.metrics[k], ti === 0));
            }),
            h(
              "td",
              {},
              tiers.map((t) => {
                const u = (entry.tiers[t]?.units || []).find((x) => x.id === unit.id);
                return u && u.issues.length
                  ? badge(`${t}: ${u.issues.length} md issue(s)`, "warn")
                  : null;
              }),
              n ? badge(`💬 ${n}`, "info") : null,
            ),
          ),
        );
      }
    }
    mount(
      host,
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
              h("th", {}, "Case"),
              h("th", {}, "Unit"),
              h("th", {}, "Tags"),
              tiers.flatMap((t) =>
                UNIT_COLS.map((k) =>
                  h("th", { class: "num", title: spec(k).description }, `${t} · ${spec(k).label}`),
                ),
              ),
              h("th", {}, ""),
            ),
          ),
          h(
            "tbody",
            {},
            rows.length
              ? rows
              : h("tr", {}, h("td", { colspan: 99, class: "empty" }, "No units match.")),
          ),
        ),
      ),
    );
  };
  filter.addEventListener("input", draw);
  draw();
  return h(
    "div",
    {},
    h(
      "div",
      { class: "toolbar" },
      filter,
      h(
        "span",
        { class: "muted small" },
        "Colored vs the first tier. Click a row for the side-by-side view.",
      ),
    ),
    host,
  );
}

function runRouting(runId, summary, scores, tiers) {
  const keys = [
    "routing_precision",
    "routing_recall",
    "false_native_rate",
    "false_vlm_rate",
    "reason_agreement",
  ];
  return h(
    "div",
    {},
    h(
      "div",
      { class: "card pad" },
      metricRowsTable(
        tiers.map((t) => ({ label: t })),
        (i, k) => summary[tiers[i]].metrics[k],
        keys,
      ),
      h(
        "p",
        { class: "muted small" },
        tiers
          .map(
            (t) =>
              `${t}: ${summary[t].routing.scored_pages}/${summary[t].routing.labelled_pages} labelled pages scored`,
          )
          .join(" · "),
      ),
    ),
    tiers.map((t) => {
      const r = summary[t].routing;
      return h(
        "div",
        { class: "card pad", style: "margin-top:14px" },
        h("h3", {}, `${t}: routing failures (${r.failures.length})`),
        r.failures.length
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
                    [
                      "Case",
                      "Page",
                      "Outcome",
                      "Expected",
                      "Actual",
                      "Classifier reasons",
                      "Expected reasons",
                      "Tags",
                    ].map((x) => h("th", {}, x)),
                  ),
                ),
                h(
                  "tbody",
                  {},
                  r.failures.map((f) => {
                    const unit = unitIdForPage(scores[t], f.case, f.page);
                    return h(
                      "tr",
                      {},
                      h(
                        "td",
                        {},
                        unit
                          ? h(
                              "a",
                              { href: runLink(runId, `/unit/${enc(f.case)}/${enc(unit)}`) },
                              f.case,
                            )
                          : f.case,
                      ),
                      h("td", { class: "num" }, f.page),
                      h(
                        "td",
                        {},
                        badge(
                          f.outcome.replace("_", "-"),
                          f.outcome === "false_native" ? "bad" : "warn",
                        ),
                      ),
                      h("td", {}, f.expected_route),
                      h(
                        "td",
                        {},
                        f.actual_route,
                        f.vlm_failed ? [" ", badge("VLM failed", "bad")] : null,
                      ),
                      h("td", { class: "small" }, f.classifier_reasons.join(", ") || "–"),
                      h("td", { class: "small" }, f.expected_classifier_reasons.join(", ") || "–"),
                      h("td", { class: "small" }, f.tags.join(", ")),
                    );
                  }),
                ),
              ),
            )
          : h("div", { class: "muted small" }, "No routing failures."),
        h(
          "div",
          { class: "two-col" },
          ["by_reason", "by_tag"].map((k) =>
            h(
              "div",
              {},
              h("h3", {}, k === "by_reason" ? "By classifier reason" : "By tag"),
              h(
                "table",
                {},
                h(
                  "thead",
                  {},
                  h(
                    "tr",
                    {},
                    ["name", "correct", "false native", "false VLM"].map((x) =>
                      h("th", { class: x === "name" ? "" : "num" }, x),
                    ),
                  ),
                ),
                h(
                  "tbody",
                  {},
                  Object.entries(r[k]).map(([name, c]) =>
                    h(
                      "tr",
                      {},
                      h("td", {}, name),
                      h("td", { class: "num" }, c.correct || 0),
                      h(
                        "td",
                        { class: "num" + (c.false_native ? " worse" : "") },
                        c.false_native || 0,
                      ),
                      h("td", { class: "num" }, c.false_vlm || 0),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
    }),
  );
}

function runOperational(summary, tiers) {
  const cols = [
    "status",
    "duration_seconds",
    "seconds_per_page",
    "total_pages",
    "vlm_page_count",
    "vlm_page_ratio",
    "vlm_calls",
    "vlm_failures",
    "retries",
    "input_tokens",
    "output_tokens",
    "cost_usd",
    "output_chars",
    "wall_seconds",
  ];
  const unitOf = {
    total_pages: "count",
    vlm_page_count: "count",
    vlm_calls: "count",
    wall_seconds: "seconds",
  };
  return h(
    "div",
    {},
    tiers.map((t) => {
      const ops = summary[t].operational_by_case;
      const perf = summary[t].perf || {};
      return h(
        "div",
        { class: "card pad", style: "margin-bottom:14px" },
        h("h3", {}, t),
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
                h("th", {}, "Case"),
                cols.map((c) =>
                  h(
                    "th",
                    { class: "num" },
                    spec(c).label !== c ? spec(c).label : c.replaceAll("_", " "),
                  ),
                ),
                h("th", { class: "num" }, "perf median / min / max"),
              ),
            ),
            h(
              "tbody",
              {},
              Object.entries(ops).map(([caseId, o]) =>
                h(
                  "tr",
                  {},
                  h(
                    "td",
                    {},
                    caseId,
                    o.vlm_available === false ? [" ", badge("no VLM key", "bad")] : null,
                    o.error
                      ? h("div", { class: "small", style: "color:var(--bad)" }, o.error)
                      : null,
                  ),
                  cols.map((c) =>
                    c === "status"
                      ? h("td", {}, statusBadge(o.status))
                      : h("td", { class: "num" }, fmt(c, o[c], unitOf[c])),
                  ),
                  h(
                    "td",
                    { class: "num" },
                    perf[caseId]
                      ? `${fmt("x", perf[caseId].median, "seconds")} / ${fmt("x", perf[caseId].min, "seconds")} / ${fmt("x", perf[caseId].max, "seconds")} (n=${perf[caseId].n})`
                      : "–",
                  ),
                ),
              ),
            ),
          ),
        ),
      );
    }),
  );
}

// ---------- views: unit side-by-side (one run, all tiers) ----------

async function viewUnit(runId, caseId, unitId) {
  const [u, run] = await Promise.all([
    get(`/api/runs/${enc(runId)}/units/${enc(caseId)}/${enc(unitId)}`),
    get(`/api/runs/${enc(runId)}`),
  ]);
  const tiers = Object.keys(u.tiers);
  // prev / next unit across the run
  const order = [];
  for (const s of run.scores[run.run.config.tiers[0]] || [])
    for (const x of s.units) order.push([s.case, x.id]);
  const idx = order.findIndex(([c, x]) => c === caseId && x === unitId);
  const nav = (d) =>
    order[idx + d]
      ? runLink(runId, `/unit/${enc(order[idx + d][0])}/${enc(order[idx + d][1])}`)
      : null;

  const columns = [
    { key: "gold", title: "Gold", text: u.gold },
    ...tiers.map((t) => ({ key: t, title: t, text: u.tiers[t].candidate, tier: u.tiers[t] })),
  ];
  await renderSideBySide({
    crumbs: [
      h("a", { href: "#/runs" }, "Runs"),
      " / ",
      h("a", { href: runLink(runId, "?tab=cases") }, run.record.name),
      " / ",
      caseId,
      " / ",
      unitId,
    ],
    title: `${caseId} · ${unitId}`,
    caseId,
    pages: u.pages,
    notes: [
      u.gold_status !== "verified"
        ? "Gold for this case is a DRAFT (not human-verified yet)."
        : null,
      u.gold_note,
      u.pdf_changed ? "The case PDF changed since this run." : null,
    ],
    columns,
    navLinks: [nav(-1), nav(1)],
    commentHosts: [{ runId, name: run.record.name, comments: run.comments, tiers }],
    target: { case: caseId, unit: unitId },
  });
}

/** Shared by the unit view and the compare-unit view. columns[0] is gold. */
async function renderSideBySide({
  crumbs,
  title,
  caseId,
  pages,
  notes,
  columns,
  navLinks,
  commentHosts,
  target,
}) {
  let mode = local.get("paneMode", "raw");
  let diffBase = "gold";
  const hidden = new Set();
  const grid = h("div", { class: "sbs" });
  const controls = h("div", { class: "toolbar" });

  const drawControls = () =>
    mount(
      controls,
      seg(
        [
          ["raw", "Raw"],
          ["rendered", "Rendered"],
          ["diff", "Diff"],
        ],
        mode,
        (m) => {
          mode = m;
          local.set("paneMode", m);
          drawControls();
          drawPanes();
        },
      ),
      mode === "diff" && columns.length > 2
        ? h(
            "label",
            { class: "small muted" },
            "diff against ",
            h(
              "select",
              {
                onchange: (e) => {
                  diffBase = e.target.value;
                  drawPanes();
                },
              },
              columns.map((c) =>
                h("option", { value: c.key, selected: c.key === diffBase }, c.title),
              ),
            ),
          )
        : null,
      h("span", { class: "small muted" }, "Show"),
      columns.map((c) =>
        h(
          "label",
          { class: "small" },
          h("input", {
            type: "checkbox",
            checked: !hidden.has(c.key),
            onchange: (e) => {
              e.target.checked ? hidden.delete(c.key) : hidden.add(c.key);
              drawPanes();
            },
          }),
          " ",
          c.title,
        ),
      ),
      h("span", { style: "flex:1" }),
      navLinks && navLinks[0]
        ? h("a", { class: "btn small", href: navLinks[0] }, "← Previous page")
        : null,
      navLinks && navLinks[1]
        ? h("a", { class: "btn small", href: navLinks[1] }, "Next page →")
        : null,
    );

  const drawPanes = () => {
    const shown = columns.filter((c) => !hidden.has(c.key));
    grid.style.setProperty("--cols", String(Math.max(1, shown.length)));
    const base = columns.find((c) => c.key === diffBase) || columns[0];
    mount(
      grid,
      ...shown.map((c) => {
        const body = h("div", { class: "pane-body" });
        const t = c.tier;
        const routes = t
          ? t.trace_pages.map((p) =>
              p.vlm_failed
                ? badge(`p${p.page_number} ${ENGINE_LABEL[p.route] || p.route} (VLM failed)`, "bad")
                : engineChip(p.route, `p${p.page_number}`),
            )
          : null;
        const head = h(
          "div",
          { class: "pane-head" },
          h("span", { class: "title" }, c.title),
          h(
            "span",
            { class: "chips" },
            routes,
            t ? badge(`text ${fmt("text_similarity", t.unit.metrics.text_similarity)}`) : null,
            t && t.unit.metrics.judge_overall != null
              ? badge(`judge ${fmt("judge_overall", t.unit.metrics.judge_overall)}`, "info")
              : null,
          ),
        );
        fillPane(
          body,
          c.text,
          mode,
          mode === "diff" && c.key !== base.key ? base.text : null,
        ).catch((e) => mount(body, h("div", { class: "notice" }, e.message)));
        return h("div", { class: "card pane" }, head, body);
      }),
    );
  };

  const cand = columns.filter((c) => c.tier);
  const unitKeys = CATALOG_LIST.map((m) => m.key).filter((k) =>
    cand.some((c) => c.tier.unit.metrics[k] != null),
  );
  const metricsCard = h(
    "details",
    { class: "card pad" },
    h("summary", {}, h("h2", {}, `Every metric for this page (${unitKeys.length})`)),
    h("p", { class: "muted small" }, "Colored against the first output column."),
    metricRowsTable(
      cand.map((c) => ({ label: c.title })),
      (i, k) => cand[i].tier.unit.metrics[k],
      unitKeys,
      { grouped: true },
    ),
  );
  const detailCards = cand.map((c) => {
    const d = c.tier.unit.details || {};
    return h(
      "div",
      { class: "card pad" },
      h("h2", {}, c.title),
      h("h3", {}, "Judge verdict"),
      judgeView(c.tier.judge),
      h("h3", {}, "Routing and VLM trace"),
      traceView(c.tier),
      d.markdown_issues && d.markdown_issues.length
        ? [
            h("h3", {}, "Markdown issues"),
            h(
              "div",
              {},
              d.markdown_issues.map((i) => badge(i.replaceAll("_", " "), "warn")),
            ),
          ]
        : null,
      d.missing_phrases && d.missing_phrases.length
        ? [
            h("h3", {}, "Missing required phrases"),
            h(
              "ul",
              { class: "small" },
              d.missing_phrases.map((p) => h("li", {}, p)),
            ),
          ]
        : null,
      d.missing_numbers && d.missing_numbers.length
        ? [
            h("h3", {}, "Missing numbers"),
            h("div", { class: "mono small" }, d.missing_numbers.join("  ")),
          ]
        : null,
      d.links && (d.links.missing.length || d.links.unexpected.length)
        ? [
            h("h3", {}, "Links"),
            h(
              "div",
              { class: "small" },
              d.links.missing.map((l) =>
                h("div", {}, badge("missing", "bad"), ` [${l.anchor}](${l.url})`),
              ),
              d.links.unexpected.map((l) =>
                h("div", {}, badge("unexpected", "warn"), ` [${l.anchor}](${l.url})`),
              ),
            ),
          ]
        : null,
    );
  });

  drawControls();
  drawPanes();
  mount(
    $app,
    h("div", { class: "crumbs" }, crumbs),
    h("div", { class: "page-head" }, h("h1", {}, title)),
    notes.filter(Boolean).map((n) => h("div", { class: "notice" }, n)),
    controls,
    h(
      "div",
      { class: "unit-layout" },
      h(
        "aside",
        { class: "card pad source-pages" },
        h("div", { class: "pane-label" }, "Source page"),
        pagesStrip(caseId, pages),
      ),
      grid,
    ),
    h("div", { style: "margin-top:16px" }, metricsCard),
    h(
      "div",
      { class: "sbs", style: `margin-top:14px;--cols:${Math.max(1, detailCards.length)}` },
      detailCards,
    ),
    h(
      "div",
      { class: "card pad", style: "margin-top:14px" },
      h("h3", {}, "Comments on this unit"),
      commentHosts.map((host) =>
        h(
          "div",
          { style: "margin-bottom:12px" },
          commentHosts.length > 1
            ? h(
                "div",
                { class: "small muted", style: "margin-bottom:4px" },
                "Run: ",
                h("a", { href: runLink(host.runId) }, host.name),
              )
            : null,
          commentsPanel({
            runId: host.runId,
            comments: host.comments,
            target,
            tiers: host.tiers,
            filter: (c) =>
              c.target && c.target.case === target.case && c.target.unit === target.unit,
          }),
        ),
      ),
    ),
  );
}

// ---------- views: compare ----------

async function viewCompareUnit(params) {
  const ids = (params.get("ids") || "").split(",").filter(Boolean);
  const caseId = params.get("case");
  const unitId = params.get("unit") || "";
  const tierFilter = (params.get("tiers") || "").split(",").filter(Boolean);
  if (ids[0] && ids[0].startsWith("claims:")) return viewClaimsEpisodeCompare(ids, caseId);
  const [units, runs] = await Promise.all([
    Promise.all(
      ids.map((id) =>
        get(`/api/runs/${enc(id)}/units/${enc(caseId)}/${enc(unitId)}`).catch(() => null),
      ),
    ),
    Promise.all(ids.map((id) => get(`/api/runs/${enc(id)}`))),
  ]);
  const first = units.find(Boolean);
  if (!first) {
    mount($app, h("div", { class: "card empty" }, "This unit is not in the selected runs."));
    return;
  }
  const columns = [{ key: "gold", title: "Gold", text: first.gold }];
  units.forEach((u, i) => {
    if (!u) return;
    for (const t of Object.keys(u.tiers)) {
      if (tierFilter.length && !tierFilter.includes(t)) continue;
      columns.push({
        key: `${ids[i]}|${t}`,
        title: `${runs[i].record.name} · ${t}`,
        text: u.tiers[t].candidate,
        tier: u.tiers[t],
      });
    }
  });
  await renderSideBySide({
    crumbs: [
      h("a", { href: "#/runs" }, "Runs"),
      " / ",
      h("a", { href: `#/compare?ids=${enc(ids.join(","))}` }, "compare"),
      " / ",
      caseId,
      " / ",
      unitId,
    ],
    title: `${caseId} · ${unitId}`,
    caseId,
    pages: first.pages,
    notes: [
      first.gold_status !== "verified"
        ? "Gold for this case is a DRAFT (not human-verified yet)."
        : null,
      first.gold_note,
    ],
    columns,
    navLinks: null,
    commentHosts: runs.map((r) => ({
      runId: r.record.id,
      name: r.record.name,
      comments: r.comments,
      tiers: r.record.tiers,
    })),
    target: { case: caseId, unit: unitId },
  });
}

// ---------- views: claims ----------

function claimsEpisodeStats(data) {
  const stats = {};
  for (const r of data.results || []) {
    if (!r.metrics) continue;
    const s = (stats[r.episodeId] ||= { f1: [], entity: [], mut: [], latency: [] });
    s.f1.push(r.metrics.claims.f1);
    s.entity.push(r.metrics.entities.f1);
    if (r.metrics.mutationAccuracy != null) s.mut.push(r.metrics.mutationAccuracy);
    s.latency.push(r.latencyMs);
  }
  const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  return Object.fromEntries(
    Object.entries(stats).map(([k, s]) => [
      k,
      { f1: mean(s.f1), entity: mean(s.entity), mut: mean(s.mut), latency: mean(s.latency) },
    ]),
  );
}

async function viewClaimsRun(runId, d, params) {
  const data = d.claims;
  let comments = d.comments;
  const episode = params.get("episode");
  const allGroups = Object.keys(await get("/api/groups"));
  const catalog = Object.fromEntries((data.catalog || []).map((c) => [c.key, c]));
  const header = h(
    "div",
    {},
    h(
      "div",
      { class: "crumbs" },
      h("a", { href: "#/runs?kind=claims" }, "Runs"),
      " / ",
      d.record.id,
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
    h(
      "div",
      { class: "meta-line" },
      badge("claims", "info"),
      h("span", {}, "created ", h("b", {}, fmtDate(d.record.created_at))),
      h("span", {}, "model ", h("b", {}, data.model)),
      h("span", {}, "embeddings ", h("b", {}, data.embeddingModel)),
      h("span", {}, "runs ", h("b", {}, data.runs)),
      h("span", {}, "commit ", h("b", { class: "mono" }, data.gitSha)),
    ),
    groupEditor(d.record, null, allGroups),
  );
  if (episode) {
    mount($app, header, claimsEpisode(runId, data, episode, comments));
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
      Object.entries(data.summary || {}).map(([k, v]) =>
        h(
          "tr",
          {},
          h("td", { title: catalog[k]?.description || "" }, catalog[k]?.label || k),
          h("td", { class: "num" }, fmt(k, v.mean, catalog[k]?.unit === "ms" ? "ms" : "ratio")),
          h(
            "td",
            { class: "num muted" },
            v.std == null ? "–" : catalog[k]?.unit === "ms" ? Math.round(v.std) : v.std.toFixed(3),
          ),
        ),
      ),
    ),
  );
  const stats = claimsEpisodeStats(data);
  const episodes = h(
    "table",
    {},
    h(
      "thead",
      {},
      h(
        "tr",
        {},
        ["Episode", "Tags", "Claim F1", "Entity F1", "Mutation acc.", "Latency", ""].map((x, i) =>
          h("th", { class: i > 1 && i < 6 ? "num" : "" }, x),
        ),
      ),
    ),
    h(
      "tbody",
      {},
      Object.entries(data.episodes || {}).map(([id, e]) => {
        const s = stats[id] || {};
        const n = comments.filter((c) => c.target && c.target.case === id).length;
        const href = runLink(runId, `?episode=${enc(id)}`);
        return h(
          "tr",
          { class: "clickable", onclick: () => (location.hash = href) },
          h("td", {}, h("a", { href }, id)),
          h("td", { class: "small" }, (e.tags || []).join(", ")),
          h("td", { class: "num" }, fmt("x", s.f1)),
          h("td", { class: "num" }, fmt("x", s.entity)),
          h("td", { class: "num" }, fmt("x", s.mut)),
          h("td", { class: "num" }, fmt("x", s.latency, "ms")),
          h("td", {}, n ? badge(`💬 ${n}`, "info") : null),
        );
      }),
    ),
  );
  mount(
    $app,
    header,
    h(
      "div",
      { class: "two-col", style: "margin-top:14px" },
      h("div", { class: "card pad" }, h("h3", {}, "Summary"), summaryTable),
      h(
        "div",
        { class: "card pad" },
        h("h3", {}, "Comments"),
        commentsPanel({
          runId,
          comments,
          target: null,
          linkFor: (t) => runLink(runId, `?episode=${enc(t.case)}`),
          onChange: (c) => (comments = c),
        }),
      ),
    ),
    h(
      "div",
      { class: "card pad", style: "margin-top:14px" },
      h("h3", {}, "Episodes"),
      h("div", { class: "table-wrap" }, episodes),
    ),
    judgeRunFindings(data, (id) => runLink(runId, `?episode=${enc(id)}`)),
  );
}

function claimList(items, render) {
  return items && items.length
    ? h(
        "ul",
        { class: "small", style: "padding-left:18px;margin:4px 0" },
        items.map((x) => h("li", {}, render(x))),
      )
    : h("div", { class: "muted small" }, "(none)");
}

function claimsPrediction(r) {
  if (!r) return h("div", { class: "muted small" }, "No result.");
  const res = r.result || {};
  return h(
    "div",
    {},
    h(
      "div",
      { class: "small muted" },
      `run ${r.run} · ${Math.round(r.latencyMs)} ms · claim F1 ${fmt("x", r.metrics?.claims?.f1)}`,
    ),
    h("h3", {}, "Claims"),
    claimList(res.claims, (c) => [badge(c.kind || "?"), " ", c.content]),
    h("h3", {}, "Entities"),
    claimList(res.entityRelationships, (e) => `${e.subject} —${e.predicate}→ ${e.object}`),
    h("h3", {}, "Mutations"),
    claimList(res.mutations, (m) => [
      badge(m.action, m.action === "noop" ? "" : "warn"),
      ` ${m.targetClaimId}${replacementText(m, res.claims)}`,
    ]),
  );
}

function claimsExpected(e) {
  return h(
    "div",
    {},
    h("div", { class: "small" }, e.rawText),
    h("h3", {}, "Expected claims"),
    claimList(e.expected.claims, (c) => [badge(c.kind || "?"), " ", c.content]),
    h("h3", {}, "Expected entities"),
    claimList(e.expected.entities, (x) => `${x.subject} —${x.predicate}→ ${x.object}`),
    h("h3", {}, "Expected mutations"),
    claimList(e.expected.mutations, (m) => [badge(m.action), " ", m.targetClaimId]),
  );
}

function claimsEpisode(runId, data, episodeId, comments) {
  const e = data.episodes[episodeId];
  const results = (data.results || []).filter((r) => r.episodeId === episodeId);
  return h(
    "div",
    {},
    h("h2", {}, episodeId, " ", h("a", { class: "small", href: runLink(runId) }, "← all episodes")),
    judgeFindingsCard(e, results),
    h(
      "div",
      { class: "sbs", style: `--cols:${1 + results.length}`, "data-gap": "" },
      h(
        "div",
        { class: "card pane" },
        h("div", { class: "pane-head" }, h("span", { class: "title" }, "Expected")),
        h("div", { class: "pane-body" }, claimsExpected(e)),
      ),
      results.map((r) =>
        h(
          "div",
          { class: "card pane" },
          h("div", { class: "pane-head" }, h("span", { class: "title" }, `Run ${r.run}`)),
          h("div", { class: "pane-body" }, claimsPrediction(r)),
        ),
      ),
    ),
    h(
      "div",
      { class: "card pad", style: "margin-top:14px" },
      h("h3", {}, "Comments on this episode"),
      commentsPanel({
        runId,
        comments,
        target: { case: episodeId },
        filter: (c) => c.target && c.target.case === episodeId,
      }),
    ),
  );
}

async function viewClaimsEpisodeCompare(ids, episodeId) {
  const runs = await Promise.all(ids.map((id) => get(`/api/runs/${enc(id)}`)));
  const e = runs.map((r) => r.claims.episodes[episodeId]).find(Boolean);
  mount(
    $app,
    h(
      "div",
      { class: "crumbs" },
      h("a", { href: "#/runs" }, "Runs"),
      " / ",
      h("a", { href: `#/compare?ids=${enc(ids.join(","))}` }, "compare"),
      " / ",
      episodeId,
    ),
    h("h1", {}, episodeId),
    h(
      "div",
      { class: "sbs", style: `--cols:${1 + runs.length};margin-top:12px` },
      h(
        "div",
        { class: "card pane" },
        h("div", { class: "pane-head" }, h("span", { class: "title" }, "Expected")),
        h("div", { class: "pane-body" }, e ? claimsExpected(e) : "–"),
      ),
      runs.map((r) =>
        h(
          "div",
          { class: "card pane" },
          h("div", { class: "pane-head" }, h("span", { class: "title" }, r.record.name)),
          h(
            "div",
            { class: "pane-body" },
            claimsPrediction((r.claims.results || []).find((x) => x.episodeId === episodeId)),
          ),
        ),
      ),
    ),
    h(
      "div",
      { class: "card pad", style: "margin-top:14px" },
      h("h3", {}, "Comments"),
      runs.map((r) =>
        h(
          "div",
          { style: "margin-bottom:12px" },
          h("div", { class: "small muted" }, r.record.name),
          commentsPanel({
            runId: r.record.id,
            comments: r.comments,
            target: { case: episodeId },
            filter: (c) => c.target && c.target.case === episodeId,
          }),
        ),
      ),
    ),
  );
}

// ---------- router ----------

async function route() {
  leaveView();
  updateNav();
  const [path, query] = location.hash.replace(/^#/, "").split("?");
  const params = new URLSearchParams(query || "");
  const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
  try {
    if (!parts.length || parts[0] === "runs") await viewRuns(params);
    else if (parts[0] === "run" && parts[2] === "unit")
      await viewUnit(parts[1], parts[3], parts[4]);
    else if (parts[0] === "run") await viewRun(parts[1], params);
    else if (parts[0] === "compare" && parts[1] === "unit") await viewCompareUnit(params);
    else if (parts[0] === "compare") await viewCompare(params);
    else if (parts[0] === "dataset" && parts[1]) await viewCase(parts[1]);
    else if (parts[0] === "dataset") await viewDataset(params);
    else if (parts[0] === "new-run") await viewNewRun(params);
    else if (parts[0] === "dreaming") await viewDreaming(params);
    else if (parts[0] === "jobs" && parts[1]) await viewJob(parts[1]);
    else if (parts[0] === "jobs") await viewJobs();
    else if (parts[0] === "setup") await viewSetup();
    else
      mount(
        $app,
        h(
          "div",
          { class: "card empty" },
          "Not found. ",
          h("a", { href: "#/runs" }, "Back to runs"),
        ),
      );
  } catch (e) {
    mount(
      $app,
      h(
        "div",
        { class: "card pad" },
        h("div", { class: "notice" }, e.message),
        h("a", { href: "#/runs" }, "Back to runs"),
      ),
    );
  }
  window.scrollTo(0, 0);
}

function initTheme() {
  const saved = local.get("theme", null);
  if (saved) document.documentElement.dataset.theme = saved;
  document.getElementById("theme-toggle").addEventListener("click", () => {
    const dark = document.documentElement.dataset.theme
      ? document.documentElement.dataset.theme === "dark"
      : matchMedia("(prefers-color-scheme: dark)").matches;
    document.documentElement.dataset.theme = dark ? "light" : "dark";
    local.set("theme", document.documentElement.dataset.theme);
  });
}

(async function main() {
  initTheme();
  try {
    CATALOG_LIST = await get("/api/catalog");
    CATALOG = Object.fromEntries(CATALOG_LIST.map((m) => [m.key, m]));
  } catch (e) {
    toast("Could not load the metric catalog: " + e.message, true);
  }
  window.addEventListener("hashchange", route);
  route();
})();
