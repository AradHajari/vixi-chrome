# Vixi for Chrome

Let coding agents drive **your real, signed-in Chrome** through MCP — in isolated background tabs, without stealing your
focus or disturbing your own tabs.

It consists of a Manifest V3 Chrome extension and a zero-config local MCP server. Any MCP client (Claude Code, Codex,
Cursor, VS Code, Gemini CLI, …) receives `chrome_*` tools that read, click, type, draw, upload, and inspect DevTools
logs inside your real browser profile. Agent-opened tabs stay grouped in one red **Vixi** tab group inside a single
workspace window while you keep working uninterrupted. It is part of [Vixi](https://tavix.dev) and works standalone.

[![An agent researches five cities on Wikipedia and builds a formatted Google Sheet with formulas and a chart](docs/media/sheets-demo.gif)](https://tavix.dev/chrome)

- **Your real session, zero setup flags.** No separate headless profile, no `--remote-debugging-port`, no passwords in
  agent context.
- **Strict workspace isolation.** Agent tabs open in the background inside one red **Vixi** tab group in Vixi's
  workspace window. Your own tabs stay untouched — never yanked into groups, never injected with global content scripts,
  and never stolen when background popups open.
- **Multi-agent ready.** Several MCP clients share one detached daemon, while each session keeps its own isolated
  current tab.
- **Compact, token-efficient reads.** Compact accessibility outlines with `WeakRef` handles (`[ref=eN]`) and stitched
  cross-origin iframes (`[ref=f3:e12]`) cut page reads by 1.8–4.5× vs. full-tree snapshots
  ([benchmarks & methodology](docs/COMPARISON.md)).
- **Defense-in-depth security.** Server-first ECDSA P-256 challenge-response bound to the loopback port, three-layer
  SSRF/origin guards, universal secret redaction, and client-side upload sandboxing ([SECURITY.md](SECURITY.md)).

## Demos

Full uncut videos at **1× original speed** (including model thinking time): **[tavix.dev/chrome](https://tavix.dev/chrome)**.

- **Main demo — Multi-tab research → Google Sheet with formulas & chart** (9 min 6 s, uncut 1× original speed; preview GIF above at 8×):
  reads five Wikipedia tabs in the background, builds a formatted Google Sheet with density formulas, totals, sorting,
  and a titled column chart, and verifies every formula back through the formula bar.
- **Hand-painting *The Starry Night* in jspaint** (14 min 31 s, uncut 1× original speed; preview GIF below at 12×): opens
  a reference image and [jspaint](https://jspaint.app), then paints with palette picks, brush sizes, fill bucket, and
  578 smooth pointer strokes.

![An agent paints The Starry Night in jspaint with Vixi for Chrome](docs/media/paint-demo.gif)

Recorded with [`scripts/demo.mjs`](scripts/demo.mjs) in an isolated headless Chromium paired as a separate device.

## Quick start

Requirements: Chrome 116+ (or another Chromium browser), Node.js 22+.

```sh
git clone https://github.com/AradHajari/vixi-chrome.git
cd vixi-chrome
npm ci
npm run build:all          # dist/ (extension) and dist-mcp/cli.mjs (MCP server)
```

1. **Load the extension:** open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select
   `dist/`.
2. **Register the MCP server** with your client:

   ```sh
   # Claude Code
   claude mcp add vixi-chrome -- node /absolute/path/to/vixi-chrome/dist-mcp/cli.mjs

   # Codex (~/.codex/config.toml)
   [mcp_servers.vixi-chrome]
   command = "node"
   args = ["/absolute/path/to/vixi-chrome/dist-mcp/cli.mjs"]
   ```

   Generic MCP JSON config: `{"command": "node", "args": ["/absolute/path/to/vixi-chrome/dist-mcp/cli.mjs"]}`.
3. **Pair once:** ask your agent to *"connect my Chrome"*. It calls `chrome_connect` and returns a one-click pairing
   link on `http://127.0.0.1:19989`. Open it in Chrome and click **Connect** in the Vixi popup. From then on, the
   extension reconnects automatically with its pinned server key.

### Controls & Chrome's Debugging Bar

- Every tab Vixi actively drives displays a subtle red border, an AI cursor with localized action labels, and a pill
  with **Take over** and **Stop**. Your other tabs have **zero** scripts injected and show nothing.
- Use **Pause** or **Disconnect** in the toolbar popup to halt all agents from any tab.
- Chrome displays its own browser-wide `"Vixi for Chrome" started debugging this browser` infobar while any tab uses
  `chrome.debugger`. Vixi keeps the debugger steady while an agent works (detaching 2 minutes after global inactivity,
  or immediately on **Stop** / **Pause** / **Disconnect**). Dismissing Chrome's banner cools down debugger attachment
  for 60 s without falsely interrupting your workflow. To hide Chrome's bar completely (for all extensions), launch
  Chrome with:

  ```sh
  open -a "Google Chrome" --args --silent-debugger-extension-api   # macOS
  ```

**Update:** `git pull && npm ci && npm run build:all`, then click the reload icon on Vixi for Chrome in
`chrome://extensions`.  
**Uninstall:** `node dist-mcp/cli.mjs unpair all && node dist-mcp/cli.mjs stop`, remove the extension and MCP config
entry, and delete `~/.vixi/chrome-extension`.

## Tools (19)

| Tool | Purpose |
| --- | --- |
| `chrome_status`, `chrome_connect`, `chrome_set_default` | Inspect paired browsers, mint one-click pairing links, pick default browser |
| `chrome_tabs`, `chrome_open`, `chrome_close`, `chrome_navigate` | List tabs, open background tabs in the Vixi workspace, close, navigate |
| `chrome_snapshot` | Compact semantic outline with `[ref=…]` handles (`interactiveOnly: false` for full outline; scopes by `ref`/`selector`) |
| `chrome_read` | Readable text (`main: true` for article extraction + pagination), `find` by text/description, `dom` HTML/attributes/box |
| `chrome_act` | `click`, `type`, `press`, `hover`, `select`, `scroll`, `drag`, `upload`, `form_input` via `ref`, `selector`, or viewport `(x, y)` |
| `chrome_batch` | Up to 50 page steps in one round trip, with optional trailing `snapshot: true` |
| `chrome_wait` | Wait for `text`, `selector`, `gone`, `url_contains`, `network_idle`, or fixed `ms` |
| `chrome_screenshot` | Flicker-free viewport JPEG (≤ 1568 px, CSS-pixel aligned) or full-res PNG (`highRes: true`) / `fullPage: true` |
| `chrome_devtools` | Redacted `console`, `network` (including response bodies), and combined `errors` |
| `chrome_evaluate` | Run JavaScript in the page (`await` supported; toggleable in extension options) |
| `chrome_dialog`, `chrome_mouse`, `chrome_draw` | Handle JS dialogs; raw pointer down/move/up; smooth Catmull-Rom strokes on canvases |
| `chrome_handoff` | Hand the tab to the human (sign-ins, 2FA, CAPTCHAs, payments) with verified hostname display |

All 19 tools carry MCP annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`) and strict JSON Schemas.

## Architecture & Documentation

```
MCP client ──stdio──▶ cli.mjs (session shim) ──HTTP──▶ daemon ──WS (ECDSA P-256)──▶ MV3 extension
                                                                                      ├─ Workspace (isolation & UI)
                                                                                      ├─ CdpManager (CDP 1.3)
                                                                                      └─ page/agent.js (refs & frames)
```

- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** — Full technical deep-dive: process topology, `Workspace` isolation,
  2-signal popup attribution, flicker-free screenshots, `WeakRef` + cross-origin iframe stitching, and security design.
- **[docs/PROTOCOL.md](docs/PROTOCOL.md)** — Loopback HTTP, `vixi-browser-2` WebSocket handshake, JSON-RPC frames,
  error codes, and close codes.
- **[docs/COMPARISON.md](docs/COMPARISON.md)** — Reproducible token and latency benchmarks against Playwright MCP,
  Chrome DevTools MCP, and Browser MCP.
- **[SECURITY.md](SECURITY.md)** — Threat model, cryptographic & sandboxing guarantees, and explicit non-goals.

## Configuration & CLI

| Variable | Default | Meaning |
| --- | --- | --- |
| `VIXI_CHROME_PORT` | `19989` | Loopback port for the daemon and `/pair` page |
| `VIXI_CHROME_HOME` | `~/.vixi/chrome-extension` | Paired devices, P-256 server key, and `bridge.json` (mode `0700`) |
| `VIXI_CHROME_UPLOAD_ROOTS` | `cwd`, `tmpdir`, `~/Downloads` | Path-delimited allowlist for `chrome_act(kind="upload")` |

Admin commands: `node dist-mcp/cli.mjs status`, `... unpair <id|label|all>`, `... stop`.

## Development & Verification

```sh
npm run typecheck        # strict TypeScript check (zero errors)
npm run format:check     # Prettier formatting check
npm test                 # Vitest unit & integration suite
npm run build:all        # build extension (dist/) and MCP bundle (dist-mcp/cli.mjs)
npm run test:e2e         # real built extension + real daemon in Playwright Chromium
npm run bench:schema     # tool-schema token cost comparison
npm run bench:pages      # page-read token and action-speed benchmarks
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[Apache-2.0](LICENSE). The bundled MCP CLI includes [ws](https://github.com/websockets/ws) (MIT); see [NOTICE](NOTICE).
