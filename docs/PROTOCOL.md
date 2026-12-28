# Wire protocol

The 19 `chrome_*` MCP tools are the same for Chromium, Firefox and Zen. The MCP server turns them into `browser.*`
commands for the paired extension.

- **MCP client → `cli.mjs`:** newline-delimited JSON-RPC 2.0 over stdio, one process per session. MCP versions
  `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05`.
- **`cli.mjs` → daemon:** loopback HTTP with a per-session `sessionId`. The stdio process reads uploads and validates
  arguments. The detached daemon (`cli.mjs serve`) owns the port (default `19989`) and tracks each session's current tab
  per browser.
- **Daemon ↔ extension:** one authenticated WebSocket per paired browser.

`VIXI_CHROME_HOME` (default `~/.vixi/chrome-extension`, mode `0700`) holds token hashes in `tokens.json`, the identity
key in `server-key.pem`, and `{ pid, port, token, version }` for clients in `bridge.json` (mode `0600`). The token in
`bridge.json` is a bearer token for local clients, separate from the device token each browser gets at pairing.

## Loopback HTTP (`127.0.0.1:<port>`)

The daemon sends no CORS headers and checks every request:

- **`Host`** must be `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>`, or the answer is `421`.
- **`Content-Type`** of a POST must be `application/json`, or `415`.
- **`Origin`** of a POST or WebSocket upgrade must be absent or a bare `chrome-extension://`, `moz-extension://` or
  `safari-web-extension://` origin, with an ID and no path or credentials. A POST from elsewhere gets `403`.

