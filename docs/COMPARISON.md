# Vixi for Chrome compared with other browser MCP servers

Measured on 2026-12-22 with the scripts in [`bench/`](../bench) (raw results in [`bench/results/`](../bench/results)).
Rerun them with `npm run bench:tasks`, `bench:agents`, `bench:pages` and `bench:schema`. The other servers' versions are
pinned in the scripts. Except where a real agent did the work, tokens are counted with the public `o200k_base` tokenizer for
every server, so the numbers compare sizes, not any one model's bill.

- [Eight tasks](#eight-tasks)
- [With a real agent](#with-a-real-agent)
- [Reading public pages](#reading-public-pages)
- [Single actions](#single-actions)
- [The tools themselves](#the-tools-themselves)
- [Which one to use](#which-one-to-use)

## Eight tasks

Each server did the same eight small tasks in its own fresh, signed-out headless Chromium. All three finished all of them.

| All eight tasks | Vixi for Chrome 1.3.0 | Playwright MCP 0.0.88 | Chrome DevTools MCP 1.17.0 |
| --- | ---: | ---: | ---: |
| Tasks done, of 8 | 8 | 8 | 8 |
| Calls | **21** | 38 | 37 |
| Time in the tools | **6.7 s** | 11.6 s | 15.1 s |
| Tokens of the calls and results | **2,065** | 5,247 | 3,140 |
| Tokens the model reads along the way | **118,986** | 203,624 | 366,313 |

| Task (calls / tokens / time) | Vixi for Chrome | Playwright MCP | Chrome DevTools MCP |
| --- | ---: | ---: | ---: |
| Fill in and send a form of 7 fields | **2** / **390** / **0.63 s** | 6 / 1,093 / 0.67 s | 5 / 823 / 0.91 s |
| Rename a file through a menu that opens late | **4** / **449** / 1.08 s | 6 / 889 / 1.62 s | 7 / 515 / **1.02 s** |
| Find one value on a long page | 2 / **115** / 0.13 s | 2 / 255 / **0.09 s** | 2 / 145 / 0.33 s |
| Use a form inside another site's frame | **2** / **266** / **0.60 s** | 5 / 566 / 0.80 s | 4 / 444 / 0.66 s |
| Drag a card to another column | **2** / **164** / 1.07 s | 3 / 319 / 0.63 s | 3 / 165 / **0.51 s** |
| Follow a link into a new tab and act there | **4** / **298** / 1.01 s | 6 / 732 / 1.13 s | 6 / 334 / **0.64 s** |
| Click a button under a cookie banner | **3** / **242** / **1.69 s** | 5 / 753 / 6.11 s | 5 / 305 / 5.59 s |
| Use a button after the list was redrawn | **2** / **141** / **0.48 s** | 5 / 640 / 0.54 s | 5 / 409 / 5.39 s |

**Tokens the model reads along the way.** A model remembers nothing between requests: its client sends the tool list, every
call and every result again each time. So this row is

```
tool list × (calls + 1) + Σ (tokens of call i and its result) × (requests after it)
```

It leaves out the user's prompt and the model's own text, which are the same for all three. Prompt caching makes the repeats
cheaper, but they still fill the context window.

**Where the time goes.** Two of the tasks decide most of it. When something covers the target, or the target is gone, the
others by default wait about five seconds in case it comes free. (For the redrawn list, Playwright MCP answers at once.) Vixi
waits one second for a covered target and then names what covers it; an element that was redrawn it finds again by its name.
Without those two tasks the totals are 4.5 s, 4.9 s and 4.1 s.

**Where Vixi is slower.** Its drag takes a second, about twice as long as theirs: it moves the pointer in small steps, as a
hand would, because many boards only react to that. On the new tab it is behind Chrome DevTools MCP, since after a click it
waits a moment for a tab that may still open.

### Method

- **No model takes part.** A script makes the calls an agent would make, so the numbers describe the tools and not one
  model's luck. [A real agent](#with-a-real-agent) makes more calls than this with any of them.
- **Each server uses the shortest route we found for it**, with what it does best: `browser_fill_form` and
  `browser_find` for Playwright MCP; `fill_form`, `evaluate_script` and `wait_for` for Chrome DevTools
  MCP; `chrome_batch`, `fill`, names instead of refs, and opening with a snapshot for Vixi. If you know a shorter one,
  please open an issue.
- **Only refs and names from the server's own earlier results are used**, as a model would have to.
- **The page decides whether a task is done**, not the server's answer.
- Median of 3 runs, one Apple Silicon Mac, pages served from `localhost` ([`bench/pages/`](../bench/pages)).
- **We wrote both the tasks and one of the tools.** The tasks are the everyday things that go wrong on real sites, but the
  choice is ours. The script is short; add your own.

## With a real agent

The table above says what the tools cost if the model makes no mistake. So the same eight pages once more, now with a model
that decides for itself: Gemini Helium, in Google's `agy` command-line agent. It got each job three times on its own, and three
times all eight in one go. That is 27 trials and 48 jobs for each server. All three did all of them.

These are medians, with the range in brackets, of Vixi 1.3.1, Playwright MCP 0.0.88 and Chrome DevTools MCP 1.17.0.

| All eight in one go | Vixi for Chrome | Playwright MCP | Chrome DevTools MCP |
| --- | ---: | ---: | ---: |
| Jobs done | 24 of 24 | 24 of 24 | 24 of 24 |
| Seconds | **87** (81–93) | 142 (118–146) | 143 (134–320) |
| Tool calls | **25** (23–25) | 41 (41–45) | 42 (40–55) |
| Calls that failed, all trials | **0** of 73 | 5 of 127 | 5 of 137 |
| Tokens | **489k** | 1,073k | 935k |
| API cost | **$0.17** | $0.30 | $0.30 |

| One job at a time | Vixi for Chrome | Playwright MCP | Chrome DevTools MCP |
| --- | ---: | ---: | ---: |
| Jobs done | 24 of 24 | 24 of 24 | 24 of 24 |
| Seconds | **25** (19–38) | 31 (21–62) | 30 (21–61) |
| Tool calls | **5** (3–10) | 6 (3–8) | 6 (3–11) |
| Calls that failed, all trials | **0** of 132 | 3 of 136 | 5 of 151 |
| Tokens | **95k** | 101k | 106k |
| API cost | **$0.055** | $0.058 | $0.059 |

| Seconds / calls | Vixi for Chrome | Playwright MCP | Chrome DevTools MCP |
| --- | ---: | ---: | ---: |
| Fill in and send a form of 7 fields | **21** / **3** | 34 / 6 | 33 / 6 |
| Rename a file through a menu that opens late | 32 / **7** | **31** / **7** | 42 / 8 |
| Find one value on a long page | **26** / 8 | 27 / 4 | 27 / **3** |
| Use a form inside another site's frame | **21** / **3** | 29 / 5 | 32 / 5 |
| Drag a card to another column | 24 / **3** | 27 / 4 | **21** / 5 |
| Follow a link into a new tab and act there | **27** / **5** | 32 / 6 | 30 / 6 |
| Subscribe under a cookie banner | **26** / 6 | 32 / 6 | **26** / **5** |
| Archive a mail in a list that keeps being redrawn | **25** / **5** | 43 / 7 | 47 / 10 |

**For one small job there is little between them.** Most of the time goes to the model, and the cost is the same to within 8%.
The more there is to do, the more a server's answers and its number of calls add up, as the model reads them all again each
time.

**Where Vixi is no better.** To find one value on a long page the agent made 8 calls with it, against 3 and 4. The drag was
quicker with Chrome DevTools MCP, and the menu took as long as with Playwright MCP.

### Method

- **The agent has the server's tools and no others.** A hook turns its own tools down, so it can't reach a file, a shell or the
  web. The prompt is the job and the address, the same for every server ([`bench/agents.bench.ts`](../bench/agents.bench.ts)).
- **The page decides whether a job is done**, and for the questions, the answer.
- Every trial has a new agent and a new headless Chromium. The order is random, with three trials at a time.
- **Vixi's browser is running already**, as yours is. The others start theirs with their first call, which takes about 2 of the
  5 to 6 seconds between them on a single job.
- **We improved Vixi with this benchmark.** Two earlier rounds showed a bug and several ways of calling the tools that Vixi
  turned down though it was clear what they meant. 1.3.1 fixes both, and the table is a new round for all three servers. The bug
  was ours alone: with 1.3.0 the agent missed the job in the frame in all 4 trials that had it, as Vixi's own messages between
  frames made that page forget the discount. The other two missed nothing in any round.
- The Mac was busy with other work during the trials. That makes all of them slower, and the seconds less exact than the calls
  and tokens.
- Costs are the list prices of December 22, 2026: $1.50 for a million tokens of input, $0.075 from the cache, $7.50 for output.
- One model and one agent. Another may do better or worse with any of the three.

`npm run bench:agents` runs it again, and `node bench/agents.report.mjs` prints these tables.

## Reading public pages

The same five public pages, signed out, after the same 2.5 s to settle. "Default" is what each tool returns when an agent
just asks for the page.

| Page | Vixi default (compact) | Vixi full text | Playwright `browser_snapshot` | DevTools `take_snapshot` |
| --- | ---: | ---: | ---: | ---: |
| en.wikipedia.org/wiki/Web_browser | 6,052 † | 18,855 | 35,035 | 34,718 |
| news.ycombinator.com | 4,661 | 5,636 | 12,028 | 8,557 |
| github.com/microsoft/playwright-mcp | 6,981 † | 8,625 | 22,808 | 29,957 |
| developer.mozilla.org (`<form>` reference) | 6,463 † | 16,439 | 41,514 | 22,669 |
| www.bbc.com/news | 3,705 | 3,953 | 13,107 | 10,932 |
| **Total** | 27,862 | 53,508 | 124,492 | 106,833 |

† Vixi's default output reached its 20,000-character cap. The result says `truncated: true`, and the agent can read one part
(`ref`, `selector`) or raise `max_chars`. The other tools have no cap, so compare them with "full text"
(`interactiveOnly: false`), which has all the text of the page and leaves out nodes that only do layout.

Public pages change, so these numbers drift.

## Single actions

Open a local form, read it, type a name, click a button; median of 3 runs.

| | Open | Snapshot | Type | Click | Tokens for all four results |
| --- | ---: | ---: | ---: | ---: | ---: |
| Vixi for Chrome | 93 ms | 5 ms | 8 ms | 395 ms | 162 |
| Playwright MCP | 20 ms | 3 ms | 12 ms | 548 ms | 629 |

Most of a click is deliberate waiting in both tools, for the page to settle and for a tab that the click might open. Between
the steps of a `chrome_batch` Vixi leaves most of that out ([when it waits](ARCHITECTURE.md#when-to-wait)). Opening is slower
by design as well: once the page has loaded, Vixi looks for 50 ms whether its scripts ask for data, and waits for the answers
if they do, so that the first look at an app does not find it empty.

## The tools themselves

| | Vixi for Chrome 1.3.1 | Playwright MCP 0.0.88 | Chrome DevTools MCP 1.17.0 | Browser MCP 2.5.0 |
| --- | --- | --- | --- | --- |
| Browser it drives | Your running Chrome profile, through an extension | A browser it launches; or your Chrome with `--extension` / `--cdp-endpoint` | A Chrome it launches; or your Chrome with `--autoConnect` (Chrome 144+, remote debugging turned on) | Your browser, through an extension |
| Where agent tabs live | Background tabs in one of your windows, in a red "Vixi" group | Pages it opens | Pages it opens | Not measured |
| Tools in `tools/list` | 19 | 25 | 38 | 1 (`browser`, one multiplexed tool) |
| Tool-list tokens, every request | 3,985 | 4,073 | 7,934 | 392 |
| Tools with MCP annotations | 19 / 19 | 25 / 25 | 38 / 38 | 1 / 1 |
| Performance traces, Lighthouse, heap snapshots | No | No | Yes | No |

Claude in Chrome is not listed: it is not a standalone MCP server, so these scripts cannot run it. Browser MCP needs its
extension in a browser with a person at it, so it is only in this table.

## Which one to use

- **Chrome DevTools MCP** records performance traces, runs Lighthouse, takes heap snapshots and emulates devices. Use it to
  find out why a page is slow.
- **Playwright MCP** drives Firefox and WebKit too and needs no extension. Use it for automated tests and on servers.
- **Browser MCP** has the smallest tool list.
- **Vixi for Chrome** is for work in the browser you already use, signed in, while you keep using it: background tabs, one
  browser shared by several agents, and a hand-off to you for sign-ins, codes and payments.
