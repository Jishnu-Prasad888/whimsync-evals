"use strict";

/* Dataset, new runs, jobs and setup pages: everything the CLI can do besides reading
 * results. Long-running work (image build, dataset add/synth, run, resume, rescore) is
 * submitted as a job, which the server executes by running the same CLI command.
 * Uses the helpers defined in app.js (h, api, get, toast, attempt, ...). */

/** replaceChildren that, like h(), flattens arrays and skips null/false children. */
function mount(el, ...kids) {
  el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));
}

// ---- view lifecycle: timers registered here stop when the route changes ----

const viewTimers = [];
function every(ms, fn) {
  viewTimers.push(setInterval(fn, ms));
}
function leaveView() {
  while (viewTimers.length) clearInterval(viewTimers.pop());
}

const JOB_BADGE = {
  queued: "info",
  running: "info",
  succeeded: "good",
  failed: "bad",
  cancelled: "warn",
  lost: "warn",
  orphaned: "warn",
};
function jobBadge(status) {
  return badge(status, JOB_BADGE[status]);
}

function duration(job) {
  if (!job.started_at) return "–";
  const end = job.finished_at ? new Date(job.finished_at) : new Date();
  const s = Math.max(0, Math.round((end - new Date(job.started_at)) / 1000));
  return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`;
}

async function startJob(method, path, body, okText) {
  const job = await attempt(() => api(method, path, body), okText || "Job queued");
  pollStatus();
  location.hash = `#/jobs/${enc(job.id)}`;
  return job;
}

function field(label, control, hint) {
  return h(
    "label",
    { class: "field" },
    h("span", { class: "field-label" }, label),
    control,
    hint ? h("span", { class: "muted small" }, hint) : null,
  );
}

