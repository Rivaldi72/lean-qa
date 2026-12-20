# Contributing

Contributions are welcome, especially new framework presets, cross-OS portability fixes, and focused regression tests.

## Local checks

Run every check before opening a pull request:

```bash
node scripts/check-repo.mjs
node --test tests/web_qa_runner.test.mjs
python3 -m unittest discover -s tests -p "test_*.py" -v
bash tests/test_shell_scripts.sh
```

## Guidelines

- Keep `mobile_qa_runner.py` free of external pip dependencies (Python 3 stdlib only).
- Keep `launch_qa_chrome.sh` and `maestro_run.sh` compatible with Bash 3.2 (no `declare -A`, `mapfile`, or `${var,,}`).
- Keep schema files (`schemas/*.schema.json`), presets (`skills/lean-qa/presets/*.json`), docs, and CLI flags aligned.
- Add generic presets under `skills/lean-qa/presets/` and an optional adapter guide under `skills/lean-qa/adapters/`. Do not commit internal app URLs, package IDs, cookies, or screenshots.
- To screen your local working tree against private terms before submitting a PR, create a gitignored `.private-denylist` file (one term per line) or pass `PRIVATE_DENYLIST_PATH=/path/to/list node scripts/check-repo.mjs`.
- Match the direct, plain-English writing style used in existing docs. Avoid em dashes, en dashes, and filler claims.
