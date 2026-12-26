# Wire Protocol

Specification of the local HTTP, WebSocket, and JSON-RPC 2.0 protocols between MCP clients, the `vixi-chrome` daemon,
and the Chrome extension.

## Components

- **`cli.mjs` (stdio shim):** one process per MCP client. Speaks MCP over newline-delimited stdio (`2025-11-25`,
  `2025-06-18`, `2025-03-26`, `2024-11-05`), executes client-local preparation (such as reading upload files within the
  caller's allowed roots), and forwards `chrome_*` calls to the daemon over loopback HTTP with its own `sessionId`.
- **Daemon (`cli.mjs serve`):** one detached process per machine. Owns the loopback port (default `19989`), paired
  device hashes (`tokens.json`), server identity key (`server-key.pem`), per-session default-tab state, and live
  extension WebSocket(s) under `VIXI_CHROME_HOME` (default `~/.vixi/chrome-extension`, mode `0700`). Writes
  `bridge.json` (mode `0600`) containing `{ pid, port, token, version }`.
- **Extension:** Manifest V3 service worker maintaining one authenticated WebSocket to the daemon and executing
  `browser.*` commands through `Workspace`, `CdpManager`, and `page/agent.js`.

## Loopback HTTP (`127.0.0.1:<port>`)

All routes enforce:
- `Host` must be `127.0.0.1:<port>`, `localhost:<port>`, or `[::1]:<port>` (otherwise `421`, preventing DNS rebinding).
- No CORS headers are emitted.
- `POST` requests require `Origin` absent or a browser extension origin (`chrome-extension://…`, `moz-extension://…`, or
  `safari-web-extension://…`) (otherwise `403`) and `Content-Type: application/json` (otherwise `415`).

| Route | Caller | Contract |
| --- | --- | --- |
| `GET /pair?code=…` | User browser | HTML pairing page (`CSP`, `X-Frame-Options: DENY`). Emits `<meta name="vixi-browser-pair">` only if `code` is currently valid and unspent. |
| `POST /api/browser-extension/pair` | Extension | `{ code, label, browser, extensionVersion }` → `{ deviceId, token, serverKey }`. Spends the one-time code; 10 wrong guesses burn all open codes. |
| `GET /health` | Local health probe | `{ ok: true, online: boolean }`. |
| `POST /mcp-rpc` | `cli.mjs` shim | Header `Authorization: Bearer <bridge.json token>`. Body `{ name, arguments, sessionId? }` → `{ ok: true, result }` or `{ ok: false, error }`. Closing the HTTP request aborts the forwarded call and sends `tool.cancel` to the extension. Internal admin methods: `vixi.shutdown`, `vixi.unpair`. |

`serverKey` is the ECDSA P-256 public JWK (`{ kty: "EC", crv: "P-256", x, y }`) of `server-key.pem`.

## WebSocket (`/ws/browser-extension`)

Upgrades enforce the same `Host` allowlist and `Origin` restriction (non-browser or a bare `chrome-extension://`,
`moz-extension://`, or `safari-web-extension://` origin).

### Challenge-Response Handshake (`vixi-browser-2`)

```
Extension                                              Daemon (port P)
   │ ── Upgrade: Sec-WebSocket-Protocol: vixi-browser-2, n.<nonce> ─▶ │
   │ ◀── {"jsonrpc":"2.0","method":"auth.hello","params":{"sig"}} ── │
   │   verify ECDSA-P256-SHA256(pinnedKey,                           │
   │     "vixi-chrome server hello <nonce> port <P>", sig)           │
   │ ── {"jsonrpc":"2.0","id":"b1","method":"auth.login",            │
   │     "params":{"token":"..."}} ────────────────────────────────▶ │
   │ ◀── {"jsonrpc":"2.0","id":"b1","result":{"ok":true}} ────────── │
   │ ── {"jsonrpc":"2.0","id":"b2","method":"node.register", ...} ─▶ │
```

Security invariants:
1. The device token is **never** sent in URLs, headers, or prior to verifying `auth.hello`.
2. `sig` is base64url-encoded IEEE P1363 (`r || s`, 64 bytes) ECDSA P-256 / SHA-256 over the UTF-8 string
   `vixi-chrome server hello <nonce> port <port>`. Binding the listening port blocks cross-port relay attacks.
3. Any WebSocket close code received before `auth.hello` verifies is treated as untrusted and never revokes a stored
   pairing.

### JSON-RPC 2.0 Frames

Text frames only. Extension outbound traffic is rate-limited to `40 msg/s` and capped at `8,000,000` UTF-8 bytes per
frame (a longer tool result is replaced with an `invalid` error; screenshots are scaled down to fit). The daemon accepts frames of
up to `16 MiB`, and `POST /mcp-rpc` bodies of up to `80 MiB` (files to upload: at most 10, together 50 MiB, base64-encoded).

| Method | Direction | Params / Result |
| --- | --- | --- |
| `node.register` | Ext → Daemon | `{ deviceId, label, browser, extensionVersion, tools }` → `{ ok: true }` |
| `node.ping` | Bidirectional | `{}` → `{ ok: true }`. Extension pings every 20 s; two missed pongs close with `4900`. |
| `tabs.update` | Ext → Daemon | Notification `{ tabs: [{ tabId, title, url, active, agent? }] }` (debounced 300 ms, URLs redacted). |
| `tool.invoke` | Daemon → Ext | `{ call_id, tool, args, timeout_s }` → `{ call_id, ok, result, truncated }`. Deduplicated by `call_id` (120 s TTL). |
| `tool.cancel` | Daemon → Ext | Notification `{ call_id }`: aborts the in-flight `AbortController` for `call_id`. |
| `node.unpair` | Ext → Daemon | `{}` → `{ ok: true }`: daemon revokes the device token immediately. |

### Error Codes

When `ok: false`, `result` is `{ error: { code, message } }`:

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
| `page_busy` | The page does not answer; it may still be loading |
| `dialog_open` | An open `alert`/`confirm`/`prompt` blocks the renderer; handle via `chrome_dialog` |
| `page_load_failed` / `unreachable` | Chrome error page (DNS failure, refused connection, offline) |
| `tabs_locked` | The user has been dragging a tab for 10 s, and Chrome changes no tabs until they let go. Nothing was done |
| `restricted_url` | Browser-protected scheme or Web Store page (`chrome://`, `file://`, etc.) |
| `blocked_url` | Extension policy refusal (paired daemon origin or cloud metadata / link-local address) |
| `not_allowed` | Turned off in the options (page scripts), or it needs the debugger while that is detached or unavailable on this browser (Firefox/Zen); the message says why |
| `outcome_unknown` | The debugger disconnected or the tab closed after an action began sending input. Never replayed automatically; ends a batch (`continueOnError` or not) — inspect the page before retrying |
| `paused` | User paused Vixi in the extension toolbar popup |
| `user_stopped` | The user pressed **Stop** on the tab. Ends a batch, `continueOnError` or not |
| `user_took_over` | The user pressed **Take over** on the tab. Ends a batch too |
| `timeout` / `cancelled` | Per-call deadline elapsed or client sent `notifications/cancelled` |
| `disconnected` / `offline` | Browser socket closed mid-call or browser is not connected |

### WebSocket Close Codes

| Code | Meaning |
| --- | --- |
| `4401`, `4403` | Unauthorized or revoked (forgets stored pairing only if the server previously passed `auth.hello`) |
| `4409` | Replaced by a newer connection from the same `deviceId` (stops auto-reconnect) |
| `4900` | Heartbeat timeout (half-open connection) or `auth.login` failure |
| `4901` | Server failed `auth.hello` signature verification against the pinned P-256 key |

## Naming an element

`browser.*` tools that act on an element take one of these. All but a point wait until the element is ready.

| Field | Meaning |
| --- | --- |
| `ref` | From an outline or an earlier answer: `e12`, or `f3:e12` for element 12 of frame 3 |
| `selector` | A CSS selector; the first match |
| `name` | The words on the element, its label or its placeholder, as whole words. `role` narrows it down (`button`, `link`, `textbox`) |
| `near` | With `name`: whole words in the same row, entry or card, or in the heading over it |
| `x`, `y` | A point of the viewport, in CSS pixels |

An action answers with what it did, and with what is worth knowing beyond that: `matched` (it took a partial match), `checked`,
`value` (the field holds something else than what was typed), `note`, `appeared` (dialogs and messages), `failed_requests` and
`still_loading`, `new_tabs`, `dialog_open`, `user_activity`.

`browser.fill` takes `fields: [{ name | ref | selector, near?, value }]`, where `value` is a text, or a list for a control that
takes several. It fills every field it can. If some fail, the error names them, with the reason, and those that were filled.

## Batches

`browser.batch` takes `steps: [{ tool, args }]` (at most 50), `continueOnError`, `snapshot` and `interactiveOnly`. The server
checks the arguments of every step against the schema of the tool it stands for before it sends anything. The extension
answers with one result per step; the server shortens them for the model. Pictures of `screenshot` steps come after the
text, in the order of the steps.
