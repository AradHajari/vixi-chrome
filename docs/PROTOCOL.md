# Wire protocol

The same 19 `chrome_*` MCP tools serve Chromium, Firefox and Zen. The MCP server translates calls into `browser.*`
commands for the paired extension. Registration lists the commands the extension implements. Some require a debugger
and can still return `not_allowed` at runtime.

## Components

- **MCP client → `cli.mjs`.** Each session starts a process that speaks newline-delimited JSON-RPC 2.0 over stdio.
  Supported MCP versions are `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05`.
- **`cli.mjs` → daemon.** The stdio process reads uploads on its own host, validates arguments and forwards calls
  over loopback HTTP with a per-session `sessionId`. The detached daemon (`cli.mjs serve`) owns the port (default
  `19989`) and tracks the current tab per session and browser.
- **Daemon ↔ extension.** Each paired extension maintains one authenticated WebSocket. A Chromium service worker
  or a Firefox/Zen event page dispatches commands to the workspace, page scripts and available browser APIs.

The daemon stores token hashes in `tokens.json` and its identity key in `server-key.pem` under `VIXI_CHROME_HOME`
(default `~/.vixi/chrome-extension`, mode `0700`). Clients read `{ pid, port, token, version }` from `bridge.json`
(mode `0600`). Its bearer token is distinct from each browser's device token.

## Loopback HTTP (`127.0.0.1:<port>`)

The daemon sends no CORS headers. All routes require a `Host` of `127.0.0.1:<port>`, `localhost:<port>` or
`[::1]:<port>` (otherwise `421`). POST requests require `Content-Type: application/json` (otherwise `415`). For POSTs and WebSocket upgrades,
`Origin` must be absent or a bare extension origin with the `chrome-extension`, `moz-extension` or
`safari-web-extension` scheme. Other origins receive `403` on POST.

| Route | Caller | Contract |
| --- | --- | --- |
| `GET /pair?code=…` | User browser | HTML pairing page (`CSP`, `X-Frame-Options: DENY`). Emits `<meta name="vixi-browser-pair">` only if `code` is currently valid and unspent. |
| `POST /api/browser-extension/pair` | Extension | `{ code, label, browser, extensionVersion }` → `{ deviceId, token, serverKey }`. Codes expire after 10 minutes or one use. Ten wrong guesses invalidate all open codes. |
| `GET /health` | Local health probe | `{ ok: true, online: boolean }`. |
| `POST /mcp-rpc` | `cli.mjs` shim | Header `Authorization: Bearer <bridge.json token>`. Body `{ name, arguments, sessionId? }` → `{ ok: true, result }` or `{ ok: false, error }`. Closing the connection early cancels pending work. Admin methods are `vixi.shutdown` and `vixi.unpair`. |

`serverKey` is the ECDSA P-256 public JWK (`{ kty: "EC", crv: "P-256", x, y }`) of `server-key.pem`.

## WebSocket (`/ws/browser-extension`)

### Challenge and response (`vixi-browser-2`)

1. The extension opens the socket with `Sec-WebSocket-Protocol: vixi-browser-2, n.<nonce>`. The nonce is 24 random
   bytes encoded as base64url.
2. The daemon sends `{"jsonrpc":"2.0","method":"auth.hello","params":{"sig":"..."}}`. The signature covers the
   UTF-8 string `vixi-chrome server hello <nonce> port <port>` with the daemon's actual listening port. It uses
   ECDSA P-256 with SHA-256, encoded as base64url over the 64-byte IEEE P1363 signature (`r || s`).
3. The extension verifies the signature against the public key pinned at pairing and the port it connected to.
   Only then does it send `auth.login` with `{ token }`. The device token never travels in a URL or header.
4. The daemon replies with `{ ok: true }`. The extension sends `node.register` followed by its tab list.

A close code received before verification cannot revoke a stored pairing.

### JSON-RPC 2.0 frames

Both sides send text frames. The extension queues outbound messages at 40 per second. If a tool reply exceeds
8,000,000 UTF-8 bytes, it sends an `invalid` error instead. The daemon accepts WebSocket messages up to 16 MiB
and `POST /mcp-rpc` bodies up to 80 MiB. Uploads are limited to 10 files and 50 MiB total before base64 encoding.

| Method | Direction | Params / Result |
| --- | --- | --- |
| `node.register` | Ext → Daemon | `{ deviceId, label, browser, extensionVersion, tools }` → `{ ok: true }` |
| `node.ping` | Bidirectional | `{}` → `{ ok: true }`. The extension pings every 20 s. Two consecutive intervals without inbound traffic trigger `4900`. |
| `tabs.update` | Ext → Daemon | Notification `{ tabs: [{ tabId, title, url, active, agent? }] }` (debounced 300 ms, URLs redacted). |
| `tool.invoke` | Daemon → Ext | `{ call_id, tool, args, timeout_s }` → `{ call_id, ok, result, truncated }`. Duplicate IDs join the running call or reuse a cached result (up to 32 results for 120 s). |
| `tool.cancel` | Daemon → Ext | Notification `{ call_id }`: aborts the in-flight `AbortController` for `call_id`. |
| `node.unpair` | Ext → Daemon | `{}` → `{ ok: true }`: daemon revokes the device token immediately. |

