"""Genuine synthetic file fixtures: no real résumé, storage, model service, or OCR."""
from io import BytesIO
from pathlib import Path
import hashlib
import importlib.util
import json
import os
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
import zipfile
from xml.sax.saxutils import escape

import native_documents as native
from ats_local_worker import LocalWorker, WorkerBusy, WorkerError
from ats_rubric import analyze
from skill_model import read_dataset, train

HERE = Path(__file__).resolve().parent
LINES = ["Technical Skills", "Python, PostgreSQL, and Docker", "Projects",
         "Built a prototype for an imaginary client."]
TEXT = "\n".join(LINES)
JD = "Python, Postgres, Kubernetes required."
REQUIRED = ["python", "postgresql", "kubernetes"]


def docx(paragraphs=None, *, document=None, extra=None):
    # Minimal valid OPC OOXML package, simple document paragraphs with real XML.
    types = ('<?xml version="1.0" encoding="UTF-8"?>'
             '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
             '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
             '<Default Extension="xml" ContentType="application/xml"/>'
             '<Override PartName="/word/document.xml" ContentType="' + native.DOCX_MIME + '"/>'
             '</Types>')
    rels = ('<?xml version="1.0" encoding="UTF-8"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="' + native.OFFICE_DOCUMENT + '" Target="word/document.xml"/>'
            '</Relationships>')
    if document is None:
        body = "".join("<w:p><w:r><w:t>" + escape(text) + "</w:t></w:r></w:p>"
                       for text in (LINES if paragraphs is None else paragraphs))
        document = ('<?xml version="1.0" encoding="UTF-8"?>'
                    '<w:document xmlns:w="' + native.W[1:-1] + '"><w:body>' +
                    body + '<w:sectPr/></w:body></w:document>')
    output = BytesIO()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as package:
        for name, content in {"[Content_Types].xml": types, "_rels/.rels": rels,
                              "word/document.xml": document, **(extra or {})}.items():
            package.writestr(name, content)
    return output.getvalue()


