# Vixi for Chrome

Let coding agents use **your real, signed-in Chrome** through MCP, without taking over your screen.

Vixi for Chrome is a Chrome extension plus a small local MCP server. Any MCP client (Claude Code, Codex, Cursor,
VS Code, Gemini CLI, ...) gets `chrome_*` tools that open, read and act on pages in your own browser profile, with
your logins. The agent's tabs open **in the background of your current window**, grouped in a red **Vixi** tab
group. Vixi never selects them on your screen, so you keep working while it works.

- **Your session, not a fresh browser:** sites you are signed in to just work. No credentials pass through the agent.
- **Background tabs:** clicks, typing, drags and screenshots work in tabs you are not looking at.
- **You can always see what it touches:** only the agent's tabs get the red border and the "Vixi is using this
  tab" bar (with Take over and Stop), and they sit in the Vixi group. Your other tabs show nothing.
- **Token-lean:** by default a page read is a compact outline of what can be acted on, with `[ref=…]` handles: 2.5–7×
  fewer tokens than Playwright MCP's snapshot on the same pages ([benchmarks and caveats](docs/COMPARISON.md)).
- **Built to be safe on your real browser:** the server proves its identity to the extension before getting the
  token, page content is treated as untrusted, secrets are masked, uploads are sandboxed. See [SECURITY.md](SECURITY.md).

## See it work

Both recorded with [`scripts/demo.mjs`](scripts/demo.mjs) (a clean browser paired as its own device; 3× timelapse,
with the model's thinking time cut short). Everything happens in background tabs.

**Paint a picture by hand.** Opens a reference image and [jspaint](https://jspaint.app), then paints Van Gogh's
*The Starry Night* with the mouse: palette, brush sizes, fill bucket and about 500 strokes.

![An agent paints The Starry Night in jspaint with Vixi for Chrome](docs/media/paint-demo.gif)

**Research, then build a spreadsheet.** Reads five cities' population and area from Wikipedia in parallel tabs, then
builds a Google Sheet with density formulas, totals, number formats, a sort and a titled chart, and reads the formulas
back to check them.

![An agent researches five cities and builds a Google Sheet with formulas and a chart](docs/media/sheets-demo.gif)

## Quick start

Requirements: Chrome 116+ (or another Chromium browser), Node.js 20+.

```sh
git clone https://github.com/AradHajari/vixi-chrome.git
cd vixi-chrome
npm ci
npm run build:all          # dist/ (the extension) and dist-mcp/cli.mjs (the MCP server)
```

1. **Load the extension:** open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick
   the `dist/` folder.
2. **Register the MCP server** with your client. It is one stdio command:

   ```sh
   # Claude Code
   claude mcp add vixi-chrome -- node /absolute/path/to/vixi-chrome/dist-mcp/cli.mjs
   # Codex (~/.codex/config.toml)
   [mcp_servers.vixi-chrome]
   command = "node"
   args = ["/absolute/path/to/vixi-chrome/dist-mcp/cli.mjs"]
   ```

   Any other client: `{"command": "node", "args": ["/absolute/path/to/vixi-chrome/dist-mcp/cli.mjs"]}`.
3. **Pair:** ask your agent to *"connect my Chrome"*. It calls `chrome_connect` and gives you a link on
   `http://127.0.0.1:19989`. Open it in Chrome and click **Connect** in the Vixi popup. That is the only time you
   confirm anything; from then on the browser reconnects by itself.

## Tools

| Tool | What it does |
| --- | --- |
| `chrome_status`, `chrome_connect`, `chrome_set_default` | Paired browsers; pair one; pick the default when several are connected |
| `chrome_tabs`, `chrome_open`, `chrome_close`, `chrome_navigate` | List, open (in the background), close and navigate tabs |
| `chrome_snapshot` | The page as an outline with `[ref=…]` handles; compact (actionable elements) by default |
| `chrome_read` | Readable text (`main:true` for the article), find elements by words, or one element's DOM |
| `chrome_act` | click, type, press, hover, select, scroll, drag, upload, form_input, on a ref, selector or point |
| `chrome_batch` | Several steps in one round trip, optionally ending with a fresh snapshot |
| `chrome_wait` | Text or selector appears or goes, URL contains, network idle, or a fixed time |
| `chrome_screenshot` | The viewport or the full page, as a JPEG of up to 1568 px whose pixels are click coordinates, or a full-resolution PNG |
| `chrome_devtools` | Console messages, network requests and page errors |
| `chrome_evaluate` | Run JavaScript in the page (can be turned off in the extension's options) |
| `chrome_dialog`, `chrome_mouse`, `chrome_draw` | Answer alert/confirm/prompt; raw pointer input; smooth strokes on canvases |
| `chrome_handoff` | Hand the tab to you for sign-ins, 2FA, CAPTCHAs and payments, and wait until you click Continue |

Every tool has MCP annotations (read-only, destructive, open-world), so clients that ask before risky calls can tell
them apart. Tools default to the agent's **current tab**: the one it last opened or used, never the tab you are on.

## How it works

```
MCP client ──stdio──▶ dist-mcp/cli.mjs ──HTTP (loopback, shared secret)──▶ daemon (cli.mjs serve)
                                                                              │  ws://127.0.0.1:19989
                                                                              ▼  signed handshake
                                                         Chrome extension (service worker)
                                                           ├─ chrome.debugger (CDP): trusted input, screenshots, console/network
                                                           └─ in-page agent (isolated world): snapshots, refs, reads
```

Each MCP client starts its own `cli.mjs`; the first one starts a small detached daemon that owns the loopback port
and the browser's connection, so several agents can share one browser. The wire protocol is in
[docs/PROTOCOL.md](docs/PROTOCOL.md).

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `VIXI_CHROME_PORT` | `19989` | Loopback port of the daemon and pairing page |
| `VIXI_CHROME_HOME` | `~/.vixi/chrome-extension` | Paired browsers, the server key and the daemon's state (0700) |
| `VIXI_CHROME_UPLOAD_ROOTS` | working dir, temp dir, `~/Downloads` | Folders `chrome_act` uploads may read from (path list) |

Admin commands: `node dist-mcp/cli.mjs status`, `... unpair <id|label|all>`, `... stop`.

In the extension's options you can rename the browser and turn off `chrome_evaluate`. **Pause** and **Disconnect**
are in the toolbar popup, and while an agent works in a tab its in-page bar has **Stop** and
**Take over**.

## Development

```sh
npm run typecheck
npm test                 # unit tests (vitest)
npm run test:e2e         # the built extension in Playwright's Chromium, paired with the real MCP server
npm run bench:schema     # tool-list token cost vs. other browser MCP servers
npm run bench:pages      # page-read tokens and action speed, each tool in its own fresh headless browser
```

To record a demo, `node scripts/demo.mjs --server <url> --code <code from chrome_connect> --gif --title "the task"`
starts a clean headless Chromium paired as its own browser ("Vixi Demo"), so an agent can work there instead of in
anyone's real Chrome. It writes one video per tab and a timelapse that follows the agent across tabs.

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[Apache-2.0](LICENSE). The MCP bundle includes [ws](https://github.com/websockets/ws) (MIT); see [NOTICE](NOTICE).
