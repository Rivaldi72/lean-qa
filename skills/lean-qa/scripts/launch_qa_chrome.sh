#!/usr/bin/env bash
set -euo pipefail

print_help() {
  cat <<'EOF'
launch_qa_chrome.sh - Launch isolated Chrome with CDP remote debugging (macOS/Linux)

Usage:
  launch_qa_chrome.sh [port] [url]

Defaults:
  port         9223 (port 9222 is refused unless ALLOW_PORT_9222=1)
  url          about:blank
  profile dir  $QA_CHROME_PROFILE_DIR or $HOME/.cache/lean-qa-chrome-profile

Environment overrides:
  CHROME_BIN               Explicit path to Chrome or Chromium executable
  PLAYWRIGHT_BROWSERS_PATH Custom Playwright browser cache directory
  QA_CHROME_PROFILE_DIR    Custom isolated user-data-dir path
  ALLOW_PORT_9222          Set to 1 to override the port 9222 guard
EOF
}

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  print_help
  exit 0
fi

PORT="${1:-9223}"
URL="${2:-about:blank}"
PROFILE_DIR="${QA_CHROME_PROFILE_DIR:-$HOME/.cache/lean-qa-chrome-profile}"
PID_FILE="${PROFILE_DIR}/.lean-qa-cdp.pid"

case "$PORT" in
  ''|*[!0-9]*)
    echo "Invalid port: $PORT (expected integer 1-65535)" >&2
    exit 1
    ;;
esac

PORT_NUM=$((10#$PORT))
if [[ "$PORT_NUM" -lt 1 || "$PORT_NUM" -gt 65535 ]]; then
  echo "Invalid port: $PORT (expected integer 1-65535)" >&2
  exit 1
fi

if [[ "$PORT_NUM" -eq 9222 && "${ALLOW_PORT_9222:-0}" != "1" ]]; then
  echo "Refusing port 9222: daily Chrome native remote debugging uses port 9222 and returns HTTP 404 on /json/version. Use port 9223 or set ALLOW_PORT_9222=1 to override." >&2
  exit 1
fi

probe_cdp() {
  local body=""
  body="$(curl -fsS --max-time 2 "http://127.0.0.1:${PORT_NUM}/json/version" 2>/dev/null || true)"
  if [[ -n "$body" && "$body" == *"webSocketDebuggerUrl"* ]]; then
    printf '%s' "$body"
    return 0
  fi
  body="$(curl -fsS --max-time 2 "http://[::1]:${PORT_NUM}/json/version" 2>/dev/null || true)"
  if [[ -n "$body" && "$body" == *"webSocketDebuggerUrl"* ]]; then
    printf '%s' "$body"
    return 0
  fi
  return 1
}

if existing="$(probe_cdp)"; then
  if [[ -f "$PID_FILE" ]]; then
    saved_pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [[ -n "$saved_pid" ]] && kill -0 "$saved_pid" 2>/dev/null; then
      echo "ALREADY_RUNNING port=${PORT_NUM} pid=${saved_pid} profile=${PROFILE_DIR}"
    else
      echo "ALREADY_RUNNING port=${PORT_NUM} (profile unknown)"
    fi
  else
    echo "ALREADY_RUNNING port=${PORT_NUM} (profile unknown)"
  fi
  echo "$existing"
  exit 0
fi

scan_ms_playwright_dir() {
  local cache_root="$1"
  [[ -d "$cache_root" ]] || return 1

  local best_rev=-1
  local best_bin=""
  local dir=""
  for dir in "$cache_root"/chromium-*; do
    [[ -d "$dir" ]] || continue
    local base=""
    base="$(basename "$dir")"
    case "$base" in
      chromium-*)
        local rev="${base#chromium-}"
        case "$rev" in
          ''|*[!0-9]*) continue ;;
        esac
        local candidate=""
        for candidate in \
          "$dir/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" \
          "$dir/chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" \
          "$dir/chrome-linux/chrome" \
          "$dir/chrome-linux64/chrome"; do
          if [[ -x "$candidate" && "$rev" -gt "$best_rev" ]]; then
            best_rev="$rev"
            best_bin="$candidate"
          fi
        done
        ;;
    esac
  done

  if [[ -n "$best_bin" ]]; then
    printf '%s' "$best_bin"
    return 0
  fi
  return 1
}

find_chrome_binary() {
  if [[ -n "${CHROME_BIN:-}" && -x "${CHROME_BIN}" ]]; then
    printf '%s' "$CHROME_BIN"
    return 0
  fi

  if [[ -n "${PLAYWRIGHT_BROWSERS_PATH:-}" && "${PLAYWRIGHT_BROWSERS_PATH}" != "0" ]]; then
    if found="$(scan_ms_playwright_dir "$PLAYWRIGHT_BROWSERS_PATH")"; then
      printf '%s' "$found"
      return 0
    fi
  fi

  if found="$(scan_ms_playwright_dir "$HOME/Library/Caches/ms-playwright")"; then
    printf '%s' "$found"
    return 0
  fi

  local xdg_cache="${XDG_CACHE_HOME:-$HOME/.cache}"
  if found="$(scan_ms_playwright_dir "${xdg_cache}/ms-playwright")"; then
    printf '%s' "$found"
    return 0
  fi
  if [[ "${xdg_cache}/ms-playwright" != "$HOME/.cache/ms-playwright" ]]; then
    if found="$(scan_ms_playwright_dir "$HOME/.cache/ms-playwright")"; then
      printf '%s' "$found"
      return 0
    fi
  fi

  local app_bin=""
  for app_bin in \
    "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" \
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; do
    if [[ -x "$app_bin" ]]; then
      printf '%s' "$app_bin"
      return 0
    fi
  done

  local cmd_name=""
  for cmd_name in google-chrome chromium chromium-browser; do
    if command -v "$cmd_name" >/dev/null 2>&1; then
      command -v "$cmd_name"
      return 0
    fi
  done

  return 1
}

CHROME_EXECUTABLE="$(find_chrome_binary || true)"
if [[ -z "$CHROME_EXECUTABLE" ]]; then
  echo "No Chrome or Chromium executable found. Set CHROME_BIN or install Playwright Chromium." >&2
  exit 1
fi

mkdir -p "$PROFILE_DIR"
chmod 700 "$PROFILE_DIR"

nohup "$CHROME_EXECUTABLE" \
  --remote-debugging-port="$PORT_NUM" \
  --user-data-dir="$PROFILE_DIR" \
  --no-first-run \
  --no-default-browser-check \
  "$URL" >/dev/null 2>&1 &
CHROME_PID=$!
printf '%s\n' "$CHROME_PID" >"$PID_FILE"

i=0
while [[ "$i" -lt 20 ]]; do
  if ready="$(probe_cdp)"; then
    echo "READY port=${PORT_NUM} pid=${CHROME_PID} profile=${PROFILE_DIR} binary=${CHROME_EXECUTABLE}"
    echo "$ready"
    exit 0
  fi
  sleep 0.5
  i=$((i + 1))
done

echo "Timed out waiting for CDP endpoint on port ${PORT_NUM}" >&2
exit 1
