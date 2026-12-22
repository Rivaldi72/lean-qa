<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/banner-light.svg" />
    <img alt="lean-qa: zero-MCP batch QA runner for web and mobile" src="./docs/assets/banner-dark.svg" width="100%" />
  </picture>
</p>

# lean-qa

<p>
  <a href="https://github.com/Rivaldi72/lean-qa/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/Rivaldi72/lean-qa/ci.yml?style=flat-square&label=CI" /></a>
  <a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-3ddc97?style=flat-square" /></a>
  <a href="https://skills.sh"><img alt="skills.sh compatible" src="https://img.shields.io/badge/skills.sh-compatible-0f172a?style=flat-square" /></a>
  <img alt="Node 20+" src="https://img.shields.io/badge/node-%3E%3D20-334155?style=flat-square" />
  <img alt="Python 3.9+" src="https://img.shields.io/badge/python-%3E%3D3.9%20stdlib-334155?style=flat-square" />
</p>

Zero-MCP, three-phase end-to-end QA automation skill for AI coding agents. It runs web scenarios with Playwright and mobile scenarios with Android ADB or Maestro via CLI scripts. Runners write full results to `bundle.json` and print byte-budgeted JSON summaries to stdout.

Click-by-click agent loops burn context reading DOM dumps and screenshots after every tap. `lean-qa` moves interaction loops into deterministic batch runners and reserves LLM tokens for scenario authoring and failure triage.

## Three-phase architecture

```text
+-----------------------+     +------------------------+     +------------------------+
|  PHASE 1: DISCOVER    | --> |  PHASE 2: BATCH RUN    | --> |  PHASE 3: TRIAGE       |
|  Read routes/source   |     |  1 CLI call = N steps  |     |  Read bundle.json      |
|  Optional --inspect   |     |  Playwright / ADB /    |     |  Inspect screenshots   |
|  Output: < 2 KB JSON  |     |  Maestro (0 LLM calls) |     |  only on FAIL/ckpt     |
+-----------------------+     +------------------------+     +------------------------+
```

## Quick start

### Web (Playwright)

Install `playwright-core` (or `playwright`) and Chromium, then inspect a page or run a batch scenario:

```bash
# macOS
npm install --no-save playwright-core && npx playwright-core install chromium

# Ubuntu / Debian CI
npm install --no-save playwright-core && npx playwright-core install chromium && npx playwright-core install-deps chromium
```

```bash
# Optional: launch isolated QA Chrome on port 9223 and sign in manually
bash skills/lean-qa/scripts/launch_qa_chrome.sh 9223 "https://staging.example.com"

# Phase 1: discover interactive selectors (< 2 KB JSON)
node skills/lean-qa/scripts/web_qa_runner.mjs \
  --inspect "https://staging.example.com/dashboard" \
  --preset generic

# Phase 2: run all steps in one headless pass and write bundle.json
node skills/lean-qa/scripts/web_qa_runner.mjs \
  --scenario skills/lean-qa/templates/web_smoke_scenario.json \
  --base-url "https://staging.example.com" \
  --artifact-dir ./qa-artifacts/web
```

When installed through `npx skills add` instead of a local clone, prefix script paths with the installed skill directory (for example `~/.agents/skills/lean-qa/scripts/web_qa_runner.mjs`).

`web_qa_runner.mjs` resolves `playwright-core` or `playwright` across local `node_modules`, `NODE_PATH`, global npm root, and standard user install paths. Chromium lookup checks `CHROME_BIN`, `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`, Playwright defaults, `PLAYWRIGHT_BROWSERS_PATH`, macOS and Linux `ms-playwright` caches, macOS `/Applications/Google Chrome*.app`, and system `google-chrome` / `chromium` / `chromium-browser`.

### Mobile (Android ADB and Maestro)

`mobile_qa_runner.py` uses Python 3 standard library only (zero pip installs):

```bash
# Phase 1: inspect UIAutomator tree (< 2 KB JSON)
python3 skills/lean-qa/scripts/mobile_qa_runner.py --inspect --device "<serial>"

# Phase 2 (ADB + UIAutomator)
python3 skills/lean-qa/scripts/mobile_qa_runner.py \
  --scenario skills/lean-qa/templates/mobile_adb_scenario.json \
  --device "<serial>" \
  --package "com.example.app" \
  --deep-link-scheme "myapp://open" \
  --preset generic

# Phase 2 (Maestro YAML)
bash skills/lean-qa/scripts/maestro_run.sh \
  --flow skills/lean-qa/templates/mobile_maestro_flow.yaml \
  --device "<serial>" \
  --preset generic
```

