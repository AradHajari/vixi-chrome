# Vixi for Chrome

Let coding agents work in **your own Chrome**, signed in as you, in tabs you are not looking at.

Vixi for Chrome is a Chrome extension and a local [MCP](https://modelcontextprotocol.io) server. Any MCP client (Claude
Code, Codex, Cursor, VS Code, Gemini CLI and others) gets 19 `chrome_*` tools to open, read and act on pages. It needs no
second browser profile, no remote-debugging port and no restart of Chrome. It is part of [Vixi](https://tavix.dev) and works
on its own.

[![Gemini Helium looks up five cities on Wikipedia and builds a Google Sheet with formulas and a chart](docs/media/sheets-demo.gif)](https://tavix.dev/chrome)

- **Works in the background.** Real mouse and keyboard input, screenshots and drags in hidden tabs. When a click opens a
  new tab, yours stays in front.
- **Leaves your tabs alone.** The agent's tabs sit in one red **Vixi** group, and it never picks the tab you are looking at
  on its own. Tabs it is not using get no script (only `localhost` pages get a small one, to find the pairing link).
- **Shows what it does, and stops when told.** The tab in use has a red border, a cursor that says what it is doing, and a
  bar with **Take over** and **Stop**.
- **Takes fewer calls, tokens and seconds.** On the same eight tasks an agent needs 21 calls and reads 119k tokens along the
  way, against 38 and 204k with Playwright MCP and 37 and 366k with Chrome DevTools MCP. All three finish all eight; Vixi
  takes 6.7 s, the others 11.6 s and 15.1 s ([method, limits and where the others win](docs/COMPARISON.md)).
- **Does what was meant, or says why not.** An agent names a control by the words on it. Vixi waits until it is there and can
  be clicked, never guesses between two, and answers with what came of it: the message that appeared, the request that
  failed, the field that did not take the text.
- **Treats pages and local programs as hostile.** The server proves its identity before it gets the browser's token,
  secrets are masked in what the agent reads, and uploads come only from folders you allow ([SECURITY.md](SECURITY.md)).
- **Several agents, one browser.** Each has its own current tab. The browser stays connected when a session ends.

## Benchmark

The same eight tasks with three tools: forms, late menus, frames from other sites, drags, new tabs, covered buttons. All three
tools finish them. The difference is what it costs.

|                                          | Vixi for Chrome | Playwright MCP | Chrome DevTools MCP |
| ---------------------------------------- | --------------: | -------------: | ------------------: |
| Tasks finished, of 8                     |           **8** |          **8** |               **8** |
| Calls the model has to make              |          **21** |             38 |                  37 |
| Time spent in the tools                  |       **6.7 s** |         11.6 s |              15.1 s |
| Tokens in those calls and their results  |       **2,065** |          5,247 |               3,140 |
| Tokens the model reads along the way     |     **118,986** |        203,624 |             366,313 |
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

Vixi 1.3.0, Playwright MCP 0.0.88 and Chrome DevTools MCP 1.17.0, each in its own fresh headless Chromium on one Apple Silicon
Mac, median of 3 runs. No model takes part, so this measures the tools and not a model's luck. The tasks are ours, so check them:
[the script](bench/tasks.bench.ts) and [the method and its limits](docs/COMPARISON.md).

**With a real agent.** Gemini Helium did the same eight jobs with each server, one at a time and all in one go, three times each.
It got all of them done with all three.

|                                      | Vixi for Chrome | Playwright MCP | Chrome DevTools MCP |
| ------------------------------------ | --------------: | -------------: | ------------------: |
| Time for one job, median             |        **25 s** |           31 s |                30 s |
| Time for all eight in one go, median |        **87 s** |          142 s |               143 s |
| Tool calls for all eight             |          **25** |             41 |                  42 |
| Tokens for all eight                 |        **489k** |         1,073k |                935k |
| API cost of one job                  |      **$0.055** |         $0.058 |              $0.059 |
| API cost of all eight                |       **$0.17** |          $0.30 |               $0.30 |

For one small job there is little between them; the more there is to do, the more it adds up. Vixi 1.3.1, on a Mac that was busy
with other work ([what was measured, and where Vixi is no better](docs/COMPARISON.md#with-a-real-agent)).

## See it work

Three recordings of agents using Vixi for Chrome on their own. The full videos are at
**[tavix.dev/chrome](https://tavix.dev/chrome)**; the recorder is [`scripts/demo.mjs`](scripts/demo.mjs).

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

You need Chrome 116+ (or another Chromium browser), **Firefox 140+**, or **Zen**, and Node.js 22 or newer.

```sh
git clone https://github.com/AradHajari/vixi-chrome.git
cd vixi-chrome
npm ci
npm run build:all          # dist/ (Chromium), dist-firefox/ (Firefox/Zen) and dist-mcp/cli.mjs (server)
```

Or download the built zip from the [latest release](https://github.com/AradHajari/vixi-chrome/releases/latest) and unpack it
somewhere it can stay.

1. **Load the extension.**
   - **Chrome / Brave / Edge / Arc:** open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick `dist/`.
   - **Firefox / Zen:** open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…** and pick `dist-firefox/manifest.json` (or `vixi-browser-firefox-*.zip` from the release). Temporary add-ons are removed when Firefox or Zen restarts until a signed `.xpi` is installed.
2. **Add the server to your agent.** It is one command that speaks MCP over stdio:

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

   Other clients take the same command and argument in their own format.
3. **Pair, once.** Ask your agent to *"connect my browser"*. Open the link it gives you and click **Connect** in the Vixi
   popup. After that the browser reconnects by itself.

### Firefox and Zen

Firefox and Zen do not expose the Chrome DevTools Protocol (`chrome.debugger`) to WebExtensions, so Vixi uses native
Firefox APIs (`tabs.captureTab` for background screenshots, `tabGroups` and scripted page actions):

- **Works:** opening, listing and closing tabs (including across Zen Spaces), snapshots, reading, finding, clicking, typing,
  form filling, selecting, scrolling, waiting, viewport screenshots by tab ID and handoff.
- **Limits:** actions use scripted (synthetic) DOM input instead of trusted browser events (drags fall back to synthetic DOM
  drag events rather than trusted pointer input); `chrome_screenshot` with `fullPage: true` captures the current viewport only
  and notes that in the result; and debugger-only tools (`chrome_evaluate`, `chrome_mouse`, `chrome_draw`, `chrome_dialog`,
  and `chrome_devtools` console/network) return `not_allowed`.

**Update:** `git pull && npm ci && npm run build:all`. The Chromium extension notices its new files and restarts within about a
minute, once no agent is using a tab; the reload arrow on its card in `chrome://extensions` does it at once. Update while no
agent works in the browser: until the restart, its calls on a page fail. Keep **Developer mode** on in Chromium: without it,
Chrome turns the extension off when it restarts.

**Remove:** `node dist-mcp/cli.mjs unpair all`, `node dist-mcp/cli.mjs stop`, then delete the extension, the server entry in
your client and `~/.vixi/chrome-extension`.

## Staying in control

| To | Use |
| --- | --- |
| Stop the agent in one tab | **Stop** in the bar at the bottom of that tab |
| Use a tab the agent is working in | **Take over**, and **Hand back** when you are done. You can also just click and type: the agent is told |
| Stop everything | **Pause** or **Disconnect** in the extension's toolbar popup |

Chrome adds a bar of its own, "Vixi for Chrome started debugging this browser", to every window while the agent works.
Extensions cannot turn it off or limit it to one tab. It goes about two minutes after the agent's last call. Closing it
with × does not stop the agent, but it has to do without the debugger for a minute. To run Chrome without that bar, quit
Chrome and start it with a flag, each time:

```sh
open -a "Google Chrome" --args --silent-debugger-extension-api   # macOS
```

The flag hides the bar for every extension that uses the debugger, so use it only if you trust all of yours.

## Tools

| Tool | What it does |
| --- | --- |
| `chrome_status`, `chrome_connect`, `chrome_set_default` | Show the paired browsers, pair one, choose the default |
| `chrome_tabs`, `chrome_open`, `chrome_close`, `chrome_navigate` | List, open and close tabs; go to an address, back, forward, reload. Opening and going can return the outline of the page in the same call |
| `chrome_snapshot` | Read a page as an outline with a `ref` for each control; the whole page or one part of it |
| `chrome_read` | Read the text (or just the article), find elements by words or description, get an element's HTML |
| `chrome_act` | Click, type, press keys, hover, select, fill in a form, scroll, drag, upload; by the words on the element, `ref`, CSS selector or point |
| `chrome_batch` | Run up to 50 steps in one call, each of which waits for what it needs |
| `chrome_wait` | Wait for text, an element, an address or a quiet network, when that is not what the next step needs |
| `chrome_screenshot` | Picture of the viewport whose pixels are click coordinates; smaller, full resolution or full page on request |
| `chrome_devtools` | Console messages, network requests with bodies, errors |
| `chrome_evaluate` | Run JavaScript in the page (can be turned off in the extension's options) |
| `chrome_dialog`, `chrome_mouse`, `chrome_draw` | Answer alerts and prompts; move and press the mouse directly; draw strokes |
| `chrome_handoff` | Give the tab to you for a sign-in, a code or a payment, and wait until you are done |

Every tool has a strict JSON schema and MCP annotations, so clients can tell reading from acting.

## How it works

```
 agent ──stdio──▶ cli.mjs ──HTTP──▶ daemon ──WebSocket──▶ extension ──▶ your tabs
        MCP       one per           one per               service worker, debugger,
                  session           computer              and a script in the page
```

The agent names a control by the words on it, or by its `ref` from an outline. A script in the page finds that element,
waits until it can be used and checks that nothing covers it. The extension then sends a real mouse event to it through the
Chrome DevTools Protocol, and looks at what came of it.

- **[Architecture](docs/ARCHITECTURE.md)**: the design and its reasons. How two agents and a user share one browser, how a
  popup is told from a tab you opened, how the right element is found, when to wait and for what.
- **[Security](SECURITY.md)**: what is protected, how, and what is not.
- **[Protocol](docs/PROTOCOL.md)**: the messages between the server and the extension.
- **[Comparison](docs/COMPARISON.md)**: tokens and speed next to other browser MCP servers, with scripts to rerun.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `VIXI_CHROME_PORT` | `19989` | Port on `127.0.0.1`. Pair again after changing it |
| `VIXI_CHROME_HOME` | `~/.vixi/chrome-extension` | Paired browsers, the server's key and the running daemon's address |
| `VIXI_CHROME_UPLOAD_ROOTS` | working directory, temp folder, `~/Downloads` | Folders files may be uploaded from, separated as in `PATH` |

`node dist-mcp/cli.mjs status` shows the daemon and the paired browsers; `unpair <id, label or all>` and `stop` do what they say.

### If something is wrong

| You see | Do this |
| --- | --- |
| The agent says no Chrome is connected | Ask it to connect Chrome and open the new link. A code lasts 10 minutes |
| The popup cannot reach the server | Any call by an agent starts it. `node dist-mcp/cli.mjs status` shows whether it runs |
| "Port … is held by another program" | Set `VIXI_CHROME_PORT` to a free port for the server, then pair again |
| `user_stopped` or `user_took_over` | You pressed **Stop** or **Take over**. Press **Let Vixi continue** or **Hand back** in the tab's bar |
| "needs the browser's debugger on this tab" | The debugging bar was closed, or the browser does not support `chrome.debugger` (Firefox/Zen). On Chromium, the message says in how many seconds the debugger can be used again |
| `outcome_unknown` | The debugger detached or the tab closed mid-action after input had started; Vixi refused to replay the action. Inspect the page before retrying |

## Development

```sh
npm run typecheck && npm run format:check
npm test                   # unit tests
npm run test:e2e           # the built extension in a real Chromium, with the real server
npm run bench:schema       # tokens the tool list costs, next to other servers
npm run bench:pages        # tokens and speed on real pages
npm run bench:tasks        # the same eight tasks with three servers: calls, tokens, time, and whether each worked
npm run bench:agents       # the same, done by a real agent (needs Google's agy CLI; costs about $7)
```

[CONTRIBUTING.md](CONTRIBUTING.md) has the setup and what a pull request needs.

## License

[MIT + NO CLAUDE (MITNC-1.0)](LICENSE). The server bundles [ws](https://github.com/websockets/ws) (MIT); see [NOTICE](NOTICE).
