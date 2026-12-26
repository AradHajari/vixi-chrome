# Vixi for Chrome

Let coding agents work in **your own browser**, signed in as you, in tabs you are not looking at.

It is a browser extension and a local [MCP](https://modelcontextprotocol.io) server. Claude Code, Codex, Cursor, T3 Code
and any other MCP client get 19 `chrome_*` tools to open, read and act on pages in Chrome, Firefox and Zen. No second
profile, no remote-debugging port. Part of [Vixi](https://tavix.dev), but it works on its own.

https://github.com/user-attachments/assets/a8e94b28-70b2-4972-b219-7a86649c6a1f

_**1× real time** (1 min 37 s) with play, pause, scrub and speed controls. More full-resolution videos at
[tavix.dev/chrome](https://tavix.dev/chrome)._

- **Works in the background.** Clicks, typing, drags and screenshots all work in hidden tabs, so you keep yours.
- **Leaves your tabs alone.** Agents open their tabs in a red **Vixi** group. They touch one of yours only if they name it.
- **Shows what it does.** The tab in use has a red border, a labelled cursor, and **Take over** and **Stop** buttons.
- **Fails safe.** If the debugger detaches or the tab closes after an action starts sending input, Vixi stops with
  `outcome_unknown`. It never replays the action. Screenshots always target one tab by ID, not whatever is in front.
- **Takes fewer calls.** Up to 50 steps fit in one, and a control can be named by its words: "Rename" next to "report.pdf".

## Quick start

You need Node.js 22+ and Chrome 116+ (or another Chromium browser), Firefox 140+, or Zen (Firefox 140+).

Download `vixi-chrome-1.4.0.zip` from the [latest release](https://github.com/AradHajari/vixi-chrome/releases/latest)
(both extensions and the MCP server — `vixi-browser-firefox-1.4.0.zip` is the Firefox/Zen add-on alone) and unpack it
somewhere it can stay, or build from source:

```sh
git clone https://github.com/AradHajari/vixi-chrome.git
cd vixi-chrome
npm ci && npm run build:all
```

1. **Load the extension.**
   - **Chrome, Brave, Edge, Arc:** open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and
     pick `dist/`.
   - **Firefox, Zen:** open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…** and pick
     `dist-firefox/manifest.json` (or `vixi-browser-firefox-1.4.0.zip`).
2. **Add the server to your agent.** Other clients take the same command in their own format.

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

3. **Pair, once.** Ask your agent to "connect my browser", open the link it gives you and click **Connect** in the Vixi
   popup. After that the browser reconnects by itself.

**Update:** while no agent is working, run `git pull && npm ci && npm run build:all` or replace the release files. Then
reload the extension and restart your MCP client.

**Remove:** run `node dist-mcp/cli.mjs unpair all` and `node dist-mcp/cli.mjs stop`, then delete the extension, the server
entry in your client and `~/.vixi/chrome-extension`.

### Firefox and Zen

Reading pages, filling forms, uploads, tab groups, cross-Space tab tracking on Zen and background screenshots all work.
These parts differ from Chromium:

- **The add-on is temporary** until there is a signed one. Load it again after each browser restart.
- **Input is scripted.** A site that insists on trusted events may ignore a click.
- **Screenshots show the viewport only**, even with `fullPage: true`.
- **There is no debugger.** The five [Chromium-only tools](#tools) and network-idle waits return `not_allowed`.

## Benchmark

Eight small tasks (forms, late menus, frames, drags, popups), three MCP servers. All three finish all eight; the
difference is what it costs.

| Scripted, no model in the loop           | Vixi for Chrome | Playwright MCP | Chrome DevTools MCP |
| ---------------------------------------- | --------------: | -------------: | ------------------: |
| Tool calls                               |          **21** |             38 |                  37 |
| Time in the tools                        |       **6.7 s** |         11.6 s |              15.1 s |
| Tokens the model would read              |        **119k** |           204k |                366k |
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

| Gemini Helium, all eight in one go | Vixi for Chrome | Playwright MCP | Chrome DevTools MCP |
| ---------------------------------- | --------------: | -------------: | ------------------: |
| Time                               |        **87 s** |          142 s |               143 s |
| Tool calls                         |          **25** |             41 |                  42 |
| Tokens                             |        **489k** |         1,073k |                935k |
| API cost                           |       **$0.17** |          $0.30 |               $0.30 |

Medians of three runs in headless Chromium on one Mac: Vixi 1.3.0 for the scripted tasks, 1.3.1 with the agent. For a
single small job the three are close ($0.055 to $0.059). We wrote the tasks, so check them:
[every task, the method and where the others win](docs/COMPARISON.md).

## See it work

Three recordings of agents working on their own. The spreadsheet video above plays in real time with player controls;
the other two previews below are sped-up GIFs. Full-resolution videos are at **[tavix.dev/chrome](https://tavix.dev/chrome)**.

| Demo                            | Model                         | Preview speed        | Full video speed | Tokens | API cost |
| ------------------------------- | ----------------------------- | -------------------- | ---------------- | -----: | -------: |
| Five cities, one spreadsheet    | Gemini Helium                 | 1× real time (video) | 1× real time     |  1.58M |    $0.41 |
| The Starry Night, by mouse      | Gemini Helium                 | 20× (GIF)            | 1× real time     |  2.86M |    $1.07 |
| A CPU, rebuilt from its silicon | Five Claude Sonnet 5.6 agents | Time-lapse (2 h)     | Time-lapse (2 h) | 204.6M |   $50.65 |

Costs are list prices of December 22, 2026. Most tokens are the conversation being read again with every call; 93% of the
input came from the cache in the Gemini runs and 98% in the Claude run.

**Five cities, one spreadsheet** (the video at the top). The agent reads population and area from five Wikipedia tabs, types
them into Google Sheets, adds formulas and a chart, and checks its work — 119 steps in 16 batches.

**The Starry Night, by mouse.** Painted in [jspaint](https://jspaint.app) with the palette, the fill bucket and 1,031 brush
strokes, sent in nine batches.

![Gemini Helium paints The Starry Night in jspaint](docs/media/paint-demo.gif)

_Replay at **20× speed**. Watch the full video in real time (1×) at [tavix.dev/chrome](https://tavix.dev/chrome)._

**A CPU, rebuilt from its silicon.** Five agents work out the 6502, the CPU of the Apple II, from the 3,510 transistors of
the real chip, rebuild it in [CircuitVerse](https://circuitverse.org), and run a program on it — 1,472 tool calls and 10,180
steps (2 hours to build, 2 h 24 m from request to published demo).

![Claude Sonnet 5.6 rebuilds the 6502 in a logic simulator and runs a program on it](docs/media/cpu-demo.gif)

_Replay: **2-hour time-lapse**. Watch the full time-lapse at [tavix.dev/chrome](https://tavix.dev/chrome)._

On random programs it matched a simulation of the real chip in all 35,924 cycles. It has no interrupts, undocumented
instructions do nothing, the control tables were loaded as data and the parts were imported into one project. Transistor
data by Greg James and the [Visual 6502 project](http://www.visual6502.org).

## Staying in control

| To                                | Use                                                          |
| --------------------------------- | ------------------------------------------------------------ |
| Stop the agent in one tab         | **Stop** in the bar at the bottom of that tab                |
| Use a tab the agent is working in | **Take over**, then **Hand back to Vixi** when you are done  |
| Stop everything in this browser   | **Pause** or **Disconnect** in the extension's toolbar popup |

Chrome shows its own "started debugging this browser" bar in every window while an agent works. It goes about two minutes
after the last call. Closing it does **not** stop the agent, which can still read pages and use scripted input.

To hide that bar on macOS, quit Chrome and start it with
`open -a "Google Chrome" --args --silent-debugger-extension-api`. This hides it for every extension that uses the debugger,
so do it only if you trust all of yours.

## Tools

| Tool                                                            | What it does                                                                     |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `chrome_status`, `chrome_connect`, `chrome_set_default`         | Show the paired browsers, pair one, choose the default                           |
| `chrome_tabs`, `chrome_open`, `chrome_close`, `chrome_navigate` | List, open, close and navigate tabs                                              |
| `chrome_snapshot`                                               | Read a page, or part of it, as an outline with a `ref` for each control          |
| `chrome_read`                                                   | Read the text or the article, find elements, get an element's HTML               |
| `chrome_act`                                                    | Click, type, press keys, hover, select, fill in a form, scroll, drag, upload     |
| `chrome_batch`                                                  | Run up to 50 steps in one call                                                   |
| `chrome_wait`                                                   | Wait for text, an element, an address or a quiet network                         |
| `chrome_screenshot`                                             | Capture the viewport or the full page                                            |
| `chrome_handoff`                                                | Give you the tab for a sign-in, a code or a payment, and wait until you are done |
| `chrome_devtools` (Chromium only)                               | Console messages, network requests and errors                                    |
| `chrome_evaluate` (Chromium only)                               | Run JavaScript in the page. Can be turned off in the extension's options         |
| `chrome_dialog`, `chrome_mouse`, `chrome_draw` (Chromium only)  | Answer dialogs, move the mouse directly, draw strokes                            |

## How it works

```
 agent ──stdio──▶ cli.mjs ──HTTP──▶ daemon ──WebSocket──▶ extension ──▶ your tabs
        MCP       one per           shared by             one per
                  session           clients               browser
```

A script in the page finds the control, waits until it can be used and checks that nothing covers it. On Chromium the
extension then sends real mouse and keyboard events through the Chrome DevTools Protocol. On Firefox and Zen the script
acts on the control itself.

More: [architecture](docs/ARCHITECTURE.md), [security](SECURITY.md), [protocol](docs/PROTOCOL.md),
[comparison](docs/COMPARISON.md).

## Configuration

| Variable                   | Default                                                | Meaning                                                                           |
| -------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------- |
| `VIXI_CHROME_PORT`         | `19989`                                                | Port on `127.0.0.1`. Pair again after changing it                                 |
| `VIXI_CHROME_HOME`         | `~/.vixi/chrome-extension`                             | Paired browsers, the server's key and the daemon's address                        |
| `VIXI_CHROME_UPLOAD_ROOTS` | eligible working directory, temp folder, `~/Downloads` | [Folders files may be uploaded from](SECURITY.md#uploads), separated as in `PATH` |

### Agent on another machine (Tailscale / SSH)

Run the server on the machine with the browser. It listens only on `127.0.0.1`; there is no port to open.

**T3 Code:** set up Vixi on the browser machine, link that machine as an environment and delegate the browser work to it.

**Any other client:** run the server over SSH, through Tailscale or your LAN. On the browser machine, add this line to
`~/.ssh/authorized_keys`. The key can then start the server and nothing else:

```text
restrict,command="/abs/path/to/node /abs/path/to/vixi-chrome/dist-mcp/cli.mjs" ssh-ed25519 AAAA... agent
```

On the agent's machine, `ssh` in once by hand to accept the host key, then add the server:

```sh
claude mcp add vixi-chrome -- ssh -T -o BatchMode=yes -o IdentitiesOnly=yes -i ~/.ssh/vixi_browser you@your-mac.tailnet.ts.net
```

- Upload paths and `localhost` mean the browser machine.
- On a custom port, put `/usr/bin/env VIXI_CHROME_PORT=20001` before the Node path.
- The key reaches **every browser paired with that server**. For a machine you trust less, pair a separate profile with a
  second server that has its own `VIXI_CHROME_PORT` and `VIXI_CHROME_HOME`.

### If something is wrong

`node dist-mcp/cli.mjs status` shows the daemon and the paired browsers.

| You see                             | Do this                                                                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| No browser is connected             | Ask the agent to connect and open the new link (it lasts 10 minutes). On Firefox and Zen, load the add-on again after a restart |
| The popup cannot reach the server   | Any call by an agent starts it                                                                                                  |
| "Port … is held by another program" | Set `VIXI_CHROME_PORT` to a free port, then pair again                                                                          |
| `user_stopped` or `user_took_over`  | Press **Let Vixi continue** or **Hand back to Vixi** in the tab's bar                                                           |
| `not_allowed`                       | The tool is turned off, needs Chromium, or Chrome's debugging bar was just closed. The message says which                       |
| `outcome_unknown`                   | The action may or may not have gone through. Look at the page before trying again                                               |

## Development

```sh
npm test                   # 445 unit tests
npm run test:e2e           # 49 end-to-end tests: the built extension in Chromium, with the real server
npm run bench:tasks        # the scripted benchmark
npm run bench:agents       # the same with a real agent (needs Google's agy CLI; costs about $7)
```

CI runs both suites on pushes to `main` and on pull requests. Setup is in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT + NO CLAUDE (MITNC-1.0)](LICENSE). The server bundles [ws](https://github.com/websockets/ws) (MIT); see [NOTICE](NOTICE).
