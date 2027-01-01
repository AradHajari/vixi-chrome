# Vixi for Chrome

Let coding agents work in **your own browser**, signed in as you, in tabs you are not looking at. A browser extension
and a local [MCP](https://modelcontextprotocol.io) server give Claude Code, Codex, Cursor, T3 Code or any other MCP
client **19 tools** for Chrome, Firefox and Zen.

https://github.com/user-attachments/assets/a8e94b28-70b2-4972-b219-7a86649c6a1f

**Five cities, one spreadsheet.** An agent reads population and area from five Wikipedia tabs, types them into Google
Sheets, adds formulas and a chart, and checks its work.

_**1× real time**, 1 min 37 s · 119 steps in 16 batches · Gemini Helium · 1.58M tokens · $0.41.
[More demos](https://tavix.dev/chrome)._

- **No second profile, no remote-debugging port.** Agent tabs sit in a red **Vixi** group, tracked across Zen Spaces.
- **You see it, and you can stop it.** The tab in use gets a red border, a labelled cursor, and **Take over** and
  **Stop** buttons. `chrome_handoff` gives you the tab for passwords, 2FA and payments.
- **Names instead of selectors, 50 steps per call.** An agent can click "Rename" next to "report.pdf" without reading
  the page first. Pages come back as compact outlines, and actions report only what changed.
- **Real drags and drawing.** On Chromium, strokes are continuous mouse input. One demo paints 1,031 of them.
- **Never repeats a half-finished action.** If the debugger detaches or the tab closes after debugger input starts, Vixi
  stops with `outcome_unknown`. A scripted action can return `invalid` or `no_tab` instead. Screenshots target one tab
  by ID, never whatever is in front.
- **Several agents at once.** Each session keeps its own current tab in every paired browser, across Chrome, Firefox and
  Zen. Agents can also be on another machine, through T3 Code or SSH.

## Quick start

You need Node.js 22+ and Chrome 116+ (or another Chromium browser), Firefox 140+, or Zen based on Firefox 140+.

**1. Get the files.** Download **`vixi-chrome-1.5.3.zip`** from the
[latest release](https://github.com/AradHajari/vixi-chrome/releases/latest) and unpack it somewhere it can stay. It has
both extensions and the MCP server. (`vixi-browser-firefox-1.5.3.zip` is the Firefox/Zen add-on alone, without the
server.)

Or build from source:

```sh
git clone https://github.com/AradHajari/vixi-chrome.git
cd vixi-chrome
npm ci && npm run build:all
```

**2. Load the extension.**

- **Chrome, Brave, Edge, Arc:** open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick
  `dist/`.
- **Firefox, Zen:** open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…** and pick
  `dist-firefox/manifest.json` or the Firefox/Zen ZIP.

On Firefox and Zen, reading, forms, uploads, tab groups and background screenshots all work, with four limits:

- The add-on is temporary until there is a signed one: load it again after each browser restart.
- Input is scripted, and a site that insists on trusted events may ignore it.
- Screenshots show the viewport only, even with `fullPage: true`.
- The five [Chromium-only tools](#tools) and network-idle waits return `not_allowed`.

**3. Add the server to your agent.** In **T3 Code** or **Vixi**: **Settings → Tools → Add server**, with `node` as the
command and `/absolute/path/to/vixi-chrome/dist-mcp/cli.mjs` as its argument. Other clients take the same command in
their own format.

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

With [Vixi Computer Use](https://github.com/AradHajari/vixi-computer) you need only its server: add
`--chrome /absolute/path/to/vixi-chrome/dist-mcp/index.mjs` to that one, and tabs and windows share one live card.

**4. Pair, once.** Ask your agent to "connect my browser", open the link it gives you and click **Connect** in the Vixi
popup. After that the browser reconnects by itself.

**Update:** while no agent is working, run `git pull && npm ci && npm run build:all` or replace the release files. Then
reload the extension and restart your MCP client.

**Remove:** run `node dist-mcp/cli.mjs unpair all` and `node dist-mcp/cli.mjs stop`. Then delete the extension, the
server entry in your client and `~/.vixi/chrome-extension`.

## Staying in control

| To                                | Use                                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Stop the agent in one tab         | **Stop** in the bar at the bottom of the tab. Lasts 2 minutes, or until **Let Vixi continue** or **Dismiss** |
| Use a tab the agent is working in | **Take over**. Lasts 15 minutes, or until **Hand back to Vixi**                                              |
| Stop everything in this browser   | **Pause** in the extension's toolbar popup, or **Disconnect** to end the pairing as well                     |

A tab that an agent opened and only read closes by itself, 5 minutes after the agent last used it, or 30 if it was the last
one it used. It stays open if you have looked at it or the agent did anything else there, and so do all of your own.

Agents touch one of your own tabs only if they name it. They still act as you on every site you are signed in to:
[what can go wrong](SECURITY.md#what-can-still-go-wrong).

Chrome shows its own "started debugging this browser" bar in every window until about two minutes after the last call.
**Closing it does not stop the agent.** It blocks the debugger for one minute in each affected tab, where reading and
scripted actions still work. Other tabs can go on using it.

To hide the bar on macOS, quit Chrome and start it with
`open -a "Google Chrome" --args --silent-debugger-extension-api`. That hides it for every extension, so do it only if
you trust all of yours.

## Watch it live

In T3 Code and Vixi, the chat shows the tab your agent is in: the real picture, with Vixi's border, cursor and bar.
Several tabs make a stack. Take over, or open a page Vixi may not read, and the picture goes from the card.

![Claude Sonnet 5.6 orders a cake: the tab in Chrome and the same tab in the chat, side by side](docs/media/live-demo.gif)

_Claude Sonnet 5.6 in T3 Code, some scenes at up to 1.3× speed. [Full video, and one of the setup](https://tavix.dev/chrome#live)._

In these two apps there is nothing to set up. It works with Codex, and with Claude Code 2.1.301 or later. With
[Vixi Computer Use](https://github.com/AradHajari/vixi-computer), windows of other apps are in the same stack, and a small
floating window has the picture while you're elsewhere, on macOS and Windows. Not in Firefox and Zen yet.
[How it works](docs/PREVIEW.md) · [Who can see it](SECURITY.md#the-live-preview)

## See it work

**The Starry Night, by mouse.** Gemini Helium paints in [jspaint](https://jspaint.app) with the palette, the fill bucket
and 1,031 brush strokes, sent in nine batches.

![Gemini Helium paints The Starry Night in jspaint](docs/media/paint-demo.gif)

_**20× speed**, 2.86M tokens, $1.07. [Full video at 1×](https://tavix.dev/chrome)._

**A CPU, rebuilt from its silicon.** Five Claude Sonnet 5.6 agents work out the 6502, the CPU of the Apple II, from the
3,510 transistors of the real chip. They rebuild it in [CircuitVerse](https://circuitverse.org) and run a program on it.

![Claude Sonnet 5.6 rebuilds the 6502 in a logic simulator and runs a program on it](docs/media/cpu-demo.gif)

_**Time-lapse of 2 hours** (2 h 24 min from request to published demo), 1,472 calls, 10,180 steps, 204.6M tokens,
$50.65. [Full time-lapse video](https://tavix.dev/chrome)._

On random programs it matched a simulation of the real chip in all 35,924 cycles. It has no interrupts, and undocumented
instructions do nothing. The control tables were loaded as data and the parts imported into one project. Transistor data
by Greg James and the [Visual 6502 project](http://www.visual6502.org).

Costs are list prices of December 22, 2026. Most tokens are the conversation being re-read: 93% of the input came from
the cache in the Gemini runs, 98% in the Claude run.

## Benchmark

Three MCP servers, eight small browser tasks. All three finish all eight, at different cost.

| Scripted, no model in the loop           | Vixi for Chrome | Playwright MCP | Chrome DevTools MCP |
| ---------------------------------------- | --------------: | -------------: | ------------------: |
| Tool calls                               |          **21** |             38 |                  37 |
| Time in the tools                        |       **6.7 s** |         11.6 s |              15.1 s |
| Tokens the model would read              |        **119k** |           204k |                366k |
| Tokens to read five public pages in full |      **53,508** |        124,492 |             106,833 |

| Gemini Helium, all eight in one go | Vixi for Chrome | Playwright MCP | Chrome DevTools MCP |
| ---------------------------------- | --------------: | -------------: | ------------------: |
| Time                               |        **87 s** |          142 s |               143 s |
| Tool calls                         |          **25** |             41 |                  42 |
| Tokens                             |        **489k** |         1,073k |                935k |
| API cost                           |       **$0.17** |          $0.30 |               $0.30 |

Three runs of each in headless Chromium on one Mac. Scripted totals add up the median of each task (Vixi 1.3.0); agent
figures are medians of the three runs (Vixi 1.3.1). The five public pages were measured separately. A single small job
costs about the same with each ($0.055 to $0.059). We wrote the tasks ourselves, so check them:
[every task, the method and where the others win](docs/COMPARISON.md).

## Tools

| Tool                                                            | What it does                                                                                                      |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `chrome_status`, `chrome_connect`, `chrome_set_default`         | Show the paired browsers, pair one, choose the default                                                            |
| `chrome_tabs`, `chrome_open`, `chrome_close`, `chrome_navigate` | List, open, close and navigate tabs                                                                               |
| `chrome_snapshot`                                               | Read a page, or part of it, as an outline with a `ref` for each control                                           |
| `chrome_read`                                                   | Read the text or the article, find elements, get an element's HTML                                                |
| `chrome_act`                                                    | Click, type, press keys, hover, select, fill in a form, scroll, drag, upload                                      |
| `chrome_batch`                                                  | Run up to 50 steps in one call                                                                                    |
| `chrome_wait`                                                   | Wait for text, an element, an address or a quiet network                                                          |
| `chrome_screenshot`                                             | Capture the viewport or the full page                                                                             |
| `chrome_handoff`                                                | Give you the tab for a sign-in, a code or a payment, and wait for **Continue** (5 minutes by default, 15 at most) |
| `chrome_devtools` (Chromium only)                               | Console messages, network requests and errors                                                                     |
| `chrome_evaluate` (Chromium only)                               | Run JavaScript in the page. Can be turned off in the extension's options                                          |
| `chrome_dialog`, `chrome_mouse`, `chrome_draw` (Chromium only)  | Answer dialogs, move the mouse directly, draw strokes                                                             |

All agents share one local server, which drives the extension in each browser. See the
[architecture](docs/ARCHITECTURE.md), [protocol](docs/PROTOCOL.md) and [security](SECURITY.md) pages.

## Configuration

| Variable                   | Default                                                | Meaning                                                                           |
| -------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------- |
| `VIXI_CHROME_PORT`         | `19989`                                                | Port on `127.0.0.1`. Pair again after changing it                                 |
| `VIXI_CHROME_HOME`         | `~/.vixi/chrome-extension`                             | Paired browsers, the server's key and the daemon's address                        |
| `VIXI_CHROME_UPLOAD_ROOTS` | eligible working directory, temp folder, `~/Downloads` | [Folders files may be uploaded from](SECURITY.md#uploads), separated as in `PATH` |

### Agent on another machine (Tailscale / SSH)

Run the server on the machine with the browser. It listens only on `127.0.0.1`, so there is no port to open.

**T3 Code:** set up Vixi on the browser machine, link that machine as an environment and delegate the browser work to
it.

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
- The key reaches **every browser paired with that server**. For a machine you trust less, pair a separate profile with
  a second server that has its own `VIXI_CHROME_PORT` and `VIXI_CHROME_HOME`.

## Troubleshooting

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
npm test                   # unit tests
npm run test:e2e           # end-to-end tests in Chromium, with the real server
npm run bench:tasks        # the scripted benchmark
npm run bench:agents       # the same with a real agent (needs Google's agy CLI; a fresh run costs about $7)
```

A fresh checkout already has all 81 agent trials logged, so `bench:agents` runs none until you
[move the log aside](docs/COMPARISON.md#run-it-yourself).

Setup and pull request checks are in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Vixi for Chrome is part of [Vixi](https://tavix.dev) and works on its own.

[MIT](LICENSE). The server bundles [ws](https://github.com/websockets/ws) (MIT); see
[NOTICE](NOTICE).
