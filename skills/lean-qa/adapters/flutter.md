# Flutter Adapter

Use `--preset flutter` with `mobile_qa_runner.py` or `maestro_run.sh` when testing Flutter Android apps.

```bash
python3 skills/lean-qa/scripts/mobile_qa_runner.py \
  --scenario scenario.json \
  --package "com.example.app" \
  --preset flutter \
  --vm-service-url "ws://127.0.0.1:8123/token=/ws"
```

## What the preset configures

- `layout_overflow_patterns`: `RenderFlex overflow(ed)` and `overflowed by <N> pixels`.
- `framework_error_patterns`: `EXCEPTION CAUGHT BY`, `FlutterError`, `Unhandled Exception`, `setState() called after dispose`.
- `http_error_patterns`: `DioException`, `DioError`, `HttpException`, `status(Code)`, and `Response` lines carrying `4xx`/`5xx`.
- `crash_patterns`: `FATAL EXCEPTION`, `AndroidRuntime`, `ANR in `, `F/flutter`.

## Practical notes

- Add `Semantics(identifier: 'app_module_element', label: '...', button: true)` around important controls so UIAutomator and Maestro stay resilient when visible copy changes.
- Pass `--vm-service-url` on debug builds when testing screens protected by Android `FLAG_SECURE`; `mobile_qa_runner.py` automatically falls back to `ext.flutter.inspector.screenshot` if `adb screencap` returns an all-black frame.
- Avoid running `flutter run` wrappers that bump app version numbers if you use OTA patching tools that require frozen version strings.
- For ASCII-free text entry (emojis, accented characters), ADB `input text` cannot type them; `mobile_qa_runner.py` fails loudly instead of silently dropping characters.
