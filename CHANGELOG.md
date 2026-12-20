# Changelog

All notable changes to `lean-qa` are documented in this file.

## 1.0.0 - 2026-12-20

Initial public release.

### Added
- Three-phase zero-MCP QA workflow (`SKILL.md`): code-first discovery (`< 2 KB` inspect output), deterministic batch execution, and failure bundle triage (`< 4 KB` stdout summary + full `<artifactDir>/bundle.json`).
- `skills/lean-qa/scripts/web_qa_runner.mjs`: Playwright batch runner supporting both `playwright-core` and `playwright`, cross-OS Chromium discovery, scenario-level and step-level `allowedHttpStatuses` merging, early port `9222` guard, scoped `assert_no_broken_images`, taint-safe `assert_canvas_non_empty`, and preset loading (`generic`, `laravel-livewire`, `react-next`).
- `skills/lean-qa/scripts/mobile_qa_runner.py`: pure Python 3 stdlib ADB + UIAutomator batch runner with configurable `--package`, `--deep-link-scheme`, `--preset` (`generic`, `flutter`, `react-native`), early-exit PNG black-frame detection (filters 0 through 4), explicit non-ASCII ADB text guard, `FLAG_SECURE` VM Service fallback, and `snake_case` `bundle.json` reports.
- `skills/lean-qa/scripts/maestro_run.sh`: Bash 3.2 portable Maestro wrapper with cross-OS `JAVA_HOME` detection, preset logcat matching, `--parse-only` mode, and `snake_case` `bundle.json` output matching `mobile_qa_runner.py`.
- `skills/lean-qa/scripts/launch_qa_chrome.sh`: Bash 3.2 portable Chrome CDP launcher (macOS and Linux) with port `9222` refusal.
- JSON Schemas (`schemas/web-scenario.schema.json`, `schemas/mobile-scenario.schema.json`), playbooks, framework adapters, templates, multi-agent manifests, CI workflow, and automated test suites.
