# Architecture & Technical Design

Vixi for Chrome bridges any Model Context Protocol (MCP) coding agent to a user's **real, signed-in Chromium browser**
without launching a disposable profile, exposing remote debugging ports, or stealing window/tab focus.

This document explains the system topology, state machines, browser-engine edge cases, and security primitives in
detail.

---

## 1. System Topology

```
┌──────────────────┐  stdio (NDJSON)   ┌───────────────────────────────┐
│  MCP Client A    │◀─────────────────▶│ cli.mjs (session shim A)      │
│  (Claude, Codex) │                   │  • local upload root check    │
└──────────────────┘                   │  • unique sessionId           │
                                       └──────────────┬────────────────┘
┌──────────────────┐  stdio (NDJSON)   ┌──────────────┴────────────────┐
│  MCP Client B    │◀─────────────────▶│ cli.mjs (session shim B)      │
│  (Cursor, CLI)   │                   └──────────────┬────────────────┘
└──────────────────┘                                  │ POST /mcp-rpc (127.0.0.1)
                                                      │ Bearer <bridge.json secret>
                                                      ▼
                                       ┌───────────────────────────────┐
                                       │ cli.mjs serve (singleton)     │
                                       │  • owns loopback port 19989   │
                                       │  • P-256 identity key         │
                                       │  • per-session tab affinity   │
                                       │  • WebSocket bridge           │
                                       └──────────────┬────────────────┘
                                                      │ ws://127.0.0.1:19989/ws/browser-extension
                                                      │ vixi-browser-2 (ECDSA server-first auth)
                                                      ▼
                                       ┌───────────────────────────────┐
                                       │ Chrome Extension (MV3 SW)     │
                                       │  • BrowserNode + Connection   │
                                       │  • Dispatcher (call_id dedup) │
                                       │  • Workspace (tabs/focus/UI)  │
                                       │  • CdpManager (CDP 1.3)       │
                                       │  • Policy + Redaction         │
                                       └───────┬───────────────┬───────┘
                                               │               │
                        chrome.debugger (CDP)  │               │ chrome.scripting (ISOLATED)
                                               ▼               ▼
                                       ┌──────────────┐ ┌─────────────────────────┐
                                       │ Renderer /   │ │ Page Agent (agent.js)   │
                                       │ Input / Logs │ │  • semantic outline     │
                                       │ Focus Emul.  │ │  • WeakRef handles      │
                                       └──────────────┘ │  • iframe postMessage   │
                                                        │ Overlay (overlay.ts)    │
                                                        │  • closed Shadow DOM    │
                                                        └─────────────────────────┘
```

### Why a two-tier local server (`cli.mjs` shim + detached `serve` daemon)

MCP clients spawn one stdio server process per conversation and terminate it when the turn or editor closes. If that
short-lived process held the Chrome WebSocket directly, every session end would drop the browser offline and multiple
concurrent agents could not share one browser.

