# Protocol

How the MCP server and the extension talk. You need this only to build another server for the extension, or another
client for the server. The source of truth is the code; this page names the parts and the rules they keep.

## Pieces

- **`cli.mjs`** (stdio): one per MCP client. Speaks MCP (protocol `2025-11-25`, older versions accepted) on stdin and
  stdout, and forwards `chrome_*` calls to the daemon over loopback HTTP.
- **Daemon** (`cli.mjs serve`): owns the loopback port (default `19989`), the paired devices and the server key, in
  `VIXI_CHROME_HOME` (default `~/.vixi/chrome-extension`, mode 0700). `bridge.json` there names its port, pid,
  version and a random secret.
- **Extension:** an MV3 service worker that keeps one WebSocket to the daemon and runs `browser.*` tools.

## HTTP (loopback only)

The daemon answers only `Host: 127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>` (no DNS rebinding) and sends
no CORS headers.

| Route | Who | What |
| --- | --- | --- |
| `GET /pair?code=…` | the user | The pairing page. It offers the code to the extension (a `<meta name="vixi-browser-pair">`) only while that code is open. |
| `POST /api/browser-extension/pair` | the extension | `{code, label, browser, extensionVersion}` → `{deviceId, token, serverKey}`. JSON only (415), never from a web origin (403). Ten wrong codes burn every open code. |
| `GET /health` | anyone local | `{ok, online}` |
| `POST /mcp-rpc` | `cli.mjs` | `Authorization: Bearer <secret from bridge.json>`; `{name, arguments}` → `{ok, result}` or `{ok:false, error}`. Closing the request cancels the call. |

`serverKey` is the public half (JWK, P-256) of the daemon's identity key, `server-key.pem`. The extension pins it.

## WebSocket `/ws/browser-extension`

Upgrades come only from an extension origin or a non-browser client.

### Handshake

1. The extension opens the socket with subprotocols `["vixi-browser-2", "n.<nonce>"]` (a fresh random nonce).
2. The server sends `{"method":"auth.hello","params":{"sig":…}}`: an ECDSA P-256 / SHA-256 signature, IEEE P1363,
   base64url, over the UTF-8 text `vixi-chrome server hello <nonce> port <port>`, where the port is
   the one the server listens on.
3. The extension checks it against the pinned key and the port it dialled. Only then does it send the request `auth.login {token}`; the
   server answers `{ok:true}` or closes with 4401.
4. The extension sends `node.register {deviceId, label, browser, extensionVersion, tools}`.

No token ever travels before step 3, so a process that takes the port learns no secret, and a signature relayed
from the real server on another port does not verify. A server without a key, or
a token in the subprotocol header, is refused by both ends. Close codes from a server that has not signed are ignored
(an impostor cannot revoke a pairing).

### Frames

JSON-RPC 2.0 text frames. The extension sends at most 40 a second, each at most 1 MB (UTF-8 bytes). The server accepts
frames up to 16 MiB and has no rate limit; its own `tool.invoke` frames stay under that, an upload's files (at most 10 MB
in all) travelling base64-encoded.

| Method | Direction | Meaning |
| --- | --- | --- |
| `node.register` | ext → server | The device and the tools it offers |
| `node.ping` | ext → server, every 20 s | Heartbeat; no answer closes the socket (4900) |
| `tabs.update` | ext → server | `{tabs: [{tabId, title, url, active, agent?}]}`, URLs already redacted |
| `tool.invoke` | server → ext | `{call_id, tool, args, timeout_s}` → `{call_id, ok, result, truncated}` |
| `tool.cancel` | server → ext | `{call_id}`: stop that call |
| `node.unpair` | ext → server | The user disconnected: the server forgets the device |

A failed tool returns `ok:false` with `result: {error: {code, message}}`. Codes: `invalid`, `unknown_tool`, `no_tab`,
`no_element`, `covered`, `dialog_open`, `page_load_failed`, `timeout`, `not_allowed`, `restricted_url`, `blocked_url`,
`paused`, `user_stopped`, `user_took_over`, `cancelled`, `unreachable`. The server adds `disconnected` when the
browser drops in the middle of a call. A result larger than one frame is replaced by an `invalid` error; a
high-resolution screenshot is scaled down to fit instead.

### Close codes

| Code | Meaning |
| --- | --- |
| 4401, 4403 | Unauthorized or revoked: the extension forgets its pairing (only if the server had signed) |
| 4409 | Replaced by a newer socket from the same device: the extension does not reconnect by itself |
| 4900 | No heartbeat answer, or the login failed |
| 4901 | The server could not prove the pinned key |
