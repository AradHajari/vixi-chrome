# Contributing

Thanks for helping. Small, focused pull requests with a clear problem statement are the easiest to review.

## Setup

Use Node.js 22 or newer.

```sh
npm ci
npm run build:all
npx playwright install chromium   # once, for the end-to-end tests
```

- **Chromium.** Load `dist/` as an unpacked extension in `chrome://extensions`. Use `npm run watch` to rebuild on edits.
- **Firefox and Zen.** Open `about:debugging#/runtime/this-firefox` and load `dist-firefox/manifest.json` as a
  temporary add-on. Use `npm run build:firefox` to rebuild it. Reload it after a browser restart.
- **Packaging.** `npm run zip` builds the full bundle, the standalone Firefox/Zen add-on and `SHA256SUMS` in
  `dist-zip/`. To check the archives on macOS, run `(cd dist-zip && shasum -a 256 -c SHA256SUMS)`.

## Before you open a pull request

```sh
npm run format:check  # npm run format applies Prettier fixes
npm run typecheck
npm run build:all
npm test
npm run test:e2e
```

[CI](.github/workflows/ci.yml) runs these checks on Node.js 22 and 24 for pushes to `main` and pull requests.
In v1.4.0 the suites contain 445 unit tests and 49 Chromium end-to-end tests. For changes to the Gecko build,
describe what you checked in Firefox or Zen.

- A bug fix comes with a test that fails without it. Tests should exercise behaviour a user or agent would notice,
  not implementation details.
- Model-facing text (tool descriptions, schemas, server instructions) is part of the product: keep it short, exact,
  and measure its token cost with `npm run bench:schema`.
- Anything that touches the bridge, pairing, uploads, URL handling or page policy is security-sensitive: explain the
  threat in the PR and read [SECURITY.md](SECURITY.md) first.
- Wire changes update [docs/PROTOCOL.md](docs/PROTOCOL.md).
- Never run tests or benchmarks against your real browser profile. The [test harness](e2e/harness.ts) pairs the
  built extension in an isolated Chromium profile.

## Layout

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains how the parts fit together.

| Path | What |
| --- | --- |
| `src/background/` | Chromium service worker and Gecko event page, pairing, connections and tools |
| `src/page/` | The in-page agent (snapshots, refs, actions) and the overlay |
| `src/mcp/` | The MCP server: stdio, tools, daemon, bridge, store, uploads |
| `test/` | Unit tests (Vitest) |
| `e2e/` | Built Chromium extension paired with the MCP server |
| `bench/` | Token and speed benchmarks against other browser MCP servers |

## Reporting security issues

Privately, as described in [SECURITY.md](SECURITY.md).
