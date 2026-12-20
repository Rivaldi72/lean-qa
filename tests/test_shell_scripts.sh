#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LAUNCH_SCRIPT="${REPO_ROOT}/skills/lean-qa/scripts/launch_qa_chrome.sh"
MAESTRO_SCRIPT="${REPO_ROOT}/skills/lean-qa/scripts/maestro_run.sh"

echo "1. bash -n syntax checks"
bash -n "$LAUNCH_SCRIPT"
bash -n "$MAESTRO_SCRIPT"

echo "2. --help checks"
bash "$LAUNCH_SCRIPT" --help >/dev/null
bash "$MAESTRO_SCRIPT" --help >/dev/null

echo "3. launch_qa_chrome.sh refuses port 9222, 09222, 99999, and 9222abc"
for BAD_PORT in 9222 09222 99999 9222abc; do
  set +e
  PORT_OUT="$(bash "$LAUNCH_SCRIPT" "$BAD_PORT" 2>&1)"
  PORT_RC=$?
  set -e
  if [[ "$PORT_RC" -eq 0 ]]; then
    echo "FAIL: launch_qa_chrome.sh should refuse port ${BAD_PORT}" >&2
    exit 1
  fi
  if [[ "$PORT_OUT" != *"9222"* && "$PORT_OUT" != *"Invalid port"* ]]; then
    echo "FAIL: expected actionable port error for ${BAD_PORT}, got: $PORT_OUT" >&2
    exit 1
  fi
done

echo "4. maestro_run.sh emits valid JSON on quoted unknown flag and missing flag value"
set +e
BAD_FLAG_OUT="$(bash "$MAESTRO_SCRIPT" '--bad"flag')"
BAD_FLAG_RC=$?
MISSING_VAL_OUT="$(bash "$MAESTRO_SCRIPT" --flow)"
MISSING_VAL_RC=$?
set -e
if [[ "$BAD_FLAG_RC" -ne 2 || "$MISSING_VAL_RC" -ne 2 ]]; then
  echo "FAIL: expected exit code 2 for CLI arg errors (got ${BAD_FLAG_RC}, ${MISSING_VAL_RC})" >&2
  exit 1
fi
python3 - "$BAD_FLAG_OUT" "$MISSING_VAL_OUT" <<'PY'
import json, sys
for raw in sys.argv[1:]:
    obj = json.loads(raw)
    assert obj["ok"] is False and "error" in obj
print("OK: JSON error escaping and shift 2 guard verified")
PY

echo "5. maestro_run.sh --parse-only produces snake_case bundle.json"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

cat >"${TMP_DIR}/junit.xml" <<'XML'
<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="smoke" time="1.25">
  <testcase classname="smoke" name="home" time="0.7" />
  <testcase classname="smoke" name="settings" time="0.55"><skipped /></testcase>
</testsuite>
XML

cat >"${TMP_DIR}/logcat.txt" <<'LOG'
I/flutter: RenderFlex overflowed by 24 pixels on the bottom.
E/flutter: DioException statusCode 502
LOG

set +e
MAESTRO_JSON="$(bash "$MAESTRO_SCRIPT" --parse-only --preset flutter --artifact-dir "$TMP_DIR")"
MAESTRO_RC=$?
set -e

if [[ "$MAESTRO_RC" -ne 1 ]]; then
  echo "FAIL: expected exit code 1 when layout overflow is present, got ${MAESTRO_RC}" >&2
  exit 1
fi

if [[ ! -f "${TMP_DIR}/bundle.json" ]]; then
  echo "FAIL: expected bundle.json written to ${TMP_DIR}/bundle.json" >&2
  exit 1
fi

python3 - "$MAESTRO_JSON" "${TMP_DIR}/bundle.json" <<'PY'
import json
import sys

stdout_obj = json.loads(sys.argv[1])
disk_obj = json.loads(open(sys.argv[2], "r", encoding="utf-8").read())

for key in ("ok", "exit_code", "preset", "bundle_path", "tests", "failures", "skipped", "duration_sec", "logcat", "artifacts"):
    assert key in stdout_obj, f"Missing stdout key: {key}"
    assert key in disk_obj, f"Missing bundle.json key: {key}"

for lk in ("layout_overflows", "framework_errors", "http_errors", "crash_lines"):
    assert lk in stdout_obj["logcat"], f"Missing logcat key: {lk}"

assert stdout_obj["ok"] is False
assert stdout_obj["preset"] == "flutter"
assert stdout_obj["tests"] == 2
assert stdout_obj["skipped"] == 1
assert len(stdout_obj["logcat"]["layout_overflows"]) == 1
assert len(stdout_obj["logcat"]["http_errors"]) == 1
print("OK: maestro_run.sh --parse-only schema and child-element counting verified")
PY

echo "6. maestro_run.sh fails explicitly on malformed junit.xml"
BAD_XML_DIR="$(mktemp -d)"
printf '<testsuite><broken' >"${BAD_XML_DIR}/junit.xml"
set +e
BAD_XML_OUT="$(bash "$MAESTRO_SCRIPT" --parse-only --artifact-dir "$BAD_XML_DIR")"
BAD_XML_RC=$?
set -e
rm -rf "$BAD_XML_DIR"
if [[ "$BAD_XML_RC" -ne 1 ]]; then
  echo "FAIL: expected exit code 1 on malformed junit.xml, got ${BAD_XML_RC}" >&2
  exit 1
fi
python3 - "$BAD_XML_OUT" <<'PY'
import json, sys
obj = json.loads(sys.argv[1])
assert obj["ok"] is False
assert "junit_parse_error" in obj and obj["junit_parse_error"]
print("OK: malformed junit.xml surfaced cleanly")
PY

echo "7. shellcheck"
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck "$LAUNCH_SCRIPT" "$MAESTRO_SCRIPT"
  echo "OK: shellcheck passed"
else
  echo "NOTE: shellcheck not installed locally; CI runs shellcheck on ubuntu-latest."
fi

echo "OK: all shell script checks passed."