| Route                              | Caller         | Contract                                                                                                                                                                                                                            |
| ---------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /pair?code=…`                 | User's browser | HTML pairing page (`CSP`, `X-Frame-Options: DENY`). Emits `<meta name="vixi-browser-pair">` only while `code` is valid and unspent                                                                                                  |
| `POST /api/browser-extension/pair` | Extension      | `{ code, label, browser, extensionVersion }` → `{ deviceId, token, serverKey }`. Codes last 10 minutes or one use. Ten invalid guesses cancel all open codes                                                                        |
| `GET /health`                      | Health probe   | `{ ok: true, online: boolean }`                                                                                                                                                                                                     |
| `POST /mcp-rpc`                    | `cli.mjs`      | `Authorization: Bearer <bridge.json token>`. `{ name, arguments, sessionId? }` → `{ ok: true, result }` or `{ ok: false, error }`. Closing the connection early cancels pending work. Admin methods: `vixi.shutdown`, `vixi.unpair`. `vixi.views` answers a session's [live preview](PREVIEW.md) |

`serverKey` is the ECDSA P-256 public JWK (`{ kty: "EC", crv: "P-256", x, y }`) of `server-key.pem`.

## WebSocket (`/ws/browser-extension`)

### Challenge and response (`vixi-browser-2`)

1. The extension connects with `Sec-WebSocket-Protocol: vixi-browser-2, n.<nonce>`. The nonce is 24 random bytes in
   base64url.
2. The daemon sends `{"jsonrpc":"2.0","method":"auth.hello","params":{"sig":"..."}}`. The signature covers the UTF-8
   string `vixi-chrome server hello <nonce> port <port>`, with the port it really listens on. It is ECDSA P-256 with
   SHA-256, in base64url over the 64-byte IEEE P1363 form (`r || s`).
3. The extension verifies it against the key pinned at pairing and the port it connected to. Only then does it send
   `auth.login` with `{ token }`. The device token never travels in a URL or header.
4. The daemon replies `{ ok: true }`. The extension sends `node.register`, then its tab list.

### JSON-RPC 2.0 frames

| Method          | Direction    | Params / Result                                                                                                                                                      |
| --------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node.register` | Ext → Daemon | `{ deviceId, label, browser, extensionVersion, tools }` → `{ ok: true }`. `tools` lists what is implemented; some need a debugger and can still return `not_allowed` |
| `node.ping`     | Both         | `{}` → `{ ok: true }`. The extension pings every 20 s. Two intervals without inbound traffic close the socket with `4900`                                            |
| `tabs.update`   | Ext → Daemon | Notification `{ run, tabs: [{ tabId, title, url, active, agent?, work?, bounds? }] }`, debounced 300 ms, URLs redacted. `run` is new each time the browser starts, when tab IDs begin again. `work` is `on`, `held` or `private` in tabs Vixi uses, `bounds` where the front tab of a window is on the screen                                                                    |
| `tool.invoke`   | Daemon → Ext | `{ call_id, tool, args, timeout_s, session? }` → `{ call_id, ok, result, truncated }`. A duplicate ID joins the running call or reuses a cached result (up to 32, for 120 s). `session` tells the agents apart. Without it no [unused tab](ARCHITECTURE.md#the-workspace-sharing-a-browser-with-its-user) is closed   |
| `tool.enter`    | Ext → Daemon | Notification `{ call_id, tab, step }`: a step of a batch starts, after the first, so that the live preview goes there too                                                             |
| `tool.cancel`   | Daemon → Ext | Notification `{ call_id }`: aborts that call                                                                                                                         |
| `node.unpair`   | Ext → Daemon | `{}` → `{ ok: true }`: revokes the device token at once                                                                                                              |

**Limits.** The extension queues messages at 40 per second. A tool reply over 8,000,000 UTF-8 bytes becomes a `too_large`
error: the call has run, only its answer is lost. The daemon accepts WebSocket messages up to 16 MiB and `/mcp-rpc` bodies up to 80 MiB, which fits
[50 MiB of uploads](../SECURITY.md#uploads) in base64.

### Close codes

| Code           | Meaning                                                                                                                                |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `4401`, `4403` | Unauthorized or revoked. The extension forgets its pairing only if the server had passed `auth.hello`, so an impostor cannot unpair it |
| `4409`         | Replaced by a newer connection from the same `deviceId`. Stops auto-reconnect                                                          |
| `4900`         | Heartbeat timeout (half-open connection) or failed `auth.login`                                                                        |
| `4901`         | `auth.hello` failed verification against the pinned key, or did not arrive within 10 s                                                 |

## Naming an element

- **`ref`**, from an outline or an earlier answer: `e12`, or `f3:e12` for element 12 of frame 3.
- **`selector`**: the first match for a CSS selector.
- **`name`**: whole words on the element, its label or its placeholder. `role` narrows it down (`button`, `link`,
  `textbox`), and `near` takes whole words in the same row, entry or card, or in the heading over it.
- **`x`, `y`**: a point of the viewport, in CSS pixels.

By default, actions [wait for their target](ARCHITECTURE.md#when-to-wait).

`browser.fill` takes `fields: [{ name | ref | selector, near?, value }]`. For several options, MCP callers pass
`values`, which becomes an array in `value` on the wire. Ordinary field errors are reported together with the fields
already filled; `outcome_unknown` stops the fill at once.

## Action results

An action returns what it did, plus any of these that apply:

- `matched`: the name matched only in part.
- `checked`: the state of a checkbox, switch or radio button after a click, with a `note` if the click did not change
  it.
- `value`: the field holds something other than what was typed, because of a mask, a length limit or a refusal. A select
  whose page puts the old value back is an error.
- `appeared`: a dialog, alert or message that came up.
- `failed_requests` (such as `POST /orders 422`, only with a debugger) and `still_loading`.
- `new_tabs`, `dialog_open`, and `user_activity` if the user did something in the tab since the last call.

## Live preview

- `browser.look` takes `{ tab, hash?, sharp?, ms, px? }` and answers when the tab no longer looks like the picture with that
  `hash`, at the latest after `ms`: `{ state: "live", hash, sharp, mime?, data?, width?, doing? }`, `{ state }` with `held`,
  `private` or `busy`, or `{ state: "gone", isClosed: true }` of a tab that has been closed. Extensions before 1.5.1 also say
  `gone`, without `isClosed`, of a tab that Vixi has only let go of. Without `data` the picture has not changed. `doing` is what Vixi's cursor or bar says of this
  session's work there, such as "Clicking Tea". Only browsers with a debugger offer it.
- `browser.show` brings `{ tab }` to the front.

## Batches

`browser.batch` takes `steps: [{ tool, args }]` (1–50), `continueOnError`, `snapshot` and `interactiveOnly`. The MCP
server validates every step's top-level arguments before dispatch. The extension returns
`{ ok, results, tab?, snapshot? }` with one entry per attempted step, errors included. The server shortens the results
and appends screenshots after the text, in step order.

The first failed step ends the batch unless `continueOnError` is set. `user_stopped`, `user_took_over` and
`outcome_unknown` always end it, and suppress the final snapshot. Earlier steps are not rolled back.

## Browser capabilities

|                                                                                      | Chromium with debugger | Chromium without | Firefox, Zen                             |
| ------------------------------------------------------------------------------------ | ---------------------- | ---------------- | ---------------------------------------- |
| Clicks, typing, drags                                                                | Trusted input          | Synthetic DOM    | Synthetic DOM                            |
| `chrome_evaluate`, `chrome_mouse`, `chrome_draw`, `chrome_dialog`, `chrome_devtools` | Yes                    | `not_allowed`    | `not_allowed`                            |
| `chrome_wait` with `network_idle: true`                                              | Yes                    | `not_allowed`    | `not_allowed`                            |
| `chrome_screenshot`                                                                  | Yes                    | `not_allowed`    | Viewport                                 |
| `fullPage` (`full_page` on the wire)                                                 | Yes                    | `not_allowed`    | Viewport and a `note`, without scrolling |

## Error codes

A failed `tool.invoke` returns `ok: false` and `result: { error: { code, message } }`.

**From the page or browser**

| Code                               | Meaning                                                                                                                                                                                            |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid`                          | Bad argument, script exception or oversized reply                                                                                                                                                  |
| `no_element`                       | The `ref` is gone (fails at once), or no name or selector matched in 2 s, up to 5 s on a busy page. A failed name may come with up to three close ones                                             |
| `ambiguous`                        | Several elements have the name. Lists up to six candidates by `ref` and surroundings: pass a `ref`, or `near`                                                                                      |
| `hidden`                           | On the page but not shown, or still moving                                                                                                                                                         |
| `disabled`                         | The element or option stayed switched off for the wait                                                                                                                                             |
| `covered`                          | Something stayed on top for 1 s on a settled page, longer on a busy one. `force: true` acts anyway                                                                                                 |
| `missed`                           | The page moved at the last moment and the click landed on something else                                                                                                                           |
| `page_busy`                        | The page has not responded and may still be loading                                                                                                                                                |
| `dialog_open`                      | An alert, confirmation or prompt blocks the page: answer it with `chrome_dialog`                                                                                                                   |
| `page_load_failed` / `unreachable` | The browser reports a failed load, such as a refused connection                                                                                                                                    |
| `tabs_locked`                      | Chrome refused the tab operation for 10 s while the user dragged a tab                                                                                                                             |
| `restricted_url`                   | Protected address, such as `chrome://`, `about:`, `file:` or an extension store                                                                                                                    |
| `blocked_url`                      | Refused by Vixi: its own daemon, cloud metadata or a link-local address                                                                                                                            |
| `not_allowed`                      | The tool is disabled, the step is forbidden in a batch, or the browser API is unavailable                                                                                                          |
| `outcome_unknown`                  | The debugger or tab was lost after debugger input started, or the URL changed during a Gecko capture. A scripted action can return `invalid` or `no_tab` instead. Look at the page before retrying |
| `paused`                           | The user paused Vixi in the toolbar popup                                                                                                                                                          |
| `user_stopped`, `user_took_over`   | The user pressed **Stop** or **Take over** on the tab                                                                                                                                              |

**From routing and the connection**

| Code                       | Meaning                                                                                                                                                  |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unknown_tool`             | The extension does not have this `browser.*` tool                                                                                                        |
| `no_tab`                   | The tab does not exist, or none was given and the session has no current tab                                                                             |
| `tab_expired`              | Vixi closed the [unused tab](ARCHITECTURE.md#the-workspace-sharing-a-browser-with-its-user) by itself. Says its address. The next call has to name a tab |
| `timeout` / `cancelled`    | The deadline passed, or the client sent `notifications/cancelled`                                                                                        |
| `disconnected` / `offline` | The browser's socket closed during the call, or the browser is not connected                                                                             |
