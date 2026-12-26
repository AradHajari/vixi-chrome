# Contributing

Thanks for helping. Small, focused pull requests with a clear problem statement are the easiest to review.

## Setup

Use Node.js 22 or newer.

```sh
npm ci
npm run build:all
npx playwright install chromium   # once, for the end-to-end tests
```

- **Chromium:** load `dist/` as an unpacked extension in `chrome://extensions`. `npm run watch` rebuilds it as you edit.
- **Firefox and Zen:** load `dist-firefox/manifest.json` as a temporary add-on in
  `about:debugging#/runtime/this-firefox`, again after each browser restart. `npm run build:firefox` rebuilds it.
- **Release files:** `npm run zip` puts the full bundle, the Firefox/Zen add-on and `SHA256SUMS` in `dist-zip/`. Check them on
  macOS with `(cd dist-zip && shasum -a 256 -c SHA256SUMS)`.

## Before you open a pull request

```sh
npm run format:check  # npm run format fixes it
npm run typecheck
npm run build:all
npm test
npm run test:e2e
```

[CI](.github/workflows/ci.yml) runs the same checks on Node.js 22 and 24, on pushes to `main` and on pull requests: 445 unit
tests and 49 end-to-end tests. The end-to-end tests run in Chromium only, so if you change the Firefox and Zen build, say what
you checked there by hand.

- A bug fix comes with a test that fails without it. Tests should exercise behaviour a user or agent would notice,
  not implementation details.
- Model-facing text (tool descriptions, schemas, server instructions) is part of the product: keep it short, exact,
  and measure its token cost with `npm run bench:schema`.
- Anything that touches the bridge, pairing, uploads, URL handling or page policy is security-sensitive: explain the
  threat in the PR and read [SECURITY.md](SECURITY.md) first.
- Wire changes update [docs/PROTOCOL.md](docs/PROTOCOL.md).
- Never run tests or benchmarks against your real browser profile. The [e2e harness](e2e/harness.ts) gives you an isolated
  Chromium with the extension already paired.

## Layout

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains how the parts fit together.

| Path              | What                                                                     |
| ----------------- | ------------------------------------------------------------------------ |
| `src/background/` | The extension's background script: connection, pairing, tools (`tools/`) |
| `src/page/`       | The in-page agent (snapshots, refs, actions) and the overlay             |
| `src/mcp/`        | The MCP server: stdio, tools, daemon, bridge, store, uploads             |
| `test/`           | Unit tests (Vitest)                                                      |
| `e2e/`            | The built extension in a real Chromium against the real server           |
| `bench/`          | Token and speed benchmarks against other browser MCP servers             |

## Reporting security issues

Privately, as described in [SECURITY.md](SECURITY.md).
