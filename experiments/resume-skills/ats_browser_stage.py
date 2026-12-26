"""Review-only browser multipart bridge for the exact unchanged JobCluster upload slice."""
import argparse
import base64
from email import policy
from email.parser import BytesHeaderParser
import hashlib
import http.client
from http.server import HTTPServer
import json
import os
from pathlib import Path
import re
import sys
import threading
import time

import ats_http_stage as stage
from ats_local_worker import WorkerError

DASHBOARD_BLOB = "09e80b44381499d4e15a9047017c3f2e0e55db4c"
STYLE_BLOBS = {
    "dashboard-styles.css": "ad4e6d638c0de5d77b2e51cc44dd3384a02fcc38",
    "responsive.css": "9a300da4436f955292dce6372d8f6dfd14f2ca37",
}
SCAN_GIF_BLOB = "8d6028b39617a599e4ca75bbeb12b8d4541be6da"
SCAN_GIF_PATH = "/public/assets/resume-scan.gif"
BROWSER_MODE = "synthetic-loopback"
PAGE = "/stage/browser"
ANALYZE = "/stage/browser/analyze"
FIXTURE_JD = "Python, PostgreSQL, and Kubernetes required."
FIXTURE_SKILLS = ["python", "postgresql", "kubernetes"]
MAX_BODY = stage.MAX_FILE_BYTES + 8192
MAX_PART_HEADERS = 4096
BOUNDARY = re.compile(r'multipart/form-data;[ \t]*boundary=(?:"([A-Za-z0-9_.+/-]{1,70})"|([A-Za-z0-9_.+/-]{1,70}))')
CSP = ("default-src 'none'; script-src 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "
       "img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; "
       "frame-ancestors 'none'; font-src 'self'")


def git_blob(raw):
    return hashlib.sha1(b"blob " + str(len(raw)).encode("ascii") + b"\0" + raw).hexdigest()


def pinned(raw, expected):
    if len(raw) > 1_000_000 or git_blob(raw) != expected:
        raise stage.StageError("fixture_source_mismatch")
    return raw.decode("utf-8", errors="strict")


def piece(source, start, end):
    a = source.index(start)
    b = source.index(end, a + len(start))
    return source[a:b]


def once(source, old, new):
    if source.count(old) != 1:
        raise stage.StageError("fixture_source_mismatch")
    return source.replace(old, new, 1)


def strip_logs(source):
    return re.sub(r"(?m)^[ \t]*console\.(?:log|error|warn)\([^\n]*\);[ \t]*\n", "", source)


