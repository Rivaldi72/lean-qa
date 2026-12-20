# Security Policy

## Handling browser sessions and QA artifacts

`lean-qa` interacts directly with local browsers, session cookies, and test devices. Follow these rules:

- **Never commit `qa-artifacts/`.** Screenshots, `bundle.json`, `logcat.txt`, and `maestro.log` can contain usernames, API URLs, form values, or tokens from test environments.
- **Never commit `storageState` or cookies.** Keep Playwright `auth.json` files outside git repositories (for example `$HOME/.cache/lean-qa/auth.json`) with restricted file permissions (`chmod 600`).
- **Keep `.env` files local.** Use `QA_BASE_URL`, `QA_APP_PACKAGE`, and `QA_DEEP_LINK_SCHEME` in your shell or CI secrets rather than committing environment files.
- **Isolate QA Chrome from daily browsing.** `launch_qa_chrome.sh` creates a separate user data directory (`$HOME/.cache/lean-qa-chrome-profile`) and refuses port `9222` so your primary browser profile stays untouched.
- **Point tests at non-production environments.** Ask for explicit approval before executing write operations against shared staging servers.

## Reporting a vulnerability

If you discover a security issue in `lean-qa` (such as command injection, path traversal, or unintended credential exposure), please open a private security advisory on GitHub at `https://github.com/Rivaldi72/lean-qa/security/advisories/new` instead of a public issue.
