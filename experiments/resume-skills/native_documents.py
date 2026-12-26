"""Offline native-document provenance adapter. No endpoint, network OCR or text logs."""
from dataclasses import dataclass
import io
import math
import os
from pathlib import Path, PurePosixPath
import select
import stat
import subprocess
import threading
import time
import unicodedata
import xml.etree.ElementTree as ET
import zipfile
import zlib

from ats_local_worker import WorkerBusy, WorkerError
from skill_model import MAX_TEXT

MAX_FILE_BYTES = 5 * 1024 * 1024
MAX_ZIP_EXPANDED = 12 * 1024 * 1024
MAX_ZIP_ENTRIES = 100
MAX_DOC_XML = 2 * 1024 * 1024
MAX_PDF_OUTPUT = 2 * 1024 * 1024
MAX_PAGES = 10
PDF_SECONDS = 8.0
PDFTEXT = Path("/usr/bin/pdftotext")
PDFIMAGES = Path("/usr/bin/pdfimages")
PDFINFO = Path("/usr/bin/pdfinfo")
PARSER_VERSION = "jobcluster-offline-native-documents-v1"
W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
CT = "{http://schemas.openxmlformats.org/package/2006/content-types}"
REL = "{http://schemas.openxmlformats.org/package/2006/relationships}"
OFFICE_DOCUMENT = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"
DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"
X = "{http://www.w3.org/1999/xhtml}"
POPPLER_DTD = '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">'


class ExtractionError(ValueError):
    """Fixed machine-readable refusal; never includes the original document."""


@dataclass(frozen=True)
class Extraction:
    format: str
    text: str
    extraction: str = "native_lines"


def clean_text(text):
    # Normalize newline representation, not content/heading order.
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    if not text.strip():
        raise ExtractionError("no_native_text")
    if len(text) > MAX_TEXT:
        raise ExtractionError("text_limit")
    if any(ch == "\ufffd" or (ord(ch) < 32 and ch not in "\n\t")
           or 0x7f <= ord(ch) <= 0x9f or 0xD800 <= ord(ch) <= 0xDFFF
           for ch in text):
        raise ExtractionError("invalid_native_text")
    return text


def native_txt(raw):
    stripped = raw[3:] if raw.startswith(b"\xef\xbb\xbf") else raw
    if stripped.startswith((b"%PDF-", b"PK\x03\x04", b"PK\x05\x06")):
        raise ExtractionError("format_mismatch")
    try:
        return clean_text(raw.decode("utf-8-sig", errors="strict"))
    except UnicodeError:
        raise ExtractionError("invalid_native_text") from None


def safe_xml(raw, *, poppler=False):
    if len(raw) > MAX_DOC_XML:
        raise ExtractionError("xml_limit")
    try:
        text = raw.decode("utf-8-sig", errors="strict")
        if poppler and text.startswith(POPPLER_DTD):
            text = text[len(POPPLER_DTD):]
        upper = text.upper()
        if "<!DOCTYPE" in upper or "<!ENTITY" in upper or "\x00" in text:
            raise ExtractionError("unsupported_xml")
        return ET.fromstring(text)
    except (UnicodeError, ET.ParseError):
        raise ExtractionError("invalid_xml") from None


def safe_zip_member(package, member):
    item = package.getinfo(member)
    if item.file_size > MAX_DOC_XML:
        raise ExtractionError("xml_limit")
    with package.open(item, "r") as stream:
        data = stream.read(MAX_DOC_XML + 1)
        if len(data) != item.file_size or len(data) > MAX_DOC_XML:
            raise ExtractionError("xml_limit")
        return safe_xml(data)


