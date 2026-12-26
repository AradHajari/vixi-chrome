# Vixi for Chrome compared with other browser MCP servers

Measured on 2026-12-22 with the scripts in [`bench/`](../bench) ([raw results](../bench/results)). They pin the other
servers' versions and run Vixi from the current checkout. Tokens are counted with the public `o200k_base` tokenizer,
except in the real-agent runs, so they compare sizes and not one model's bill. We wrote both the tasks and one of the
tools.

## Which one to use

- **Chrome DevTools MCP** to find out why a page is slow: performance traces, Lighthouse, heap snapshots, device
  emulation.
- **Playwright MCP** for automated tests and servers. It also drives Firefox and WebKit, and needs no extension.
- **Browser MCP** for the smallest tool list.
- **Vixi for Chrome** for work in the signed-in browser you are using: background tabs, several agents in one browser,
  and a hand-off to you for sign-ins, codes and payments.

## Eight tasks

A script makes the calls an agent would make, with no model in the loop.

| All eight tasks                      | Vixi for Chrome 1.3.0 | Playwright MCP 0.0.88 | Chrome DevTools MCP 1.17.0 |
| ------------------------------------ | --------------------: | --------------------: | -------------------------: |
| Tasks done, of 8                     |                     8 |                     8 |                          8 |
| Calls                                |                **21** |                    38 |                         37 |
| Time in the tools                    |             **6.7 s** |                11.6 s |                     15.1 s |
| Tokens of the calls and results      |             **2,065** |                 5,247 |                      3,140 |
| Tokens the model reads along the way |           **118,986** |               203,624 |                    366,313 |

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

**Tokens the model reads along the way.** A client sends the tool list and every earlier call and result again with each
request:

```
tool list × (calls + 1) + Σ (tokens of call i and its result) × (requests after it)
```

The prompt and the model's own text, the same for all three, are left out. Caching makes repeats cheaper, but they still
fill the context window.

**Where the time goes.** When a target is covered or gone, the others by default wait about five seconds. (Playwright
MCP answers at once for the redrawn list.) Vixi waits one second, then names what covers it, and finds a redrawn element
again by name. Without those two tasks the totals are 4.5 s, 4.9 s and 4.1 s, and Chrome DevTools MCP is fastest.

**Where Vixi is slower.** Its drag takes about twice as long, because it moves in the small steps many boards need.
After a click it also waits a moment for a tab that may still open, which costs it the new-tab task against Chrome
DevTools MCP.

### Method

- **Each server uses the shortest route we found:** `browser_fill_form` and `browser_find` for Playwright MCP;
  `fill_form`, `evaluate_script` and `wait_for` for Chrome DevTools MCP; `chrome_batch`, `fill`, names and opening with
  a snapshot for Vixi. Refs and names come only from the server's own earlier results.
- **The page decides whether a task is done**, not the server's answer.
- Three runs on one Apple Silicon Mac, each server in a fresh, signed-out headless Chromium, with
  [pages](../bench/pages) from `localhost`. Tasks show medians; totals are the sums of those medians.

## With a real agent

The same pages with a model that decides for itself: Gemini Helium in Google's `agy` command-line agent. It did each job
three times alone, and three times all eight in one go: 27 trials and 48 jobs per server. Figures are medians, with
ranges in brackets, for Vixi 1.3.1, Playwright MCP 0.0.88 and Chrome DevTools MCP 1.17.0.

| All eight in one go           | Vixi for Chrome | Playwright MCP | Chrome DevTools MCP |
| ----------------------------- | --------------: | -------------: | ------------------: |
| Jobs done                     |        24 of 24 |       24 of 24 |            24 of 24 |
| Seconds                       |  **87** (81–93) |  142 (118–146) |       143 (134–320) |
| Tool calls                    |  **25** (23–25) |     41 (41–45) |          42 (40–55) |
| Calls that failed, all trials |     **0** of 73 |       5 of 127 |            5 of 137 |
| Tokens                        |        **489k** |         1,073k |                935k |
| API cost                      |       **$0.17** |          $0.30 |               $0.30 |

| One job at a time             | Vixi for Chrome | Playwright MCP | Chrome DevTools MCP |
| ----------------------------- | --------------: | -------------: | ------------------: |
| Jobs done                     |        24 of 24 |       24 of 24 |            24 of 24 |
| Seconds                       |  **25** (19–38) |     31 (21–62) |          30 (21–61) |
| Tool calls                    |    **5** (3–10) |        6 (3–8) |            6 (3–11) |
| Calls that failed, all trials |    **0** of 132 |       3 of 136 |            5 of 151 |
| Tokens                        |         **95k** |           101k |                106k |
| API cost                      |      **$0.055** |         $0.058 |              $0.059 |

| Seconds / calls                                   | Vixi for Chrome | Playwright MCP | Chrome DevTools MCP |
| ------------------------------------------------- | --------------: | -------------: | ------------------: |
| Fill in and send a form of 7 fields               |  **21** / **3** |         34 / 6 |              33 / 6 |
| Rename a file through a menu that opens late      |      32 / **7** | **31** / **7** |              42 / 8 |
| Find one value on a long page                     |      **26** / 8 |         27 / 4 |          27 / **3** |
| Use a form inside another site's frame            |  **21** / **3** |         29 / 5 |              32 / 5 |
| Drag a card to another column                     |      24 / **3** |         27 / 4 |          **21** / 5 |
| Follow a link into a new tab and act there        |  **27** / **5** |         32 / 6 |              30 / 6 |
| Subscribe under a cookie banner                   |      **26** / 6 |         32 / 6 |      **26** / **5** |
| Archive a mail in a list that keeps being redrawn |  **25** / **5** |         43 / 7 |             47 / 10 |