def build_fixture(dashboard_bytes, styles, renderer):
    """Derive a separate page from the exact original upload subtree and scripts.

    The checked-in dashboard is never written. Only the synthetic slice is
    served, no actual dashboard account/auth/history/navigation scripts.
    """
    source = pinned(dashboard_bytes, DASHBOARD_BLOB)
    for name, digest in STYLE_BLOBS.items():
        pinned(styles[name], digest)
    style_blocks = re.findall(r"<style[^>]*>[\s\S]*?</style>", source)
    if len(style_blocks) != 2:
        raise stage.StageError("fixture_source_mismatch")
    markup = piece(source, "<!-- Resume Checker Content -->", "<!-- Build Resume Section -->")
    markup = once(markup, 'id="section-upload-resume" class="dashboard-section"',
                  'id="section-upload-resume" class="dashboard-section active"')
    markup = once(markup, "Is your resume<br>job-ready?", "Synthetic résumé<br>analysis stage")
    markup = once(markup, """Our AI instantly checks your resume for clarity, job-fit, ATS optimization,
                                            and
                                            skill gaps —
                                            helping you secure interviews faster.""",
                  "Local language model experiment: observed text checks and selected fictional skill mentions only.")
    markup = once(markup, 'accept=".pdf,.docx,.doc,.txt,.jpg,.jpeg,.png"', 'accept=".pdf,.docx,.txt"')
    markup = once(markup, "PDF, DOCX, TXT, JPG, or PNG (Max 5MB)", "Synthetic PDF, DOCX or TXT (Max 5MB)")

    selection = piece(source, "window.handleFileSelect = function (e)", "window.startAnalysis = async function (e)")
    start = piece(source, "window.startAnalysis = async function (e)", 'console.log("📤 Sending to backend...");')
    start = once(start, "['.pdf', '.docx', '.doc', '.txt', '.jpg', '.jpeg', '.png']", "['.pdf', '.docx', '.txt']")
    start = once(start, "Please upload a PDF, DOCX, DOC, TXT, JPG, or PNG file.", "Choose a synthetic PDF, DOCX or TXT file.")
    if 'formData.append("resume", uploadedResumeFile);' not in start:
        raise stage.StageError("fixture_source_mismatch")
    start += """
                    const result = await stageSubmit(formData);
                    isProcessing = false;
                    hideLoading();
                    displayResults(result);
                    if (chooseBtn) { chooseBtn.disabled = false; chooseBtn.style.opacity = '1'; }
                    if (startBtn) { startBtn.disabled = false; startBtn.style.display = 'none'; }
                } catch {
                    isProcessing = false;
                    hideLoading();
                    const uploadLabel = document.getElementById('uploadLabel');
                    if (uploadLabel) uploadLabel.style.display = 'block';
                    if (chooseBtn) { chooseBtn.disabled = false; chooseBtn.style.opacity = '1'; }
                    if (startBtn) {
                        startBtn.disabled = false;
                        const span = startBtn.querySelector('span');
                        if (span) span.textContent = 'Start Analysis';
                    }
                    alert('Synthetic analysis unavailable. Try again.');
                }
                return false;
            };
"""
    helpers = piece(source, "function showLoadingAnimation()", "function enableUploadButton()")
    setup = piece(source, "function setupEventListeners()", "// Display results - Beautiful glassmorphism")
    display = piece(source, "function displayResults(data)", "const score = data.score || 0;")
    display += "const cardHTML = stageCard(data);\n"
    tail = piece(source, "// Hide uploadLabel completely so it doesn't block results", "// Show error inside container")
    tail = once(tail, "localStorage.removeItem('currentResume');", "/* No persistence in synthetic fixture. */")
    # Keep the original reset actions; delegate before animation inserts the
    # button, avoiding the original two-timer insertion/listener race.
    reset = piece(tail, "                            e.preventDefault();", "                            return false;")
    a = tail.index("// Add event listener for \"Upload Another\" button")
    b = tail.index("// Smooth scroll to results", a)
    tail = tail[:a] + """
        resultsContainer.addEventListener('click', function onStageReset(e) {
            if (!e.target.closest('#uploadAnotherBtn')) return;
            resultsContainer.removeEventListener('click', onStageReset);
""" + reset + "return false; });\n" + tail[b:]
    escape = """function escapeHtml(text) { const div = document.createElement('div');
        div.textContent = text; return div.innerHTML; }"""
    script = strip_logs("\n".join([
        "let isProcessing = false, uploadedResumeFile = null, resumeInput, uploadLabel, loadingSection;",
        escape, renderer, selection, start, helpers, setup, display, tail,
    ]))
    if "localStorage." in script or "https://jobcluster-" in script or "</script>" in script:
        raise stage.StageError("fixture_source_mismatch")
    # Exact tracked CSS links and inline style blocks; external Tailwind/font,
    # auth and other dashboard scripts are deliberately not run offline.
    return ("""<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Synthetic JobCluster résumé stage</title>
<link rel="stylesheet" href="/stage/responsive.css">
<link rel="stylesheet" href="/stage/dashboard-styles.css">
""" + "\n".join(style_blocks) + """<style>.hidden { display: none !important; }</style></head><body>
<p role="status">Synthetic-only development fixture. No real résumés or account login.
Fixed fictional job: Python, PostgreSQL and Kubernetes required.</p>
""" + markup + "\n<script>" + script + "</script></body></html>").encode("utf-8")


def load_fixture(dashboard):
    def bounded(path):
        with path.open("rb") as stream:
            return stream.read(1_000_001)
    raw = bounded(dashboard)
    styles = {name: bounded(dashboard.parents[2] / "styles" / name) for name in STYLE_BLOBS}
    renderer = Path(__file__).with_name("browser_stage_renderer.js").read_text(encoding="utf-8")
    # Optional existing local scan animation; never fetch a substitute online.
    asset_path = dashboard.parents[3] / "public" / "assets" / "resume-scan.gif"
    scan_gif = None
    if asset_path.is_file():
        with asset_path.open("rb") as stream:
            scan_gif = stream.read(2 * 1024 * 1024 + 1)
        if len(scan_gif) > 2 * 1024 * 1024 or git_blob(scan_gif) != SCAN_GIF_BLOB:
            raise stage.StageError("fixture_source_mismatch")
    return build_fixture(raw, styles, renderer), styles, scan_gif


