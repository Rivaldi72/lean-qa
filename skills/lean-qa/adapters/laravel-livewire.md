# Laravel and Livewire Adapter

Use `--preset laravel-livewire` when running `web_qa_runner.mjs` against Laravel applications using Livewire and Bootstrap components.

```bash
node skills/lean-qa/scripts/web_qa_runner.mjs \
  --inspect "https://staging.example.com/dashboard" \
  --preset laravel-livewire \
  --cdp-port 9223
```

## What the preset configures

- `loadingSelectors`: `[aria-busy="true"]`, `.spinner-border`, `.spinner-grow`, `.placeholder-glow`, active `[wire:loading]` elements, and `[wire:loading.class.remove="d-none"]`.
- `scrollContainers`: `.table-responsive`, `.overflow-x-auto`.
- `inspectAttributes`: `wire:click`, `wire:model`, `wire:submit`, `data-testid`, `title`, `name`.

## Practical notes

- Insert `wait_idle` after clicking filters, pagination controls, tabs, or `wire:submit` buttons so `/livewire/update` requests finish before assertions run.
- Use `ignoreCase: true` on `assert_text` when CSS `text-transform: uppercase` alters browser `innerText` compared to Blade templates.
- Apps with persistent WebSocket connections (such as Laravel Reverb) never hit classic `networkidle`; `wait_idle` tracks XHR/fetch activity instead so sockets do not stall waits.
- For negative validation tests expecting HTTP `422`, add `"allowedHttpStatuses": [422]` on the specific step (never `500`).
- Keep automated test databases isolated. Avoid destructive commands (`migrate:fresh`, `db:wipe`, or `RefreshDatabase` against shared environments).
