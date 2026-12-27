# Contributing

Small pull requests that solve one clear problem are the easiest to review.

## Setup

Build from source and load the extension as in the [README](README.md#quick-start). Then:

```sh
npx playwright install chromium   # once, for the end-to-end tests
```

While you edit, keep `npm run watch` running in its own terminal to rebuild `dist/`. For Firefox and Zen, run
`npm run build:firefox` after each change.

Only if you need the release ZIPs:

```sh
npm run zip                                    # ZIPs and SHA256SUMS in dist-zip/
(cd dist-zip && shasum -a 256 -c SHA256SUMS)   # checks them on macOS
```

Never run tests or benchmarks against your real browser profile. The [e2e harness](e2e/harness.ts) starts an isolated
Chromium with the extension already paired.

## Before you open a pull request

```sh
npm run format:check  # npm run format fixes it
npm run typecheck
npm run build:all
npm test              # 500 unit tests in v1.5.0
npm run test:e2e      # 49 end-to-end tests, Chromium only
```

[CI](.github/workflows/ci.yml) runs the same checks on Node.js 22 and 24.

- **Bug fixes** come with a test that fails without them, on behaviour a user or agent would notice.
- **Firefox and Zen changes:** say what you checked there by hand.
- **Tool descriptions, schemas and server instructions** cost tokens on every request. Keep them short and exact, and
  measure them with `npm run bench:schema`.
- **The bridge, pairing, uploads, URL handling and page policy** are security-sensitive. Read [SECURITY.md](SECURITY.md)
  and explain the threat in the pull request.
- **Wire changes** update [PROTOCOL.md](docs/PROTOCOL.md).

Report vulnerabilities [privately](SECURITY.md#reporting-a-vulnerability).

## Where things are

The [source map](docs/ARCHITECTURE.md#where-to-start-reading) covers `src/`. Unit tests are in `test/`, browser tests in
`e2e/`, and comparisons with other browser MCP servers in `bench/`.