def native_docx(raw):
    if not raw.startswith(b"PK\x03\x04"):
        raise ExtractionError("invalid_docx_package")
    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as package:
            infos = package.infolist()
            if not infos or len(infos) > MAX_ZIP_ENTRIES:
                raise ExtractionError("zip_entry_limit")
            if sum(info.file_size for info in infos) > MAX_ZIP_EXPANDED:
                raise ExtractionError("zip_expansion_limit")
            names = set()
            folded = set()
            for info in infos:
                name = info.filename
                path = PurePosixPath(name)
                if (not name or "\\" in name or path.is_absolute() or ".." in path.parts
                        or info.orig_filename != name or path.as_posix() != name.rstrip("/")
                        or name in names or name.casefold() in folded
                        or stat.S_ISLNK(info.external_attr >> 16)
                        or info.flag_bits & 1
                        or info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)):
                    raise ExtractionError("unsupported_archive")
                if info.file_size > max(info.compress_size, 1) * 200:
                    raise ExtractionError("zip_expansion_limit")
                names.add(name)
                folded.add(name.casefold())
            if not {"[Content_Types].xml", "_rels/.rels", "word/document.xml"} <= names:
                raise ExtractionError("invalid_docx_package")
            if any(name.startswith(("word/header", "word/footer", "word/media/",
                                    "word/embeddings/", "word/comments", "word/footnotes",
                                    "word/endnotes")) or
                   name.casefold().endswith("vbaproject.bin") for name in names):
                raise ExtractionError("unsupported_docx_layout")
            types = safe_zip_member(package, "[Content_Types].xml")
            expected_type = [entry.get("ContentType") for entry in types
                             if entry.tag == CT + "Override"
                             and entry.get("PartName") == "/word/document.xml"]
            if types.tag != CT + "Types" or expected_type != [DOCX_MIME]:
                raise ExtractionError("invalid_docx_package")
            relationships = safe_zip_member(package, "_rels/.rels")
            docs = [entry for entry in relationships if entry.tag == REL + "Relationship"
                    and entry.get("Type") == OFFICE_DOCUMENT]
            if (relationships.tag != REL + "Relationships" or len(docs) != 1
                    or docs[0].get("Target") not in ("word/document.xml", "/word/document.xml")
                    or docs[0].get("TargetMode", "Internal") != "Internal"):
                raise ExtractionError("invalid_docx_package")
            root = safe_zip_member(package, "word/document.xml")
            if root.tag != W + "document" or len(root) != 1 or root[0].tag != W + "body":
                raise ExtractionError("unsupported_docx_layout")
            # No text boxes, hidden runs, fields, revisions, tables or complex layout.
            # Apply the hidden-text/column guard to the style definitions as well.
            reject = {W + name for name in ("vanish", "webHidden", "specVanish",
                      "txbxContent", "altChunk", "object", "pict", "drawing",
                      "fldSimple", "fldChar", "instrText", "del", "ins", "moveFrom",
                      "moveTo", "headerReference", "footerReference", "numPr", "bidi",
                      "rtl", "textDirection")}
            def check_layout(tree):
                for element in tree.iter():
                    if element.tag in reject:
                        raise ExtractionError("unsupported_docx_layout")
                    if element.tag == W + "cols" and (element.get(W + "num", "1") != "1" or len(element)):
                        raise ExtractionError("unsupported_docx_layout")

            check_layout(root)
            used_styles = {element.get(W + "val") for element in root.iter()
                           if element.tag in {W + "pStyle", W + "rStyle"}}
            for style_path in ("word/styles.xml", "word/stylesWithEffects.xml"):
                if style_path not in names:
                    continue
                style_tree = safe_zip_member(package, style_path)
                if style_tree.tag != W + "styles":
                    raise ExtractionError("unsupported_docx_layout")
                styles = {}
                selected = set(used_styles)
                for style in style_tree:
                    if style.tag == W + "docDefaults":
                        check_layout(style)
                    if style.tag == W + "style":
                        style_id = style.get(W + "styleId")
                        if not style_id or style_id in styles:
                            raise ExtractionError("unsupported_docx_layout")
                        styles[style_id] = style
                        if style.get(W + "default") in ("1", "true", "on"):
                            selected.add(style_id)
                checked = set()
                while selected:
                    name = selected.pop()
                    if name in checked:
                        continue
                    checked.add(name)
                    style = styles.get(name)
                    if style is None:
                        raise ExtractionError("unsupported_docx_layout")
                    check_layout(style)
                    for parent in style.findall(W + "basedOn"):
                        selected.add(parent.get(W + "val"))
            if used_styles and "word/styles.xml" not in names:
                raise ExtractionError("unsupported_docx_layout")
            paragraphs = []
            chars = 0
            for child in root[0]:
                if child.tag == W + "sectPr":
                    if child is not root[0][-1]:
                        raise ExtractionError("unsupported_docx_layout")
                    continue
                if child.tag != W + "p":
                    raise ExtractionError("unsupported_docx_layout")
                line = []
                for run in child:
                    if run.tag == W + "pPr":
                        continue
                    if run.tag != W + "r":
                        raise ExtractionError("unsupported_docx_layout")
                    for part in run:
                        if part.tag == W + "rPr":
                            continue
                        if len(part):
                            raise ExtractionError("unsupported_docx_layout")
                        if part.tag == W + "t":
                            line.append(part.text or "")
                        elif part.tag == W + "tab":
                            line.append("\t")
                        elif part.tag == W + "br" and part.get(W + "type", "textWrapping") == "textWrapping":
                            line.append("\n")
                        else:
                            raise ExtractionError("unsupported_docx_layout")
                text = "".join(line)
                chars += len(text) + (1 if paragraphs else 0)
                paragraphs.append(text)
                # Do not accumulate content beyond the rubric's input limit.
                if chars > MAX_TEXT:
                    raise ExtractionError("text_limit")
            return clean_text("\n".join(paragraphs))
    except ExtractionError:
        raise
    except (zipfile.BadZipFile, KeyError, NotImplementedError, RuntimeError,
            OSError, EOFError, ValueError, OverflowError, zlib.error):
        raise ExtractionError("invalid_docx_package") from None


