# docx / odt extractor evaluation (2026-12-24)

Extractor `573ba75` (whimsync `develop`), evals `f052fcf`, `balanced` tier, no LlamaParse key. The text/table/link runs and the first image run used **no Gemini key and no judge**; the second image run used Gemini for image descriptions and the judge. Every page was routed to the native parser.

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

Bar chart, flowchart, screenshot, scanned memo and a table pasted as a picture, run before and after adding a Gemini key (images: `gemini-3.1-flash-lite`).

| Metric | Without Gemini | With Gemini |
|---|---|---|
| Images described | 0 / 10 | 10 / 10 |
| Required phrases (text only present in the image) | 0% | 100% |
| Numeric recall | 0% | 100% |
| Table cells | 0% | 95% |
| Text similarity | 0.636 | 0.638 |
| Judge overall (1-5) | not run | 3.8 |

- docx and odt recovered the same content. Charts and picture tables became Markdown tables with correct values, and the flowchart became a correct Mermaid diagram. The missing table cells are one chart header (`Units Shipped`, expected `Units`).
- Text similarity and the judge score are pulled down by the description whimsync adds to each image, which the expected output does not contain. The judge flagged 4 of 10 descriptions as hallucinated; the ones it quoted match the images.
- **Image failures are hidden.** Without a key, and in an aborted attempt (not committed) where the container could not reach Gemini, images were dropped while the parse still reported `success`. In the aborted attempt this took about 5 minutes per document (4 tries). Only `images_described` / `images_total` and the trace show the loss.
- The images are clean and simple, one per document. Photos, dense charts and handwriting are not covered.

The Gemini run used Docker's host network instead of `bridge`, because the local network had no working IPv4. That workaround is not included.

## Files

- `sources/`: the generated docx and odt files
- `build_office.py`, `build_images.py`: generators (output directory as the only argument). `build_office.py` replaces every case in `dataset.json`; run it first, then `build_images.py`, which appends.

The converted PDFs, expected output and all six runs are not committed here, because `extractor/results/` is gitignored and the dataset ships empty. They are on the [`eval/docx-odt-results`](https://github.com/Jishnu-Prasad888/whimsync-evals/tree/eval/docx-odt-results) branch; check it out and run `bun run ui` to browse them.

Parse times are not comparable: runs overlapped on one machine.
