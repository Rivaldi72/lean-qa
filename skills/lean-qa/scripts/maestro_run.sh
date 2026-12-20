#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PRESETS_PATH="${SCRIPT_DIR}/../presets/mobile-presets.json"
DEFAULT_STAMP="$(date -u +%Y%m%d-%H%M%SZ)"
ARTIFACT_DIR="./qa-artifacts/${DEFAULT_STAMP}-maestro"
DEVICE_SERIAL=""
FLOW_FILE=""
PRESET="generic"
PARSE_ONLY=0
MULTIPLE_DEVICES_WARNING=""

emit_json_error() {
  local msg="${1:-Unknown error}"
  local rc="${2:-1}"
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import json,sys; print(json.dumps({"ok": False, "error": sys.argv[1]}))' "$msg"
  else
    printf '{"ok":false,"error":"Error emitted without python3 available"}\n'
  fi
  exit "$rc"
}

print_help() {
  cat <<'EOF'
maestro_run.sh - Portable Maestro flow runner with JUnit and logcat JSON bundle

Usage:
  maestro_run.sh --flow <file.yaml> [options]
  maestro_run.sh --parse-only --artifact-dir <dir> [options]

Options:
  --help                   Show this help message and exit 0
  --flow <file.yaml>       Path to Maestro YAML flow file (required unless --parse-only)
  --device <serial>        Optional Android/iOS device serial
  --preset <name>          Logcat preset: generic | flutter | react-native (default: generic)
  --artifact-dir <dir>     Artifact directory (default: ./qa-artifacts/<timestamp>-maestro)
  --parse-only             Skip Maestro CLI and parse existing junit.xml/logcat.txt in --artifact-dir
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --help|-h)
      print_help
      exit 0
      ;;
    --flow)
      if [[ $# -lt 2 ]]; then
        emit_json_error "Missing value for --flow" 2
      fi
      FLOW_FILE="$2"
      shift 2
      ;;
    --device)
      if [[ $# -lt 2 ]]; then
        emit_json_error "Missing value for --device" 2
      fi
      DEVICE_SERIAL="$2"
      shift 2
      ;;
    --preset)
      if [[ $# -lt 2 ]]; then
        emit_json_error "Missing value for --preset" 2
      fi
      PRESET="$2"
      shift 2
      ;;
    --artifact-dir)
      if [[ $# -lt 2 ]]; then
        emit_json_error "Missing value for --artifact-dir" 2
      fi
      ARTIFACT_DIR="$2"
      shift 2
      ;;
    --parse-only)
      PARSE_ONLY=1
      shift 1
      ;;
    *)
      emit_json_error "Unknown argument: $1" 2
      ;;
  esac
done

case "$PRESET" in
  generic|flutter|react-native) ;;
  *)
    emit_json_error "Unknown preset: ${PRESET} (expected generic, flutter, or react-native)" 2
    ;;
esac

if [[ -z "$ARTIFACT_DIR" ]]; then
  ARTIFACT_DIR="./qa-artifacts/${DEFAULT_STAMP}-maestro"
fi

if [[ ! -f "$PRESETS_PATH" ]]; then
  emit_json_error "Preset file not found: ${PRESETS_PATH}" 1
fi

detect_java_home() {
  if [[ -n "${JAVA_HOME:-}" && -x "${JAVA_HOME}/bin/java" ]]; then
    printf '%s' "$JAVA_HOME"
    return 0
  fi

  if [[ -x "/usr/libexec/java_home" ]]; then
    local mac_java=""
    mac_java="$(/usr/libexec/java_home 2>/dev/null || true)"
    if [[ -n "$mac_java" && -x "${mac_java}/bin/java" ]]; then
      printf '%s' "$mac_java"
      return 0
    fi
  fi

  local candidate=""
  for candidate in \
    "/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home" \
    "/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home" \
    "/usr/local/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home" \
    "/usr/local/opt/openjdk/libexec/openjdk.jdk/Contents/Home" \
    "/Applications/Android Studio.app/Contents/jbr/Contents/Home" \
    "/opt/android-studio/jbr" \
    "$HOME/android-studio/jbr" \
    "$HOME/.sdkman/candidates/java/current"; do
    if [[ -x "${candidate}/bin/java" ]]; then
      printf '%s' "$candidate"
      return 0
    fi
  done

  if [[ -d "/usr/lib/jvm" ]]; then
    local jvm_dir=""
    for jvm_dir in /usr/lib/jvm/*; do
      if [[ -d "$jvm_dir" && -x "${jvm_dir}/bin/java" ]]; then
        printf '%s' "$jvm_dir"
        return 0
      fi
    done
  fi

  if command -v java >/dev/null 2>&1; then
    local java_bin=""
    java_bin="$(command -v java)"
    local resolved=""
    resolved="$(python3 -c 'import os,sys; print(os.path.dirname(os.path.dirname(os.path.realpath(sys.argv[1]))))' "$java_bin" 2>/dev/null || true)"
    if [[ -n "$resolved" && -x "${resolved}/bin/java" ]]; then
      printf '%s' "$resolved"
      return 0
    fi
  fi

  return 1
}

mkdir -p "$ARTIFACT_DIR"
JUNIT_PATH="$ARTIFACT_DIR/junit.xml"
LOG_PATH="$ARTIFACT_DIR/maestro.log"
LOGCAT_PATH="$ARTIFACT_DIR/logcat.txt"

MAESTRO_RC=0
START_TS="0"
END_TS="0"

if [[ "$PARSE_ONLY" -eq 0 ]]; then
  if [[ -z "$FLOW_FILE" ]]; then
    emit_json_error "Missing required --flow <file.yaml> argument" 2
  fi

  if [[ ! -f "$FLOW_FILE" ]]; then
    emit_json_error "Flow file not found: ${FLOW_FILE}" 1
  fi

  MAESTRO_BIN=""
  if command -v maestro >/dev/null 2>&1; then
    MAESTRO_BIN="$(command -v maestro)"
  elif [[ -x "$HOME/.maestro/bin/maestro" ]]; then
    MAESTRO_BIN="$HOME/.maestro/bin/maestro"
  else
    emit_json_error "maestro CLI not found in PATH or \$HOME/.maestro/bin/maestro" 1
  fi

  ADB_TARGET=""
  if command -v adb >/dev/null 2>&1; then
    if [[ -n "$DEVICE_SERIAL" ]]; then
      if adb devices | awk 'NR>1 && $2=="device" {print $1}' | grep -Fxq "$DEVICE_SERIAL"; then
        ADB_TARGET="$DEVICE_SERIAL"
      fi
    else
      ONLINE_COUNT="$(adb devices | awk 'NR>1 && $2=="device" {count++} END {print count+0}')"
      if [[ "$ONLINE_COUNT" -eq 1 ]]; then
        ADB_TARGET="$(adb devices | awk 'NR>1 && $2=="device" {print $1; exit}')"
      elif [[ "$ONLINE_COUNT" -gt 1 ]]; then
        MULTIPLE_DEVICES_WARNING="Multiple Android devices online (${ONLINE_COUNT}) and --device was omitted; logcat sidecar skipped."
      fi
    fi
  fi

  if [[ -n "$ADB_TARGET" ]]; then
    adb -s "$ADB_TARGET" logcat -c >/dev/null 2>&1 || true
  fi

  DETECTED_JAVA_HOME="$(detect_java_home || true)"
  if [[ -n "$DETECTED_JAVA_HOME" && -x "${DETECTED_JAVA_HOME}/bin/java" ]]; then
    export JAVA_HOME="$DETECTED_JAVA_HOME"
    export PATH="${JAVA_HOME}/bin:$PATH"
  elif ! command -v java >/dev/null 2>&1 || ! java -version >/dev/null 2>&1; then
    emit_json_error "Valid Java runtime not found. Install OpenJDK 17 or Android Studio JBR, or set JAVA_HOME." 1
  fi

  MAESTRO_CMD=("$MAESTRO_BIN" --no-ansi)
  if [[ -n "$DEVICE_SERIAL" ]]; then
    MAESTRO_CMD+=(--device "$DEVICE_SERIAL")
  fi
  MAESTRO_CMD+=(test --format junit --output "$JUNIT_PATH" "$FLOW_FILE")

  START_TS="$(python3 -c 'import time; print(time.time())')"
  set +e
  "${MAESTRO_CMD[@]}" >"$LOG_PATH" 2>&1
  MAESTRO_RC=$?
  set -e
  END_TS="$(python3 -c 'import time; print(time.time())')"

  : > "$LOGCAT_PATH"
  if [[ -n "$ADB_TARGET" ]]; then
    adb -s "$ADB_TARGET" logcat -d -v brief >"$LOGCAT_PATH" 2>/dev/null || true
  fi
fi

export MAESTRO_RC JUNIT_PATH LOG_PATH LOGCAT_PATH ARTIFACT_DIR START_TS END_TS PRESET PRESETS_PATH MULTIPLE_DEVICES_WARNING

python3 - <<'PYEOF'
import json
import os
import re
import sys
import xml.etree.ElementTree as ET

MAX_REPORT_BYTES = 3950
maestro_rc = int(os.environ.get("MAESTRO_RC", "1"))
junit_path = os.environ["JUNIT_PATH"]
log_path = os.environ["LOG_PATH"]
logcat_path = os.environ["LOGCAT_PATH"]
artifact_dir = os.environ["ARTIFACT_DIR"]
preset_name = os.environ["PRESET"]
presets_path = os.environ["PRESETS_PATH"]
multi_dev_warn = os.environ.get("MULTIPLE_DEVICES_WARNING", "").strip()
start_ts = float(os.environ.get("START_TS", "0"))
end_ts = float(os.environ.get("END_TS", "0"))
duration_sec = round(max(0.0, end_ts - start_ts), 3)

with open(presets_path, "r", encoding="utf-8") as f:
    presets = json.load(f)
preset = presets[preset_name]

def compile_patterns(key):
    return [re.compile(p, re.IGNORECASE) for p in preset.get(key, [])]

layout_res = compile_patterns("layout_overflow_patterns")
framework_res = compile_patterns("framework_error_patterns")
http_res = compile_patterns("http_error_patterns")
crash_res = compile_patterns("crash_patterns")

tests = 0
failures = 0
skipped = 0
junit_parse_error = None

if os.path.exists(junit_path):
    try:
        tree = ET.parse(junit_path)
        root = tree.getroot()
        if root.tag == "testsuite":
            suites = [root]
        else:
            suites = list(root.findall(".//testsuite"))
        for suite in suites:
            case_nodes = list(suite.findall(".//testcase"))
            child_failures = sum(len(tc.findall("failure")) + len(tc.findall("error")) for tc in case_nodes)
            child_skipped = sum(len(tc.findall("skipped")) for tc in case_nodes)

            if "tests" in suite.attrib:
                tests += int(suite.attrib["tests"])
            else:
                tests += len(case_nodes)

            if "failures" in suite.attrib or "errors" in suite.attrib:
                failures += int(suite.attrib.get("failures", 0)) + int(suite.attrib.get("errors", 0))
            else:
                failures += child_failures

            if "skipped" in suite.attrib:
                skipped += int(suite.attrib["skipped"])
            else:
                skipped += child_skipped

            if "time" in suite.attrib and len(suites) == 1:
                try:
                    duration_sec = round(float(suite.attrib["time"]), 3)
                except ValueError:
                    pass
    except Exception as exc:
        junit_parse_error = str(exc)[:200]

layout_overflows = []
lo_seen = set()
framework_errors = []
fe_seen = set()
http_errors = []
http_seen = set()
crash_lines = []
cr_seen = set()

if os.path.exists(logcat_path):
    with open(logcat_path, "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            clean = " ".join(line.split())
            if not clean:
                continue
            if len(clean) > 140:
                clean = clean[:137] + "..."
            if any(rx.search(line) for rx in crash_res):
                if clean not in cr_seen:
                    cr_seen.add(clean)
                    crash_lines.append(clean)
            elif any(rx.search(line) for rx in layout_res):
                if clean not in lo_seen:
                    lo_seen.add(clean)
                    layout_overflows.append(clean)
            elif any(rx.search(line) for rx in framework_res):
                if clean not in fe_seen:
                    fe_seen.add(clean)
                    framework_errors.append(clean)
            elif any(rx.search(line) for rx in http_res):
                if clean not in http_seen:
                    http_seen.add(clean)
                    http_errors.append(clean)

warnings = []
if multi_dev_warn:
    warnings.append(multi_dev_warn)

ok = (
    maestro_rc == 0
    and failures == 0
    and junit_parse_error is None
    and len(layout_overflows) == 0
    and len(framework_errors) == 0
    and len(crash_lines) == 0
)

bundle_path = os.path.abspath(os.path.join(artifact_dir, "bundle.json"))
payload = {
    "ok": ok,
    "exit_code": maestro_rc,
    "preset": preset_name,
    "bundle_path": bundle_path,
    "tests": tests,
    "failures": failures,
    "skipped": skipped,
    "duration_sec": duration_sec,
    **({"junit_parse_error": junit_parse_error} if junit_parse_error else {}),
    **({"warnings": warnings} if warnings else {}),
    "logcat": {
        "layout_overflows": layout_overflows[:10],
        "framework_errors": framework_errors[:10],
        "http_errors": http_errors[:15],
        "crash_lines": crash_lines[:10],
    },
    "artifacts": {
        "dir": os.path.abspath(artifact_dir),
        "junit": os.path.abspath(junit_path) if os.path.exists(junit_path) else None,
        "log": os.path.abspath(log_path) if os.path.exists(log_path) else None,
        "logcat": os.path.abspath(logcat_path) if os.path.exists(logcat_path) else None,
    },
}

with open(bundle_path, "w", encoding="utf-8") as bf:
    json.dump(payload, bf, indent=2, ensure_ascii=False)
    bf.write("\n")

def encode_compact(obj):
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")

encoded = encode_compact(payload)
if len(encoded) > MAX_REPORT_BYTES:
    for key in ("http_errors", "layout_overflows", "framework_errors", "crash_lines"):
        payload["logcat"][key] = [line[:77] + "..." if len(line) > 80 else line for line in payload["logcat"][key]]
        encoded = encode_compact(payload)
        while len(encoded) > MAX_REPORT_BYTES and payload["logcat"][key]:
            payload["logcat"][key].pop()
            payload["logcat_truncated"] = True
            encoded = encode_compact(payload)

if len(encoded) > MAX_REPORT_BYTES and "warnings" in payload:
    while len(encoded) > MAX_REPORT_BYTES and payload["warnings"]:
        payload["warnings"].pop()
        payload["warnings_truncated"] = True
        encoded = encode_compact(payload)

if len(encoded) > MAX_REPORT_BYTES:
    fallback = encode_compact({"ok": ok, "bundle_path": bundle_path, "truncated": True})
    encoded = fallback if len(fallback) <= MAX_REPORT_BYTES else encode_compact({"ok": ok, "truncated": True})

sys.stdout.write(encoded.decode("utf-8") + "\n")
sys.exit(0 if ok else 1)
PYEOF
