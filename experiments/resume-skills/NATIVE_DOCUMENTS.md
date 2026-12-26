# Offline native document adapter (experiment)

The matching rubric requires trustworthy native extracted line boundaries. At base 3ec3df1, both existing ATS controllers (`server/controllers/atsController.js`, `resume-server/controllers/atsController.js`) call pdf-parse/mammoth or read TXT, then replace all whitespace with spaces. That loses heading boundaries, and both log the filename. This experiment **does not change either controller**, any live route, existing frontend or dependencies. Instead it offers a private, explicitly enabled file-to-rubric path over the resident [local ATS worker](LOCAL_WORKER.md).

## Supported evidence contract

The caller supplies immutable bytes (not a path or original filename) and an explicit format `txt`, `docx`, or `pdf`. At most 5 MiB input; at most 25,000 Unicode characters of extracted text, never silently truncated. A successful extraction is marked `native_lines`; offsets in the report refer to that normalized extracted text, not original PDF coordinates or binary file bytes. An unsupported/unreadable file yields `extraction: unavailable`, a fixed reason, and `report: null`. No backdoor score, no unverified text passed to the model, no fallback API or OCR.

- TXT: strict UTF-8 with optional BOM; CRLF/CR normalized to LF, original line order unchanged. Refuse invalid encoding, detected PDF/ZIP format mismatch, empty text or control/replacement characters. No heuristic encoding detection.
- DOCX: Python standard-library ZIP/XML processing only. Require normal OOXML package identity and the direct internal relationship to the document part. Reject more than 100 entries, 12 MiB declared total expanded size, extreme compression ratio, 2 MiB relevant XML, encrypted/unsupported ZIP methods, duplicate/ambiguous/traversal names, symlinks, macros, or malformed XML including DTD/entity declarations. No unpacking to filesystem, external relationship fetches or arbitrary member execution. Read actual paragraph/run text in document order, preserving paragraph and explicit line break boundaries. Refuse tables, hyperlinks, drawing/image/textbox/object content, fields/revisions, columns, explicit numbering, hidden/bidi layout or unsupported body structures. Inspect direct and inherited style declarations/defaults for hidden or unsupported structures. Content in separate header/footer/comment/footnote/endnote/media/embedding parts is rejected rather than pretended parsed. Ordinary paragraph-only Word files are supported; complex CV layouts need independent parser work.
- PDF: optional preinstalled Linux Poppler executables at `/usr/bin/pdfinfo`, `/usr/bin/pdfimages`, and `/usr/bin/pdftotext`; no new Node/Python dependency or paid service. Use private stdin/stdout with a shared 8-second I/O deadline, nonblocking pipes, 64 KiB metadata, 256 KiB image inventory, 2 MiB bounded text bounding-box XML. Check 1–10 pages, encryption, unsupported PDF form/JavaScript/suspect/rotation metadata, reject raster image-only or mixed raster/text content (even a logo), and refuse corrupt/unreadable PDF, incomplete page count, multiple flows, overlapping/out-of-order lines or word geometry suggesting multiple columns. Reconstruct logical lines from Poppler's word locations and horizontal spacing; insert spaces between words, newlines between lines and blank line between pages. **This is inferred logical order for deliberately simple single-column files, not original typography, ground-truth reading order, confirmed visibility, or a guarantee of complete content.** Hidden text, vector drawings, annotations, language-specific ordering, malformed or unusual PDF and unseen layout edge cases remain independent test requirements. No model sees an image or performs OCR. A scan with a hidden OCR layer and raster image abstains; an unseen image-free hidden-text edge case is not claimed detected.

The trusted caller must own the raw bytes and must not log extraction internals, reports or frames. The returned score meanings remain those in [ATS_RUBRIC.md](ATS_RUBRIC.md); even legitimate native text may be too short for rubric assessment. The derived report is sensitive and not a résumé or hiring judgment.

## Local reproduction (synthetic only)

Prepare the existing reviewed synthetic model as in LOCAL_WORKER.md and use its separately trusted SHA-256. The example requires Python 3.10+ on POSIX and, only for PDF, system Poppler. Run with `PYTHONPATH=experiments/resume-skills`. No HTTP service is created.

```python
from ats_local_worker import LocalWorker
from native_documents import NativeDocumentAdapter

with LocalWorker("/path/to/synthetic/model.json", "<reviewed-lowercase-sha256>",
                 enabled=True) as worker:
    adapter = NativeDocumentAdapter(worker, enabled=True)
    source = ("Technical Skills\nPython, PostgreSQL, and Docker\nProjects\n"
              "Built a prototype for an imaginary client.").encode()
    output = adapter.analyze_file(source, "txt",
        job_description="Python, Postgres, Kubernetes required.",
        required_skills=["python", "postgresql", "kubernetes"])
    assert output["extraction"] == "native_lines"
    print(output["report"]["job_match"]["score"])
```

One shared adapter admits one request across parsing and analysis, no queued requests. A concurrent caller receives a bounded busy error. Separate adapters would have separate admission locks; use a single trusted instance, and enforce global admission across future processes. Worker errors remain explicit, not silently converted into a score. PDF deadline covers the three utility pipe operations; worker deadline is separate. DOCX/TXT have strict input and expansion ceilings, not a hard real-time timeout. None of these bounds replace operating-system CPU, memory, egress, process and filesystem sandbox limits for untrusted production files. A timeout kills the PDF subprocess and retires a stalled model worker per their respective contracts.

```sh
python -B -m unittest discover -s experiments/resume-skills -p test_native_documents.py -v
```

The suite generates actual TXT, valid OPC DOCX XML archives and genuine PDF files with native PDF text objects, xrefs/pages and optional RGB image object; uses the existing trained synthetic NLP model and real local Poppler. Two optional additional fixtures use already-installed python-docx and pypdf to generate Word default-style and encrypted files (skip if unavailable; neither is a runtime dependency). The filesystem-backed integration test creates a temporary synthetic model, starts the real worker, and checks identical rubric output for supported files, no report for unsupported images. PDF cases skip if Poppler is absent. Tests show specific synthetic contracts, **not** real accuracy, commercial ATS matching, independent benchmark or production capacity.

## Release gates

Keep the current UI and live ATS unchanged. Before real integration: independently licensed/consented annotated PDF/DOCX samples across layouts and languages, extraction precision/coverage including mixed/OCR/hidden text, independent model/score evidence and abstention evaluation, file scanner/parser security audit and pinned patched parser packages, fail-closed OS-level sandbox and no network egress, authentication/authorization, upload and resource/concurrency budgets, privacy/no raw logging/retention/deletion, and verified staged behavior and rollback. The safe path may abstain extensively; measure this rather than loosen guards indiscriminately.
