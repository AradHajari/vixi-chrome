# Contributing

Thanks for helping. Small, focused pull requests with a clear problem statement are the easiest to review.

## Setup

```sh
npm ci
npm run build:all
npx playwright install chromium   # once, for the end-to-end tests
```

Load `dist/` as an unpacked extension to try changes in your own Chrome (`npm run watch` rebuilds it).

## Before you open a pull request

```sh
npm run format        # Prettier
npm run typecheck
npm test
npm run test:e2e
```

- A bug fix comes with a test that fails without it. Tests should exercise behaviour a user or agent would notice,
  not implementation details.
- Model-facing text (tool descriptions, schemas, server instructions) is part of the product: keep it short, exact,
  and measure its token cost with `npm run bench:schema`.
- Anything that touches the bridge, pairing, uploads, URL handling or page policy is security-sensitive: explain the
  threat in the PR and read [SECURITY.md](SECURITY.md) first.
- Wire changes update [docs/PROTOCOL.md](docs/PROTOCOL.md).
- Never run tests or benchmarks against your real browser profile. The e2e harness (`e2e/harness.ts`) gives you an
  isolated Chromium with the extension already paired.

## Layout

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains how the parts fit together.

| Path | What |
| --- | --- |
| `src/background/` | The extension's service worker: connection, pairing, tools (`tools/`) |
| `src/page/` | The in-page agent (snapshots, refs, actions) and the overlay |
| `src/mcp/` | The MCP server: stdio, tools, daemon, bridge, store, uploads |
| `test/` | Unit tests (vitest) |
| `e2e/` | The built extension in a real Chromium against the real server |
| `bench/` | Token and speed benchmarks against other browser MCP servers |

## Reporting security issues

Privately, as described in [SECURITY.md](SECURITY.md).
