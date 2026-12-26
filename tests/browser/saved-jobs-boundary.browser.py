"""Offline actual-Chromium saved-job DOM boundary regression (synthetic only)."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import threading
import unittest

CHROMIUM = os.environ.get("JOBCLUSTER_SAVED_JOBS_CHROMIUM")
BASELINE = os.environ.get("JOBCLUSTER_SAVED_JOBS_BASELINE_PATH")
COMPONENT = Path(os.environ.get("JOBCLUSTER_SAVED_JOBS_COMPONENT",
    str(Path(__file__).resolve().parents[2] / "client/src/components/dashboard-saved-jobs.js")))
TARGET = "https://jobcluster-1.onrender.com/api/saved-jobs"
TOKEN = "synthetic-browser-fixture-not-an-account"
QUOTED = 'quoted" data-injected="yes'
TITLE = '<span id="injected-title">Fixture title</span>'
ERROR = '<span id="injected-error">Fixture error</span>'
ROWS = [
    {"jobId": "fixture-normal", "title": "Fixture Engineer", "company": "Fixture Co",
     "location": "Fixture City", "url": "https://example.invalid/job/42"},
    {"jobId": QUOTED, "title": TITLE, "company": '<b id="injected-company">Fixture</b>',
     "location": "Fixture City", "url": "javascript:void(0)"},
]


@contextmanager
def fixture(script):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            if self.path == "/":
                body = (b'<!doctype html><html><body><div id="dashboardSavedJobsContainer">'
                        b'</div><script src="/component.js"></script></body></html>')
                mime = "text/html; charset=utf-8"
            elif self.path == "/component.js":
                body, mime = script, "text/javascript; charset=utf-8"
            else:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02})
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        thread.join(timeout=5)
        server.server_close()


@unittest.skipUnless(CHROMIUM, "set JOBCLUSTER_SAVED_JOBS_CHROMIUM to preinstalled Chromium")
class SavedJobsBrowserTest(unittest.TestCase):
    @contextmanager
    def browser_fixture(self, source):
        from playwright.sync_api import sync_playwright
        with fixture(source.read_bytes()) as origin, sync_playwright() as p:
            browser = p.chromium.launch(executable_path=CHROMIUM, headless=True,
                                         args=["--no-sandbox", "--disable-dev-shm-usage"])
            try:
                context = browser.new_context()
                context.add_init_script("localStorage.setItem('jc_token', " + json.dumps(TOKEN) + ")")
                state = {"error": False, "deletes": [], "unexpected": []}
                def route(r):
                    request = r.request
                    if request.url == TARGET:
                        cors = {"Access-Control-Allow-Origin": origin,
                                "Access-Control-Allow-Headers": "authorization, content-type",
                                "Access-Control-Allow-Methods": "GET, DELETE, OPTIONS"}
                        if request.method == "OPTIONS":
                            return r.fulfill(status=204, headers=cors)
                        if request.method == "DELETE":
                            state["deletes"].append(request.post_data_json)
                            result = {"success": True, "saved": False}
                        else:
                            result = {"success": False, "error": ERROR} if state["error"] else {
                                "success": True, "jobs": ROWS}
                        return r.fulfill(status=200, content_type="application/json",
                                         headers=cors, body=json.dumps(result))
                    if request.url.startswith(origin + "/"):
                        return r.continue_()
                    state["unexpected"].append(request.url)
                    return r.abort()
                context.route("**/*", route)
                page = context.new_page()
                page.goto(origin, wait_until="domcontentloaded")
                page.locator(".saved-job-card").nth(1).wait_for(state="visible")
                yield page, context, state
                context.close()
            finally:
                browser.close()

    def test_safe_card_structure_literal_data_and_exact_remove(self):
        with self.browser_fixture(COMPONENT) as (page, context, state):
            cards = page.locator(".saved-job-card")
            self.assertEqual(cards.count(), 2)
            normal, untrusted = cards.nth(0), cards.nth(1)
            self.assertEqual(normal.locator(".saved-job-title").inner_text(), "Fixture Engineer")
            self.assertEqual(normal.locator(".btn-view-job").get_attribute("href"), ROWS[0]["url"])
            self.assertEqual(normal.locator(".btn-view-job").get_attribute("rel"), "noopener noreferrer")
            self.assertEqual(untrusted.locator(".saved-job-title").inner_text(), TITLE)
            self.assertEqual(page.locator("#injected-title, #injected-company, [data-injected]").count(), 0)
            link = untrusted.locator(".btn-view-job")
            self.assertEqual(link.get_attribute("href"), "#")
            self.assertEqual(link.get_attribute("aria-disabled"), "true")
            # Check the disabled link without following any destination.
            link.evaluate("(a) => a.click()")
            self.assertEqual(len(context.pages), 1)
            button = untrusted.locator(".btn-remove-job")
            self.assertEqual(button.get_attribute("data-id"), QUOTED)
            button.click()
            page.wait_for_function("document.querySelectorAll('.saved-job-card').length === 1")
            self.assertEqual(state["deletes"], [{"jobId": QUOTED}])
            self.assertEqual(cards.nth(0).locator(".saved-job-title").inner_text(), "Fixture Engineer")
            state["error"] = True
            page.evaluate("window.refreshDashboardSavedJobs()")
            page.get_by_text("Error: Failed to load saved jobs", exact=True).wait_for()
            self.assertEqual(page.locator("#injected-error").count(), 0)
            self.assertEqual(state["unexpected"], [])

    @unittest.skipUnless(BASELINE, "optional exact original saved-jobs component path")
    def test_original_attributes_and_error_markup_are_interpreted(self):
        with self.browser_fixture(Path(BASELINE)) as (page, _, state):
            # Reproduce original unsafe DOM construction with inert markers.
            # Do NOT click the untrusted URL or perform an external request.
            self.assertEqual(page.locator(".saved-job-card").nth(1).locator(".btn-view-job")
                             .get_attribute("href"), "javascript:void(0)")
            self.assertEqual(page.locator("[data-injected='yes']").count(), 1)
            state["error"] = True
            page.evaluate("window.refreshDashboardSavedJobs()")
            page.locator("#injected-error").wait_for()
            self.assertEqual(page.locator("#injected-error").inner_text(), "Fixture error")
            self.assertEqual(state["unexpected"], [])


if __name__ == "__main__":
    unittest.main()
