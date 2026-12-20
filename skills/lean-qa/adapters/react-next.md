# React and Next.js Adapter

Use `--preset react-next` with `web_qa_runner.mjs` when testing React, Vite, or Next.js applications.

```bash
node skills/lean-qa/scripts/web_qa_runner.mjs \
  --scenario scenario.json \
  --preset react-next \
  --base-url "http://127.0.0.1:3000"
```

## What the preset configures

- `loadingSelectors`: `[aria-busy="true"]`, `.skeleton`, `.animate-pulse`, `[data-nextjs-scroll-focus-boundary] [aria-busy="true"]`, `[data-testid="loading"]`, `[data-testid="spinner"]`.
- `scrollContainers`: `.overflow-x-auto`, `[data-radix-scroll-area-viewport]`, `[data-scroll-container]`.
- `inspectAttributes`: `data-testid`, `data-cy`, `aria-label`, `name`, `id`.

## Practical notes

- Prefer `data-testid` or `aria-label` selectors over generated Tailwind class names.
- If a page uses third-party chart or map canvases that draw cross-origin images, `assert_canvas_non_empty` catches `SecurityError` taint and emits a structured warning while still verifying non-zero dimensions. Set `"failOnTainted": true` if you want strict failure instead.
- If a React app renders persistent shimmer placeholders during streaming SSR, override `loadingSelectors` in the scenario JSON to target only blocking spinners.
