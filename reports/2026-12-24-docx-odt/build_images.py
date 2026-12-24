"""docx/odt cases with embedded images; appended to the existing dataset."""
import base64, shutil, subprocess, sys, tempfile, zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import cv2, numpy as np, pymupdf
from extractor_eval import PROJECT_DIR, dataset as ds
from extractor_eval.dataset import Case, PageLabel, sha256_file
from extractor_eval.synth.augment import augment, sample_params
from extractor_eval.synth.build import _write_gold_pages
OUT = Path(sys.argv[1]); OUT.mkdir(parents=True, exist_ok=True)

def canvas(w, h): return pymupdf.open().new_page(width=w, height=h)
def text(p, x, y, s, size=13, bold=False, color=(0, 0, 0)):
    p.insert_text((x, y), s, fontsize=size, fontname="hebo" if bold else "helv", color=color)
def png(p): return p.get_pixmap(dpi=150).tobytes("png")

def chart():
    p = canvas(460, 280); text(p, 130, 24, "Units shipped 2026", 16, True)
    for i, (l, v) in enumerate([("Q1", 124), ("Q2", 213), ("Q3", 167), ("Q4", 198)]):
        x = 50 + i * 100
        p.draw_rect((x, 250 - v * .9, x + 60, 250), fill=(.2, .45, .75), color=None)
        text(p, x + 18, 244 - v * .9, str(v)); text(p, x + 21, 268, l)
    p.draw_line((35, 250), (440, 250)); return png(p)
def flow():
    p = canvas(520, 130)
    for i, l in enumerate(["Receive order", "Check stock", "Pack items", "Ship parcel"]):
        x = 10 + i * 130; p.draw_rect((x, 40, x + 105, 90), color=(0, 0, 0), fill=(.9, .94, 1)); text(p, x + 10, 69, l, 12)
        if i < 3:
            p.draw_line((x + 105, 65), (x + 128, 65), width=1.5)
            p.draw_polyline([(x + 121, 60), (x + 129, 65), (x + 121, 70)], width=1.5)
    return png(p)
def screen():
    p = canvas(460, 250); p.draw_rect((0, 0, 460, 250), fill=(.96, .96, .97), color=(.5, .5, .5))
    p.draw_rect((0, 0, 460, 32), fill=(.15, .2, .3), color=None); text(p, 14, 21, "Backup Settings", 14, True, (1, 1, 1))
    for i, s in enumerate(["Schedule: Every night at 02:30", "Retention: 45 days", "Destination: vault-mumbai-7"]): text(p, 20, 70 + i * 32, s)
    p.draw_rect((330, 200, 440, 232), fill=(.1, .5, .3), color=None); text(p, 345, 221, "Save changes", 13, True, (1, 1, 1)); return png(p)
def scan():
    p = canvas(460, 200)
    for i, s in enumerate(["Memo 5821", "The Kochi warehouse will close on 14 March.", "Stock moves to Coimbatore before that date.", "Contact Meera Pillai with any questions."]): text(p, 25, 45 + i * 36, s, 15 if i else 18, not i)
    pix = p.get_pixmap(dpi=150, colorspace=pymupdf.csRGB, alpha=False)
    a = np.frombuffer(pix.samples, np.uint8).reshape(pix.height, pix.width, 3)
    return cv2.imencode(".png", cv2.cvtColor(augment(a, sample_params("scanned_noisy", 7)), cv2.COLOR_RGB2BGR))[1].tobytes()
def table():
    p = canvas(460, 170)
    for r, row in enumerate([("Part", "Stock", "Price"), ("Gear G7", "318", "42.75"), ("Belt B2", "96", "17.20"), ("Valve V9", "541", "63.10")]):
        for c, v in enumerate(row):
            p.draw_rect((10 + c * 145, 8 + r * 38, 155 + c * 145, 46 + r * 38), color=(0, 0, 0)); text(p, 22 + c * 145, 32 + r * 38, v, 13, r == 0)
    return png(p)

