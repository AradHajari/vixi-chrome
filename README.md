# Vixi for Chrome

Let coding agents use **your real, signed-in Chrome** through MCP, without taking over your screen.

It is a Chrome extension plus a small local MCP server. Any MCP client (Claude Code, Codex, Cursor, VS Code, Gemini
CLI, ...) gets `chrome_*` tools that open, read and act on pages in your own browser profile, with your logins. The
agent's tabs open **in the background of your current window**, in a red **Vixi** tab group, so you keep working
while it works. It is part of [Vixi](https://tavix.dev), and works on its own.

[![An agent paints The Starry Night in jspaint with Vixi for Chrome](docs/media/paint-demo.gif)](https://tavix.dev/chrome)

- **Your session, not a fresh browser.** Sites you are signed in to just work. No passwords pass through the agent.
- **Background tabs.** Clicks, typing, drags and screenshots work in tabs you are not looking at.
- **You can see what it touches.** The agent's tabs get a red border, a labelled cursor and a bar with **Take over** and
  **Stop**. Your other tabs show nothing.
- **Fewer tokens.** On five public pages, a full text read took 1.8–3.3× fewer tokens than Playwright MCP's snapshot.
  The default read lists only what can be acted on and is smaller still ([results and caveats](docs/COMPARISON.md)).
- **Careful with your accounts.** The server proves who it is before it gets the token, secrets are masked, and uploads
  come only from folders you allow. [SECURITY.md](SECURITY.md) also says what it cannot protect.

## See it work

Full videos: **[tavix.dev/chrome](https://tavix.dev/chrome)**. Both are uncut, so the time the model spends
thinking is in them too.

**Paint a picture by hand** (18 minutes, shown at 5×; the preview above runs at 16×). The agent opens a reference image and
[jspaint](https://jspaint.app), then paints Van Gogh's *The Starry Night* with the mouse: palette, brush sizes, fill
bucket and hundreds of strokes.

**Research, then build a spreadsheet** (just under 4 minutes, shown at its original speed; the preview below runs at 5×). It reads five cities' population and area from
Wikipedia tabs, then builds a Google Sheet with density formulas, totals, number formats, a sort and a titled chart, and
reads the formulas back to check them.

![An agent researches five cities and builds a Google Sheet with formulas and a chart](docs/media/sheets-demo.gif)

They were recorded with [`scripts/demo.mjs`](scripts/demo.mjs) in a clean browser, which brings the agent's tab to the
front so there is something to film.

## Quick start

Requirements: Chrome 116+ (or another Chromium browser), Node.js 22+.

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

While the agent works, Vixi puts a red border on the tab it is using, and only there. Chrome adds its own bar saying Vixi
"started debugging this browser". Chrome shows that bar on every tab, and an extension cannot change that. It goes away
about 2 minutes after the agent's last call.

To run without Chrome's bar, quit Chrome completely and start it with a flag (you need it each time you start Chrome):

```sh
open -a "Google Chrome" --args --silent-debugger-extension-api   # macOS
```

The flag hides the bar for every extension that uses the debugger, not only Vixi, so use it only if you trust all the
extensions you have installed.

**Update:** `git pull && npm ci && npm run build:all`, then press the reload arrow on the extension's card in
`chrome://extensions`. **Remove:** `node dist-mcp/cli.mjs unpair all`, `node dist-mcp/cli.mjs stop`, remove the extension
and the MCP server entry, and delete `~/.vixi/chrome-extension`.

### If something is wrong

| You see | Do this |
| --- | --- |
| The agent says no Chrome is connected | Ask it to connect Chrome and open the new link. Codes expire after 10 minutes. |
| The popup says it cannot reach the server | Any agent call starts it. `node dist-mcp/cli.mjs status` shows whether it is running. |
| "The port is held by another program" | Set `VIXI_CHROME_PORT` to a free port for the MCP server, then pair again. |
| `user_stopped` or `user_took_over` | You pressed Stop or Take over. Press "Let Vixi continue" or "Hand back" in the tab's bar. |
| Clicks fall back to simulated input | DevTools or another extension holds that tab's debugger. Close it. |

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
MCP client ──stdio──▶ cli.mjs ──HTTP, loopback──▶ daemon ──WebSocket, signed handshake──▶ Chrome extension
                                                                                           ├─ debugger: real input, screenshots
                                                                                           └─ page agent: outlines, refs
```

Your agent starts `cli.mjs`; the first one starts a small daemon that keeps the browser's connection, so several agents can
share one browser. The extension reads a page as a short outline with a handle for each control, then sends real mouse and
keyboard events through Chrome's debugger protocol, which also keeps background tabs awake.

- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**: one click followed from agent to page and back, and why it is built this way.
- [docs/PROTOCOL.md](docs/PROTOCOL.md): the messages between the server and the extension.
- [docs/COMPARISON.md](docs/COMPARISON.md): measurements against other browser MCP servers, and where they are ahead.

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