def parse_multipart(body, content_type):
    """Strict one-file subset of browser FormData; never unpack or use filename."""
    match = BOUNDARY.fullmatch(content_type)
    if not match or len(body) > MAX_BODY:
        raise ValueError("invalid_upload")
    boundary = (match.group(1) or match.group(2)).encode("ascii")
    prefix, suffix = b"--" + boundary + b"\r\n", b"\r\n--" + boundary + b"--\r\n"
    if not body.startswith(prefix) or not body.endswith(suffix):
        raise ValueError("invalid_upload")
    middle = body[len(prefix):-len(suffix)]
    if b"\r\n--" + boundary in middle:
        raise ValueError("invalid_upload")  # no second field/part
    headers, separator, raw = middle.partition(b"\r\n\r\n")
    if not separator or len(headers) > MAX_PART_HEADERS or not 0 < len(raw) <= stage.MAX_FILE_BYTES:
        raise ValueError("invalid_upload")
    parsed = BytesHeaderParser(policy=policy.default).parsebytes(headers + b"\r\n\r\n")
    if (parsed.defects or sorted(key.lower() for key in parsed.keys()) !=
            ["content-disposition", "content-type"]):
        raise ValueError("invalid_upload")
    disposition, mime = parsed["Content-Disposition"], parsed["Content-Type"]
    if (disposition.defects or mime.defects or disposition.content_disposition != "form-data" or
            set(disposition.params) != {"name", "filename"} or disposition.params["name"] != "resume" or
            not 0 < len(disposition.params["filename"]) <= 255 or mime.params):
        raise ValueError("invalid_upload")
    if mime.content_type not in stage.FILE_TYPES:
        raise ValueError("unsupported_format")
    return raw, stage.FILE_TYPES[mime.content_type]


def forward(backend_port, token, raw, fmt):
    body = json.dumps({"format": fmt, "file_base64": base64.b64encode(raw).decode("ascii"),
                       "job_description": FIXTURE_JD, "required_skills": FIXTURE_SKILLS},
                      ensure_ascii=True, separators=(",", ":")).encode("ascii")
    conn = http.client.HTTPConnection("127.0.0.1", backend_port, timeout=20)
    try:
        conn.request("POST", stage.ROUTE, body=body,
                     headers={"Content-Type": "application/json", "Authorization": "Bearer " + token})
        response = conn.getresponse()
        payload = response.read(stage.MAX_RESPONSE_BYTES + 1)
        if len(payload) > stage.MAX_RESPONSE_BYTES or response.getheader("Content-Type") != "application/json; charset=utf-8":
            raise ValueError("invalid_backend")
        result = json.loads(payload.decode("utf-8", errors="strict"), object_pairs_hook=stage.unique_object,
                            parse_constant=stage.bad_constant)
        if (response.status in {200, 422, 503} and isinstance(result, dict) and
                set(result) == {"parser_version", "extraction", "reason", "report", "protocol",
                                "scope", "artifact_sha256", "universal_ats_score"} and
                result.get("protocol") == stage.PROTOCOL and
                result.get("artifact_sha256") == stage.ARTIFACT and
                result.get("scope") == "synthetic_only_not_validated_for_real_resumes" and
                "universal_ats_score" in result and result["universal_ats_score"] is None):
            return response.status, result
        return (400, {"error": "invalid_upload"}) if response.status == 400 else (503, {"error": "stage_unavailable"})
    except (OSError, http.client.HTTPException, ValueError, TypeError, RecursionError):
        return 503, {"error": "stage_unavailable"}
    finally:
        conn.close()


