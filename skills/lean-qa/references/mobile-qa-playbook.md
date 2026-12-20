# Mobile QA Playbook

Operational guide for running Android and iOS batch QA with `skills/lean-qa/scripts/mobile_qa_runner.py` (ADB + UIAutomator, pure Python stdlib) and `skills/lean-qa/scripts/maestro_run.sh` (Maestro CLI wrapper).

## 1. Choosing a runner

| Aspect | `mobile_qa_runner.py` | `maestro_run.sh` |
| :--- | :--- | :--- |
| Dependencies | Python 3.9+ stdlib and `adb` | Maestro CLI, Java 17+, optional `adb` for logcat |
| Platforms | Android device or emulator | Android and iOS |
| Strengths | Zero extra installs, deep link intents, `dumpsys` checks, VM Service screenshot fallback for `FLAG_SECURE` | Declarative YAML, OS permission handling, scroll helpers, JUnit output |
| Use when | Fast Android smoke checks, service or notification assertions, secure-screen debugging | Multi-screen user journeys, permission dialogs, iOS simulator or cross-OS suites |

Keep all steps in a scenario JSON or Maestro YAML file. Avoid running one `uiautomator dump` or `screencap` per LLM turn.

## 2. `mobile_qa_runner.py` CLI reference

| Flag | Purpose |
| :--- | :--- |
| `--inspect` | Dump current UIAutomator hierarchy as compact JSON (`< 2 KB`) |
| `--scenario <file.json>` | Execute all steps from a JSON scenario file in one CLI call |
| `--device <serial>` | ADB device serial (auto-detected when one device is online) |
| `--package <pkg>` | Android package ID (fallback: `scenario.package`, then `QA_APP_PACKAGE`) |
| `--deep-link-scheme <uri>` | URI prefix for `deep_link` steps (fallback: `scenario.deepLinkScheme`, then `QA_DEEP_LINK_SCHEME`) |
| `--preset <name>` | Logcat matcher preset: `generic` (default), `flutter`, `react-native` |
| `--artifact-dir <dir>` | Directory for `bundle.json` and screenshots (default: `./qa-artifacts/<timestamp>-mobile`) |
| `--vm-service-url <ws>` | Optional Flutter debug VM Service WebSocket URL for `FLAG_SECURE` screenshots |
| `--help` | Print usage and exit `0` |

Example:

```bash
python3 skills/lean-qa/scripts/mobile_qa_runner.py \
  --inspect \
  --device "<serial>"

python3 skills/lean-qa/scripts/mobile_qa_runner.py \
  --scenario skills/lean-qa/templates/mobile_adb_scenario.json \
  --device "<serial>" \
  --package "com.example.app" \
  --deep-link-scheme "myapp://open" \
  --preset generic
```

## 3. Step actions (`mobile_qa_runner.py`)

Scenario files follow `schemas/mobile-scenario.schema.json`.

| Action | Key fields | Behavior |
| :--- | :--- | :--- |
| `deep_link` | `route` | Starts `android.intent.action.VIEW` with `<deepLinkScheme>/<route>` |
| `wait_text` | `text`, `timeoutSec`, `exact` | Poll UI XML until text or `content-desc` appears |
| `wait_absent` | `text`, `timeoutSec`, `exact` | Poll UI XML until text or `content-desc` disappears |
| `tap_text` | `text`, `exact` | Find node matching `text` (fallback `content-desc`) and tap center |
| `tap_desc` | `desc`, `exact` | Find node matching `content-desc` and tap center |
| `tap_coords` | `x`, `y` | Tap raw screen coordinates |
| `input_text` | `text`, optional `tapText`, `exact`, `hideKeyboard` | Replaces spaces with `%s`, quotes the token with `shlex.quote` for `/system/bin/sh`, and rejects control chars, newlines, `%`, and non-ASCII characters |
| `scroll_down` | none | Vertical swipe from 75% to 30% of screen height |
| `scroll_up` | none | Vertical swipe from 30% to 75% of screen height |
| `scroll_to_text` | `text`, `maxSwipes`, `exact` | Swipe down until target text or `content-desc` appears |
| `assert_text` | `text`, `exact` | Fail if target text or `content-desc` is missing |
| `assert_absent` | `text`, `exact` | Fail if forbidden text or `content-desc` is visible |
| `assert_notification` | `contains`, `present` | Inspect `adb shell dumpsys notification` |
| `assert_service` | `contains`, `foreground` | Inspect `adb shell dumpsys activity services <package>` |
| `back` | none | Send Android back keyevent (`4`) |
| `sleep_ms` | `ms` | Pause for animation or transition settle |
| `checkpoint` | `name` | Capture screenshot (WebP via `cwebp` if installed, else PNG) |

## 4. Handling `FLAG_SECURE` screens

Screens marked with Android `FLAG_SECURE` (passwords, OTP, payment details) produce black frames via `adb exec-out screencap -p`.

On debug Flutter builds, pass `--vm-service-url "ws://127.0.0.1:<port>/<token>/ws"`. When `is_png_black_frame()` detects an all-black frame (decoding PNG filters 0 through 4 with early exit on the first non-black RGB pixel), `mobile_qa_runner.py` falls back to `ext.flutter.inspector.screenshot` over the Dart VM Service WebSocket.

## 5. `maestro_run.sh` CLI reference

| Flag | Purpose |
| :--- | :--- |
| `--flow <file.yaml>` | Path to Maestro YAML flow file (required unless `--parse-only`) |
| `--device <serial>` | Android serial or iOS simulator UDID |
| `--preset <name>` | Logcat matcher preset: `generic` (default), `flutter`, `react-native` |
| `--artifact-dir <dir>` | Directory for `bundle.json`, `junit.xml`, `maestro.log`, and `logcat.txt` |
| `--parse-only` | Skip running Maestro CLI and parse existing `junit.xml` and `logcat.txt` inside `--artifact-dir` |
| `--help` | Print usage and exit `0` |

`maestro_run.sh` searches `JAVA_HOME`, `/usr/libexec/java_home`, Homebrew OpenJDK paths, Android Studio JBR on macOS and Linux, `/usr/lib/jvm/*`, and SDKMAN. It is written for Bash 3.2 compatibility so macOS default `/bin/bash` runs it without upgrades.

## 6. Unified `logcat` output schema

Both `mobile_qa_runner.py` and `maestro_run.sh` run `adb logcat -c` before a scenario starts so sidecar output contains only lines from that run. Do not run them concurrently with another device log capture. When 2 or more Android devices are online and `--device` is omitted, `maestro_run.sh` skips logcat capture and adds a warning to `bundle.json`.

Both runners write `<artifactDir>/bundle.json` and print compact `snake_case` JSON containing:

- `logcat.layout_overflows`
- `logcat.framework_errors`
- `logcat.http_errors`
- `logcat.crash_lines`

`maestro_run.sh` also emits `skipped` and `junit_parse_error` (failing with `ok: false` if `junit.xml` is malformed). Any match in `layout_overflows`, `framework_errors`, or `crash_lines` causes the runner to return exit code `1` even if every UI step passed. Regex lists live in `skills/lean-qa/presets/mobile-presets.json`.
