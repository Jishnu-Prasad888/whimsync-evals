"""Build docx/odt (+ PDF baseline) versions of the synthetic templates as dataset cases."""
import shutil, subprocess, sys, tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import pymupdf
from extractor_eval import PROJECT_DIR
from extractor_eval import dataset as ds
from extractor_eval.dataset import Case, PageLabel, QualityRange, sha256_file
from extractor_eval.synth.build import _MD_LINK_RE, _template_tags, _write_gold_pages, _write_links
from extractor_eval.synth.cases import get_cases
from extractor_eval.synth.render import CSS, markdown_to_html, render_digital

OUT = Path(sys.argv[1]); OUT.mkdir(parents=True, exist_ok=True)

def soffice(src, fmt, outdir, *extra):
    # same flags as core's office_converter: private profile, headless, --convert-to
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as prof:
        p = subprocess.run(["soffice", f"-env:UserInstallation={Path(prof).as_uri()}", "--headless",
            *extra, "--convert-to", fmt, "--outdir", str(outdir), str(src)],
            capture_output=True, text=True, timeout=90)
    out = Path(outdir) / f"{Path(src).stem}.{fmt.split(':')[0]}"
    if not out.exists():
        raise RuntimeError(f"{src} -> {fmt}: {p.stdout} {p.stderr}")
    return out

def make(t):
    d = OUT / t.name; d.mkdir(exist_ok=True)
    body = markdown_to_html(t.markdown)
    # LibreOffice's HTML import ignores the CSS table borders and docx needs explicit widths
    body = body.replace("<table>", '<table width="100%" border="1" cellpadding="4" cellspacing="0">')
    if t.columns > 1:
        body = f'<multicol cols="{t.columns}" gutter="24">{body}</multicol>'
    h = d / f"{t.name}.html"
    h.write_text(f'<html><head><meta charset="utf-8"><style>@page {{size:21cm 29.7cm; margin:1.9cm}} {CSS}</style></head><body>{body}</body></html>', encoding="utf-8")
    odt = soffice(h, "odt", d, "--infilter=HTML (StarWriter)")
    docx = soffice(odt, "docx", d)
    pdfs = {}
    for kind, src in (("odt", odt), ("docx", docx)):
        (d / kind).mkdir(exist_ok=True)
        pdfs[kind] = soffice(src, "pdf", d / kind)
    pdfs["pdf"] = d / "baseline.pdf"
    render_digital(t, pdfs["pdf"])
    return t, pdfs

templates = get_cases(None)
with ThreadPoolExecutor(4) as ex:
    built = list(ex.map(make, templates))

cases = []
for t, pdfs in built:
    for kind, src in pdfs.items():
        cid = f"{kind}-{t.name.replace('_', '-')}"
        cdir = PROJECT_DIR / "cases" / cid; cdir.mkdir(parents=True, exist_ok=True)
        pdf = cdir / "source.pdf"; shutil.copyfile(src, pdf)
        with pymupdf.open(pdf) as doc: n = len(doc)
        tags = [kind, *_template_tags(t)]
        _write_links(cdir, [{"page": 1, "anchor": a, "url": u} for a, u in _MD_LINK_RE.findall(t.markdown)] if n == 1 else [])
        common = dict(id=cid, pdf=str(pdf.relative_to(PROJECT_DIR)), sha256=sha256_file(pdf), suite=kind,
            description=f"{t.description or t.name} ({kind})", gold_status="verified", labels_status="verified",
            page_labels={str(p): PageLabel(expected_route="native_acceptable", tags=tags) for p in range(1, n + 1)})
        if n == 1:
            _write_gold_pages(cdir, [t.markdown]); cases.append(Case(quality_mode="pages", **common))
        else:
            g = cdir / "expected/ranges" / f"document-001-{n:03d}.md"; g.parent.mkdir(parents=True, exist_ok=True)
            g.write_text(t.markdown.strip() + "\n", encoding="utf-8")
            cases.append(Case(quality_mode="ranges", quality_ranges=[QualityRange(id="document", start_page=1, end_page=n, gold=str(g.relative_to(PROJECT_DIR)))], **common))
        print(cid, n)
data = ds.load(); data.cases = cases; ds.save(data)
