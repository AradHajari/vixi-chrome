# Vixi for Chrome compared with other browser MCP servers

Measured on 2026-12-21 with the scripts in [`bench/`](../bench) (raw results in [`bench/results/`](../bench/results)).
Rerun them with `npm run bench:schema` and `npm run bench:pages`. Competitor versions are pinned in the scripts.

| | Vixi for Chrome 1.0.0 | Playwright MCP 0.0.88 | Chrome DevTools MCP 1.17.0 | Browser MCP 2.5.0 |
| --- | --- | --- | --- | --- |
| Browser it drives | Your running Chrome profile, through an extension | A browser it launches; or your Chrome with `--extension` / `--cdp-endpoint` | A Chrome it launches; or your Chrome with `--autoConnect` (Chrome 144+, remote debugging turned on) | Your browser, through an extension |
| Where agent tabs live | Background tabs in your window, red "Vixi" group | Pages it opens | Pages it opens | Not measured |
| Tools in `tools/list` | 19 | 25 | 38 | 1 (`browser`, one multiplexed tool) |
| Tool-list tokens, every request | 3,297 | 4,073 | 7,934 | 392 |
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
| en.wikipedia.org/wiki/Web_browser | 6,144 † | 19,553 | 35,035 | 35,518 |
| news.ycombinator.com | 4,911 | 5,922 | 12,437 | 8,870 |
| github.com/microsoft/playwright-mcp | 7,143 † | 9,135 | 23,098 | 30,559 |
| developer.mozilla.org (`<form>` reference) | 6,208 † | 18,277 | 41,519 | 22,662 |
| www.bbc.com/news | 3,823 | 4,084 | 13,484 | 11,275 |

† Vixi's default output reached its 20,000-character cap; the result says `truncated: true` and the agent can scope
the read (`ref`, `selector`) or raise `max_chars`. The other tools have no cap, so on those pages they return
everything and Vixi returns the first part. Even uncapped (`interactiveOnly: false`), Vixi's reads are smaller on all
five pages, partly because its outline drops layout-only nodes.

## Action speed and tokens

Open a local form, read it, type a name, click a button; median of 3 runs on the same machine (Apple Silicon, headless).

| | Open | Snapshot | Type | Click | Tokens for all four results |
| --- | ---: | ---: | ---: | ---: | ---: |
| Vixi for Chrome | 40 ms | 17 ms | 7 ms | 703 ms | 174 |
| Playwright MCP | 19 ms | 2 ms | 12 ms | 539 ms | 601 |

Most of a click is deliberate waiting in both tools: Vixi waits for the page to settle (350 ms) and for a tab the click
might open (300 ms) so it can report it. Playwright is faster per call; Vixi's results are smaller because it does
not attach a page snapshot to every action.

## What Vixi adds

- **Works in your signed-in session without restarting Chrome** or turning on remote debugging; tabs stay in the
  background of your window, never selected on your screen.
- **Agent-friendly reads:** compact outline with refs by default, readable-text and "find" reads, scoped snapshots,
  iframes stitched in.
- **Background-tab input:** trusted clicks, typing, drags and screenshots in tabs you are not looking at (CDP focus
  emulation keeps them rendering).
- **Hand-off to the human** for sign-ins, 2FA, CAPTCHAs and payments, with the real hostname shown.
- **Multi-agent:** several MCP clients share one paired browser; calls cancel cleanly (`notifications/cancelled`).

## Where others are ahead

- **Chrome DevTools MCP** has performance tracing, Lighthouse, heap snapshots, CSS inspection and emulation. Use it for
  performance work.
- **Playwright MCP** runs in CI and headless out of the box, supports other browsers, and its per-call latency is
  lower.
- **Browser MCP** costs the fewest tokens per request for its tool list (one multiplexed tool).

## Security review

Before release the code was audited by the author and independently by a second model (Gemini). Every finding below
was fixed with a test that fails without the fix. Commit history has the details.

| Area | Before | Now |
| --- | --- | --- |
| Port squatting | Token sent in the WebSocket header to whatever held the port | Server signs a nonce with a key pinned at pairing; token sent only after; legacy login removed |
| Local web pages | Bridge answered any `Host` with `Access-Control-Allow-Origin: *` | Loopback hosts only, no CORS, web origins refused, JSON-only POSTs |
| Drive-by pairing | Any site could pop the pairing prompt; any `/pair?code=` was offered | Content script on loopback pages only; only live codes offered; never moves a paired browser |
| Uploads | `chrome_act upload` read any absolute path (`~/.ssh/…`) | Allowed folders only, no dotfiles, symlinks resolved, size limits, home and `/` never a root |
| Hidden tools | `chrome_act kind` and `chrome_batch` reached any internal tool | Schema enums enforced; batches are an allowlist of plain steps |
| Wrong tab | Omitting `tab` acted on your active tab; `close` without a tab closed it | Defaults to the agent's own tab; required arguments enforced |
| Tab hijack | A tab you opened during an agent's click was taken over | Adopted only one-for-one with the agent tab's own `window.open` |
| Secrets in context | Full URLs with OAuth codes and signatures; card and OTP fields printed | URLs redacted everywhere; secret fields masked |
| Evaluate guard | A hoisted `function RegExp(){}` bypassed the origin guard | Regex literal |
| Loopback aliases | Own server reachable as `127.x`, `[::1]`, `0.0.0.0`, `[::ffff:7f00:1]` | All blocked |
| Reconnects | A failed handshake left the extension waiting forever | Settles and retries |
| Server key | Two first starts could both write it; read errors rotated it | Created once, never overwritten |
| Daemon | Inherited the agent's whole environment | Minimal environment, 0700 home, exclusive temp files |

## Staying out of the user's way

Found by using Vixi on real work (Word, Jira) in a signed-in browser, each fixed and checked in a real browser:

| Problem | Cause | Now |
| --- | --- | --- |
| A new Chrome window per task | `chrome_open` made its own window | Background tab in the user's last-focused window, in the red Vixi group |
| Heavy pages flashed dark after each action | The indicator was removed and rebuilt (blur layer, entrance animation) around every screenshot | Hidden with `visibility` only; no backdrop blur, no endless animation |
| The page flashed on each screenshot of the tab the user was watching | A clipped capture makes Chrome draw the page at another size for a frame (half size on a Retina screen) | What is on screen is captured as is and cropped in the extension; an end-to-end test watches the drawn frames |
| Pages resized during screenshots | `captureBeyondViewport` was on for every element or full-page shot | Only when the picture reaches past the screen (end-to-end test counts resizes) |
| Every tab jumped when the debugging bar came and went | The debugger let go of Vixi's tabs while the model was thinking | Stays attached until the agent has been quiet for 10 minutes or closes its tabs |
| A tab group could land in the user's window | A new group was made in the last-focused window, pulling the agent's tabs into view | Made in the agent's tabs' own window |
| Some steps showed nothing on screen | Console, network, storage, emulation and dialog had no label for 4 s | Every step says what it is doing |

## Method notes and limits

- Public pages change; numbers will drift. The scripts and pins are there so anyone can rerun them.
- Vixi ran in Playwright's Chromium with the extension loaded; in your own Chrome signed-in pages are usually larger.
- Speed was measured on loopback with a tiny page; real sites add their own load times to every tool equally.
