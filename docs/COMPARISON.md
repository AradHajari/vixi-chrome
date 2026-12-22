# Vixi for Chrome compared with other browser MCP servers

Measured on 2026-12-22 with the scripts in [`bench/`](../bench) (raw results in [`bench/results/`](../bench/results)).
Rerun them with `npm run bench:tasks`, `npm run bench:pages` and `npm run bench:schema`. The other servers' versions are
pinned in the scripts. Tokens are counted with the public `o200k_base` tokenizer for every server, so the numbers compare
sizes, not any one model's bill.

- [Eight tasks](#eight-tasks)
- [Reading public pages](#reading-public-pages)
- [Single actions](#single-actions)
- [The tools themselves](#the-tools-themselves)
- [Which one to use](#which-one-to-use)

## Eight tasks

Each server did the same eight small tasks in its own fresh, signed-out headless Chromium. All three finished all of them.

| All eight tasks | Vixi for Chrome 1.2.2 | Playwright MCP 0.0.88 | Chrome DevTools MCP 1.17.0 |
| --- | ---: | ---: | ---: |
| Tasks done, of 8 | 8 | 8 | 8 |
| Calls | **30** | 38 | 37 |
| Time in the tools | **5.3 s** | 11.4 s | 14.9 s |
| Tokens of the calls and results | **2,894** | 5,247 | 3,140 |
| Tokens the model reads along the way | **141,749** | 203,624 | 366,313 |

| Task (calls / tokens / time) | Vixi for Chrome | Playwright MCP | Chrome DevTools MCP |
| --- | ---: | ---: | ---: |
| Fill in and send a form of 7 fields | **3** / **653** / **0.50 s** | 6 / 1,093 / 0.64 s | 5 / 823 / 0.93 s |
| Rename a file through a menu that opens late | **5** / 615 / **0.86 s** | 6 / 889 / 1.64 s | 7 / **515** / 0.91 s |
| Find one value on a long page | 2 / **142** / 0.06 s | 2 / 255 / 0.06 s | 2 / 145 / 0.33 s |
| Use a form inside another site's frame | **3** / **351** / **0.51 s** | 5 / 566 / 0.63 s | 4 / 444 / 0.60 s |
| Drag a card to another column | 3 / 212 / 0.95 s | 3 / 319 / 0.62 s | 3 / **165** / **0.49 s** |
| Follow a link into a new tab and act there | **5** / **329** / 0.86 s | 6 / 732 / 1.15 s | 6 / 334 / **0.64 s** |
| Click a button under a cookie banner | **4** / **295** / **0.84 s** | 5 / 753 / 6.07 s | 5 / 305 / 5.61 s |
| Use a button after the list was redrawn | 5 / **297** / 0.77 s | 5 / 640 / **0.58 s** | 5 / 409 / 5.36 s |

**Tokens the model reads along the way.** A model remembers nothing between requests: its client sends the tool list, every
call and every result again each time. So this row is

```
tool list × (calls + 1) + Σ (tokens of call i and its result) × (requests after it)
```

It leaves out the user's prompt and the model's own text, which are the same for all three. Prompt caching makes the repeats
cheaper, but they still fill the context window.

**Where the time goes.** Two of the tasks decide most of it. When something covers the target, or the target is gone, Vixi
says so at once, while the others by default wait for about five seconds in case it comes free. (For the redrawn list, Playwright MCP
answers at once too.) Without those two tasks the totals are 3.7 s, 4.7 s and 3.9 s.

### Method

- **No model takes part.** A script makes the calls an agent would make, so the numbers describe the tools and not one
  model's luck. A real agent makes more calls than this with any of them.
- **Each server uses the shortest route we found for it**, with what it does best: `browser_fill_form` and
  `browser_find` for Playwright MCP; `fill_form`, `evaluate_script` and `wait_for` for Chrome DevTools
  MCP; `chrome_batch` and `find` for Vixi. If you know a shorter one, please open an issue.
- **Only handles from the server's own earlier results are used**, as a model would have to.
- **The page decides whether a task is done**, not the server's answer.
- Median of 3 runs, one Apple Silicon Mac, pages served from `localhost` ([`bench/pages/`](../bench/pages)).
- **We wrote both the tasks and one of the tools.** The tasks are the everyday things that go wrong on real sites, but the
  choice is ours. The script is short; add your own.

## Reading public pages

The same five public pages, signed out, after the same 2.5 s to settle. "Default" is what each tool returns when an agent
just asks for the page.

| Page | Vixi default (compact) | Vixi full text | Playwright `browser_snapshot` | DevTools `take_snapshot` |
| --- | ---: | ---: | ---: | ---: |
| en.wikipedia.org/wiki/Web_browser | 6,052 † | 18,855 | 35,035 | 34,718 |
| news.ycombinator.com | 4,809 | 5,821 | 12,331 | 8,768 |
| github.com/microsoft/playwright-mcp | 6,981 † | 8,625 | 22,708 | 29,959 |
| developer.mozilla.org (`<form>` reference) | 6,460 † | 16,435 | 41,520 | 22,666 |
| www.bbc.com/news | 3,528 | 3,780 | 12,517 | 10,507 |
| **Total** | 27,830 | 53,516 | 124,111 | 106,618 |

† Vixi's default output reached its 20,000-character cap. The result says `truncated: true`, and the agent can read one part
(`ref`, `selector`) or raise `max_chars`. The other tools have no cap, so compare them with "full text"
(`interactiveOnly: false`), which has all the text of the page and leaves out nodes that only do layout.

Public pages change, so these numbers drift.

## Single actions

Open a local form, read it, type a name, click a button; median of 3 runs.

| | Open | Snapshot | Type | Click | Tokens for all four results |
| --- | ---: | ---: | ---: | ---: | ---: |
| Vixi for Chrome | 46 ms | 14 ms | 6 ms | 390 ms | 162 |
| Playwright MCP | 19 ms | 3 ms | 12 ms | 547 ms | 629 |

Most of a click is deliberate waiting in both tools, for the page to settle and for a tab that the click might open. Between
the steps of a `chrome_batch` Vixi leaves most of that out ([when it waits](ARCHITECTURE.md#batches-when-to-wait)).

## The tools themselves

| | Vixi for Chrome 1.2.2 | Playwright MCP 0.0.88 | Chrome DevTools MCP 1.17.0 | Browser MCP 2.5.0 |
| --- | --- | --- | --- | --- |
| Browser it drives | Your running Chrome profile, through an extension | A browser it launches; or your Chrome with `--extension` / `--cdp-endpoint` | A Chrome it launches; or your Chrome with `--autoConnect` (Chrome 144+, remote debugging turned on) | Your browser, through an extension |
| Where agent tabs live | Background tabs in one of your windows, in a red "Vixi" group | Pages it opens | Pages it opens | Not measured |
| Tools in `tools/list` | 19 | 25 | 38 | 1 (`browser`, one multiplexed tool) |
| Tool-list tokens, every request | 3,565 | 4,073 | 7,934 | 392 |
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