const csvList = (s) =>
  (s || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

// ---- global status (jobs badge in the nav) ----

let lastRunningJob = null;
async function pollStatus() {
  let s;
  try {
    s = await get("/api/status");
  } catch {
    return;
  }
  const link = document.getElementById("nav-jobs");
  if (link)
    mount(
      link,
      "Jobs",
      s.active_jobs ? h("span", { class: "nav-count" }, String(s.active_jobs)) : null,
    );
  const running = s.running ? s.running.id : null;
  if (lastRunningJob && running !== lastRunningJob) {
    get(`/api/jobs/${enc(lastRunningJob)}`)
      .then(({ job }) => toast(`${job.title}: ${job.status}`, job.status === "failed"))
      .catch(() => {});
  }
  lastRunningJob = running;
  window.EVAL_STATUS = s;
  const pill = document.getElementById("job-pill");
  if (pill) {
    pill.hidden = !s.active_jobs;
    if (s.running) {
      pill.href = `#/jobs/${enc(s.running.id)}`;
      const queued = s.active_jobs - 1;
      mount(
        pill,
        h("span", { class: "dot", "aria-hidden": "true" }),
        `${s.running.title}${queued ? `, ${queued} waiting` : ""}`,
      );
      pill.title = "Open the live log";
    } else if (s.active_jobs) {
      pill.href = "#/jobs";
      mount(pill, `${s.active_jobs} job${s.active_jobs === 1 ? "" : "s"} waiting`);
    }
  }
}
setInterval(pollStatus, 5000);
pollStatus();

// ---- Dataset list ----

// ---- Documents: cases grouped as documents x versions ----

const VERSIONS = [
  ["digital", "Digital"],
  ["scanned-noisy", "Scanned"],
  ["photo", "Photo"],
];
const VERSION_TAGS = new Set(["digital", "scanned_noisy", "photo"]);
const SUITES = {
  synthetic: {
    title: "Generated documents",
    note: "Twelve document types, each as a clean digital PDF, a noisy scan and a phone photo. The expected output is exact.",
  },
  links: {
    title: "Link tests",
    note: "Edge cases for turning PDF link annotations into Markdown links. The expected output is exact.",
  },
};
function suiteInfo(suite) {
  return (
    SUITES[suite] || {
      title: suite === "core" ? "Your documents" : `Your documents: ${suite}`,
      note: "PDFs you added. Their expected output starts as a draft copied from the max tier, so review it before trusting the scores.",
      own: true,
    }
  );
}
function humanize(id) {
  const t = id.replace(/^(syn|links)-/, "").replaceAll("-", " ");
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** Group cases into documents; generated cases share a document across their versions. */
function groupDocuments(cases) {
  const docs = new Map();
  for (const c of cases) {
    const m = /^syn-(.+)-(digital|scanned-noisy|photo)$/.exec(c.id);
    const key = m ? `syn:${m[1]}` : c.id;
    if (!docs.has(key))
      docs.set(key, {
        key,
        suite: c.suite,
        title: humanize(m ? m[1] : c.id),
        description: (c.description || "").replace(/\s*\((digital|scanned_noisy|photo)\)\s*$/, ""),
        versions: {},
        cases: [],
        tags: new Set(),
      });
    const d = docs.get(key);
    d.cases.push(c);
    if (m) d.versions[m[2]] = c;
    // the version and the suite name are shown elsewhere; keep what the document tests
    for (const t of c.tags) if (!VERSION_TAGS.has(t) && t !== c.suite) d.tags.add(t);
  }
  return [...docs.values()];
}
function reviewed(c) {
  return c.gold_status === "verified" && c.labels_status === "verified";
}
function bySuite(items) {
  const out = {};
  for (const it of items) (out[it.suite] ||= []).push(it);
  // your own documents first, then generated suites
  const rank = (suite) => (suiteInfo(suite).own ? 0 : suite === "synthetic" ? 1 : 2);
  return Object.entries(out).sort(([x], [y]) => rank(x) - rank(y) || x.localeCompare(y));
}

async function viewDataset(params) {
  const data = await get("/api/dataset");
  let q = params.get("q") || "";
  const addHost = h("div");
  const listHost = h("div", { class: "stack" });
  const openAdd = () => {
    mount(
      addHost,
      addForm(Object.keys(data.suites), () => mount(addHost)),
    );
    addHost.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  const docs = groupDocuments(data.cases);
  const drafts = data.cases.filter((c) => !reviewed(c)).length;

  const search = h("input", {
    type: "search",
    class: "grow",
    placeholder: "Search documents and checks",
    value: q,
    "aria-label": "Search documents",
    oninput: (e) => {
      q = e.target.value;
      draw();
    },
  });

  const versionCell = (d) =>
    Object.keys(d.versions).length
      ? h(
          "div",
          { class: "versions" },
          VERSIONS.map(([v, label]) =>
            d.versions[v]
              ? h(
                  "a",
                  {
                    class: `version${reviewed(d.versions[v]) ? "" : " draft"}`,
                    href: `#/dataset/${enc(d.versions[v].id)}`,
                    title: d.versions[v].id,
                  },
                  label,
                )
              : null,
          ),
        )
      : h(
          "a",
          { class: "version", href: `#/dataset/${enc(d.cases[0].id)}` },
          d.cases[0].quality_mode === "ranges"
            ? `${d.cases[0].units} page range${d.cases[0].units === 1 ? "" : "s"}`
            : `${d.cases[0].units} page${d.cases[0].units === 1 ? "" : "s"}`,
        );

  function draw() {
    const needle = q.toLowerCase();
    const shown = docs.filter(
      (d) =>
        !needle ||
        `${d.title} ${d.description} ${[...d.tags].join(" ")} ${d.cases.map((c) => c.id).join(" ")}`
          .toLowerCase()
          .includes(needle),
    );
    if (!data.cases.length) {
      mount(
        listHost,
        h(
          "div",
          { class: "card pad empty-state big" },
          h("h2", {}, "No documents yet"),
          h(
            "p",
            { class: "lede" },
            "Add your own PDFs, or generate the built-in test documents (12 document types in three versions, plus link tests) to get started in a minute.",
          ),
          h(
            "div",
            { class: "page-actions" },
            h("button", { class: "primary", onclick: openAdd }, "Add PDFs"),
            h(
              "button",
              { onclick: () => startJob("POST", "/api/dataset/synth", { links: true }) },
              "Generate test documents",
            ),
          ),
        ),
      );
      return;
    }
    mount(
      listHost,
      shown.length
        ? bySuite(shown).map(([suite, items]) => {
            const info = suiteInfo(suite);
            const caseCount = items.reduce((n, d) => n + d.cases.length, 0);
            return h(
              "section",
              { class: "card suite-card" },
              h(
                "header",
                { class: "suite-card-head" },
                h(
                  "div",
                  {},
                  h("h2", {}, info.title, h("span", { class: "count" }, String(items.length))),
                  h("p", { class: "lede" }, info.note),
                ),
                h(
                  "a",
                  { class: "btn small", href: `#/new-run?suite=${enc(suite)}` },
                  `Run all ${caseCount}`,
                ),
              ),
              h(
                "div",
                { class: "table-wrap" },
                h(
                  "table",
                  { class: "doc-table" },
                  h(
                    "thead",
                    {},
                    h(
                      "tr",
                      {},
                      h("th", {}, "Document"),
                      h("th", {}, Object.keys(items[0].versions).length ? "Versions" : "Scored"),
                      h("th", {}, "Checks"),
                      h("th", {}, "Expected output"),
                    ),
                  ),
                  h(
                    "tbody",
                    {},
                    items.map((d) => {
                      const ok = d.cases.every(reviewed);
                      return h(
                        "tr",
                        {},
                        h(
                          "td",
                          {},
                          h(
                            "a",
                            { class: "doc-title", href: `#/dataset/${enc(d.cases[0].id)}` },
                            d.title,
                          ),
                          d.description ? h("div", { class: "doc-desc" }, d.description) : null,
                        ),
                        h("td", {}, versionCell(d)),
                        h(
                          "td",
                          {},
                          h(
                            "div",
                            { class: "tag-list" },
                            [...d.tags].map((t) =>
                              h("span", { class: "tag" }, t.replaceAll("_", " ")),
                            ),
                          ),
                        ),
                        h(
                          "td",
                          {},
                          ok
                            ? h("span", { class: "state good" }, "Reviewed")
                            : h("span", { class: "state warn" }, "Draft, needs review"),
                        ),
                      );
                    }),
                  ),
                ),
              ),
            );
          })
        : h("div", { class: "card pad empty" }, "No documents match your search."),
    );
  }
  draw();

  mount(
    $app,
    h(
      "div",
      {},
      h(
        "header",
        { class: "page-head" },
        h(
          "div",
          {},
          h("h1", {}, "Documents"),
          h(
            "p",
            { class: "lede" },
            "What every run is scored against: each document's PDF, the Markdown it should produce, and what each page should be routed to.",
          ),
        ),
        h(
          "div",
          { class: "page-actions" },
          h(
            "button",
            {
              title: "Look for missing files, changed PDFs and invalid labels",
              onclick: async () => {
                const r = await attempt(() => get("/api/dataset/check"));
                if (r.problems.length)
                  toast(`${r.problems.length} problem(s): ${r.problems[0]}`, true);
                else toast(`All ${r.cases} cases are consistent`);
              },
            },
            "Check files",
          ),
          h(
            "button",
            {
              title:
                "Regenerate the generated documents and link tests (extractor-eval dataset synth)",
              onclick: () => startJob("POST", "/api/dataset/synth", { links: true }),
            },
            "Regenerate test documents",
          ),
          h("button", { class: "primary", onclick: openAdd }, "Add PDFs"),
        ),
      ),
      data.cases.length
        ? h(
            "div",
            { class: "summary-strip" },
            h("div", {}, h("b", {}, String(docs.length)), " documents"),
            h("div", {}, h("b", {}, String(data.cases.length)), " test cases"),
            h(
              "div",
              {},
              drafts
                ? [h("b", { class: "warn-text" }, String(drafts)), " need review"]
                : [h("b", { class: "good-text" }, "All"), " reviewed"],
            ),
          )
        : null,
      addHost,
      data.cases.length ? h("div", { class: "toolbar" }, search) : null,
      listHost,
    ),
  );
  if (params.get("add")) openAdd();
}

/** Upload one or more PDFs, then add each as a case (one `dataset add` job per file). */
function addForm(suites, close) {
  const uploads = []; // {file, token, pages, row fields}
  const list = h("div", { class: "upload-list" });
  const status = h("span", { class: "muted small" });
  const suiteInput = h("input", {
    type: "text",
    value: "mine",
    list: "suite-list",
    style: "width:140px",
    "aria-label": "Suite",
  });
  const tierSel = h(
    "select",
    { "aria-label": "Draft tier" },
    ["max", "balanced", "none"].map((t) =>
      h("option", { value: t }, t === "none" ? "none (empty gold)" : t),
    ),
  );
  const force = h("input", { type: "checkbox" });
  const fileInput = h("input", {
    type: "file",
    accept: "application/pdf,.pdf",
    multiple: true,
    onchange: (e) => handleFiles([...e.target.files]),
  });
  const drop = h(
    "div",
    {
      class: "dropzone",
      tabindex: "0",
      role: "button",
      onclick: () => fileInput.click(),
      onkeydown: (e) => e.key === "Enter" && fileInput.click(),
      ondragover: (e) => {
        e.preventDefault();
        drop.classList.add("over");
      },
      ondragleave: () => drop.classList.remove("over"),
      ondrop: (e) => {
        e.preventDefault();
        drop.classList.remove("over");
        handleFiles(
          [...e.dataTransfer.files].filter(
            (f) => /\.pdf$/i.test(f.name) || f.type === "application/pdf",
          ),
        );
      },
    },
    h("b", {}, "Drop PDFs here"),
    " or click to choose files",
  );

  async function handleFiles(files) {
    for (const file of files) {
      const entry = { file, token: null, error: null };
      uploads.push(entry);
      drawList();
      try {
        const res = await fetch("/api/uploads", {
          method: "POST",
          headers: {
            "X-Filename": encodeURIComponent(file.name),
            "Content-Type": "application/pdf",
          },
          body: file,
        });
        const out = await res.json();
        if (!res.ok) throw new Error(out.detail || res.statusText);
        Object.assign(entry, { token: out.upload, pages: out.pages, id: out.suggested_id });
      } catch (e) {
        entry.error = e.message;
      }
      drawList();
    }
  }

  function drawList() {
    mount(
      list,
      ...uploads.map((u, i) =>
        h(
          "div",
          { class: "upload-row" },
          h(
            "div",
            {},
            h("b", {}, u.file.name),
            h(
              "div",
              { class: "muted small" },
              u.error
                ? h("span", { style: "color:var(--bad)" }, u.error)
                : u.token
                  ? `${u.pages} page(s) uploaded`
                  : "uploading…",
            ),
          ),
          u.token
            ? [
                field(
                  "Case id",
                  h("input", {
                    type: "text",
                    value: u.id,
                    oninput: (e) => (u.id = e.target.value),
                    "aria-label": "Case id",
                  }),
                ),
                field(
                  "Description",
                  h("input", {
                    type: "text",
                    value: u.description || "",
                    oninput: (e) => (u.description = e.target.value),
                    "aria-label": "Description",
                  }),
                ),
                field(
                  "Score only these ranges",
                  h("input", {
                    type: "text",
                    placeholder: "e.g. income:40-43, notes:88-90",
                    value: u.ranges || "",
                    oninput: (e) => (u.ranges = e.target.value),
                    "aria-label": "Ranges",
                  }),
                  u.pages > 15
                    ? "Large PDF: name the pages to score; the rest only counts for speed and cost."
                    : "Empty = score every page.",
                ),
              ]
            : null,
          h(
            "button",
            {
              class: "ghost small",
              "aria-label": `Remove ${u.file.name}`,
              onclick: () => {
                uploads.splice(i, 1);
                drawList();
              },
            },
            "×",
          ),
        ),
      ),
    );
  }

  async function submit() {
    const ready = uploads.filter((u) => u.token);
    if (!ready.length) return toast("Upload at least one PDF first", true);
    let last = null;
    for (const u of ready) {
      try {
        last = await api("POST", "/api/dataset/add", {
          upload: u.token,
          id: (u.id || "").trim(),
          suite: suiteInput.value.trim() || "core",
          description: u.description || "",
          ranges: csvList(u.ranges),
          draft_tier: tierSel.value,
          force: force.checked,
        });
        u.done = true;
      } catch (e) {
        toast(`${u.file.name}: ${e.message}`, true);
      }
    }
    if (last) {
      toast(`${ready.filter((u) => u.done).length} case(s) queued`);
      pollStatus();
      location.hash =
        ready.filter((u) => u.done).length === 1 ? `#/jobs/${enc(last.id)}` : "#/jobs";
    }
  }

  return h(
    "div",
    { class: "card pad", style: "margin-bottom:14px" },
    h("h3", {}, "Add PDFs to the dataset"),
    h(
      "p",
      { class: "muted small" },
      "Each PDF becomes a case. The classifier suggests page labels, and the draft tier's output seeds DRAFT expected Markdown that you correct on the case page, then mark verified.",
    ),
    drop,
    fileInput,
    list,
    h(
      "div",
      { class: "toolbar", style: "margin-top:10px" },
      field("Suite", suiteInput),
      h(
        "datalist",
        { id: "suite-list" },
        suites.map((s) => h("option", { value: s })),
      ),
      field("Seed draft gold from", tierSel),
      h("label", { class: "small" }, force, " replace existing case"),
      h("span", { style: "flex:1" }),
      status,
      h("button", { class: "ghost", onclick: close }, "Cancel"),
      h("button", { class: "primary", onclick: submit }, "Add cases"),
    ),
  );
}

// ---- Case detail: edit gold, labels, status ----

async function viewCase(caseId) {
  const c = await get(`/api/dataset/cases/${enc(caseId)}`);
  const data = await get("/api/dataset");
  const patch = async (body, msg) => {
    await attempt(() => api("PATCH", `/api/dataset/cases/${enc(caseId)}`, body), msg);
    route();
  };
  const statusSeg = (key, value) =>
    seg(
      [
        ["draft", "draft"],
        ["verified", "verified"],
      ],
      value,
      (v) => patch({ [key]: v }, `${key.replace("_status", "")} marked ${v}`),
    );

  const descInput = h("input", {
    type: "text",
    value: c.description,
    class: "grow",
    "aria-label": "Description",
  });
  const suiteInput = h("input", {
    type: "text",
    value: c.suite,
    list: "suite-list2",
    style: "width:140px",
    "aria-label": "Suite",
  });

  const header = h(
    "div",
    {},
    h("div", { class: "crumbs" }, h("a", { href: "#/dataset" }, "Documents"), " / ", c.id),
    h(
      "div",
      { class: "page-head" },
      h(
        "div",
        {},
        h("h1", {}, humanize(c.id.replace(/-(digital|scanned-noisy|photo)$/, ""))),
        h(
          "p",
          { class: "lede" },
          c.description || "",
          /-(digital|scanned-noisy|photo)$/.test(c.id)
            ? ` ${{ digital: "Digital", "scanned-noisy": "Scanned", photo: "Photo" }[/-(digital|scanned-noisy|photo)$/.exec(c.id)[1]]} version.`
            : "",
        ),
      ),
      h(
        "div",
        { class: "toolbar", style: "margin:0" },
        h(
          "button",
          { class: "primary", onclick: () => setHashParams("#/new-run", { cases: c.id }) },
          "Run this case",
        ),
        h(
          "button",
          {
            class: "danger",
            onclick: async () => {
              if (
                !confirm(
                  `Delete case ${c.id}, its PDF and expected Markdown? Past runs keep their outputs.`,
                )
              )
                return;
              await attempt(() => api("DELETE", `/api/dataset/cases/${enc(c.id)}`), "Case deleted");
              location.hash = "#/dataset";
            },
          },
          "Delete case",
        ),
      ),
    ),
    h(
      "div",
      { class: "meta-line" },
      h("span", {}, "mode ", h("b", {}, c.quality_mode)),
      h("span", {}, "pages ", h("b", {}, c.page_count)),
      h("span", {}, "units ", h("b", {}, c.units)),
      h("span", { class: "mono" }, c.pdf),
    ),
    c.problems.map((p) => h("div", { class: "notice" }, p)),
    h(
      "div",
      { class: "card pad", style: "margin:10px 0" },
      h(
        "div",
        { class: "toolbar", style: "margin:0" },
        field("Expected Markdown (gold)", statusSeg("gold_status", c.gold_status)),
        field("Page labels", statusSeg("labels_status", c.labels_status)),
        field("Suite", suiteInput),
        h(
          "datalist",
          { id: "suite-list2" },
          Object.keys(data.suites).map((s) => h("option", { value: s })),
        ),
        field("Description", descInput),
        h(
          "button",
          {
            onclick: () =>
              patch({ suite: suiteInput.value, description: descInput.value }, "Saved"),
          },
          "Save details",
        ),
      ),
      c.gold_status !== "verified"
        ? h(
            "p",
            { class: "small muted", style: "margin:8px 0 0" },
            "Draft: correct each unit's Markdown below against the page images, then mark it verified. Until then its scores only appear in the 'All units' view.",
          )
        : null,
    ),
  );

  const units = c.unit_list.map((u) => goldEditor(c, u));
  mount(
    $app,
    header,
    h("h2", {}, "Expected Markdown"),
    units.length
      ? units
      : h("div", { class: "card empty" }, "No units: this case has no gold files."),
    h("h2", {}, "Page labels"),
    labelsTable(c, data),
    c.links.length
      ? h(
          "div",
          { class: "card pad", style: "margin-top:14px" },
          h("h3", {}, `Expected links (${c.links.length})`),
          h(
            "div",
            { class: "small" },
            c.links.map((l) =>
              h("div", {}, `p${l.page} `, h("span", { class: "mono" }, `[${l.anchor}](${l.url})`)),
            ),
          ),
        )
      : null,
  );
}

function goldEditor(c, u) {
  let saved = u.gold;
  const ta = h(
    "textarea",
    { class: "gold-input", spellcheck: "false", "aria-label": `Gold Markdown for ${u.id}` },
    u.gold,
  );
  const preview = h("div", { class: "pane-body" });
  const state = h("span", { class: "muted small" });
  let mode = "rendered";
  let timer = null;
  const refresh = () => {
    clearTimeout(timer);
    timer = setTimeout(() => fillPane(preview, ta.value, mode).catch(() => {}), 250);
  };
  const markDirty = () => {
    const dirty = ta.value !== saved;
    state.textContent = dirty ? "unsaved changes" : "saved";
    state.style.color = dirty ? "var(--warn)" : "";
  };
  const save = async () => {
    await attempt(
      () => api("PUT", `/api/dataset/cases/${enc(c.id)}/gold/${enc(u.id)}`, { markdown: ta.value }),
      `${u.id} saved`,
    );
    saved = ta.value;
    markDirty();
  };
  ta.addEventListener("input", () => {
    markDirty();
    refresh();
  });
  ta.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "s") {
      e.preventDefault();
      save();
    }
  });
  const modeSeg = h("span");
  const drawSeg = () =>
    mount(
      modeSeg,
      seg(
        [
          ["rendered", "Rendered"],
          ["raw", "Raw"],
        ],
        mode,
        (m) => {
          mode = m;
          drawSeg();
          refresh();
        },
      ),
    );
  drawSeg();
  markDirty();
  refresh();
  return h(
    "div",
    { class: "card pad", style: "margin-bottom:14px" },
    h(
      "div",
      { class: "page-head", style: "margin:0 0 8px" },
      h(
        "h3",
        { style: "margin:0" },
        `${u.id} · page${u.pages.length > 1 ? "s" : ""} ${u.pages[0]}${u.pages.length > 1 ? "–" + u.pages[u.pages.length - 1] : ""}`,
      ),
      h("span", { class: "mono small muted" }, u.gold_file),
    ),
    h(
      "div",
      { class: "sbs gold-grid", style: "--cols:3;margin-top:10px" },
      h(
        "div",
        { class: "card pane" },
        h(
          "div",
          { class: "pane-head" },
          h("span", { class: "title" }, "Source PDF"),
          h("span", { class: "muted small" }, "click to enlarge"),
        ),
        h(
          "div",
          { class: "pane-body source-pages" },
          u.pages.slice(0, 20).map((p) =>
            h("img", {
              src: `/api/cases/${enc(c.id)}/pages/${p}.png?scale=1.6`,
              alt: `Source page ${p}`,
              loading: "lazy",
              onclick: () =>
                window.open(
                  `/api/cases/${enc(c.id)}/pages/${p}.png?scale=2.5`,
                  "_blank",
                  "noopener",
                ),
            }),
          ),
          u.pages.length > 20
            ? h("div", { class: "muted small" }, `+${u.pages.length - 20} more pages`)
            : null,
        ),
      ),
      h(
        "div",
        { class: "card pane" },
        h("div", { class: "pane-head" }, h("span", { class: "title" }, "Edit"), state),
        ta,
      ),
      h(
        "div",
        { class: "card pane" },
        h("div", { class: "pane-head" }, h("span", { class: "title" }, "Preview"), modeSeg),
        preview,
      ),
    ),
    h(
      "div",
      { class: "toolbar", style: "margin:8px 0 0" },
      h("button", { class: "primary", onclick: save }, "Save"),
      h(
        "button",
        {
          onclick: () => {
            ta.value = saved;
            markDirty();
            refresh();
          },
        },
        "Revert",
      ),
      h(
        "span",
        { class: "muted small" },
        "Ctrl+S saves. Run 'Rescore' on a past run to apply new gold without API calls.",
      ),
    ),
  );
}