Instead:
1. Each MCP client launches `dist-mcp/cli.mjs` over stdio.
2. The shim checks `VIXI_CHROME_HOME/bridge.json` (mode `0600`) for a live daemon on the configured port. If none is
   running, it spawns a detached `cli.mjs serve` process with a **scrubbed environment** (`HOME`, `PATH`, temp, locale,
   and `VIXI_CHROME_*` only — never inheriting the coding agent's API keys or cloud credentials).
3. If an older daemon is running after an upgrade (`bridge.json.version !== VERSION`), the shim sends an authenticated
   `vixi.shutdown` RPC and replaces it transparently.
4. Client-local operations — notably `chrome_act(kind="upload")` file reads — run inside the caller's own `cli.mjs`
   shim via `ToolDef.prepare()` using the caller's `cwd`, never inside the shared daemon.
5. Client cancellation (`notifications/cancelled`) aborts the HTTP request to `/mcp-rpc`; the daemon detects `res.on("close")`
   and immediately sends `tool.cancel` over WebSocket to abort the in-flight extension call.

---

## 2. Lifecycle of a Single Action

Tracing `chrome_act { kind: "click", ref: "e12" }`:

1. **Schema validation (`src/mcp/mcp.ts`)**: `checkArgs()` rejects missing required parameters, unknown properties
   (`additionalProperties: false`), invalid types, and out-of-enum values before any network hop.
2. **Session & device routing (`src/mcp/tools.ts`)**: `resolveTarget()` picks the target browser (explicit `deviceId`,
   default device, or sole online browser). Because `tab` was omitted, the daemon resolves this MCP client's own
   `sessionId` tab affinity (`current` → newest live `owned` tab) rather than reading any global browser state.
3. **Dispatch & idempotency (`src/background/dispatcher.ts`)**: The extension's `Dispatcher` enforces `paused` status,
   deduplicates concurrent or retried `call_id`s (120 s result TTL), and binds a per-call `AbortController` timeout.
4. **Workspace gate (`src/background/workspace.ts` + `tools/common.ts`)**: `tabTool` resolves the tab, verifies URL
   policy (`assertAllowedTab` + `assertScriptable`), rejects if an unhandled JS dialog blocks the page, checks explicit
   user holds (`Stop` / `Take over`), attaches the per-tab overlay, pins CDP, and links the call's `AbortSignal` to the
   tab so clicking **Stop** or **Take over** mid-action aborts immediately.
5. **Element resolution & hit-testing (`src/page/agent.js`)**: In the target frame's `ISOLATED` world, `agent.js`
   dereferences `WeakRef` `e12`, scrolls it into view, computes viewport center coordinates (translating through iframe
   offsets via `toTopCoords` for `f<id>:e<n>` refs), and checks `elementsFromPoint()` to verify nothing occludes the
   target. Occluded elements fail with `covered` instead of clicking an overlay or modal behind them.
6. **Trusted input & popup isolation (`src/background/tools/cdp.ts`, `workspace.ts`)**: `trusted()` tells `agent.js`
   to suppress user-activity counting for the duration of the dispatch and sets the overlay pill `pointer-events: none`
   so clicks underneath the pill reach the page. `CdpManager` dispatches `Input.dispatchMouseEvent` (`mouseMoved`,
   `mousePressed`, `mouseReleased`), producing browser-level `isTrusted: true` events. Concurrently, `watchPopups()`
   captures any `target="_blank"` or `window.open` tab without letting it steal the user's active tab or window focus.
7. **Post-call checks & redaction**: `tabTool` waits briefly for navigation settle, re-checks URL policy (catching
   redirects onto blocked origins), queries `agent.js` for any trusted user events that occurred between calls
   (`user_activity`), and runs one universal `redactUrlFields()` pass over the entire JSON result before returning it.

---

## 3. Workspace Isolation, Window Placement & Popup Attribution

A common failure mode in browser-automation extensions is leaking state into the user's workspace: popping tabs into
whichever window the user just switched to, yanking the user's own tabs into groups, stealing active-tab focus on
`target="_blank"` clicks, or injecting global scripts into every tab.

`src/background/workspace.ts` eliminates these failure modes by consolidating **all** tab ownership, window selection,
grouping, popup capture, overlay delivery, and Stop/Takeover state into a single persisted state machine.

### Single Source of Truth (`TabRecord`)

Each tab Vixi touches has one record persisted in `chrome.storage.session` (`vixiWorkspace`):

- **`owned: true`** (tabs opened via `chrome_open` or popups spawned by an owned tab):
  - Placed into one red **"Vixi"** tab group via a **per-window serialized promise queue** (`groupingByWindow`), so
    parallel `chrome_open` calls never race to create duplicate groups.
  - Stays in the `"Vixi"` group for its lifetime; after 90 s idle (`RELEASE_MS`), the overlay is removed (`attached: false`)
    while ownership (`owned: true`) is retained so tab listings and default-tab resolution remain consistent.
- **`owned: false`** (one of the user's own tabs, touched only when an agent explicitly passes its `tab` ID):
  - **Never moved into or out of any tab group**, and its tab-strip index is never modified.
  - Receives the in-page indicator strictly while active and is completely removed from `Workspace` on release.

### Deterministic Window Selection (`pickWorkspaceWindow`)

When `chrome_open` opens a tab, `Workspace.openTab()` serializes window selection + tab creation (so parallel opens
when Chrome has zero windows never spawn duplicate windows or groups) and picks among normal, non-incognito windows in
strict priority order:
1. **Existing Vixi workspace:** a normal window that already holds a `"Vixi"` tab group or an owned Vixi tab (preferring
   the caller session's anchor window if multiple workspace windows exist). Switching to another Chrome window never
   causes Vixi to spray tabs or duplicate groups into it.
2. **Active session window:** the window of the tab the agent is currently working in (e.g. a user's YouTube tab the
   agent was explicitly targeting), keeping companion tabs in the same window.
3. **Fresh start:** the user's last-focused normal, non-incognito window, or any normal window — never an incognito,
   popup, DevTools, or app window.
4. **No normal window open:** creates one new normal window (`focused: foreground`, `false` by default).

New tabs are inserted at `lastInGroup + 1` with `active: false` (unless `foreground: true`), so they never split the
user's adjacent tabs or steal focus.

### Multi-Device & Per-Session Tab Affinity

Multiple MCP clients sharing one daemon each receive a unique `sessionId` (`randomUUID()` per `createServer` instance),
forwarded over `/mcp-rpc`. `src/mcp/tools.ts` maintains per-`(sessionId, deviceId)` state (`current`, `owned[]`,
`hadTabs`):
- Agent A calling `chrome_snapshot` without `tab` targets Agent A's own current/owned tab — never Agent B's tab, never
  another device's tab, and never the user's active tab.
- When `chrome_open` runs, the session passes its `current` tab as `anchor_tab` so companion tabs open in the same
  window.
- If a session's current tab was manually closed by the user, `no_tab` prunes it and falls back only to that session's
  next live owned tab; if none remain (or another session owns tabs), it returns `no_tab` cleanly.
- Multi-device routing (`resolveTarget`) prefers the online device when duplicate labels exist after re-pairing and
  reports explicit ambiguity rather than silently picking an arbitrary browser when two online devices share a label or
  matching tab title.

### Two-Signal Popup Attribution & Focus Protection

Chrome has a subtle quirk when a background tab opens a link or `window.open`:
1. Chrome immediately activates the newly created tab (or focuses a new popup window), interrupting the user.
2. When the click ran in a **background** tab, Chrome frequently sets `tab.openerTabId` to the window's **currently
   selected (user) tab** instead of Vixi's background tab.

`Workspace.watchPopups(openerId)` solves both without ever touching tabs the user opens concurrently (`Cmd+T` or
clicking a link in their own tab):
- Before the action fires (`await watch.ready`), it snapshots the user's active tab in `openerWindow` and the currently
  focused OS window.
- It subscribes to both `chrome.tabs.onCreated` and CDP `Page.windowOpen` on `openerId`.
- Attribution rules:
  - Direct match: `tab.openerTabId === openerId` (consumes a matching `Page.windowOpen` credit regardless of arrival
    order via `uncreditedDirect` accounting so a concurrent user tab cannot double-spend that credit).
  - Background-tab mis-attribution or separate popup window: attributed **only** when a `Page.windowOpen` credit from
    `openerId` is available (matching exact URL first, then oldest unused credit).
- Restoration rules:
  - If the popup activated inside an existing window, immediately restores `shown.get(windowId)` (which tracks live
    `tabs.onActivated` changes so if the user switched tabs mid-call we never snap them back to an older tab).
  - If a `window.open(..., "popup")` opened a separate window, immediately restores OS focus to `prevFocusedWindow`.
- Outside `click`/`press`, a passive `onTabCreated` guard catches delayed JS popups whose `openerTabId` is an active
  owned Vixi tab, restores the user's active tab, and adopts + groups the child tab.

### Zero-Pollution Per-Tab Overlay Delivery

Older designs register a global `<all_urls>` content script, which injects JavaScript into every user tab on every
navigation and wakes the service worker with IPC chatter.

Vixi injects `page/overlay.js` **strictly on demand** via `chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, world: "ISOLATED" })`
only into tabs currently attached in `Workspace`:
- `onTabUpdated` performs a synchronous `recs.get(tabId)?.attached` bailout, ignoring every user tab with zero storage
  reads and zero script injections.
- The overlay lives in a **closed Shadow DOM** attached to `<html>` (outside `<body>`, invisible to `agent.js`) with a
  constructable `CSSStyleSheet` (immune to strict page CSPs) and `all: initial !important` inline host rules (preventing
  page CSS from hiding or moving the bar).
- A 2-second orphan check (`!chrome.runtime?.id`) and `pageshow`/`visibilitychange` resync ensure overlays self-unmount
  after extension reloads or bfcache restores.

---

## 4. Dual-Plane Execution, Background Rendering & Flicker-Free Screenshots

### CDP 1.3 + `chrome.scripting` Fallback (`src/background/tools/cdp.ts`)

`CdpManager` attaches `chrome.debugger` lazily per tab (protocol 1.3) and enables `Page`, `Runtime`, `Log`, `Network`,
and **`Emulation.setFocusEmulationEnabled(true)`**.

Why focus emulation matters: Chromium throttles background tabs (suspending `requestAnimationFrame`, clamping timers,
and stalling compositor frames, which hangs `Page.captureScreenshot` and breaks focus-dependent UI). Enabling focus
emulation lets background tabs render, animate, accept trusted input, and produce screenshots as if focused — while
staying strictly in the background.

### Handling `chrome.debugger.onDetach` Without False Interruptions

In Chromium's `chrome.debugger` API, `DetachReason` has only two values: `"target_closed"` and `"canceled_by_user"`
(which Chrome emits for infobar dismissal on *any* tab, DevTools replacement, and certain internal target shifts).

- **Explicit user stops** live solely in `Workspace` (the tab overlay's **Stop** / **Take over** buttons and the popup's
  **Pause** / **Disconnect** buttons). They abort in-flight calls immediately, detach CDP, and never rely on fragile
  second-hand detach heuristics.
- **`onDetach("canceled_by_user")`** enters a 60-second per-tab re-attach cooldown (`DETACH_COOLDOWN_MS`) instead of
  fabricating a `user_stopped` error. This guarantees two properties simultaneously:
  1. Vixi never fights Chrome's infobar by re-attaching in a loop.
  2. Tab switches, opening DevTools, or dismissing Chrome's browser-wide banner on another tab never abort an agent's
     running job — read/act tools seamlessly fall back to `chrome.scripting`, and clicking **Let Vixi continue** clears
     the cooldown immediately.

### Steady Debugging Banner & MV3 Worker Restarts

Chrome displays `"Vixi for Chrome" started debugging this browser` across every window whenever any debugger is
attached, resizing every viewport on appear/disappear. To avoid constant layout thrashing between model turns:
- Active tabs stay **pinned**; owned tabs going idle **linger** up to `WORK_IDLE_MS` (2 minutes of global inactivity)
  before detaching once all work finishes.
- **Stop**, **Dismiss**, **Pause**, and **Disconnect** detach immediately.
- When Chrome suspends and restarts the MV3 service worker, Chrome keeps the extension's debugger sessions attached.
  `CdpManager.attach()` detects `"already attached"` and probes `Page.enable` (which only succeeds if *this* extension
  owns the attachment) to seamlessly re-adopt its own session instead of misclassifying it as DevTools. A 1-minute
  `chrome.alarms` watchdog sweeps any orphaned debuggers not tracked by `Workspace`.

### Zero-Flash Viewport Screenshots

Passing a `clip` rectangle to `Page.captureScreenshot` forces Chromium to capture under an emulated device pixel ratio
on HiDPI/Retina displays, visibly re-rasterizing and flashing heavy pages (Google Docs, Office, canvases) for one
frame.

Vixi avoids this by capturing the current compositor surface unclipped (`fromSurface: true`) whenever the requested
region is within the viewport, decoding via `createImageBitmap`, and cropping/downscaling off-thread in
`OffscreenCanvas` (capped at 1568 px CSS width for standard shots so image coordinates match viewport CSS coordinates
1:1, or scaled to fit the 1 MB WebSocket frame budget for `highRes: true` PNGs). `e2e/extension.e2e.ts` attaches a
secondary CDP `Page.startScreencast` watcher to assert that compositor frame dimensions never change during capture.

---

## 5. Semantic Snapshots, `WeakRef` Handles & Cross-Origin Iframes

Raw DOM or full Accessibility Trees commonly consume 25k–60k tokens on modern web apps. `src/page/agent.js` (zero
dependencies, injected versioned into each frame's `ISOLATED` world) builds a compact semantic outline:

```
- textbox "Email" [ref=e4] value="a@b.co"
- button "Place order" [ref=e9]
```

Key design choices:
- **Compact by default (`interactiveOnly: true`)**: lists only actionable controls, form fields, links, and frames,
  cutting token usage 1.8–4.5× compared to full-tree snapshots (see [COMPARISON.md](COMPARISON.md)).
- **`WeakRef` element handles**: `[ref=eN]` maps to a `WeakRef<Element>` inside the frame rather than a fragile CSS
  selector. Refs survive sibling DOM mutations without leaking detached nodes.
- **Open Shadow DOM traversal**: walks nested shadow roots transparently for snapshots, `find`, `resolve`, and
  `deepQuery`.
- **Cross-origin iframe stitching without `webNavigation` (`src/background/tools/frames.ts`)**:
  Each frame's `agent.js` holds a random `FRAME_KEY`. When `listFrames()` runs across `allFrames: true`, every parent
  frame `postMessage`s a nonce ping to its `<iframe>` children; each child replies only to `window.parent` with its
  `FRAME_KEY`. Matching `event.source === iframe.contentWindow` reconstructs the exact parent-child tree and CSS border
  + padding offsets across origins. Sub-frame refs are namespaced as `f<frameId>:e<N>`, inlined under their parent
  `<iframe>` line, and recursively translated to top-frame viewport coordinates before CDP input dispatch.
- **Trusted vs. user event discrimination**: `agent.js` listens to `pointerdown`, `keydown`, `input`, `wheel`,
  `dragstart`, and `drop` in capture phase. Events with `isTrusted: true` arriving outside Vixi's `busyUntil` window
  (excluding clicks on `[data-vixi-overlay]`) are recorded and surfaced on the next tool response as `user_activity` so
  the model never silently overwrites a human edit.

---

## 6. Cryptographic Handshake & Defense-in-Depth Security

Loopback ports on a desktop machine are shared across all local processes. Vixi treats the loopback transport and every
web page as adversarial:

1. **Server-first ECDSA P-256 authentication (`src/background/connection.ts`, `src/mcp/store.ts`)**:
   - On first run, the daemon generates a P-256 key pair (`server-key.pem`, mode `0600`, created race-free via
     `writeFileSync(..., { flag: "wx" })` + `linkSync`).
   - At pairing, the extension pins the server's public JWK.
   - On every WebSocket connect, the extension sends a fresh 24-byte random nonce in `Sec-WebSocket-Protocol: vixi-browser-2, n.<nonce>`.
   - The daemon signs `vixi-chrome server hello <nonce> port <port>` (ECDSA P-256 / SHA-256, IEEE P1363 encoding).
   - Binding the **port number** into the signed message prevents both port-squatter token theft (the token is sent only
     after signature verification succeeds) and cross-port signature relay attacks. Unverified close codes (e.g., forged
     `4401`) are ignored so a squatter cannot unpair the extension.
2. **Loopback HTTP hardening (`src/mcp/bridge.ts`)**:
   - Strict `Host` allowlist (`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`) defeats DNS rebinding.
   - Strict `Origin` check (`undefined` or `chrome-extension://…`), no CORS headers, JSON-only `POST` (415 otherwise),
     and `Content-Security-Policy` + `X-Frame-Options: DENY` on `/pair`.
   - 8-character one-time pairing codes expire in 10 minutes; 10 wrong guesses burn all active codes.
3. **Three-layer URL & SSRF policy (`src/background/tools/policy.ts`)**:
   - Blocks the paired daemon's own origin (across all loopback aliases: `localhost`, `127.0.0.0/8`, `[::1]`, `0.0.0.0`,
     `[::]`, IPv4-mapped IPv6) and cloud metadata / link-local ranges (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::/32`,
     `100.100.100.200`, `192.0.0.192`, including decimal/hex/octal/shorthand IPv4 and expanded IPv6 encodings).
   - Enforced at **three** checkpoints: pre-call URL/tab check, post-call navigation check (`leaveBlocked`), and
     **in-document** inside every `executeScript` and `Runtime.evaluate` (`pageGuardPrefix` uses a regex literal so
     even a hoisted `function RegExp(){}` in evaluated code cannot bypass it).
4. **Universal secret redaction (`src/shared/redact.ts`, `src/background/tools/logs.ts`)**:
   - Every non-`evaluate` tool response passes through `redactUrlFields()` at the extension boundary.
   - Redacts OAuth codes, SAML payloads, JWTs, bearer tokens, known API keys, secret query/fragment parameters (including
     nested redirect URLs up to depth 2), sensitive headers (`Authorization`, `Cookie`, `*-token`, `*-key`), credential
     bodies, and password/OTP/card inputs (`type`, `autocomplete`, `name`, `label`, `placeholder`).
   - All redaction patterns use bounded quantifiers and `clipWhole()` pre-clipping to prevent ReDoS on adversarial pages.
5. **Upload sandboxing (`src/mcp/upload.ts`)**:
   - Resolves symlinks (`realpathSync`), enforces containment within allowed roots (`cwd` when not broad, `tmpdir`,
     `~/Downloads`, or `VIXI_CHROME_UPLOAD_ROOTS`), rejects dotfiles/dot-directories (`.ssh`, `.aws`, `.env`, `.git`),
     and caps at 10 files / 10 MB total.

---

## 7. Implementation Map

| Subsystem | Source files |
| --- | --- |
| MCP stdio framing & schema validation | [`src/mcp/mcp.ts`](../src/mcp/mcp.ts), [`src/mcp/cli.ts`](../src/mcp/cli.ts) |
| Daemon lifecycle, proxy & session routing | [`src/mcp/server.ts`](../src/mcp/server.ts), [`src/mcp/bridge.ts`](../src/mcp/bridge.ts), [`src/mcp/tools.ts`](../src/mcp/tools.ts) |
| Credential storage, P-256 keys & upload sandbox | [`src/mcp/store.ts`](../src/mcp/store.ts), [`src/mcp/upload.ts`](../src/mcp/upload.ts) |
| Extension entry, connection & RPC dispatcher | [`src/background/index.ts`](../src/background/index.ts), [`node.ts`](../src/background/node.ts), [`connection.ts`](../src/background/connection.ts), [`dispatcher.ts`](../src/background/dispatcher.ts) |
| Unified workspace (tabs, windows, popups, overlay, Stop/Takeover) | [`src/background/workspace.ts`](../src/background/workspace.ts) |
| CDP 1.3 manager & DevTools ring buffers | [`src/background/tools/cdp.ts`](../src/background/tools/cdp.ts), [`logs.ts`](../src/background/tools/logs.ts) |
| Browser tools & iframe stitching | [`src/background/tools/index.ts`](../src/background/tools/index.ts), [`common.ts`](../src/background/tools/common.ts), [`devtools.ts`](../src/background/tools/devtools.ts), [`extra.ts`](../src/background/tools/extra.ts), [`frames.ts`](../src/background/tools/frames.ts) |
| Security policy & secret redaction | [`src/background/tools/policy.ts`](../src/background/tools/policy.ts), [`src/shared/redact.ts`](../src/shared/redact.ts) |
| Isolated-world page agent & Shadow DOM overlay | [`src/page/agent.js`](../src/page/agent.js), [`src/page/overlay.ts`](../src/page/overlay.ts) |

## Stack & Dependencies

| Layer | Technology |
| --- | --- |
| Extension | Chrome Manifest V3, TypeScript, zero runtime dependencies |
| Browser control | `chrome.debugger` (CDP 1.3), `chrome.scripting`, `chrome.tabGroups` |
| MCP server | Node.js 22+, single bundled ESM CLI (`dist-mcp/cli.mjs`); [`ws`](https://github.com/websockets/ws) is the sole runtime dependency |
| Cryptography | ECDSA P-256 / SHA-256 (`node:crypto` + WebCrypto `SubtleCrypto`) |
| Build & Test | esbuild, Vitest (unit), Playwright Chromium (end-to-end with built extension + real daemon) |