Both mobile runners write `bundle.json` and return matching `snake_case` `logcat` keys: `layout_overflows`, `framework_errors`, `http_errors`, and `crash_lines`.

## Real CLI output

Captured verbatim by running `skills/lean-qa/scripts/web_qa_runner.mjs --inspect http://127.0.0.1:43199/` against a local HTTP fixture server (441 bytes on stdout):

<details open>
<summary><code>web_qa_runner.mjs --inspect</code> output</summary>

```json
{"ok":true,"preset":"generic","finalUrl":"http://127.0.0.1:43199/","redirectedToLogin":false,"title":"Inventory App","horizontalOverflow":{"overflow":false,"scrollWidth":1440,"clientWidth":1440},"elements":{"buttons":[{"text":"New Item","data-testid":"new-item-btn"}],"inputs":[{"name":"search","type":"text","label":"Filter items"}],"selects":[{"name":"status","label":"status","options":2}],"links":[{"text":"Reports","href":"/reports"}]}}
```

</details>

## Multi-agent install matrix

No MCP server is required. Install the skill directory for your agent:

| Agent / Tool | Install command |
| :--- | :--- |
| `skills.sh` CLI | `npx skills add Rivaldi72/lean-qa` |
| Claude Code | Plugin manifest at `.claude-plugin/plugin.json` (`skills`: `["./skills/"]`), or copy `skills/lean-qa` to `~/.claude/skills/lean-qa` |
| Codex | Plugin manifest at `.codex-plugin/plugin.json` (`skills`: `"./skills/"`), or copy `skills/lean-qa` to `~/.codex/skills/lean-qa` |
| Cursor | Plugin manifest at `.cursor-plugin/plugin.json` (`skills`: `"./skills/"`) loaded via Cursor's plugin settings, or copy `skills/lean-qa` to `~/.cursor/skills/lean-qa` / `~/.agents/skills/lean-qa` |
| Antigravity / OpenCode / Hermes | Copy or symlink `skills/lean-qa` into your agent's `skills/` directory |

Make sure shell scripts stay executable after copying:

```bash
chmod +x skills/lean-qa/scripts/launch_qa_chrome.sh skills/lean-qa/scripts/maestro_run.sh
```

## Presets and adapters

Core runners default to `generic` with zero framework-specific selectors. Opt in via `--preset` or scenario `preset`:

| Target | Preset | File | What it configures |
| :--- | :--- | :--- | :--- |
| Web | `generic` | `skills/lean-qa/presets/web-presets.json` | Standard ARIA loading indicators, scroll containers, `data-testid` / `aria-label` |
| Web | `laravel-livewire` | [adapters/laravel-livewire.md](skills/lean-qa/adapters/laravel-livewire.md) | Livewire `wire:loading`, Bootstrap spinners, `.table-responsive`, `wire:*` attributes |
| Web | `react-next` | [adapters/react-next.md](skills/lean-qa/adapters/react-next.md) | Skeleton/pulse loaders, Radix scroll viewports, `data-testid` / `data-cy` |
| Mobile | `generic` | `skills/lean-qa/presets/mobile-presets.json` | Android crashes, ANR, OkHttp/Retrofit HTTP errors |
| Mobile | `flutter` | [adapters/flutter.md](skills/lean-qa/adapters/flutter.md) | `RenderFlex` overflows, `FlutterError`, Dio/HttpException errors, VM Service tips |
| Mobile | `react-native` | `skills/lean-qa/presets/mobile-presets.json` | VirtualizedList warnings, `Unhandled JS Exception`, Axios/fetch HTTP errors |

Scenario files validate against [schemas/web-scenario.schema.json](schemas/web-scenario.schema.json) and [schemas/mobile-scenario.schema.json](schemas/mobile-scenario.schema.json).

## Lean QA Pro (Optional Extended Edition)

The MIT edition in this repo stays complete, open-source, and free for core Playwright, Android ADB, and Maestro workflows. Lean QA Pro is an optional paid extension for teams that need virtual-device orchestration, APK preflight checks, failure traces, and merged CI reporting.

### MIT v1.0.0 vs Pro v1.0.0