class BrowserHandler(stage.Handler):
    def local(self, *, post=False):
        expected = f"127.0.0.1:{self.server.server_port}"
        headers = self.headers
        if (self.client_address[0] != "127.0.0.1" or headers.get_all("Host") != [expected] or
                any(key.lower() in {"authorization", "cookie", "forwarded", "via", "x-real-ip"} or
                    key.lower().startswith("x-forwarded-") for key in headers.keys())):
            return False
        origins = headers.get_all("Origin", [])
        fetch_site = headers.get_all("Sec-Fetch-Site", [])
        return (origins == ["http://" + expected] and fetch_site in ([], ["same-origin"])) if post else not origins

    def do_GET(self):
        if not self.local():
            return self.reply(403, {"error": "request_denied"})
        if self.path == PAGE:
            body, mime = self.server.page, "text/html; charset=utf-8"
        elif self.path == SCAN_GIF_PATH and self.server.scan_gif is not None:
            body, mime = self.server.scan_gif, "image/gif"
        elif self.path in {"/stage/" + name for name in STYLE_BLOBS}:
            body, mime = self.server.styles[self.path.removeprefix("/stage/")], "text/css; charset=utf-8"
        else:
            return self.reply(404, {"error": "not_found"})
        self.close_connection = True
        header = (f"HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {len(body)}\r\n"
                  f"Content-Security-Policy: {CSP}\r\nCache-Control: no-store\r\n"
                  "X-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n").encode("ascii")
        try:
            self.connection.settimeout(stage.SEND_SECONDS)
            self.connection.sendall(header + body)
        except OSError:
            pass

    def do_POST(self):
        if self.path != ANALYZE:
            return self.reply(404, {"error": "not_found"})
        if not self.local(post=True):
            return self.reply(403, {"error": "request_denied"})
        if any(self.headers.get_all(key) is not None for key in
               ("Transfer-Encoding", "Expect", "Content-Encoding", "Upgrade")):
            return self.reply(400, {"error": "invalid_upload"})
        types, lengths = self.headers.get_all("Content-Type", []), self.headers.get_all("Content-Length", [])
        if len(types) != 1 or BOUNDARY.fullmatch(types[0]) is None:
            return self.reply(415, {"error": "invalid_upload"})
        if len(lengths) != 1 or re.fullmatch(r"[1-9][0-9]{0,7}", lengths[0]) is None:
            return self.reply(400, {"error": "invalid_upload"})
        size = int(lengths[0])
        if size > MAX_BODY:
            return self.reply(413, {"error": "invalid_upload"})
        if not self.server.admission.acquire(blocking=False):
            return self.reply(503, {"error": "stage_busy"})
        try:
            try:
                body = self.rfile.read(size)
                if len(body) != size or time.monotonic() >= self._input.deadline:
                    return self.reply(400, {"error": "invalid_upload"})
                raw, fmt = parse_multipart(body, types[0])
            except TimeoutError:
                return self.reply(408, {"error": "request_deadline"})
            except (ValueError, OSError, TypeError, RecursionError, UnicodeError):
                return self.reply(400, {"error": "invalid_upload"})
            status, result = forward(self.server.backend_port, self.server.capability, raw, fmt)
            return self.reply(status, result)
        finally:
            self.server.admission.release()


class _BrowserServer(stage._StageServer):
    def __init__(self, page, styles, backend_port, capability, port, scan_gif=None):
        self.page, self.styles, self.backend_port = page, styles, backend_port
        self.scan_gif = scan_gif
        self.capability = capability
        self.admission = threading.Lock()
        self.connections = threading.BoundedSemaphore(stage.MAX_CONNECTIONS)
        HTTPServer.__init__(self, ("127.0.0.1", port), BrowserHandler)


def create_bridge(dashboard, model, env, *, enabled=False, port=0):
    if env.get("JOBCLUSTER_ATS_BROWSER_STAGE") != BROWSER_MODE:
        raise stage.StageError("stage_disabled")
    capability = stage.stage_token(env, enabled)
    if type(port) is not int or not 0 <= port <= 65535:
        raise stage.StageError("stage_configuration")
    page, styles, scan_gif = load_fixture(dashboard)
    backend, worker = stage.create_stage(model, env, enabled=True)
    try:
        browser = _BrowserServer(page, styles, backend.server_port, capability, port, scan_gif)
    except Exception:
        backend.server_close()
        worker.close()
        raise stage.StageError("stage_startup") from None
    return browser, backend, worker


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--enable-synthetic-browser", action="store_true")
    parser.add_argument("--dashboard", type=Path, required=True)
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--port", type=int, default=8092)
    args = parser.parse_args(argv)
    try:
        browser, backend, worker = create_bridge(args.dashboard, args.model, os.environ,
                    enabled=args.enable_synthetic_browser, port=args.port)
    except (OSError, ValueError, KeyError, stage.StageError, WorkerError):
        print("Synthetic browser stage unavailable.", file=sys.stderr)
        return 2
    backend_thread = threading.Thread(target=backend.serve_forever)
    backend_thread.start()
    try:
        print(f"Synthetic browser fixture: http://127.0.0.1:{browser.server_port}{PAGE}", flush=True)
        browser.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        browser.server_close()
        backend.shutdown()
        backend_thread.join()
        backend.server_close()
        worker.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