def bounded_command(command, raw, deadline, limit):
    """Pipe bytes without temp files; bound decoded output and total I/O time."""
    proc = None
    try:
        proc = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, bufsize=0, close_fds=True,
                                env={"PATH": "/usr/bin:/bin", "LANG": "C", "LC_ALL": "C"})
        inp, out = proc.stdin.fileno(), proc.stdout.fileno()
        os.set_blocking(inp, False)
        os.set_blocking(out, False)
        remaining = memoryview(raw)
        incomplete_write = False
        writing, reading = True, True
        output = bytearray()
        while writing or reading:
            left = deadline - time.monotonic()
            if left <= 0:
                raise ExtractionError("pdf_deadline")
            readable, writable, _ = select.select([out] if reading else [],
                                                  [inp] if writing else [], [], left)
            if not (readable or writable) or time.monotonic() >= deadline:
                raise ExtractionError("pdf_deadline")
            if writable:
                try:
                    count = os.write(inp, remaining[:65536])
                except BlockingIOError:
                    count = 0
                except BrokenPipeError:
                    incomplete_write = bool(remaining)
                    remaining = remaining[len(remaining):]
                    count = 0
                remaining = remaining[count:]
                if not remaining:
                    proc.stdin.close()
                    writing = False
            if readable:
                try:
                    data = os.read(out, min(65536, limit + 1 - len(output)))
                except BlockingIOError:
                    continue
                if not data:
                    reading = False
                else:
                    output.extend(data)
                    if len(output) > limit:
                        raise ExtractionError("pdf_output_limit")
        if incomplete_write or remaining or proc.wait(timeout=max(0.001, deadline - time.monotonic())) != 0:
            raise ExtractionError("invalid_pdf")
        return bytes(output)
    except ExtractionError:
        raise
    except subprocess.TimeoutExpired:
        raise ExtractionError("pdf_deadline") from None
    except (OSError, ValueError):
        raise ExtractionError("pdf_parser_unavailable") from None
    finally:
        if proc is not None:
            try:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=1)
            except (OSError, subprocess.TimeoutExpired):
                pass
            finally:
                proc.stdin.close()
                proc.stdout.close()


def coord(element, key):
    try:
        value = float(element.attrib[key])
        if not math.isfinite(value):
            raise ValueError
        return value
    except (ValueError, KeyError):
        raise ExtractionError("ambiguous_pdf_layout") from None


def box(element, width, height):
    left, top, right, bottom = (coord(element, key) for key in ("xMin", "yMin", "xMax", "yMax"))
    if not (0 <= left < right <= width + 1 and 0 <= top < bottom <= height + 1):
        raise ExtractionError("ambiguous_pdf_layout")
    return left, top, right, bottom


def pdf_lines(raw_xml, expected_pages=None):
    tree = safe_xml(raw_xml, poppler=True)
    document = tree.find(X + "body/" + X + "doc")
    if tree.tag != X + "html" or document is None or any(p.tag != X + "page" for p in document):
        raise ExtractionError("invalid_pdf")
    if not len(document) or len(document) > MAX_PAGES:
        raise ExtractionError("pdf_page_limit")
    if expected_pages is not None and len(document) != expected_pages:
        raise ExtractionError("incomplete_pdf")
    pages = []
    for page in document:
        width, height = coord(page, "width"), coord(page, "height")
        if not 0 < width <= 3000 or not 0 < height <= 3000 or len(page) != 1:
            raise ExtractionError("ambiguous_pdf_layout")
        flow = page[0]
        if flow.tag != X + "flow":
            raise ExtractionError("ambiguous_pdf_layout")
        lines, prev_bottom, lefts = [], -1.0, []
        for block in flow:
            if block.tag != X + "block":
                raise ExtractionError("ambiguous_pdf_layout")
            for line in block:
                if line.tag != X + "line":
                    raise ExtractionError("ambiguous_pdf_layout")
                left, top, _, bottom = box(line, width, height)
                if top < prev_bottom - 1 or not len(line):
                    raise ExtractionError("ambiguous_pdf_layout")
                prev_bottom = bottom
                lefts.append(left)
                words, prev_right = [], -1.0
                for word in line:
                    if word.tag != X + "word" or len(word):
                        raise ExtractionError("ambiguous_pdf_layout")
                    x, y, right, end = box(word, width, height)
                    if prev_right >= 0 and (x < prev_right - 0.5 or x - prev_right > 24):
                        raise ExtractionError("ambiguous_pdf_layout")
                    if abs(y - top) > 4 or abs(end - bottom) > 4:
                        raise ExtractionError("ambiguous_pdf_layout")
                    prev_right = right
                    value = word.text or ""
                    if (not value or any(ch.isspace() for ch in value)
                            or any(unicodedata.bidirectional(ch) in
                                   {"R", "AL", "RLE", "RLO", "RLI", "LRE", "LRO", "LRI", "PDF", "PDI"}
                                   for ch in value)):
                        raise ExtractionError("ambiguous_pdf_layout")
                    words.append(value)
                lines.append(" ".join(words))
        if not lines or max(lefts) - min(lefts) > 36:
            raise ExtractionError("ambiguous_pdf_layout")
        pages.append("\n".join(lines))
        if sum(map(len, pages)) + max(0, len(pages)-1) > MAX_TEXT:
            raise ExtractionError("text_limit")
    return clean_text("\n\n".join(pages))