def pdf(*, lines=LINES, image=False, columns=False, pages=1):
    # A valid PDF 1.4 with catalog, page tree, native Helvetica text streams,
    # optional real RGB image XObject, exact xref table and trailer.
    objects = {1: b"<< /Type /Catalog /Pages 2 0 R >>",
               3: b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"}
    refs = []
    if image:
        image_bytes = b"\xff\x00\x00"
        objects[4] = (b"<< /Type /XObject /Subtype /Image /Width 1 /Height 1 "
                      b"/ColorSpace /DeviceRGB /BitsPerComponent 8 /Length 3 >>\nstream\n"
                      + image_bytes + b"\nendstream")
    for index in range(pages):
        page_id, stream_id = 5 + index * 2, 6 + index * 2
        refs.append(f"{page_id} 0 R")
        ops = []
        for i, line in enumerate(lines):
            literal = line.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
            x = 350 if columns and i % 2 else 72
            y = 720 - 20 * (i//2 if columns else i)
            ops.append(f"BT /F1 12 Tf 1 0 0 1 {x} {y} Tm ({literal}) Tj ET")
        if image:
            ops.append("q 90 0 0 90 72 510 cm /Im1 Do Q")
        content = "\n".join(ops).encode("ascii")
        resource = "/Font << /F1 3 0 R >>" + (" /XObject << /Im1 4 0 R >>" if image else "")
        objects[page_id] = (f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]"
                            f" /Resources << {resource} >> /Contents {stream_id} 0 R >>").encode()
        objects[stream_id] = f"<< /Length {len(content)} >>\nstream\n".encode() + content + b"\nendstream"
    objects[2] = f"<< /Type /Pages /Count {pages} /Kids [{' '.join(refs)}] >>".encode()
    result = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    entries = {}
    highest = max(objects)
    for key, value in sorted(objects.items()):
        entries[key] = len(result)
        result.extend(f"{key} 0 obj\n".encode() + value + b"\nendobj\n")
    xref = len(result)
    result.extend(f"xref\n0 {highest+1}\n0000000000 65535 f \n".encode())
    for i in range(1, highest+1):
        result.extend((f"{entries[i]:010d} 00000 n \n" if i in entries else
                       "0000000000 00000 f \n").encode())
    result.extend(f"trailer\n<< /Size {highest+1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
    return bytes(result)


class NativeTests(unittest.TestCase):
    def test_txt_order_and_unicode(self):
        raw = ("\ufeffTechnical Skills\r\nPython\r\nProjects\nRésumé\rÉducation").encode()
        result = native.extract_native(raw, "txt")
        self.assertEqual(result.text, "Technical Skills\nPython\nProjects\nRésumé\nÉducation")
        self.assertEqual(result.extraction, "native_lines")

    def test_txt_strict_encoding_and_bounds(self):
        for bad in (b"\xff", b"abc\x00def", b" ", b"a" * (native.MAX_TEXT+1)):
            with self.subTest(size=len(bad)):
                with self.assertRaises(native.ExtractionError):
                    native.extract_native(bad, "txt")
        with self.assertRaisesRegex(native.ExtractionError, "format_mismatch"):
            native.extract_native(b"%PDF-1.4 ASCII file", "txt")
        with self.assertRaisesRegex(native.ExtractionError, "file_limit"):
            native.extract_native(b"x" * (native.MAX_FILE_BYTES+1), "txt")

    def test_docx_genuine_structure_and_order(self):
        result = native.extract_native(docx(), "docx")
        self.assertEqual(result.text, TEXT)
        self.assertEqual(result.extraction, "native_lines")

    @unittest.skipUnless(importlib.util.find_spec("docx"), "optional python-docx fixture generator")
    def test_real_word_library_default_styles(self):
        from docx import Document
        output = BytesIO()
        document = Document()
        document.add_heading(LINES[0], level=1)
        document.add_paragraph(LINES[1])
        document.add_heading(LINES[2], level=1)
        document.add_paragraph(LINES[3])
        document.save(output)
        self.assertEqual(native.extract_native(output.getvalue(), "docx").text, TEXT)

    def test_docx_runs_tabs_and_line_breaks(self):
        body = ('<w:p><w:r><w:t>Technical </w:t></w:r><w:r><w:t>Skills</w:t>'
                '<w:br/><w:t>Python</w:t><w:tab/><w:t>SQL</w:t></w:r></w:p>')
        raw = docx(document='<w:document xmlns:w="' + native.W[1:-1] + '"><w:body>' +
                   body + '</w:body></w:document>')
        self.assertEqual(native.extract_native(raw, "docx").text, "Technical Skills\nPython\tSQL")

    def test_docx_abstains_on_nonparagraph_and_hidden_content(self):
        for body in ('<w:tbl/>', '<w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>Hidden</w:t></w:r></w:p>',
                     '<w:p/><w:sectPr><w:cols w:num="2"/></w:sectPr>',
                     '<w:p><w:hyperlink><w:r><w:t>URL</w:t></w:r></w:hyperlink></w:p>'):
            raw = docx(document='<w:document xmlns:w="' + native.W[1:-1] + '"><w:body>' +
                       body + '</w:body></w:document>')
            with self.assertRaisesRegex(native.ExtractionError, "unsupported_docx_layout"):
                native.extract_native(raw, "docx")

    def test_docx_expansion_and_names_checked_before_document_extraction(self):
        with self.assertRaisesRegex(native.ExtractionError, "zip_expansion_limit"):
            native.extract_native(docx(extra={"word/large.xml": "x" * (native.MAX_ZIP_EXPANDED+1)}), "docx")
        with self.assertRaisesRegex(native.ExtractionError, "unsupported_archive"):
            native.extract_native(docx(extra={"../outside.xml": "bad"}), "docx")
        with self.assertRaisesRegex(native.ExtractionError, "zip_entry_limit"):
            native.extract_native(docx(extra={f"docProps/info{i}.xml": "x" for i in range(101)}), "docx")

    def test_docx_invalid_zip_xml_and_dtd(self):
        with self.assertRaisesRegex(native.ExtractionError, "invalid_docx_package"):
            native.extract_native(b"not a zip", "docx")
        malicious = '<!DOCTYPE x [<!ENTITY a "synthetic">]><w:document xmlns:w="' + native.W[1:-1] + '"/>'
        with self.assertRaisesRegex(native.ExtractionError, "unsupported_xml"):
            native.extract_native(docx(document=malicious), "docx")

    def test_docx_inherited_hidden_style_rejected(self):
        doc = ('<w:document xmlns:w="' + native.W[1:-1] + '"><w:body><w:p><w:pPr><w:pStyle w:val="Secret"/>'
               '</w:pPr><w:r><w:t>Hidden</w:t></w:r></w:p></w:body></w:document>')
        styles = ('<w:styles xmlns:w="' + native.W[1:-1] + '"><w:style w:styleId="Secret"><w:basedOn w:val="Base"/>'
                  '</w:style><w:style w:styleId="Base"><w:rPr><w:vanish/></w:rPr></w:style></w:styles>')
        with self.assertRaisesRegex(native.ExtractionError, "unsupported_docx_layout"):
            native.extract_native(docx(document=doc, extra={"word/styles.xml": styles}), "docx")

    def test_format_and_adapter_guard(self):
        with self.assertRaisesRegex(native.ExtractionError, "unsupported_format"):
            native.extract_native(b"foo", "png")
        with self.assertRaisesRegex(WorkerError, "native_adapter_disabled"):
            native.NativeDocumentAdapter(None)
        class Never:
            def analyze(self, payload):
                raise AssertionError("unsupported document must not invoke worker")
        result = native.NativeDocumentAdapter(Never(), enabled=True).analyze_file(b"fake image", "png")
        self.assertEqual(result["extraction"], "unavailable")
        self.assertIsNone(result["report"])
        self.assertNotIn("fake image", json.dumps(result))

    def test_concurrent_file_parse_rejected_before_worker(self):
        class MockWorker:
            def analyze(self, payload):
                return {}
        adapter = native.NativeDocumentAdapter(MockWorker(), enabled=True)
        with adapter.lock:
            with self.assertRaisesRegex(WorkerBusy, "native_adapter_busy"):
                adapter.analyze_file(TEXT.encode(), "txt")


@unittest.skipUnless(os.name == "posix" and all(path.is_file() for path in
                         (native.PDFTEXT,native.PDFIMAGES,native.PDFINFO)), "Linux Poppler required")
class PDFTests(unittest.TestCase):
    def test_genuine_native_pdf_order(self):
        self.assertEqual(native.extract_native(pdf(), "pdf").text, TEXT)

    def test_genuine_native_multipage_order(self):
        self.assertEqual(native.extract_native(pdf(pages=2), "pdf").text, TEXT+"\n\n"+TEXT)

    def test_image_and_mixed_pdf_abstain(self):
        for raw in (pdf(lines=[], image=True), pdf(image=True)):
            with self.assertRaisesRegex(native.ExtractionError, "pdf_image_content_unverified"):
                native.extract_native(raw, "pdf")

    def test_ambiguous_columns_abstain(self):
        with self.assertRaisesRegex(native.ExtractionError, "ambiguous_pdf_layout"):
            native.extract_native(pdf(columns=True), "pdf")

    def test_pdf_page_limit_and_malformed_data(self):
        with self.assertRaisesRegex(native.ExtractionError, "pdf_page_limit"):
            native.extract_native(pdf(pages=native.MAX_PAGES+1), "pdf")
        with self.assertRaisesRegex(native.ExtractionError, "invalid_pdf"):
            native.extract_native(b"%PDF-1.4\nnot a PDF", "pdf")

    @unittest.skipUnless(importlib.util.find_spec("pypdf"), "optional encrypted PDF fixture generator")
    def test_encrypted_pdf_rejected_even_with_blank_user_password(self):
        from pypdf import PdfReader, PdfWriter
        for password in ("secret-test", ""):
            writer = PdfWriter()
            writer.append(PdfReader(BytesIO(pdf())))
            writer.encrypt(password, "synthetic-owner")
            output = BytesIO()
            writer.write(output)
            with self.assertRaisesRegex(native.ExtractionError, "invalid_pdf|pdf_encryption_unsupported"):
                native.extract_native(output.getvalue(), "pdf")

    def test_bounded_real_process_output_and_deadline(self):
        import time
        with self.assertRaisesRegex(native.ExtractionError, "pdf_output_limit"):
            native.bounded_command([sys.executable, "-c", "import sys;sys.stdout.write('x'*4096)"],
                                   b"", time.monotonic()+2, 1024)
        with self.assertRaisesRegex(native.ExtractionError, "pdf_deadline"):
            native.bounded_command([sys.executable, "-c", "import time;time.sleep(5)"],
                                   b"", time.monotonic()+0.05, 1024)


class ModelIntegration(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.model = train(read_dataset(HERE / "synthetic.json"), epochs=8)
        cls.payload = {"resume_text": TEXT, "extraction": "native_lines",
                       "job_description": JD, "required_skills": REQUIRED}

    def test_real_model_receives_exact_parser_output(self):
        # Genuine learned model, not a rule/mock score; capture only synthetic contract.
        instance = self
        class RealModel:
            def analyze(self, payload):
                instance.assertEqual(payload, instance.payload)
                return analyze(payload, instance.model)
        adapter = native.NativeDocumentAdapter(RealModel(), enabled=True)
        inputs = [(TEXT.encode(), "txt"), (docx(), "docx")]
        if os.name == "posix" and all(p.is_file() for p in (native.PDFTEXT,native.PDFIMAGES,native.PDFINFO)):
            inputs.append((pdf(), "pdf"))
        for raw, format in inputs:
            with self.subTest(format=format):
                result = adapter.analyze_file(raw, format, job_description=JD, required_skills=REQUIRED)
                self.assertEqual(result["report"], analyze(self.payload, self.model))
                self.assertEqual(result["report"]["job_match"]["score"], 66.7)
                self.assertNotIn("imaginary client", json.dumps(result))

    @unittest.skipUnless(os.name == "posix", "LocalWorker requires POSIX")
    def test_file_to_real_resident_subprocess(self):
        raw = json.dumps(self.model, sort_keys=True).encode()
        digest = hashlib.sha256(raw).hexdigest()
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "synthetic-model.json"
            path.write_bytes(raw)
            with LocalWorker(path, digest, enabled=True) as worker:
                adapter = native.NativeDocumentAdapter(worker, enabled=True)
                for source, format in [(TEXT.encode(), "txt"), (docx(), "docx")]:
                    outcome = adapter.analyze_file(source, format, job_description=JD, required_skills=REQUIRED)
                    self.assertEqual(outcome["report"], analyze(self.payload, self.model))
                if all(p.is_file() for p in (native.PDFTEXT,native.PDFIMAGES,native.PDFINFO)):
                    outcome = adapter.analyze_file(pdf(), "pdf", job_description=JD, required_skills=REQUIRED)
                    self.assertEqual(outcome["report"], analyze(self.payload, self.model))
                    bad = adapter.analyze_file(pdf(image=True), "pdf")
                    self.assertEqual(bad["extraction"], "unavailable")
                    self.assertIsNone(bad["report"])


if __name__ == "__main__":
    unittest.main()