function labelsTable(c, data) {
  const pages = new Set(Object.keys(c.page_labels).map(Number));
  for (const u of c.unit_list) for (const p of u.pages) pages.add(p);
  const rows = [...pages]
    .sort((a, b) => a - b)
    .map((p) => labelRow(c, data, p, c.page_labels[String(p)] || {}));
  const addInput = h("input", {
    type: "number",
    min: 1,
    max: c.page_count,
    placeholder: "page",
    style: "width:90px",
    "aria-label": "Page number to label",
  });
  return h(
    "div",
    { class: "card pad" },
    h(
      "p",
      { class: "small muted", style: "margin-top:0" },
      "Expected route drives the routing metrics (a vlm_required page parsed natively is a false native). Reasons must be classifier reason names; use tags for your own labels. Changes save immediately.",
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
            [
              "Page",
              "Expected route",
              "Expected classifier reasons",
              "Tags",
              "Required phrases (one per line)",
            ].map((x) => h("th", {}, x)),
          ),
        ),
        h("tbody", {}, rows),
      ),
    ),
    h(
      "div",
      { class: "toolbar", style: "margin:8px 0 0" },
      addInput,
      h(
        "button",
        {
          onclick: async () => {
            const p = Number(addInput.value);
            if (!p) return;
            await attempt(
              () =>
                api("PUT", `/api/dataset/cases/${enc(c.id)}/labels/${p}`, {
                  expected_route: "either_acceptable",
                }),
              `Page ${p} labelled`,
            );
            route();
          },
        },
        "Label another page",
      ),
    ),
  );
}

