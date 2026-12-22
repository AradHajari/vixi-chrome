# Vixi for Chrome compared with other browser MCP servers

Measured on 2026-12-21 with the scripts in [`bench/`](../bench) (raw results in [`bench/results/`](../bench/results)).
Rerun them with `npm run bench:schema` and `npm run bench:pages`. Competitor versions are pinned in the scripts.

| | Vixi for Chrome 1.2.0 | Playwright MCP 0.0.88 | Chrome DevTools MCP 1.17.0 | Browser MCP 2.5.0 |
| --- | --- | --- | --- | --- |
| Browser it drives | Your running Chrome profile, through an extension | A browser it launches; or your Chrome with `--extension` / `--cdp-endpoint` | A Chrome it launches; or your Chrome with `--autoConnect` (Chrome 144+, remote debugging turned on) | Your browser, through an extension |
| Where agent tabs live | Background tabs in one of your windows, in a red "Vixi" group | Pages it opens | Pages it opens | Not measured |
| Tools in `tools/list` | 19 | 25 | 38 | 1 (`browser`, one multiplexed tool) |
| Tool-list tokens, every request | 3,565 | 4,073 | 7,934 | 392 |
| Tools with MCP annotations | 19 / 19 | 25 / 25 | 38 / 38 | 1 / 1 |
| Performance traces, Lighthouse, heap snapshots | No | No | Yes | No |

Tokens are counted with the public `o200k_base` tokenizer for every tool, so the numbers compare payload sizes, not any
one model's bill. Claude in Chrome is not listed: it is not a standalone MCP server and cannot be run by these scripts.

## Page reads

Each tool read the same five public pages in its **own fresh, signed-out headless Chromium** (Vixi through the built
extension, paired with its MCP server; nothing touched a real profile), after the same 2.5 s settle time. "Default" is
what each tool returns when an agent just asks for the page.

| Page | Vixi default (compact) | Vixi full text | Playwright `browser_snapshot` | DevTools `take_snapshot` |
| --- | ---: | ---: | ---: | ---: |
| en.wikipedia.org/wiki/Web_browser | 6,065 † | 19,304 | 35,035 | 34,718 |
| news.ycombinator.com | 4,824 | 5,836 | 12,346 | 8,783 |
| github.com/microsoft/playwright-mcp | 6,976 † | 8,605 | 23,272 | 29,958 |
| developer.mozilla.org (`<form>` reference) | 6,458 † | 16,382 | 41,524 | 22,639 |
| www.bbc.com/news | 3,498 | 3,764 | 12,624 | 10,535 |
| **Total** | 27,821 | 53,891 | 124,801 | 106,633 |

† Vixi's default output reached its 20,000-character cap; the result says `truncated: true` and the agent can scope
the read (`ref`, `selector`) or raise `max_chars`. The other tools have no cap, so on those pages they return
everything and Vixi returns the first part. Even uncapped (`interactiveOnly: false`), Vixi's reads are smaller on all
five pages, partly because its outline drops layout-only nodes.

## Action speed and tokens

Open a local form, read it, type a name, click a button; median of 3 runs on the same machine (Apple Silicon, headless).

| | Open | Snapshot | Type | Click | Tokens for all four results |
| --- | ---: | ---: | ---: | ---: | ---: |
| Vixi for Chrome | 47 ms | 19 ms | 8 ms | 413 ms | 162 |
| Playwright MCP | 37 ms | 4 ms | 21 ms | 541 ms | 629 |

Most of a click is deliberate waiting in both tools, for the page to settle and for a tab the click might open. Between the
steps of a `chrome_batch` Vixi leaves most of that out: 20 steps on the same form (click, select all, type, Tab) take about
0.5 s in a background tab. The other calls take a few milliseconds each, far less than a model's own thinking time. Vixi's results are smaller because it does
not attach a page snapshot to every action.

## What Vixi adds

- **Works in your signed-in session without restarting Chrome** or turning on remote debugging; tabs stay in the
  background of your window unless you ask to see one or it is handed to you.
- **Agent-friendly reads:** compact outline with refs by default, readable-text and "find" reads, scoped snapshots,
  iframes stitched in.
- **Background-tab input:** trusted clicks, typing, drags and screenshots in tabs you are not looking at (CDP focus
  emulation keeps them rendering).
- **Hand-off to the human** for sign-ins, 2FA, CAPTCHAs and payments, with the real hostname shown.
- **Multi-agent:** several MCP clients share one paired browser; calls cancel cleanly (`notifications/cancelled`).

## Where others are ahead

- **Chrome DevTools MCP** has performance tracing, Lighthouse, heap snapshots, CSS inspection and emulation. Use it for
  performance work.
- **Playwright MCP** runs in CI and headless out of the box, supports other browsers, and opens and reads pages a
  little faster.
- **Browser MCP** costs the fewest tokens per request for its tool list (one multiplexed tool).

## Method notes and limits

- Public pages change; numbers will drift. The scripts and pins are there so anyone can rerun them.
- Vixi ran in Playwright's Chromium with the extension loaded; in your own Chrome signed-in pages are usually larger.
- Speed was measured on loopback with a tiny page; real sites add their own load times to every tool equally.