def native_pdf(raw):
    if not raw.startswith(b"%PDF-"):
        raise ExtractionError("invalid_pdf")
    if os.name != "posix" or not all(path.is_file() for path in (PDFTEXT, PDFIMAGES, PDFINFO)):
        raise ExtractionError("pdf_parser_unavailable")
    deadline = time.monotonic() + PDF_SECONDS
    meta = bounded_command([str(PDFINFO), "-"], raw, deadline, 64 * 1024)
    def field(name):
        values = [line[len(name)+1:].strip() for line in meta.splitlines()
                  if line.startswith(name + b":")]
        if len(values) != 1:
            raise ExtractionError("invalid_pdf")
        return values[0]
    if field(b"Encrypted") != b"no":
        raise ExtractionError("pdf_encryption_unsupported")
    if (field(b"Form") != b"none" or field(b"JavaScript") != b"no"
            or field(b"Suspects") != b"no" or field(b"Page rot") != b"0"):
        raise ExtractionError("ambiguous_pdf_layout")
    pages = field(b"Pages")
    if not pages.isdigit() or len(pages) > 3 or not 1 <= int(pages) <= MAX_PAGES:
        raise ExtractionError("pdf_page_limit")
    # The extra page guards a contradictory page count in the extraction.
    page_args = ["-f", "1", "-l", str(MAX_PAGES + 1)]
    images = bounded_command([str(PDFIMAGES), "-list", *page_args, "-"], raw,
                             deadline, 256 * 1024)
    rows = [row for row in images.splitlines() if row.strip()]
    if len(rows) < 2 or not rows[0].strip().startswith(b"page") or not rows[1].startswith(b"-"):
        raise ExtractionError("invalid_pdf")
    if len(rows) != 2:
        # No scanned or mixed raster/text PDF, including a native PDF with a logo.
        # Native verification of a hidden OCR text layer is not supported.
        raise ExtractionError("pdf_image_content_unverified")
    xml = bounded_command([str(PDFTEXT), "-bbox-layout", "-enc", "UTF-8", *page_args, "-", "-"],
                          raw, deadline, MAX_PDF_OUTPUT)
    return pdf_lines(xml, int(pages))


def extract_native(raw, format):
    """Internal extraction. Bytes only, no filenames, no network, no OCR."""
    if type(raw) is not bytes or not raw or len(raw) > MAX_FILE_BYTES:
        raise ExtractionError("file_limit")
    parsers = {"txt": native_txt, "docx": native_docx, "pdf": native_pdf}
    if type(format) is not str or format not in parsers:
        raise ExtractionError("unsupported_format")
    return Extraction(format, parsers[format](raw))


class NativeDocumentAdapter:
    """Trusted local caller only; keep extraction and worker admission together."""
    def __init__(self, worker, *, enabled=False):
        if enabled is not True:
            raise WorkerError("native_adapter_disabled")
        self.worker = worker
        self.lock = threading.Lock()

    def analyze_file(self, raw, format, *, job_description=None, required_skills=None):
        if not self.lock.acquire(blocking=False):
            raise WorkerBusy("native_adapter_busy")
        try:
            try:
                result = extract_native(raw, format)
            except ExtractionError as error:
                return {"parser_version": PARSER_VERSION, "extraction": "unavailable",
                        "reason": str(error), "report": None}
            payload = {"resume_text": result.text, "extraction": result.extraction}
            if job_description is not None:
                payload["job_description"] = job_description
            if required_skills is not None:
                payload["required_skills"] = required_skills
            report = self.worker.analyze(payload)
            return {"parser_version": PARSER_VERSION, "extraction": result.extraction,
                    "reason": None, "report": report}
        finally:
            self.lock.release()
