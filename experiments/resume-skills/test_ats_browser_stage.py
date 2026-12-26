"""Synthetic browser multipart bridge regressions; no real data or hosted API."""
from contextlib import contextmanager
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import threading
import unittest

import ats_browser_stage as bridge
import ats_http_stage as stage
from ats_rubric import analyze
import native_documents as native
from test_native_documents import TEXT, docx, pdf

MIME_DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
TOKEN = secrets.token_hex(32)
ENV = {"JOBCLUSTER_ATS_STAGE": stage.STAGE_MODE, "JOBCLUSTER_ATS_STAGE_TOKEN": TOKEN,
       "JOBCLUSTER_ATS_BROWSER_STAGE": bridge.BROWSER_MODE}
DASHBOARD = os.environ.get("JOBCLUSTER_BROWSER_STAGE_DASHBOARD")
MODEL = os.environ.get("JOBCLUSTER_ATS_STAGE_TEST_MODEL")
CHROMIUM = os.environ.get("JOBCLUSTER_BROWSER_STAGE_CHROMIUM")
PDF = all(p.is_file() for p in (native.PDFTEXT, native.PDFIMAGES, native.PDFINFO))
BOUNDARY = "synthetic-fixture-boundary"


def multipart(raw, mime="text/plain", *, name="resume"):
    return (f"--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"{name}\"; "
            f"filename=\"synthetic-fixture\"\r\nContent-Type: {mime}\r\n\r\n").encode() + raw + (
                f"\r\n--{BOUNDARY}--\r\n").encode()


MIME = f"multipart/form-data; boundary={BOUNDARY}"


@contextmanager
def running():
    browser, backend, worker = bridge.create_bridge(Path(DASHBOARD), Path(MODEL), ENV, enabled=True)
    threads = [threading.Thread(target=s.serve_forever, kwargs={"poll_interval": 0.02})
               for s in (browser, backend)]
    for thread in threads:
        thread.start()
    try:
        yield browser
    finally:
        browser.shutdown()
        backend.shutdown()
        for thread in threads:
            thread.join(timeout=8)
        browser.server_close()
        backend.server_close()
        worker.close()


def request(server, method, path, body=None, headers=None):
    conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=25)
    try:
        conn.request(method, path, body=body, headers=headers or {})
        response = conn.getresponse()
        return response.status, response.read(), dict(response.getheaders())
    finally:
        conn.close()


class MultipartContractTests(unittest.TestCase):
    def test_one_exact_raw_resume_part(self):
        for raw, mime, fmt in [(b"\r\nhello\0", "text/plain", "txt"),
                               (docx(), MIME_DOCX, "docx"), (pdf(), "application/pdf", "pdf")]:
            self.assertEqual(bridge.parse_multipart(multipart(raw, mime), MIME), (raw, fmt))
        two = multipart(b"first")[:-len(f"--{BOUNDARY}--\r\n")] + multipart(b"second")
        for malformed, mime in [
            (multipart(b"x", name="other"), MIME),
            (multipart(b"x", "application/octet-stream"), MIME),
            (multipart(b""), MIME),
            (multipart(b"x")[:-2], MIME),
            (two, MIME),
            (multipart(b"x"), MIME + "; other=bad"),
            (multipart(b"x" * (stage.MAX_FILE_BYTES + 1)), MIME),
        ]:
            with self.subTest(size=len(malformed)), self.assertRaises(ValueError):
                bridge.parse_multipart(malformed, mime)

    def test_explicit_stage_gate_before_files_or_worker(self):
        bad = [({}, True), (ENV, False), ({**ENV, "NODE_ENV": "production"}, True),
               ({**ENV, "JOBCLUSTER_ATS_STAGE_TOKEN": "wrong"}, True),
               ({**ENV, "JOBCLUSTER_ATS_BROWSER_STAGE": "not-stage"}, True)]
        for env, enabled in bad:
            with self.subTest(enabled=enabled), self.assertRaises(stage.StageError):
                bridge.create_bridge(Path("/nonexistent-dashboard"), Path("/nonexistent-model"),
                                     env, enabled=enabled)