| Capability | MIT v1.0.0 (this repo) | Pro v1.0.0 (optional) |
| :--- | :--- | :--- |
| Web runner (`web_qa_runner.mjs`) | `14` core actions + read-only `--storage-state` | `16` actions (`mock_route`, `assert_api`) + atomic `0600` `--save-storage-state`, `--trace-on-failure`, redacted `--har-on-failure` (`content: omit`), inline report flags |
| Mobile virtual devices & iOS | Android USB / manual emulator | `mobile_vdevice.sh` (headless Android AVD warm boot + GPU fallback + dynamic iOS Simulator lifecycle) + `maestro_run.sh` (`ios_sim.log` sidecar, `--env-file`/`-e` overrides, ownership-safe `--shutdown-vdevice`) |
| Android clean state (`mobile_qa_runner.py`) | `17` actions (manual install/reset) | `20` actions adding `install_apk`, `clear_state`, and `grant_permissions` (strict validation + `stderr` failure detection) |
| APK preflight gate | Manual trial and error | `apksim_preflight.sh` (offline 32 MB zip-bomb-safe streaming scan detecting 7 blockers: Flutter, React Native, Unity, Firebase/GMS, WebView, HLS streaming, 32-bit-only ABI) |
| CI & triage reporting | `bundle.json` + PNGs (JUnit only via Maestro) | Zero-dependency `report_builder.mjs` merging Web, Android, and iOS into JUnit XML + one-file offline HTML triage report (Dev/QA role views, deduplicated screenshots, copyable bug Markdown) + GitHub Actions template |
| Dual-role playbooks & templates | `3` core playbooks + `3` templates | `7` playbooks (Developer Pre-Push 15 to 60s, QA Sign-Off 1 to 5m, 4-Tier Pyramid, Reporting/CI) + `8` schema-validated templates |

### When MIT is enough

Stick with MIT if you test locally on a physical Android phone or an already booted emulator. MIT also covers basic Playwright smoke checks where `bundle.json` and screenshots are enough for triage.

### When Pro pays for itself

Pro saves engineering time when CI runs headless Android AVDs or iOS Simulators alongside web checks. It also pays off when flaky failures need Playwright traces, redacted HAR logs, APK preflight checks, and one offline HTML triage report.

[View Lean QA Pro on Agensi.io ($14 one-time)](https://www.agensi.io/r/ALISCALE?to=/skills/lean-qa-pro&utm_source=github_readme)

Disclosure: Lean QA Pro is my own product. This link includes my Agensi creator referral code. It earns an extra affiliate commission if you sign up for a new Agensi account at no extra cost to you.

## Troubleshooting

### Port 9222 refused

Daily Chrome native remote debugging occupies port `9222` and returns HTTP 404 on `/json/version`, which breaks Playwright CDP connection. `web_qa_runner.mjs` and `launch_qa_chrome.sh` refuse port `9222` immediately. Start isolated QA Chrome on port `9223`:

```bash
bash skills/lean-qa/scripts/launch_qa_chrome.sh 9223 "https://staging.example.com"
```

If you intentionally manage your own debug port `9222`, pass `--allow-port-9222` (for `web_qa_runner.mjs`) or set `ALLOW_PORT_9222=1`.

### macOS Keychain cookie decryption failure

Do not reuse Chrome profiles through `playwright.chromium.launchPersistentContext()` on macOS. Playwright injects `--use-mock-keychain`, so previously saved cookies cannot be decrypted. Use `launch_qa_chrome.sh` (native Chrome launch) and clone cookies into a temporary headless context via `--cdp-port 9223`.

### Android `FLAG_SECURE` black screenshots

Screens protected by `FLAG_SECURE` produce black frames from `adb exec-out screencap -p`. On debug Flutter builds, pass `--vm-service-url "ws://127.0.0.1:<port>/<token>/ws"` to `mobile_qa_runner.py`. When `is_png_black_frame()` detects an all-black frame (decoding PNG filters 0 through 4 with early exit on the first non-black pixel), the runner fetches a frame through `ext.flutter.inspector.screenshot`.

### Non-ASCII input on Android

Android `adb shell input text` drops non-ASCII characters silently. `mobile_qa_runner.py` raises an explicit error when an `input_text` step contains non-ASCII characters so tests fail cleanly instead of typing corrupted input.

## Limitations and non-goals

- Not a replacement for unit tests, contract tests, or in-process integration suites.
- Does not solve CAPTCHAs, MFA prompts, or OTP flows; sign in manually inside the isolated browser or on the device.
- Cross-origin tainted `<canvas>` elements block pixel reads (`SecurityError`); `assert_canvas_non_empty` checks non-zero dimensions and emits a warning unless `failOnTainted: true` is set.
- `mobile_qa_runner.py` targets Android only. Use `maestro_run.sh` for iOS simulator flows.
- `launch_qa_chrome.sh` targets macOS and Linux. On Windows, launch Chrome manually with `--remote-debugging-port=9223` and a dedicated `--user-data-dir`.

## Related projects

- [Rivaldi72/agentdiet](https://github.com/Rivaldi72/agentdiet)
- [Rivaldi72/mandor](https://github.com/Rivaldi72/mandor)

## License

[MIT](./LICENSE) (c) 2026 Rivaldi Aliando