function labelRow(c, data, page, label) {
  const put = (body) =>
    attempt(
      () => api("PUT", `/api/dataset/cases/${enc(c.id)}/labels/${page}`, body),
      `p${page} saved`,
    );
  const routeSel = h(
    "select",
    {
      "aria-label": `Route for page ${page}`,
      onchange: (e) => put({ expected_route: e.target.value || null }),
    },
    h("option", { value: "" }, "(unlabelled)"),
    data.routes.map((r) =>
      h("option", { value: r, selected: label.expected_route === r }, r.replace("_", " ")),
    ),
  );
  const reasons = new Set(label.expected_classifier_reasons || []);
  const reasonBoxes = h(
    "div",
    { class: "chips" },
    data.reasons.map((r) =>
      h(
        "label",
        { class: "small nowrap" },
        h("input", {
          type: "checkbox",
          checked: reasons.has(r),
          onchange: (e) => {
            e.target.checked ? reasons.add(r) : reasons.delete(r);
            put({ expected_classifier_reasons: [...reasons] });
          },
        }),
        " ",
        r,
      ),
    ),
  );
  const tags = h("input", {
    type: "text",
    value: (label.tags || []).join(", "),
    placeholder: "comma separated",
    "aria-label": `Tags for page ${page}`,
    onchange: (e) => put({ tags: csvList(e.target.value) }),
  });
  const phrases = h(
    "textarea",
    {
      rows: 2,
      "aria-label": `Required phrases for page ${page}`,
      onchange: (e) => put({ required_phrases: e.target.value.split("\n") }),
    },
    (label.required_phrases || []).join("\n"),
  );
  return h(
    "tr",
    {},
    h(
      "td",
      { class: "num" },
      h(
        "a",
        {
          href: `/api/cases/${enc(c.id)}/pages/${page}.png?scale=1.5`,
          target: "_blank",
          rel: "noopener",
        },
        page,
      ),
    ),
    h("td", {}, routeSel),
    h("td", {}, reasonBoxes),
    h("td", {}, tags),
    h("td", {}, phrases),
  );
}