@unittest.skipUnless(DASHBOARD and MODEL, "provide exact dashboard and frozen artifact paths")
class BrowserBridgeHTTPTests(unittest.TestCase):
    def test_exact_source_and_real_file_backed_worker_multipart(self):
        original = Path(DASHBOARD).read_bytes()
        self.assertEqual(bridge.git_blob(original), bridge.DASHBOARD_BLOB)
        self.assertIn(b'https://jobcluster-6.onrender.com/api/resume/ats', original)
        self.assertIn(b'Math.random()', original)
        with running() as server:
            origin = f"http://127.0.0.1:{server.server_port}"
            status, page, headers = request(server, "GET", bridge.PAGE)
            self.assertEqual(status, 200)
            self.assertEqual(headers["Content-Security-Policy"], bridge.CSP)
            self.assertEqual(headers["Cache-Control"], "no-store")
            self.assertNotIn(TOKEN.encode(), page)
            script = re.search(br"<script>([\s\S]*)</script>", page).group(1)
            self.assertIn(b'formData.append("resume", uploadedResumeFile);', script)
            self.assertNotIn(b"localStorage.", script)
            self.assertNotIn(b"Math.random()", script)
            self.assertNotIn(b"jobcluster-6.onrender.com", script)
            for name, digest in bridge.STYLE_BLOBS.items():
                status, css, _ = request(server, "GET", "/stage/" + name)
                self.assertEqual(status, 200)
                self.assertEqual(bridge.git_blob(css), digest)
            model = json.loads(Path(MODEL).read_text(encoding="utf-8"))
            formats = [("txt", "text/plain", TEXT.encode()), ("docx", MIME_DOCX, docx())]
            if PDF:
                formats.append(("pdf", "application/pdf", pdf()))
            for fmt, mime, raw in formats:
                with self.subTest(format=fmt):
                    status, body, headers = request(server, "POST", bridge.ANALYZE, multipart(raw, mime),
                                                    {"Origin": origin, "Content-Type": MIME})
                    self.assertEqual(status, 200)
                    self.assertEqual(headers["Cache-Control"], "no-store")
                    result = json.loads(body)
                    self.assertEqual(result["artifact_sha256"], stage.ARTIFACT)
                    self.assertIsNone(result["universal_ats_score"])
                    self.assertEqual(result["report"], analyze({
                        "resume_text": native.extract_native(raw, fmt).text, "extraction": "native_lines",
                        "job_description": bridge.FIXTURE_JD, "required_skills": bridge.FIXTURE_SKILLS}, model))
                    self.assertNotIn(TOKEN.encode(), body)
                    self.assertNotIn(b"Built a prototype for an imaginary client.", body)
            for raw, mime in [(b"not a ZIP", MIME_DOCX)] + ([(pdf(image=True), "application/pdf")] if PDF else []):
                status, body, _ = request(server, "POST", bridge.ANALYZE, multipart(raw, mime),
                                          {"Origin": origin, "Content-Type": MIME})
                self.assertEqual(status, 422)
                self.assertIsNone(json.loads(body)["report"])
            for headers in ({"Content-Type": MIME}, {"Origin": "https://fixture.invalid", "Content-Type": MIME},
                            {"Origin": origin, "Content-Type": MIME, "Authorization": "Bearer wrong"},
                            {"Origin": origin, "Content-Type": MIME, "X-Forwarded-For": "127.0.0.1"}):
                self.assertEqual(request(server, "POST", bridge.ANALYZE, multipart(b"x"), headers)[0], 403)
            self.assertEqual(request(server, "POST", bridge.ANALYZE, multipart(b"x", name="wrong"),
                                     {"Origin": origin, "Content-Type": MIME})[0], 400)
        self.assertEqual(Path(DASHBOARD).read_bytes(), original)


@unittest.skipUnless(DASHBOARD and MODEL and CHROMIUM,
                     "provide dashboard, artifact and explicit Chromium executable for browser smoke")
