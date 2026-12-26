# Vixi for Chrome

Coding agents work in **Chrome, Firefox or Zen** using your signed-in profile while you keep working in another tab.

Vixi for Chrome pairs a browser extension with a local [MCP](https://modelcontextprotocol.io) server. T3 Code,
Claude Code, Codex, Cursor, VS Code, Gemini CLI and other MCP clients use the same 19 `chrome_*` tools across browsers.
There is no remote debugging port to open or browser to restart. Vixi for Chrome is part of [Vixi](https://tavix.dev)
and works on its own.

[Quick start](#quick-start) · [Firefox and Zen](#firefox-and-zen) · [Tools](#tools) ·
[Remote agents](#agent-on-another-machine-tailscale--ssh) · [Troubleshooting](#if-something-is-wrong)

[![Gemini Helium looks up five cities on Wikipedia and builds a Google Sheet with formulas and a chart](docs/media/sheets-demo.gif)](https://tavix.dev/chrome)

- **Background tabs.** Chromium supports trusted mouse and keyboard events through the debugger. Firefox and Zen use
  scripted input. All three can capture a background tab by ID.
- **Shared browser.** Each agent has its own current tab. New tabs open in the red **Vixi** group by default, in the
  current Space on Zen. An agent can also work in an existing tab if it names it.
- **Visible controls.** A red border and cursor show where the agent is working. Use **Take over** or **Stop** in that
  tab, or **Pause** in the toolbar popup.
- **Targeting by name.** Ask for “Rename” next to “report.pdf”. Vixi waits for the control, reports ambiguous matches
  and tells the agent what changed. If a debugger interruption leaves the result uncertain, Vixi reports
  `outcome_unknown` and stops the action.
- **Local pairing.** The daemon proves its identity before the extension sends its token. Vixi masks common secrets in
  text results and limits uploads to allowed folders. Read the [security limits](SECURITY.md#what-it-does-not-protect)
  before giving an agent access to your accounts.

## Benchmark

All three tools finished the same eight scripted tasks in Chromium, including forms, drags, popups and cross-site
frames. The first five rows are for those tasks with Vixi **v1.3.0**. The last row is a separate
[page-reading benchmark](docs/COMPARISON.md#reading-public-pages).

|                                          | Vixi for Chrome | Playwright MCP | Chrome DevTools MCP |
| ---------------------------------------- | --------------: | -------------: | ------------------: |
| Tasks finished, of 8                     |           **8** |          **8** |               **8** |
| Scripted tool calls                      |          **21** |             38 |                  37 |
| Time spent in the tools                  |       **6.7 s** |         11.6 s |              15.1 s |
| Tokens in those calls and their results  |       **2,065** |          5,247 |               3,140 |
| Estimated model input tokens             |     **118,986** |        203,624 |             366,313 |
| Tokens to read five public pages in full |      **53,508** |        124,492 |             106,833 |

<details>
<summary>Every task, including the ones Vixi does not win</summary>

| Task (calls / tokens / time)                 |              Vixi for Chrome |       Playwright MCP |  Chrome DevTools MCP |
| -------------------------------------------- | ---------------------------: | -------------------: | -------------------: |
| Fill in and send a form of 7 fields          | **2** / **390** / **0.63 s** |   6 / 1,093 / 0.67 s |     5 / 823 / 0.91 s |
| Rename a file through a menu that opens late |     **4** / **449** / 1.08 s |     6 / 889 / 1.62 s | 7 / 515 / **1.02 s** |
| Find one value on a long page                |         2 / **115** / 0.13 s | 2 / 255 / **0.09 s** |     2 / 145 / 0.33 s |
| Use a form inside another site's frame       | **2** / **266** / **0.60 s** |     5 / 566 / 0.80 s |     4 / 444 / 0.66 s |
| Drag a card to another column                |     **2** / **164** / 1.07 s |     3 / 319 / 0.63 s | 3 / 165 / **0.51 s** |
| Follow a link into a new tab and act there   |     **4** / **298** / 1.01 s |     6 / 732 / 1.13 s | 6 / 334 / **0.64 s** |
| Click a button under a cookie banner         | **3** / **242** / **1.69 s** |     5 / 753 / 6.11 s |     5 / 305 / 5.59 s |
| Use a button after the list was redrawn      | **2** / **141** / **0.48 s** |     5 / 640 / 0.54 s |     5 / 409 / 5.39 s |

</details>

Each server ran in a fresh headless Chromium on the same Apple Silicon Mac. The scripted tasks show medians of three runs
with Playwright MCP 0.0.88 and Chrome DevTools MCP 1.17.0. We wrote [the tasks](bench/tasks.bench.ts) and chose the
shortest route we found for each tool. [See the method and its limits](docs/COMPARISON.md#eight-tasks).

**With a real agent.** Gemini Helium ran the same tasks with Vixi **v1.3.1** and the same two other servers. It ran
each task separately three times, then all eight together three times. All three servers completed every job.

|                                      | Vixi for Chrome | Playwright MCP | Chrome DevTools MCP |
| ------------------------------------ | --------------: | -------------: | ------------------: |
| Time for one job, median             |        **25 s** |           31 s |                30 s |
| Time for all eight in one go, median |        **87 s** |          142 s |               143 s |
| Tool calls for all eight             |          **25** |             41 |                  42 |
| Tokens for all eight                 |        **489k** |         1,073k |                935k |
| API cost of one job                  |      **$0.055** |         $0.058 |              $0.059 |
| API cost of all eight                |       **$0.17** |          $0.30 |               $0.30 |

These are medians from a Mac running other work at the same time. The [agent benchmark](docs/COMPARISON.md#with-a-real-agent)
includes the ranges, pricing and individual tasks.

## See it work

Three recordings of agents using Vixi for Chrome on their own. The full videos are at
**[tavix.dev/chrome](https://tavix.dev/chrome)**. The recorder is [`scripts/demo.mjs`](scripts/demo.mjs).

| Video                           | Model                         | Speed                 | Tokens | API cost |
| ------------------------------- | ----------------------------- | --------------------- | -----: | -------: |
| Five cities, one spreadsheet    | Gemini Helium                 | Original speed        |  1.58M |    $0.41 |
| The Starry Night, by mouse      | Gemini Helium                 | Original speed        |  2.86M |    $1.07 |
| A CPU, rebuilt from its silicon | Five Claude Sonnet 5.6 agents | Time-lapse of 2 hours | 204.6M |   $50.65 |

Costs are the list prices of December 22, 2026 ([Gemini](https://aistudio.google.com/docs/pricing),
[Claude](https://platform.claude.com/docs/en/about-claude/pricing)). Most of the tokens are the conversation, which a model reads
again with every call: 93% of the input came from the cache in the Gemini runs, and 98% in the Claude run.

**Five cities, one spreadsheet** (preview above, at 4×). **Gemini Helium** reads population and area from five Wikipedia tabs, types them
into Google Sheets, adds density formulas and totals, formats and sorts the table, inserts a titled chart, moves it beside the
table, and reads the formulas back to check them. The grid of a sheet is one canvas, so it works from pictures and
coordinates there: 119 steps in 16 batches.

**The Starry Night, by mouse** (preview below, at 20×). **Gemini Helium** looks at Van Gogh's painting and paints it in
[jspaint](https://jspaint.app) with the palette, the fill bucket and 1,031 brush strokes, sent in nine batches.

![Gemini Helium paints The Starry Night in jspaint](docs/media/paint-demo.gif)

**A CPU, rebuilt from its silicon** (below, a time-lapse). Five **Claude Sonnet 5.6** agents work out how the 6502, the CPU of
the Apple II, is built from the 3,510 transistors of the real chip. They rebuild it in [CircuitVerse](https://circuitverse.org),
a logic simulator that is one large canvas, and run a program on it.

![Claude Sonnet 5.6 rebuilds the 6502 in a logic simulator and runs a program on it](docs/media/cpu-demo.gif)

- **Time:** the agents built it in 2 hours. From the request to the published demo it took 2 hours and 24 minutes.
- **Work:** 1,472 tool calls with 10,180 steps. Four agents built one part each: the arithmetic unit, the control unit, the registers and buses, and the program counter and flags. The fifth joined the parts and added memory and a screen.
- **Check:** on random programs, the rebuilt CPU did the same as a simulation of the real chip in all 35,924 cycles: address, data, read or write, and every register.
- **Limits:** no interrupts, and undocumented instructions do nothing. The contents of the control tables were loaded as data, and the parts were imported into one project.
- **Credit:** the transistor data is by Greg James and the [Visual 6502 project](http://www.visual6502.org).

## Quick start

You need **Node.js 22+** and **Chrome 116+**, a compatible Chromium browser, **Firefox 140+** or **Zen** based on
Firefox 140 or later.

Download and unpack `vixi-chrome-1.4.0.zip` from the [v1.4.0 release](https://github.com/AradHajari/vixi-chrome/releases/tag/v1.4.0).
It contains both extensions and the MCP server. Or build from source:

```sh
git clone https://github.com/AradHajari/vixi-chrome.git
cd vixi-chrome
npm ci
npm run build:all
```

1. **Load the extension.**
   - **Chrome, Brave, Edge or Arc.** Open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked**
     and select `dist/`.
   - **Firefox or Zen.** Open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on…** and select
     `dist-firefox/manifest.json`. The add-on appears as **Vixi Browser**. You can also load
     `vixi-browser-firefox-1.4.0.zip` directly. That archive contains only the add-on. Until a signed add-on is
     available, load it again after each browser restart.
2. **Add the server to your MCP client.** Use the absolute path to the unpacked or built server. It speaks MCP over stdio.

   ```sh
   # Claude Code
   claude mcp add vixi-chrome -- node /absolute/path/to/vixi-chrome/dist-mcp/cli.mjs
   ```

   ```toml
   # Codex: ~/.codex/config.toml
   [mcp_servers.vixi-chrome]
   command = "node"
   args = ["/absolute/path/to/vixi-chrome/dist-mcp/cli.mjs"]
   ```

3. **Pair the browser.** Ask the agent to “connect my browser” (`chrome_connect`). Open the single-use link in the
   browser you want to pair and click **Connect** in the Vixi popup. The link expires in 10 minutes. Use
   `chrome_status` to check the connection. The extension reconnects automatically while it stays installed and paired.

### Firefox and Zen

The Gecko build uses native `tabGroups` and `tabs.captureTab`. You can manage tabs, read pages, fill forms, upload
files, scroll, wait for page content and hand a tab to the user. Vixi can find its own tabs across Zen Spaces.

- **Input.** Clicks, keystrokes and drags use synthetic DOM events. Sites that require trusted input may ignore them.
- **Screenshots.** Vixi captures the requested tab's current viewport, even in the background. With `fullPage: true`
  it leaves the scroll position alone and adds a viewport-only note to the result.
- **Debugger features.** Firefox and Zen lack `chrome.debugger`. The five [Chromium-only tools](#tools) and
  `chrome_wait` with `network_idle: true` return `not_allowed`.

### Update or remove

**Update** when no agent is using the browser. Replace the release files or run `git pull && npm ci && npm run build:all`
in a source checkout. Reload the extension in `chrome://extensions` or `about:debugging` and restart the MCP client.
An idle unpacked Chromium extension also reloads automatically when it detects a new version.

**Remove one browser** with `node dist-mcp/cli.mjs unpair <id>` and uninstall its extension. To remove Vixi
entirely, unpair all browsers with `node dist-mcp/cli.mjs unpair all`, then run `node dist-mcp/cli.mjs stop`.
Remove the extensions, MCP client entries and data directory (by default `~/.vixi/chrome-extension`).

## Staying in control

| To | Use |
| --- | --- |
| Stop the agent in one tab | **Stop** in the bar at the bottom of that tab |
| Use a tab the agent is working in | **Take over**, then **Hand back to Vixi** when you are done |
| Stop work in this browser | **Pause** or **Disconnect** in the extension's toolbar popup |

While the debugger is attached, Chrome shows a debugging bar in every window. It usually disappears within two
minutes of the last call. Closing it with × detaches the debugger for a minute. The agent can still read pages and
use scripted input. Use **Stop** or **Pause** to interrupt it.

To hide the debugging bar on macOS, quit Chrome and launch it with this flag each time:

```sh
open -a "Google Chrome" --args --silent-debugger-extension-api   # macOS
```

The flag hides the bar for every extension that uses the debugger, so use it only if you trust all of yours.

## Tools

| Tool | What it does |
| --- | --- |
| `chrome_status`, `chrome_connect`, `chrome_set_default` | Show the paired browsers, pair one, choose the default |
| `chrome_tabs`, `chrome_open`, `chrome_close`, `chrome_navigate` | List, open, close or navigate tabs. Open and navigate accept `snapshot: true` |
| `chrome_snapshot` | Read an outline of a page or region with a `ref` for each control |
| `chrome_read` | Read text or an article, find elements or get an element's HTML |
| `chrome_act` | Click, type, press keys, hover, select, fill, scroll, drag, set values by script or upload files |
| `chrome_batch` | Run up to 50 steps in one call |
| `chrome_wait` | Wait for text, a selector, a URL fragment or a delay. Network idle requires the Chromium debugger |
| `chrome_screenshot` | Capture the viewport. Full-page capture requires the Chromium debugger. Divide pixel coordinates by the reported `scale` to get click coordinates |
| `chrome_handoff` | Give the tab to the user for a sign-in, code or payment and wait for them to continue |

| Chromium only | What it does |
| --- | --- |
| `chrome_devtools` | Inspect console messages, network requests and errors |
| `chrome_evaluate` | Run JavaScript in the page. You can turn this off in the extension options |
| `chrome_dialog` | Answer alerts, confirmations and prompts |
| `chrome_mouse`, `chrome_draw` | Move or press the mouse directly and draw strokes |

## How it works

```
 agent ──stdio──▶ cli.mjs ──HTTP──▶ daemon ──WebSocket──▶ extension ──▶ your tabs
        MCP       per session       shared by clients     in each paired browser
```

A page script looks up a control by name or by its `ref` from an outline. For a click it waits for the control to
settle and checks what covers it. Chromium can send trusted input through the Chrome DevTools Protocol. Firefox and
Zen use the page script to act on the control.

- [Architecture](docs/ARCHITECTURE.md) explains how agents share tabs, find controls and wait for pages.
- [Security](SECURITY.md) describes what Vixi protects and where its protections end.
- [Protocol](docs/PROTOCOL.md) covers messages between the server and the extension.
- [Comparison](docs/COMPARISON.md) includes benchmark scripts, results and limitations.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `VIXI_CHROME_PORT` | `19989` | Port on `127.0.0.1`. Pair again after changing it |
| `VIXI_CHROME_HOME` | `~/.vixi/chrome-extension` | Paired browsers, the server's key and the running daemon's address |
| `VIXI_CHROME_UPLOAD_ROOTS` | Eligible working directory, temp folder, `~/Downloads` | Replaces the [default upload folders](SECURITY.md#uploads). Separate paths as in `PATH` |

`node dist-mcp/cli.mjs status` lists paired browsers and shows whether the daemon is running.

### Agent on another machine (Tailscale / SSH)

Keep the daemon on `127.0.0.1` on the browser machine. Pair the browser there. You do not need to expose or forward
the daemon port.

**T3 Code.** Set up Vixi for Chrome in each linked environment that hosts a browser. Delegate the browser work or
hand off the thread to that environment. The agent there uses its local MCP server.

**SSH over Tailscale or a LAN.** To keep the agent on the other machine, run the MCP command over standard OpenSSH.
Use a dedicated key and verify the browser host's SSH fingerprint before enabling batch mode. The example relies
on OpenSSH reading `authorized_keys` on the browser machine.

1. On the **browser machine**, add the agent's public key to `~/.ssh/authorized_keys` for the account running Vixi.
   Replace the paths and key below. Keep the entry on one line.

   ```text
   restrict,command="/abs/path/to/node /abs/path/to/vixi-chrome/dist-mcp/cli.mjs" ssh-ed25519 AAAA... vps-browser
   ```

   For a custom port, put `/usr/bin/env VIXI_CHROME_PORT=20001` before the Node path inside the quotes, using
   the same port as the local client. Set `VIXI_CHROME_HOME` there too if you use a custom data directory.

2. On the **agent machine**, use the matching private key and the browser machine's Tailscale DNS name or LAN address.
   For example, in Claude Code:

   ```sh
   claude mcp add vixi-chrome -- ssh -T -o BatchMode=yes -o IdentitiesOnly=yes -i ~/.ssh/vixi_browser user@your-mac.tailnet.ts.net
   ```

3. Ask the remote agent to run `chrome_status` and check the paired browser. Upload paths for `chrome_act` with
   `kind: "upload"` and `localhost` in browser URLs both refer to the **browser machine**.

The forced command limits the key to the MCP server. It still gives the agent access to **every browser paired with
that daemon**. For a less trusted machine, use a dedicated profile with only the logins it needs and pair it with a
separate daemon using its own port and data directory. Remove the key to block new connections and end any active
SSH sessions to cut off existing access.

### If something is wrong

| You see | Do this |
| --- | --- |
| No browser connected | Run `chrome_status`. Open the paired browser or use `chrome_connect` for a fresh link. Reload temporary add-ons after a restart |
| The popup cannot reach the server | Ask the agent to run `chrome_status` to start the daemon. Check it with `node dist-mcp/cli.mjs status` on the browser machine |
| “Port … is held by another program” | Set `VIXI_CHROME_PORT` to a free port and pair again |
| `user_stopped` or `user_took_over` | Use **Let Vixi continue** or **Hand back to Vixi** in the tab's bar when ready |
| `not_allowed` | Check the tool's requirements and extension options. On Chromium, wait for any debugger cooldown in the message. On [Firefox and Zen](#firefox-and-zen), debugger features are unavailable |
| `outcome_unknown` | Input may already have taken effect, or the URL changed during a Gecko screenshot. Inspect the page before retrying |

## Development

```sh
npm run typecheck && npm run format:check
npm test                   # 445 unit tests in v1.4.0
npm run test:e2e           # 49 end-to-end tests in Chromium in v1.4.0
npm run bench:schema       # tokens the tool list costs, next to other servers
npm run bench:pages        # tokens and speed on real pages
npm run bench:tasks        # the same eight tasks with three servers: calls, tokens, time, and whether each worked
npm run bench:agents       # the same, done by a real agent (needs Google's agy CLI; costs about $7)
```

CI runs both suites on pushes to `main` and on pull requests. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup.

## License

[MIT + NO CLAUDE (MITNC-1.0)](LICENSE). The server bundles [ws](https://github.com/websockets/ws) (MIT). See [NOTICE](NOTICE).