// ---- New run ----

const TIER_INFO = {
  balanced: {
    title: "Balanced",
    text: "Reads the PDF's own text and sends only pages that need it (scans, images) to the VLM. Fast and cheap.",
  },
  max: {
    title: "Max",
    text: "Sends every page through the VLM. Slowest and most expensive; usually best on scans and photos.",
  },
};

async function viewNewRun(params) {
  const [data, imgs, status] = await Promise.all([
    get("/api/dataset"),
    get("/api/images"),
    get("/api/status"),
  ]);
  const byId = Object.fromEntries(data.cases.map((c) => [c.id, c]));
  const picked = new Set(csvList(params.get("cases")).filter((id) => byId[id]));
  const pickedSuite = params.get("suite");
  if (pickedSuite) for (const c of data.cases) if (c.suite === pickedSuite) picked.add(c.id);
  const tierParam = csvList(params.get("tiers")).filter((t) => status.tiers.includes(t));
  const tiers = new Set(tierParam.length ? tierParam : status.tiers);
  const docs = groupDocuments(data.cases);
  let q = "";

  const docsHost = h("div", { class: "stack" });
  const countHost = h("span", { class: "muted" });
  const presetsHost = h("div", { class: "presets" });
  const summary = h("div", { class: "run-summary" });
  const startBtn = h("button", { class: "primary big" }, "Start run");

  // ---- settings controls ----
  // Images Docker still has; images.json can outlive a prune.
  const usable = imgs.images.filter((i) => i.available !== false);
  const wanted = params.get("image");
  const wantedGone = wanted && !usable.some((i) => i.tag === wanted);
  const chosen = wantedGone || !wanted ? usable[0]?.tag : wanted;
  const imageSel = h(
    "select",
    { id: "nr-image" },
    imgs.images.map((i) =>
      h(
        "option",
        { value: i.tag, selected: i.tag === chosen, disabled: i.available === false },
        `${i.tag}${i.tag === usable[0]?.tag ? " (newest)" : ""}${i.dirty ? ", uncommitted changes" : ""}${i.available === false ? " (removed from Docker)" : ""}`,
      ),
    ),
  );
  const label = h("input", {
    type: "text",
    id: "nr-name",
    value: params.get("label") || "",
    placeholder: "e.g. new table prompt",
  });
  const groups = h("input", {
    type: "text",
    id: "nr-groups",
    value: params.get("groups") || "",
    placeholder: "comma separated",
  });
  const judge = h("input", {
    type: "checkbox",
    role: "switch",
    checked: params.has("judge") ? params.get("judge") === "1" : status.gemini_key,
    onchange: () => {
      judgeModel.disabled = !judge.checked;
      drawSummary();
    },
  });
  const judgeModel = h("input", {
    type: "text",
    id: "nr-judge-model",
    value: params.get("judge_model") || status.judge_model,
  });
  const model = h("input", {
    type: "text",
    id: "nr-model",
    value: params.get("model") || "",
    placeholder: "GEMINI_MODEL from .env",
  });
  const perf = h("input", {
    type: "number",
    id: "nr-perf",
    min: 0,
    max: 10,
    value: params.get("perf") || 0,
    oninput: () => drawSummary(),
  });

  const tierCards = h(
    "div",
    { class: "option-cards" },
    status.tiers.map((t) => {
      const info = TIER_INFO[t] || { title: t, text: "" };
      const box = h("input", {
        type: "checkbox",
        checked: tiers.has(t),
        onchange: (e) => {
          e.target.checked ? tiers.add(t) : tiers.delete(t);
          card.classList.toggle("on", e.target.checked);
          drawSummary();
        },
      });
      const card = h(
        "label",
        { class: `option-card${tiers.has(t) ? " on" : ""}` },
        box,
        h("span", {}, h("b", {}, info.title), info.text ? h("small", {}, info.text) : null),
      );
      return card;
    }),
  );

  // ---- document selection ----
  const setPicked = (ids, on) => {
    for (const id of ids) on ? picked.add(id) : picked.delete(id);
    drawDocs();
  };
  const presets = () => {
    const ids = (f) => data.cases.filter(f).map((c) => c.id);
    const list = [
      ["Everything", ids(() => true)],
      ["Your documents", ids((c) => suiteInfo(c.suite).own)],
      ["Generated: digital", ids((c) => c.suite === "synthetic" && c.id.endsWith("-digital"))],
      [
        "Generated: scans and photos",
        ids((c) => c.suite === "synthetic" && !c.id.endsWith("-digital")),
      ],
      ["Link tests", ids((c) => c.suite === "links")],
    ];
    return list.filter(([, xs]) => xs.length);
  };
  const box = (ids, labelText) => {
    const all = ids.length > 0 && ids.every((id) => picked.has(id));
    const some = ids.some((id) => picked.has(id));
    const el = h("input", {
      type: "checkbox",
      checked: all,
      "aria-label": labelText,
      onchange: (e) => setPicked(ids, e.target.checked),
    });
    el.indeterminate = some && !all;
    return el;
  };

  function drawDocs() {
    const needle = q.toLowerCase();
    const shown = docs.filter(
      (d) =>
        !needle ||
        `${d.title} ${d.description} ${[...d.tags].join(" ")}`.toLowerCase().includes(needle),
    );
    mount(countHost, `${picked.size} of ${data.cases.length} test cases selected`);
    mount(
      presetsHost,
      presets().map(([name, ids]) => {
        const exact = ids.length === picked.size && ids.every((id) => picked.has(id));
        return h(
          "button",
          {
            class: `preset${exact ? " on" : ""}`,
            "aria-pressed": String(exact),
            onclick: () => {
              picked.clear();
              for (const id of ids) picked.add(id);
              drawDocs();
            },
          },
          name,
          h("span", { class: "count" }, String(ids.length)),
        );
      }),
    );
    mount(
      docsHost,
      bySuite(shown).map(([suite, items]) => {
        const info = suiteInfo(suite);
        const suiteIds = items.flatMap((d) => d.cases.map((c) => c.id));
        const hasVersions = items.some((d) => Object.keys(d.versions).length);
        return h(
          "section",
          { class: "pick-suite" },
          h(
            "label",
            { class: "pick-suite-head" },
            box(suiteIds, `Select all ${info.title}`),
            h("b", {}, info.title),
            h(
              "span",
              { class: "muted small" },
              `${suiteIds.filter((id) => picked.has(id)).length} of ${suiteIds.length}`,
            ),
          ),
          hasVersions
            ? h(
                "table",
                { class: "pick-grid" },
                h(
                  "thead",
                  {},
                  h(
                    "tr",
                    {},
                    h("th", {}, "Document"),
                    VERSIONS.map(([v, vlabel]) => {
                      const ids = items.map((d) => d.versions[v]?.id).filter(Boolean);
                      return h(
                        "th",
                        { class: "center" },
                        h("label", { class: "col-pick" }, box(ids, `All ${vlabel}`), vlabel),
                      );
                    }),
                  ),
                ),
                h(
                  "tbody",
                  {},
                  items.map((d) =>
                    h(
                      "tr",
                      {},
                      h(
                        "td",
                        {},
                        h(
                          "label",
                          { class: "row-pick" },
                          box(
                            d.cases.map((c) => c.id),
                            `All versions of ${d.title}`,
                          ),
                          h("span", { title: d.description }, d.title),
                        ),
                      ),
                      VERSIONS.map(([v, vlabel]) =>
                        h(
                          "td",
                          { class: "center" },
                          d.versions[v]
                            ? h("input", {
                                type: "checkbox",
                                "aria-label": `${d.title}, ${vlabel}`,
                                checked: picked.has(d.versions[v].id),
                                onchange: (e) => setPicked([d.versions[v].id], e.target.checked),
                              })
                            : null,
                        ),
                      ),
                    ),
                  ),
                ),
              )
            : h(
                "div",
                { class: "pick-list" },
                items.map((d) => {
                  const c = d.cases[0];
                  return h(
                    "label",
                    { class: "pick-item" },
                    h("input", {
                      type: "checkbox",
                      checked: picked.has(c.id),
                      onchange: (e) => setPicked([c.id], e.target.checked),
                    }),
                    h(
                      "span",
                      {},
                      h("b", {}, d.title),
                      reviewed(c) ? null : h("span", { class: "state warn" }, "draft"),
                      d.description ? h("small", {}, d.description) : null,
                    ),
                  );
                }),
              ),
        );
      }),
      shown.length ? null : h("p", { class: "muted" }, "No documents match your search."),
    );
    drawSummary();
  }

  function drawSummary() {
    const cases = [...picked].map((id) => byId[id]);
    const nTiers = status.tiers.filter((t) => tiers.has(t)).length;
    const units = cases.reduce((n, c) => n + c.units, 0);
    const problems = [];
    if (!usable.length) problems.push("Build an extractor image first, on Setup.");
    if (!cases.length) problems.push("Select at least one document.");
    if (!nTiers) problems.push("Choose at least one tier.");
    const drafts = cases.filter((c) => !reviewed(c)).length;
    const stat = (n, text) =>
      h("div", { class: "rs-stat" }, h("b", {}, String(n)), h("span", {}, text));
    mount(
      summary,
      h(
        "div",
        { class: "rs-stats" },
        stat(cases.length, cases.length === 1 ? "test case" : "test cases"),
        stat(cases.length * nTiers, "parses"),
        stat(judge.checked ? units * nTiers : 0, "judge calls"),
      ),
      problems.length
        ? h("p", { class: "warn-text small" }, problems[0])
        : h(
            "p",
            { class: "muted small" },
            `Each document is parsed with ${nTiers === 1 ? "one tier" : `${nTiers} tiers`}${judge.checked ? " and checked by the Gemini judge" : ", scored with exact checks only"}.`,
            Number(perf.value) ? ` Plus ${perf.value} timing repeats per small case.` : "",
            drafts
              ? ` ${drafts} selected case${drafts === 1 ? " has" : "s have"} draft expected output.`
              : "",
          ),
    );
    startBtn.disabled = problems.length > 0;
  }

  drawDocs();
  judgeModel.disabled = !judge.checked;

  startBtn.addEventListener("click", () =>
    startJob(
      "POST",
      "/api/runs/start",
      {
        cases: [...picked],
        tiers: status.tiers.filter((t) => tiers.has(t)),
        image: imageSel.value || null,
        label: label.value.trim() || null,
        groups: csvList(groups.value),
        judge: judge.checked,
        judge_model: judgeModel.value.trim() || null,
        perf_repeats: Number(perf.value) || 0,
        model: model.value.trim() || null,
      },
      "Run started",
    ),
  );

  const notices = [
    wantedGone && usable.length
      ? h(
          "div",
          { class: "notice" },
          `The earlier run used image ${wanted}, which is no longer in Docker (probably pruned). This run will use ${usable[0].tag} instead, so scores also reflect any extractor changes between them. To repeat it exactly, `,
          h("a", { href: "#/setup" }, "rebuild that commit on Setup"),
          ".",
        )
      : null,
    !usable.length
      ? h(
          "div",
          { class: "notice" },
          imgs.images.length
            ? "Every recorded extractor image has been removed from Docker. "
            : "There's no extractor image yet. ",
          h("a", { href: "#/setup" }, "Build one on Setup"),
          ", then come back.",
        )
      : null,
    !status.gemini_key
      ? h(
          "div",
          { class: "notice" },
          "GEMINI_API_KEY isn't set in whimsync-evals/.env, so VLM pages fall back to plain text and the judge is off.",
        )
      : null,
  ];
  const fieldRow = (forId, text, control, hint) =>
    h(
      "div",
      { class: "field" },
      h("label", { class: "field-label", for: forId }, text),
      control,
      hint ? h("small", { class: "muted" }, hint) : null,
    );

  mount(
    $app,
    h(
      "div",
      {},
      h(
        "header",
        { class: "page-head" },
        h(
          "div",
          {},
          h("h1", {}, "New run"),
          h(
            "p",
            { class: "lede" },
            "Choose documents and how to parse them. The run appears under Runs, with scores, when it finishes.",
          ),
        ),
      ),
      notices,
      data.cases.length
        ? h(
            "div",
            { class: "run-form" },
            h(
              "section",
              { class: "card pad" },
              h(
                "div",
                { class: "section-head" },
                h("div", {}, h("h2", {}, "1. Documents"), countHost),
                h(
                  "div",
                  { class: "page-actions" },
                  h("input", {
                    type: "search",
                    placeholder: "Search",
                    "aria-label": "Search documents",
                    oninput: (e) => {
                      q = e.target.value;
                      drawDocs();
                    },
                  }),
                  h(
                    "button",
                    { class: "ghost small", onclick: () => setPicked([...picked], false) },
                    "Clear",
                  ),
                ),
              ),
              presetsHost,
              docsHost,
            ),
            h(
              "aside",
              { class: "card pad run-settings" },
              h("h2", {}, "2. Settings"),
              h("div", { class: "field" }, h("span", { class: "field-label" }, "Tiers"), tierCards),
              h(
                "label",
                { class: "switch-row" },
                judge,
                h(
                  "span",
                  {},
                  h("b", {}, "Gemini judge"),
                  h(
                    "small",
                    {},
                    "A second model grades each page against its image. Turn off for exact checks only.",
                  ),
                ),
              ),
              fieldRow("nr-name", "Run name", label, "Optional. You can rename it later."),
              h(
                "details",
                { class: "more" },
                h("summary", {}, "More settings"),
                fieldRow(
                  "nr-image",
                  "Extractor image",
                  imageSel,
                  "Rebuild on Setup after changing whimsync's extractor code.",
                ),
                fieldRow("nr-groups", "Groups", groups),
                fieldRow("nr-judge-model", "Judge model", judgeModel),
                fieldRow("nr-model", "Extraction model", model),
                fieldRow(
                  "nr-perf",
                  "Timing repeats",
                  perf,
                  "Extra unscored parses per small case, for speed numbers.",
                ),
              ),
              summary,
              startBtn,
            ),
          )
        : h(
            "div",
            { class: "card pad empty-state big" },
            h("h2", {}, "No documents to run yet"),
            h(
              "p",
              { class: "lede" },
              "Add your own PDFs or generate the built-in test documents first.",
            ),
            h("a", { class: "btn primary", href: "#/dataset" }, "Go to Documents"),
          ),
    ),
  );
}