**One small job costs about the same with any of them** (within 8%), as most of the time goes to the model.

**Where Vixi is no better.** Finding one value on a long page took 8 calls, against 4 and 3. The drag was quicker with
Chrome DevTools MCP, and the menu took as long as with Playwright MCP.

### Method

- **The agent has only the server's tools.** A hook refuses its own, except to read the tool schemas and artifacts `agy`
  keeps as files. It cannot reach other files, a shell or the web. The prompt is the job and the address, the same for
  every server ([`agents.bench.ts`](../bench/agents.bench.ts)).
- **The page decides whether a job is done**, and for questions, the answer does.
- Every trial has a new agent and headless Chromium, in random order, three at a time.
- **Vixi's browser is already running**, as yours is. The others start theirs with their first call, which takes about 2
  of the 5 to 6 seconds between them on a single job.
- **We improved Vixi with this benchmark.** With 1.3.0 the agent missed the frame job in all 4 trials that had it,
  because Vixi's own `postMessage` traffic between frames made the page forget the discount. The others missed nothing
  in any round. 1.3.1 fixes that and accepts more ways of calling its tools. These tables are a new round for all three.
- The Mac was busy with other work, so seconds are slower and less exact than calls and tokens.
- Costs are list prices of December 22, 2026, per million tokens: $1.50 for input, $0.075 for cached input, $7.50 for
  output.
- This is one model and one agent.

## Reading public pages

Five public pages, signed out, each read after 2.5 s. "Default" is what a tool returns when an agent just asks for the
page.

| Page                                       | Vixi default (compact) | Vixi full text | Playwright `browser_snapshot` | DevTools `take_snapshot` |
| ------------------------------------------ | ---------------------: | -------------: | ----------------------------: | -----------------------: |
| en.wikipedia.org/wiki/Web_browser          |                6,052 † |         18,855 |                        35,035 |                   34,718 |
| news.ycombinator.com                       |                  4,661 |          5,636 |                        12,028 |                    8,557 |
| github.com/microsoft/playwright-mcp        |                6,981 † |          8,625 |                        22,808 |                   29,957 |
| developer.mozilla.org (`<form>` reference) |                6,463 † |         16,439 |                        41,514 |                   22,669 |
| www.bbc.com/news                           |                  3,705 |          3,953 |                        13,107 |                   10,932 |
| **Total**                                  |                 27,862 |         53,508 |                       124,492 |                  106,833 |

† Cut off at Vixi's default limit of 20,000 characters. The result says `truncated: true`, and the agent can read one
part (`ref`, `selector`) or raise `max_chars`.

The other tools have no limit, so compare them with "full text". It was read with `interactiveOnly: false` and
`max_chars: 2_000_000`, which Vixi caps at 200,000. It has all the text but no layout-only nodes. Public pages change,
so these numbers drift.

## Single actions

Open a local form, read it, type a name, click a button; median of 3 runs.

|                 |  Open | Snapshot |  Type |  Click | Tokens for all four results |
| --------------- | ----: | -------: | ----: | -----: | --------------------------: |
| Vixi for Chrome | 93 ms |     5 ms |  8 ms | 395 ms |                         162 |
| Playwright MCP  | 20 ms |     3 ms | 12 ms | 548 ms |                         629 |

Most of a click is deliberate waiting in both tools, for the page to settle and a tab that may open. `chrome_batch`
skips most of it between steps ([when Vixi waits](ARCHITECTURE.md#when-to-wait)). Opening is slower because Vixi watches
a loaded page for 50 ms and waits for any data its scripts request, so that the first look at an app is not empty.

## The tools themselves

|                                                | Vixi for Chrome 1.3.1                                         | Playwright MCP 0.0.88                                                       | Chrome DevTools MCP 1.17.0                                                                          | Browser MCP 2.5.0                   |
| ---------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------- |
| Browser it drives                              | Your running Chrome profile, through an extension             | A browser it launches; or your Chrome with `--extension` / `--cdp-endpoint` | A Chrome it launches; or your Chrome with `--autoConnect` (Chrome 144+, remote debugging turned on) | Your browser, through an extension  |
| Where agent tabs live                          | Background tabs in one of your windows, in a red "Vixi" group | Pages it opens                                                              | Pages it opens                                                                                      | Not measured                        |
| Tools in `tools/list`                          | 19                                                            | 25                                                                          | 38                                                                                                  | 1 (`browser`, one multiplexed tool) |
| Tool-list tokens, every request                | 3,985                                                         | 4,073                                                                       | 7,934                                                                                               | 392                                 |
| Tools with MCP annotations                     | 19 / 19                                                       | 25 / 25                                                                     | 38 / 38                                                                                             | 1 / 1                               |
| Performance traces, Lighthouse, heap snapshots | No                                                            | No                                                                          | Yes                                                                                                 | No                                  |

The scripted tasks ran on Vixi 1.3.0, whose tool list was 3,962 tokens. Browser MCP needs its extension in a browser
with a person at it, so it appears only here. Claude in Chrome is not a standalone MCP server, so these scripts cannot
run it.

## Run it yourself

```sh
npm run bench:tasks    # eight tasks, scripted
npm run bench:agents   # eight tasks with a real agent
npm run bench:pages    # public pages and single actions
npm run bench:schema   # tool lists
```

`bench:agents` skips trials already recorded in `bench/results/agents.jsonl`. A fresh checkout has all 81, so move that
file aside for a fresh run, which costs about $7. `node bench/agents.report.mjs` prints the tables.