class BrowserUploadTests(unittest.TestCase):
    def test_actual_file_input_existing_formdata_and_truthful_card(self):
        from playwright.sync_api import sync_playwright
        with running() as server, sync_playwright() as p:
            origin = f"http://127.0.0.1:{server.server_port}"
            chromium = p.chromium.launch(executable_path=CHROMIUM, headless=True,
                                         args=["--no-sandbox", "--disable-dev-shm-usage"])
            try:
                context = chromium.new_context(viewport={"width": 1280, "height": 900})
                # Defense in depth beyond the fixture's CSP.
                external = []
                def route(r):
                    if r.request.url.startswith(origin + "/"):
                        r.continue_()
                    else:
                        external.append(r.request.url)
                        r.abort()
                context.route("**/*", route)
                page = context.new_page()
                errors, console = [], []
                page.on("pageerror", lambda err: errors.append(str(err)))
                page.on("console", lambda msg: console.append(msg.text))
                page.goto(origin + bridge.PAGE, wait_until="domcontentloaded")
                page.wait_for_timeout(600)  # existing setupEventListeners second clone
                page.locator("#resumeUpload").set_input_files({
                    "name": "synthetic-resume.txt", "mimeType": "text/plain", "buffer": TEXT.encode()})
                with page.expect_response(lambda r: r.url == origin + bridge.ANALYZE) as result:
                    page.locator("#startAnalysisBtn").click()
                response = result.value
                self.assertEqual(response.status, 200)
                observed = response.json()
                self.assertIsNone(observed["universal_ats_score"])
                self.assertNotIn("authorization", response.request.headers)
                # Chromium may omit binary multipart bodies from DevTools.
                # The actual bridge response proves the parsed file reaches the worker.
                if response.request.post_data_buffer is not None:
                    self.assertIn(b'name="resume"', response.request.post_data_buffer)
                    self.assertNotIn(TOKEN.encode(), response.request.post_data_buffer)
                card = page.locator("#atsResultsCard")
                card.wait_for(state="visible", timeout=30000)
                text = card.inner_text()
                for label in ("Observed text readability", "Selected mention coverage",
                              "Learned candidates (not verified skills)", "No universal ATS score",
                              "Fictional job requirements", "Not evaluated"):
                    self.assertIn(label, text)
                self.assertEqual(card.locator(".ats-score-number").inner_text(),
                                 str(observed["report"]["readability"]["score"]))
                coverage = observed["report"]["job_match"]["score"]
                shown = card.locator(".ats-sub-score-item").filter(has_text="Selected mention coverage")
                if coverage is not None:
                    self.assertEqual(shown.locator(".ats-sub-score-value").inner_text(),
                                     f"{coverage:g}/100")
                self.assertFalse(page.locator("#atsScoreDisplay").is_visible())
                self.assertNotIn("Tone & Style", text)
                self.assertNotIn(TOKEN, page.content())
                page.locator("#uploadAnotherBtn").click()
                page.locator("#resultsContainer").wait_for(state="hidden")
                self.assertEqual(page.locator("#resumeUpload").input_value(), "")
                bad = pdf(image=True) if PDF else b"not a ZIP"
                page.locator("#resumeUpload").set_input_files({
                    "name": "synthetic-invalid." + ("pdf" if PDF else "docx"),
                    "mimeType": "application/pdf" if PDF else MIME_DOCX, "buffer": bad})
                with page.expect_response(lambda r: r.url == origin + bridge.ANALYZE) as unavailable:
                    page.locator("#startAnalysisBtn").click()
                self.assertEqual(unavailable.value.status, 422)
                self.assertIsNone(unavailable.value.json()["report"])
                card.wait_for(state="visible", timeout=30000)
                self.assertIn("Native extraction unavailable", card.inner_text())
                self.assertEqual(card.locator(".ats-score-number").inner_text(), "—")
                self.assertEqual(page.evaluate("Object.keys(localStorage).length + Object.keys(sessionStorage).length"), 0)
                self.assertEqual(context.cookies(), [])
                self.assertNotIn(TOKEN, "\n".join(console))
                self.assertNotIn("synthetic-resume.txt", "\n".join(console))
                self.assertEqual(errors, [])
                # All page requests were local or blocked. CSP may prevent
                # external assets before routing; no external response used.
                self.assertTrue(all(not url.startswith(origin + "/") for url in external))
                context.close()
            finally:
                chromium.close()


if __name__ == "__main__":
    unittest.main()
