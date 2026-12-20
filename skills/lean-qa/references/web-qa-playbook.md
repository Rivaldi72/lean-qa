# Web QA Playbook

Operational guide for inspecting DOM selectors, running Playwright batch scenarios with `skills/lean-qa/scripts/web_qa_runner.mjs`, reusing authenticated sessions safely, and tuning framework presets.

## 1. Isolated Chrome CDP setup (port 9223)

Daily Chrome remote debugging uses port `9222` and returns HTTP 404 on `/json/version`, which breaks Playwright CDP attachment. Both `launch_qa_chrome.sh` and `web_qa_runner.mjs` refuse port `9222` by default.

Launch an isolated browser instance on port `9223`:

```bash
bash skills/lean-qa/scripts/launch_qa_chrome.sh 9223 "https://example.com"
```

The script checks `CHROME_BIN`, `PLAYWRIGHT_BROWSERS_PATH`, macOS and Linux `ms-playwright` caches, `/Applications/Google Chrome for Testing.app`, `/Applications/Google Chrome.app`, and `google-chrome` / `chromium` / `chromium-browser` on `PATH`. The default profile directory is `$HOME/.cache/lean-qa-chrome-profile` (override with `QA_CHROME_PROFILE_DIR`).

**Why macOS should avoid `launchPersistentContext()`:** Playwright adds `--use-mock-keychain`, which prevents macOS from decrypting cookies stored under the real Keychain when the profile reopens. Launching Chrome natively via `launch_qa_chrome.sh` avoids that mismatch.

Verify the endpoint before attaching:

```bash
curl -s http://127.0.0.1:9223/json/version || curl -s http://[::1]:9223/json/version
```

Sign in manually inside that isolated browser window (including any MFA, OTP, or CAPTCHA). Leave the process running between scenario executions so cookies stay valid.

## 2. Session reuse: live cookie cloning vs `storageState`

1. **Live cookie cloning (`--cdp-port 9223`).**
   `web_qa_runner.mjs` connects briefly to CDP, reads cookies for the target origin, disconnects the client (without closing your Chrome window), and injects those cookies into a temporary headless browser context. Your open tab never navigates or resizes.

2. **Saved `storageState` (`--storage-state auth.json`).**
   For CI or machines without an active browser window, capture `cookies` and `localStorage` into a JSON file stored outside version control:

   ```bash
   node skills/lean-qa/scripts/web_qa_runner.mjs \
     --scenario skills/lean-qa/templates/web_smoke_scenario.json \
     --storage-state "$HOME/.cache/lean-qa/auth.json" \
     --base-url "https://staging.example.com"
   ```

   Treat `auth.json` as a credential. Never commit it or paste its contents into issue trackers.

## 3. CLI reference (`web_qa_runner.mjs`)

| Flag | Purpose |
| :--- | :--- |
| `--inspect <url>` | Open URL, wait for idle, print compact JSON (`< 2 KB`) of visible interactive controls |
| `--scenario <file.json>` | Execute all steps from a JSON scenario file in one headless run |
| `--preset <name>` | Select preset from `presets/web-presets.json`: `generic` (default), `laravel-livewire`, `react-next` |
| `--cdp-port <port>` | Clone origin-scoped cookies from Chrome CDP on this port (default `9223`, digits only, range `1-65535`) |
| `--allow-port-9222` | Override the early port `9222` guard (also accepts `ALLOW_PORT_9222=1`) |
| `--allow-all-cookies` | Allow unscoped CDP cookie cloning when no `http`/`https` target origin can be derived |
| `--storage-state <file>` | Load Playwright `storageState` JSON instead of CDP cookies |
| `--base-url <url>` | Override base URL (fallback: `scenario.baseUrl` then `QA_BASE_URL`) |
| `--artifact-dir <dir>` | Directory for `bundle.json` and screenshots (default: `./qa-artifacts/<timestamp>-web`) |
| `--timeout <ms>` | Default timeout per action in milliseconds (default `20000`) |
| `--help` | Print usage and exit `0` |

## 4. Scenario JSON fields and step actions

Scenario files follow `schemas/web-scenario.schema.json`. Root-level options include `name`, `baseUrl`, `preset`, `viewport`, `allowedHttpStatuses`, `loadingSelectors`, and `scrollContainers`. Only `http:` and `https:` URLs are accepted; sensitive query parameters (`token`, `code`, `key`, `secret`, `password`, `sig`, `session`) are redacted from output URLs.

| Action | Key fields | Behavior |
| :--- | :--- | :--- |
| `goto` | `url`, `waitIdle` | Navigate to absolute or relative URL and wait for idle unless `waitIdle: false` |
| `wait_idle` | `timeoutMs` | Wait for in-flight XHR/fetch requests and disappearance of preset `loadingSelectors` |
| `click` | `selector` or `text`, `exact` | Wait until visible, then click |
| `fill` | `selector`, `value` | Fill an input or textarea |
| `select` | `selector`, `value` or `label` | Select a `<select>` option |
| `press` | `key`, optional `selector` | Press a keyboard key globally or on an element |
| `wait_for` | `selector` or `text`, `state` | Wait for `visible` (default), `hidden`, `attached`, or `detached` |
| `assert_text` | `text`, optional `selector`, `ignoreCase` | Fail if expected text is missing in scope (`body` by default) |
| `assert_absent` | `text`, optional `selector`, `ignoreCase` | Fail if forbidden text is present in scope |
| `assert_visible` | `selector` | Fail if selector is not visible |
| `assert_canvas_non_empty` | `selector`, optional `failOnTainted` | Verify non-zero dimensions and non-transparent pixels; catches cross-origin `SecurityError` taint and emits a warning unless `failOnTainted: true` |
| `assert_no_overflow` | optional `selector`, `includeScrollable` | Check `documentElement` and preset `scrollContainers` for horizontal overflow (`scrollWidth > clientWidth + 1`) |
| `assert_no_broken_images` | optional `selector` | Check visible `<img>` elements for `complete && naturalWidth > 0`; fails clearly if scoped container selector is missing |
| `checkpoint` | `name`, optional `fullPage` | Save screenshot (WebP via `cwebp` if installed, else PNG) |

## 5. Status allowlists (`allowedHttpStatuses`)

Every HTTP response with status `>= 400` is recorded by the passive collector unless its status is allowed. `web_qa_runner.mjs` binds each request to the step that initiated it, merging scenario-root `allowedHttpStatuses` with that step's `allowedHttpStatuses`. Delayed responses from an earlier step keep that step's allowlist and never leak into later steps.

Use this only for intentional negative tests (for example, asserting a form returns `422` or an expired route returns `404`). Do not allowlist unexpected `500`, `502`, or `503` responses to mask server errors.

## 6. Passive collectors and output artifacts

During execution, the runner attaches passive listeners for:
- `console` errors
- `pageerror` uncaught exceptions
- HTTP `4xx` / `5xx` responses outside `allowedHttpStatuses`

Any `5xx` outside `allowedHttpStatuses` or any `pageerror` marks the run `ok: false` and returns exit code `1`.

Screenshots are captured only on step failures or explicit `checkpoint` steps. Every scenario run writes the complete report to `<artifactDir>/bundle.json` and prints a byte-budgeted summary (`< 4 KB`) containing `bundle_path` to stdout.
