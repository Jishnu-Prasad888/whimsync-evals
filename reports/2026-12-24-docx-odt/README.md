# docx / odt extractor evaluation (2026-12-24)

Extractor `573ba75` (whimsync `develop`), evals `f052fcf`, `balanced` tier, **no Gemini key, no LlamaParse key, no judge**. Every page was parsed natively.

All documents are synthetic. The harness only accepts PDFs, so each docx/odt was converted beforehand with local LibreOffice 24.2 using the conversion flags of whimsync's `office_converter`. whimsync itself rejects `.odt`; the odt scores show what it would produce if it were allowed.

## Text, tables and links (12 templates per format)

| Metric | docx | odt | PDF baseline |
|---|---|---|---|
| Text similarity | 1.000 | 1.000 | 0.984 |
| Reading order | 0.995 | 0.995 | 0.985 |
| Table cells | 0.943 | 0.923 | 1.000 |
| Numeric recall | 0.979 | 0.979 | 1.000 |
| Link recall | 0.667 | 0.667 | 1.000 |
| Heading F1 | 0.600 | 0.600 | 0.600 |

- **Touching tables are merged** (`docx-invoice`, `odt-invoice`): amounts are split across cells (`6,634.00` -> `6,63|4.00`). With a blank line between the tables the amounts were intact, but the second table still had extra empty columns.
- **Phantom column** in `odt-multi-page-report`; the docx version is correct.
- Link recall is a scoring artifact: LibreOffice adds a trailing slash to one URL.
- Heading F1: heading text is right, but a page whose top heading is H2 is output as H1. The PDF baseline does the same.

## Embedded images (5 image types per format)

Bar chart, flowchart, screenshot, scanned memo and a table pasted as a picture. All 10 images were detected and 0 were described (expected without a key), so none of the text in them was recovered. Each parse still reported `success` with no failed pages; only `images_described` / `images_total` shows the loss. A run with Gemini is still to be done.

## Files

- `sources/`: the generated docx and odt files
- `build_office.py`, `build_images.py`: generators (output directory as the only argument). `build_office.py` replaces every case in `dataset.json`; run it first, then `build_images.py`, which appends.
- `extractor/cases/`, `extractor/dataset.json`: converted PDFs and expected output
- `extractor/results/runs/`: the five runs, committed although the folder is normally gitignored. `bun run ui` shows them.

Parse times are not comparable: runs overlapped on one machine.
