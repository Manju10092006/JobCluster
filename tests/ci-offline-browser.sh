#!/usr/bin/env bash
# Only synthetic intercepted browser fixtures. Never start the production app.
set -euo pipefail
deps="$(mktemp -d "${RUNNER_TEMP:-/tmp}/jobcluster-browser.XXXXXX")"
server_pid=''
cleanup() {
  if [[ -n "$server_pid" ]]; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
}
trap cleanup EXIT
# Install only dedicated fixture dependencies, never app package scripts or secrets.
(cd "$deps" && npm install --no-save --no-package-lock --ignore-scripts --no-audit --no-fund \
  --registry=https://registry.npmjs.org playwright-core@1.57.0 @sparticuz/chromium@143.0.4)
export NODE_PATH="$deps/node_modules"
export ORIGIN='http://127.0.0.1:8765'
python3 -B -m http.server 8765 --bind 127.0.0.1 --directory client >"$deps/static.log" 2>&1 &
server_pid=$!
ready=false
for _ in {1..40}; do
  if ! kill -0 "$server_pid" 2>/dev/null; then
    echo 'Fixture server exited' >&2
    exit 1
  fi
  if curl --noproxy '*' --fail --silent --max-time 1 "$ORIGIN/src/jobs/jobs.html" >/dev/null; then
    ready=true
    break
  fi
  sleep 0.25
done
if [[ "$ready" != true ]]; then
  echo 'Fixture server did not become ready' >&2
  exit 1
fi
for width in 390 1440; do
  for fixture in job-provider-render job-search-order job-search-filters resume-score-truth job-search-deadline.browser dashboard-job-context.browser; do
    echo "Running $fixture at viewport $width"
    WIDTH="$width" timeout 90s node "tests/browser/$fixture.cjs"
  done
done

# The separate Python DOM check has an optional *historical unsafe* baseline
# test. Run only the actual current component assertion, never report a skip
# as a pass. A fresh private browser context uses synthetic fixture tokens.
python3 -m pip --isolated install --target "$deps/python" --disable-pip-version-check --no-cache-dir \
  --only-binary=:all: --index-url https://pypi.org/simple playwright==1.57.0
export PYTHONPATH="$deps/python"
JOBCLUSTER_SAVED_JOBS_CHROMIUM="$(node -e "require('@sparticuz/chromium').executablePath().then(p=>console.log(p)).catch(e=>{console.error(e);process.exitCode=1})")"
export JOBCLUSTER_SAVED_JOBS_CHROMIUM
test -x "$JOBCLUSTER_SAVED_JOBS_CHROMIUM"
timeout 90s python3 -B tests/browser/saved-jobs-boundary.browser.py \
  SavedJobsBrowserTest.test_safe_card_structure_literal_data_and_exact_remove