// ---- Jobs ----

async function viewJobs() {
  const host = h("div", { class: "card" });
  const draw = async () => {
    const jobs = await get("/api/jobs");
    mount(
      host,
      jobs.length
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
                  ["Job", "Status", "Queued", "Duration", "Result", ""].map((x) => h("th", {}, x)),
                ),
              ),
              h(
                "tbody",
                {},
                jobs.map((j) =>
                  h(
                    "tr",
                    { class: "clickable", onclick: () => (location.hash = `#/jobs/${enc(j.id)}`) },
                    h(
                      "td",
                      {},
                      h("a", { href: `#/jobs/${enc(j.id)}` }, j.title),
                      h("div", { class: "muted small mono" }, j.id),
                    ),
                    h(
                      "td",
                      {},
                      jobBadge(j.status),
                      j.error && j.status !== "succeeded"
                        ? h(
                            "div",
                            { class: "small", style: "color:var(--bad);max-width:360px" },
                            j.error,
                          )
                        : null,
                    ),
                    h("td", { class: "small nowrap" }, fmtDate(j.created_at)),
                    h("td", { class: "small nowrap" }, duration(j)),
                    h("td", { class: "small" }, jobLinks(j)),
                    h(
                      "td",
                      {},
                      ["queued", "running", "orphaned"].includes(j.status)
                        ? h(
                            "button",
                            {
                              class: "ghost small danger",
                              onclick: async (e) => {
                                e.stopPropagation();
                                await attempt(
                                  () => api("POST", `/api/jobs/${enc(j.id)}/cancel`),
                                  "Cancel requested",
                                );
                                draw();
                              },
                            },
                            "Cancel",
                          )
                        : null,
                    ),
                  ),
                ),
              ),
            ),
          )
        : h("div", { class: "empty" }, "No jobs yet. Start a run, add PDFs, or build an image."),
    );
  };
  await draw();
  every(3000, () => draw().catch(() => {}));
  mount(
    $app,
    h(
      "div",
      { class: "page-head" },
      h(
        "div",
        {},
        h("h1", {}, "Jobs"),
        h(
          "p",
          { class: "lede" },
          "Work you started from this UI: image builds, added PDFs and runs. One runs at a time, in order.",
        ),
      ),
      h(
        "div",
        { class: "toolbar", style: "margin:0" },
        h("a", { class: "btn", href: "#/new-run" }, "New run"),
        h("a", { class: "btn", href: "#/dataset?add=1" }, "Add PDFs"),
      ),
    ),
    host,
  );
}