### Error codes

A failed `tool.invoke` returns `ok: false` and `result: { error: { code, message } }`. Batch step errors appear
in `results` on the step itself. The daemon can also report routing and connection failures before a tool replies.

| Code | Meaning |
| --- | --- |
| `invalid` | Bad argument, script exception, or oversized payload |
| `unknown_tool` | Extension does not expose the requested `browser.*` tool |
| `no_tab` | Target tab does not exist, or no tab was given and this session has no open tab |
| `no_element` | The `ref` is gone, or nothing has the name or matches the selector (tried for 2 s, up to 5 s while the page loads). Lists the closest names |
| `ambiguous` | Several elements have the name. Lists a `ref` for each and what is around it: pass one, or `near` |
| `hidden` | The element is on the page but not shown, or it does not stop moving |
| `disabled` | The element or option is switched off, and stayed so for the wait |
| `covered` | Something was on top of the target for 1 s (`force: true` acts anyway) |
| `missed` | The page moved at the last moment, and the click landed on something else |
| `page_busy` | The page has not responded and may still be loading |
| `dialog_open` | Use `chrome_dialog` to answer the alert, confirmation or prompt blocking the renderer |
| `page_load_failed` / `unreachable` | The browser reports a failed load, such as a refused connection |
| `tabs_locked` | Chrome refused the tab operation for 10 s while the user was dragging a tab |
| `restricted_url` | Protected address, such as `chrome://`, `about:`, `file:` or an extension store |
| `blocked_url` | Extension policy refusal (paired daemon origin or cloud metadata / link-local address) |
| `not_allowed` | A tool is disabled, a batch step is forbidden or the required browser API is unavailable |
| `outcome_unknown` | A committed debugger action lost its session or tab, or the URL changed during Gecko capture. Inspect the page before retrying |
| `paused` | User paused Vixi in the extension toolbar popup |
| `user_stopped` | The user pressed **Stop** on the tab. Ends a batch, `continueOnError` or not |
| `user_took_over` | The user pressed **Take over** on the tab. Ends a batch too |
| `timeout` / `cancelled` | Per-call deadline elapsed or client sent `notifications/cancelled` |
| `disconnected` / `offline` | Browser socket closed mid-call or browser is not connected |

### WebSocket close codes

| Code | Meaning |
| --- | --- |
| `4401`, `4403` | Unauthorized or revoked (forgets stored pairing only if the server previously passed `auth.hello`) |
| `4409` | Replaced by a newer connection from the same `deviceId` (stops auto-reconnect) |
| `4900` | Heartbeat timeout (half-open connection) or `auth.login` failure |
| `4901` | Server failed `auth.hello` signature verification against the pinned P-256 key |

## Browser capabilities

Firefox and Zen use synthetic DOM input for clicks, typing and drags. `chrome_evaluate`, `chrome_mouse`, `chrome_draw`,
`chrome_dialog`, `chrome_devtools` and `chrome_wait` with `network_idle: true` require the Chromium debugger.
Without it these operations return `not_allowed`.

`chrome_screenshot` maps `fullPage` to `browser.screenshot`'s `full_page`. Firefox and Zen use `tabs.captureTab(tabId)`.
A full-page request returns the current viewport with a `note` and leaves the scroll position unchanged. If the
known URLs before and after capture differ, the extension discards the image. It never uses `captureVisibleTab`.
Chromium without a debugger returns `not_allowed` for screenshots.

## Naming an element

`browser.*` tools that act on an element take one of these. By default, actions on named elements, refs and selectors wait for the target.

| Field | Meaning |
| --- | --- |
| `ref` | From an outline or an earlier answer: `e12`, or `f3:e12` for element 12 of frame 3 |
| `selector` | The first match for a CSS selector |
| `name` | The words on the element, its label or its placeholder, as whole words. `role` narrows it down (`button`, `link`, `textbox`) |
| `near` | With `name`: whole words in the same row, entry or card, or in the heading over it |
| `x`, `y` | A point of the viewport, in CSS pixels |

An action answers with what it did, and with what is worth knowing beyond that: `matched` (it took a partial match), `checked`,
`value` (the field holds something else than what was typed), `note`, `appeared` (dialogs and messages), `failed_requests` and
`still_loading`, `new_tabs`, `dialog_open`, `user_activity`.

`browser.fill` takes `fields: [{ name | ref | selector, near?, value }]`, where `value` is a string or a list for a
multi-select control. Ordinary field errors are collected and reported with the fields already filled. An
`outcome_unknown` stops the fill immediately. The server does not replay the action on another tab.

## Batches

`browser.batch` accepts `steps: [{ tool, args }]` (1–50 steps), `continueOnError`, `snapshot` and `interactiveOnly`.
The MCP server checks each step's top-level arguments against its tool schema before dispatch. The extension returns
`{ ok, results, tab?, snapshot? }` with one entry per attempted step. The server shortens the results and appends
screenshots after the text in step order.

By default the first failed step ends the batch. Even with `continueOnError: true`, `user_stopped`, `user_took_over`
and `outcome_unknown` stop the batch and suppress its final snapshot. Earlier steps are not rolled back.
