---
name: lean-qa
description: >-
  Zero-MCP, three-phase E2E QA automation skill for web (Playwright) and mobile
  (Android ADB and Maestro). Use when asked to inspect live selectors, run batch
  smoke tests, triage HTTP/console/logcat failures, or write reusable E2E
  scenarios without per-click LLM loops or MCP server overhead.
---

# lean-qa

Run web and mobile end-to-end QA through standard terminal scripts with bounded JSON output and zero MCP dependencies. Any coding agent that can execute shell commands can run `lean-qa`.

## Three-phase workflow

1. **Phase 1: Code-first discovery.**
   Read routes, pages, and components in the target repo first. Draft scenario steps and candidate selectors directly from source code. Run `web_qa_runner.mjs --inspect <url>` or `mobile_qa_runner.py --inspect` only when a live selector or layout state is unclear. Inspect output stays under 2 KB.

2. **Phase 2: Deterministic batch execution.**
   Execute the entire user flow in one CLI call so clicking, waiting, and assertions cost zero LLM tokens:
   - Web: `node skills/lean-qa/scripts/web_qa_runner.mjs --scenario <file.json>`
   - Mobile (ADB/UIAutomator): `python3 skills/lean-qa/scripts/mobile_qa_runner.py --scenario <file.json>`
   - Mobile (Maestro YAML): `bash skills/lean-qa/scripts/maestro_run.sh --flow <file.yaml>`

   Avoid click-by-click LLM loops (`dump -> tap -> screenshot -> read image` on every step).

3. **Phase 3: Failure bundle triage.**
   Every batch runner writes the full report to `<artifactDir>/bundle.json` and prints a byte-budgeted summary (`< 4 KB`) to stdout containing `bundle_path`. Inspect screenshots only for failed steps or explicit checkpoints. Do not bulk-read screenshots from passing steps.

## Guardrails

- **Target isolated environments.** Point tests at local dev servers, CI fixtures, or staging. Ask the user before running destructive writes (`POST`, `PUT`, `DELETE`, form submissions that mutate shared state).
- **No CAPTCHA or OTP bypass.** Ask the user to complete manual login inside the isolated QA Chrome window (port `9223`) or on the test device. Keep the Chrome process open between runs so cookies remain active.
- **No port `9222`.** Daily Chrome remote debugging occupies port `9222` and responds with HTTP 404 on `/json/version`. `web_qa_runner.mjs` and `launch_qa_chrome.sh` both refuse port `9222` unless explicitly overridden.
- **No silent drift.** Do not weaken assertions, remove checks, or add unexpected `5xx`/`4xx` codes to `allowedHttpStatuses` just to make a run pass. Report product bugs as found and ask before updating drifted selectors.
- **No secret commits.** Never commit `qa-artifacts/`, screenshots, `storageState` files (`auth.json`), or cookies.
- **Logcat clearing side effect.** Both `mobile_qa_runner.py` and `maestro_run.sh` run `adb logcat -c` before executing steps so only errors from the current run are captured. Do not run them while collecting unrelated device logs.

## Scripts quick reference

- `scripts/launch_qa_chrome.sh [port] [url]`
  Starts isolated Chrome/Chromium with CDP enabled on port `9223` (default profile `$HOME/.cache/lean-qa-chrome-profile`).
- `scripts/web_qa_runner.mjs`
  Flags: `--inspect <url>`, `--scenario <file.json>`, `--preset <generic|laravel-livewire|react-next>`, `--cdp-port <port>`, `--allow-port-9222`, `--allow-all-cookies`, `--storage-state <auth.json>`, `--base-url <url>`, `--artifact-dir <dir>`, `--timeout <ms>`, `--help`.
- `scripts/mobile_qa_runner.py`
  Flags: `--inspect`, `--scenario <file.json>`, `--device <serial>`, `--package <pkg>`, `--deep-link-scheme <uri>`, `--preset <generic|flutter|react-native>`, `--artifact-dir <dir>`, `--vm-service-url <ws>`, `--help`.
- `scripts/maestro_run.sh`
  Flags: `--flow <file.yaml>`, `--device <serial>`, `--preset <generic|flutter|react-native>`, `--artifact-dir <dir>`, `--parse-only`, `--help`.

## Playbooks, adapters, and templates

- Playbooks:
  - [references/web-qa-playbook.md](references/web-qa-playbook.md)
  - [references/mobile-qa-playbook.md](references/mobile-qa-playbook.md)
  - [references/failure-triage-playbook.md](references/failure-triage-playbook.md)
- Framework adapters:
  - [adapters/laravel-livewire.md](adapters/laravel-livewire.md)
  - [adapters/flutter.md](adapters/flutter.md)
  - [adapters/react-next.md](adapters/react-next.md)
- Templates:
  - `templates/web_smoke_scenario.json`
  - `templates/mobile_adb_scenario.json`
  - `templates/mobile_maestro_flow.yaml`