function jobLinks(j) {
  const out = [];
  if (j.links.run) out.push(h("a", { href: `#/run/${enc(j.links.run)}` }, "open run"));
  if (j.links.case && j.status === "succeeded")
    out.push(h("a", { href: `#/dataset/${enc(j.links.case)}` }, `review ${j.links.case}`));
  if (j.kind === "image-build" && j.status === "succeeded")
    out.push(h("a", { href: "#/setup" }, "images"));
  return out.length ? out.flatMap((x, i) => (i ? [" · ", x] : [x])) : "–";
}

async function viewJob(jobId) {
  let offset = 0;
  const pre = h("pre", { class: "log" });
  const head = h("div");
  let follow = true;
  pre.addEventListener("scroll", () => {
    follow = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30;
  });
  let job;
  const drawHead = () =>
    mount(
      head,
      h("div", { class: "crumbs" }, h("a", { href: "#/jobs" }, "Jobs"), " / ", job.id),
      h(
        "div",
        { class: "page-head" },
        h("h1", {}, job.title),
        h(
          "div",
          { class: "toolbar", style: "margin:0" },
          jobLinks(job),
          ["queued", "running", "orphaned"].includes(job.status)
            ? h(
                "button",
                {
                  class: "danger",
                  onclick: async () => {
                    await attempt(
                      () => api("POST", `/api/jobs/${enc(job.id)}/cancel`),
                      "Cancel requested",
                    );
                    tick();
                  },
                },
                "Cancel",
              )
            : null,
        ),
      ),
      h(
        "div",
        { class: "meta-line" },
        jobBadge(job.status),
        h("span", {}, "queued ", h("b", {}, fmtDate(job.created_at))),
        h("span", {}, "duration ", h("b", {}, duration(job))),
        job.exit_code != null ? h("span", {}, "exit ", h("b", {}, job.exit_code)) : null,
      ),
      h("div", { class: "mono small muted", style: "margin:6px 0" }, job.argv.join(" ")),
      job.error && job.status !== "succeeded" ? h("div", { class: "notice" }, job.error) : null,
      job.status === "queued"
        ? h("div", { class: "muted small" }, "Waiting for the job ahead of it to finish…")
        : null,
    );
  const tick = async () => {
    const res = await get(`/api/jobs/${enc(jobId)}?offset=${offset}`);
    const changed = !job || job.status !== res.job.status;
    job = res.job;
    if (res.log.text) {
      pre.append(document.createTextNode(res.log.text));
      offset = res.log.offset;
      if (follow) pre.scrollTop = pre.scrollHeight;
    }
    if (changed || ["running"].includes(job.status)) drawHead();
    if (!["queued", "running"].includes(job.status)) leaveView();
  };
  await tick();
  mount($app, head, pre);
  pre.scrollTop = pre.scrollHeight;
  if (["queued", "running"].includes(job.status)) every(1500, () => tick().catch(() => {}));
}

// ---- Setup: images ----