# name, heading, before, image, gold for the image, after, phrases that exist ONLY in the image
DOCS = [
 ("chart", "Shipping Report", "The chart shows quarterly volume.", chart, "Units shipped 2026\n\n| Quarter | Units |\n|---|---|\n| Q1 | 124 |\n| Q2 | 213 |\n| Q3 | 167 |\n| Q4 | 198 |", "Volume is reviewed every quarter.", ["Units shipped 2026", "124", "213", "167", "198"]),
 ("flowchart", "Order Handling", "Every order follows the same path.", flow, '```mermaid\nflowchart LR\nA["Receive order"] --> B["Check stock"]\nB --> C["Pack items"]\nC --> D["Ship parcel"]\n```', "Exceptions go to the shift lead.", ["Receive order", "Check stock", "Pack items", "Ship parcel"]),
 ("screenshot", "Backup Guide", "Open the settings page and confirm the values.", screen, "Backup Settings\n\nSchedule: Every night at 02:30\n\nRetention: 45 days\n\nDestination: vault-mumbai-7\n\nSave changes", "Repeat this on each server.", ["Backup Settings", "02:30", "45 days", "vault-mumbai-7", "Save changes"]),
 ("scanned-text", "Site Notice", "The original memo is attached below.", scan, "Memo 5821\n\nThe Kochi warehouse will close on 14 March.\n\nStock moves to Coimbatore before that date.\n\nContact Meera Pillai with any questions.", "Staff have been informed.", ["Memo 5821", "Kochi", "14 March", "Coimbatore", "Meera Pillai"]),
 ("table-image", "Parts Inventory", "The table was pasted as a picture.", table, "| Part | Stock | Price |\n|---|---|---|\n| Gear G7 | 318 | 42.75 |\n| Belt B2 | 96 | 17.20 |\n| Valve V9 | 541 | 63.10 |", "Counts are checked monthly.", ["Gear G7", "318", "42.75", "17.20", "541", "63.10"]),
]
def soffice(src, fmt, outdir, *extra):
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as prof:
        r = subprocess.run(["soffice", f"-env:UserInstallation={Path(prof).as_uri()}", "--headless", *extra, "--convert-to", fmt, "--outdir", str(outdir), str(src)], capture_output=True, text=True, timeout=90)
    out = Path(outdir) / f"{Path(src).stem}.{fmt}"
    if not out.exists(): raise RuntimeError(f"{src}->{fmt}: {r.stdout}{r.stderr}")
    return out
def make(doc):
    name, head, before, fn, gold, after, phrases = doc
    d = OUT / name; d.mkdir(exist_ok=True); data = fn(); (d / "image.png").write_bytes(data)
    h = d / f"{name}.html"
    h.write_text(f'<html><head><meta charset="utf-8"></head><body><h1>{head}</h1><p>{before}</p><p><img width="460" src="data:image/png;base64,{base64.b64encode(data).decode()}"></p><p>{after}</p></body></html>')
    odt = soffice(h, "odt", d, "--infilter=HTML (StarWriter)"); docx = soffice(odt, "docx", d); out = []
    for kind, src in (("docx", docx), ("odt", odt)):
        assert any(n.startswith(("word/media/", "Pictures/")) for n in zipfile.ZipFile(src).namelist()), f"{src}: image not embedded"
        (d / kind).mkdir(exist_ok=True); out.append((kind, soffice(src, "pdf", d / kind)))
    return doc, out
with ThreadPoolExecutor(4) as ex: built = list(ex.map(make, DOCS))
new = []
for (name, head, before, _, gold, after, phrases), pdfs in built:
    for kind, src in pdfs:
        cid = f"{kind}-img-{name}"; cdir = PROJECT_DIR / "cases" / cid; cdir.mkdir(parents=True, exist_ok=True)
        pdf = cdir / "source.pdf"; shutil.copyfile(src, pdf)
        with pymupdf.open(pdf) as doc:
            assert len(doc) == 1 and doc[0].get_images(), cid
            assert not any(x in doc[0].get_text() for x in phrases), f"{cid}: phrase leaks into text layer"
        _write_gold_pages(cdir, [f"# {head}\n\n{before}\n\n{gold}\n\n{after}"])
        new.append(Case(id=cid, pdf=str(pdf.relative_to(PROJECT_DIR)), sha256=sha256_file(pdf), suite=f"{kind}-images", description=f"Embedded image: {name} ({kind})", gold_status="verified", labels_status="verified", quality_mode="pages",
            page_labels={"1": PageLabel(expected_route="native_acceptable", expected_classifier_reasons=["embedded-images"], tags=[kind, "image", name], required_phrases=phrases)}))
data = ds.load(); ids = {c.id for c in new}; data.cases = [c for c in data.cases if c.id not in ids] + new; ds.save(data); print(len(new), "image cases,", len(data.cases), "total")
