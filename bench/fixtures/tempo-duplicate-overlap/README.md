# Numeric tempo text layers

This CC0 development fixture uses an original 13-note flute exercise. `authored.musicxml` contains the written score. Leland engraving with Verovio 6.4.1 supplies the compact score raster from the meter development fixture. The saved `worker.musicxml` is the v20 Worker output from that same 200 dpi page without the tempo layer. It provides fixed note and staff positions so the replay never runs recognition. PyMuPDF adds the quarter-note marks as DejaVu Sans PDF text at these page-image coordinates.

| File | Opening 96 origins (x, baseline y) | Source |
| --- | --- | --- |
| `visible-return.pdf` | (450, 68) | One visible mark, followed by 120 and 96 |
| `hidden-overlap.pdf` | (450, 68), (458, 80) | The second text object has PDF rendering mode 3 and contributes no ink |
| `visible-overlap.pdf` | (450, 68), (458, 80) | Both text objects use the default paint mode and are printed |
| `same-anchor.pdf` | (377, 68), (379, 80) | The second text object is invisible and both copies resolve to the same note |

The v23 annotation produces 96→96→120→96 for `hidden-overlap.pdf` because the two extracted origins fall on opposite sides of the nearest-note boundary. The rendered page is byte-identical to `visible-return.pdf`, which produces 96→120→96. `visible-overlap.pdf` must retain both printed 96 marks. All cases use the same saved Worker XML and compare written notes and attributes before and after annotation.

`CHROMIUM_PATH=/usr/bin/chromium node bench/probe_numeric_tempo_duplicates.mjs` reproduces the v23 result with real PDF.js extraction, rasterization and rendering operators. Use `--expect-fixed` for a candidate that also removes the hidden copy. The replay disables supplemental image OCR so it isolates embedded PDF text and saved layout. It does not verify the original reported photograph. [Leland license](../../tuplet-fonts/Leland-LICENSE.txt) · [DejaVu font license](https://dejavu-fonts.github.io/License.html)

The source check applies only to a complete numeric label in a supported standalone text operation. The apparent printed copy must match one extracted item and contribute ink in a second draw of the same PDF.js page. The checker keeps all source text when the rendering instructions or item mapping are ambiguous. `node --test bench/test_pdf_tempo_text.mjs` exercises these decisions without running recognition.