async function viewSetup() {
  const [imgs, status] = await Promise.all([get("/api/images"), get("/api/status")]);
  const root = h("input", {
    type: "text",
    id: "setup-root",
    value: imgs.default_extractor_root,
    title: imgs.default_extractor_root,
  });
  const tag = h("input", {
    type: "text",
    id: "setup-tag",
    placeholder: "the commit, by default",
  });
  const latest = imgs.images[0];
  const check = (ok, title, text) =>
    h(
      "li",
      { class: `check-row ${ok ? "ok" : "todo"}` },
      h("span", { class: "check-mark", "aria-hidden": "true" }, ok ? "✓" : "!"),
      h("div", {}, h("b", {}, title), h("p", { class: "muted small" }, text)),
    );
  const shortPath = (p) => {
    const parts = (p || "").split(/[\\/]/).filter(Boolean);
    return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : p;
  };
  mount(
    $app,
    h(
      "header",
      { class: "page-head" },
      h(
        "div",
        {},
        h("h1", {}, "Setup"),
        h(
          "p",
          { class: "lede" },
          "Runs parse documents with a Docker image built from your whimsync checkout. Rebuild it after every extractor change you want to measure.",
        ),
      ),
    ),
    h(
      "div",
      { class: "stack" },
      h(
        "section",
        { class: "card pad" },
        h("h2", {}, "Ready to run?"),
        h(
          "ul",
          { class: "check-list" },
          check(
            imgs.images.length > 0,
            "Extractor image",
            latest
              ? `Newest is ${latest.tag}, built ${fmtDate(latest.built_at)}.`
              : "None yet. Build one below.",
          ),
          check(
            status.gemini_key,
            "Gemini API key",
            status.gemini_key
              ? "Found in whimsync-evals/.env."
              : "Add GEMINI_API_KEY to whimsync-evals/.env, then restart the UI. Without it only native parsing works and the judge is off.",
          ),
          check(true, "Judge model", status.judge_model),
        ),
      ),
      h(
        "section",
        { class: "card pad" },
        h("h2", {}, "Build an image"),
        h(
          "p",
          { class: "lede" },
          "Builds from apps/extractor/Dockerfile.eval in the checkout. Uncommitted changes get their own tag, so before and after edits can be compared.",
        ),
        h(
          "div",
          { class: "build-form" },
          h(
            "div",
            { class: "field" },
            h("label", { class: "field-label", for: "setup-root" }, "whimsync checkout"),
            root,
          ),
          h(
            "div",
            { class: "field" },
            h("label", { class: "field-label", for: "setup-tag" }, "Tag (optional)"),
            tag,
          ),
          h(
            "button",
            {
              class: "primary",
              onclick: () =>
                startJob(
                  "POST",
                  "/api/images/build",
                  { extractor_root: root.value.trim() || null, tag: tag.value.trim() || null },
                  "Build queued",
                ),
            },
            "Build image",
          ),
        ),
      ),
      h(
        "section",
        { class: "card" },
        h("h2", { class: "card-title" }, "Images"),
        imgs.images.length
          ? h(
              "div",
              { class: "table-wrap" },
              h(
                "table",
                { class: "doc-table" },
                h(
                  "thead",
                  {},
                  h(
                    "tr",
                    {},
                    ["Tag", "Built", "Checkout", "Digest"].map((x) => h("th", {}, x)),
                  ),
                ),
                h(
                  "tbody",
                  {},
                  imgs.images.map((i, idx) =>
                    h(
                      "tr",
                      {},
                      h(
                        "td",
                        {},
                        h("span", { class: "mono" }, i.tag),
                        idx === 0 ? [" ", badge("newest", "info")] : null,
                        i.dirty ? [" ", badge("uncommitted changes", "warn")] : null,
                        i.available === false
                          ? [" ", badge("removed from Docker: rebuild to use", "bad")]
                          : null,
                      ),
                      h("td", { class: "nowrap" }, fmtDate(i.built_at)),
                      h(
                        "td",
                        { class: "mono small", title: i.extractor_root },
                        shortPath(i.extractor_root),
                      ),
                      h("td", { class: "mono small muted" }, (i.digest || "").slice(7, 19)),
                    ),
                  ),
                ),
              ),
            )
          : h("p", { class: "muted pad-x" }, "No images built yet."),
      ),
      pricesPanel(),
    ),
  );
}

// ---- run page actions (used by app.js's run header) ----

function runActions(runId, status, run, name) {
  const cfg = run?.config || {};
  return [
    h(
      "a",
      {
        class: "btn",
        title: "Open New run with this run's documents and settings",
        href:
          "#/new-run?" +
          new URLSearchParams({
            cases: (cfg.cases || []).join(","),
            tiers: (cfg.tiers || []).join(","),
            label: `${name || "run"}-again`,
            judge: cfg.judge ? "1" : "0",
            ...(cfg.judge_model ? { judge_model: cfg.judge_model } : {}),
            ...(cfg.perf_repeats ? { perf: String(cfg.perf_repeats) } : {}),
            ...(run?.image?.tag ? { image: run.image.tag } : {}),
          }).toString(),
      },
      "Run again",
    ),
    h(
      "button",
      {
        title:
          "Recompute scores from the saved outputs, e.g. after fixing expected Markdown. No API calls.",
        onclick: () => startJob("POST", `/api/runs/${enc(runId)}/rescore`, null, "Rescore started"),
      },
      "Rescore",
    ),
  ];
}

/** Shown on a run page while a job works on it, or when it stopped part-way. */
function runBanner(runId, status) {
  const host = h("div");
  get("/api/jobs")
    .then((jobs) => {
      const job = jobs.find(
        (j) =>
          ["queued", "running"].includes(j.status) &&
          (j.links.run === runId ||
            j.argv.includes(runId) ||
            j.argv.some((a) => a.endsWith(`=${runId}`))),
      );
      if (job)
        mount(
          host,
          h(
            "div",
            { class: "notice info" },
            `${job.title} is ${job.status === "queued" ? "waiting to start" : "in progress"}. Scores update when it finishes. `,
            h("a", { href: `#/jobs/${enc(job.id)}` }, "Watch the log"),
          ),
        );
      else if (status !== "complete")
        mount(
          host,
          h(
            "div",
            { class: "notice" },
            "This run stopped before every document was scored. ",
            h(
              "button",
              {
                class: "small",
                onclick: () =>
                  startJob("POST", `/api/runs/${enc(runId)}/resume`, null, "Resume started"),
              },
              "Resume",
            ),
            " continues from where it stopped.",
          ),
        );
    })
    .catch(() => {});
  return host;
}

/** Runs page title, actions and the first-time checklist. */
function runsHeader(runs) {
  const checklist = h("div");
  if (!local.get("hideChecklist", false))
    Promise.all([get("/api/status"), get("/api/dataset")])
      .then(([s, d]) => {
        const own = d.cases.filter((c) => !["synthetic", "links"].includes(c.suite));
        const steps = [
          [s.images > 0, "Build the extractor image", "#/setup", "Setup"],
          [s.gemini_key, "Add GEMINI_API_KEY to whimsync-evals/.env", null, null],
          [
            d.cases.length > 0,
            "Add documents: your own PDFs, or generate the test documents",
            "#/dataset?add=1",
            "Add PDFs",
          ],
          [
            own.every((c) => c.gold_status === "verified"),
            "Review the expected output of your own PDFs and mark them verified",
            "#/dataset",
            "Documents",
          ],
          [runs.some((r) => r.kind === "extractor"), "Start a run", "#/new-run", "New run"],
        ];
        if (steps.every(([done]) => done)) return;
        mount(
          checklist,
          h(
            "div",
            { class: "card pad checklist" },
            h(
              "div",
              { class: "section-head" },
              h("h2", {}, "Getting started"),
              h(
                "button",
                {
                  class: "ghost small",
                  onclick: () => {
                    local.set("hideChecklist", true);
                    mount(checklist);
                  },
                },
                "Hide",
              ),
            ),
            h(
              "ol",
              {},
              steps.map(([done, text, href, cta]) =>
                h(
                  "li",
                  { class: done ? "done" : "" },
                  h("span", {}, text),
                  done
                    ? h("span", { class: "muted small" }, "done")
                    : href
                      ? h("a", { class: "btn small", href }, cta)
                      : null,
                ),
              ),
            ),
          ),
        );
      })
      .catch(() => {});
  return h(
    "div",
    {},
    h(
      "div",
      { class: "page-head" },
      h(
        "div",
        {},
        h("h1", {}, "Runs"),
        h(
          "p",
          { class: "lede" },
          "Each run parses documents with the extractor and scores the output. To see whether a change helped, press Compare with previous on the newer run.",
        ),
      ),
    ),
    checklist,
  );
}
