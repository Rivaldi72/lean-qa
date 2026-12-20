# Failure Triage Playbook

Guide for diagnosing failed `lean-qa` batch runs using `bundle.json`, distinguishing product defects from selector drift, and writing concise bug reports.

## 1. Failure bundle structure

Both web and mobile runners save the complete report to `<artifactDir>/bundle.json` and print a bounded summary (`< 4 KB`) to stdout with `bundle_path`.

Example web report excerpt:

```json
{
  "ok": false,
  "preset": "generic",
  "bundle_path": "/path/to/qa-artifacts/20261220-020000Z-web/bundle.json",
  "totalSteps": 5,
  "passed": 4,
  "failed": 1,
  "durationMs": 1840,
  "passiveErrors": {
    "consoleErrors": [],
    "pageErrors": [],
    "httpErrors": [
      { "step": 3, "status": 500, "url": "http://127.0.0.1:4173/api/items" }
    ]
  },
  "steps": [
    { "index": 0, "action": "goto", "ok": true, "ms": 420 }
  ],
  "failures": [
    {
      "index": 4,
      "action": "assert_no_overflow",
      "url": "http://127.0.0.1:4173/items",
      "error": "Horizontal overflow detected: ...",
      "screenshot": "/path/to/qa-artifacts/20261220-020000Z-web/fail_step_4_assert_no_overflow.png"
    }
  ]
}
```

## 2. Triage order

1. Read the stdout JSON summary first. Open `bundle_path` only if truncation flags appear (`stepsTruncated`, `passiveErrorsTruncated`, `failuresTruncated`, `logcat_truncated`).
2. Open screenshots only for entries inside `failures` or flagged checkpoints.
3. Correlate the failing step index with passive signals:
   - Web: `passiveErrors.httpErrors`, `passiveErrors.consoleErrors`, `passiveErrors.pageErrors`, `warnings`.
   - Mobile: `logcat.crash_lines`, `logcat.framework_errors`, `logcat.layout_overflows`, `logcat.http_errors`.
4. Trace the failing route, error text, or component back to source code before concluding root cause.

## 3. Defect categories

- **Blocker:** crashes (`FATAL EXCEPTION`, native abort, uncaught `pageerror`), unexpected HTTP `500`/`502`/`503`, broken authentication, or authorization leaks.
- **Functional:** form validation mismatch, wrong state transition, stuck loading indicator, or failing API contract.
- **UI and layout:** horizontal overflow (`scrollWidth > clientWidth`), mobile layout overflow logs, broken images (`naturalWidth === 0`), overlapping or clipped text.
- **Network contract:** unexpected `4xx` responses, missing validation error messages, or leaked stack traces in `5xx` responses.

## 4. Anti-silent-drift rule

Classify every failure into one of two buckets before editing anything:

| Condition | Definition | Required action |
| :--- | :--- | :--- |
| Selector drift | The feature works in the screenshot and source code, but a selector, ID, or label changed in a planned refactor | Show the old vs new selector and ask the user before editing the scenario |
| Product bug | Error `500`, exception, overflow, broken image, or broken flow | Stop and report the defect with `bundle_path` and screenshot path |

Do not loosen assertions, delete failing checks, or add unexpected status codes to `allowedHttpStatuses` to turn a red run green.

## 5. Short QA report template

```markdown
## QA Summary - <target>

- Runner: `web_qa_runner.mjs` / `mobile_qa_runner.py` / `maestro_run.sh`
- Preset: `<generic|laravel-livewire|react-next|flutter|react-native>`
- Result: `<passed>/<total>` steps passed
- Bundle: `<bundle_path>`

### Findings
1. `[UI]` Horizontal overflow on `/items` (step 4)
   - Evidence: `scrollWidth > clientWidth`, screenshot `<path>`
   - Suspected cause: table container lacks horizontal scroll wrapper
   - Next step: wrap table in overflow container or reduce column min-width
```
