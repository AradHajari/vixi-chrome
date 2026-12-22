# How Vixi for Chrome works

Three parts work together:

1. **An MCP server** your coding agent starts. It offers the `chrome_*` tools.
2. **A Chrome extension** that does the work in your browser.
3. **A page agent**, a script the extension puts in each page it works on, that reads the page and finds elements.

```
 coding agent
     │  MCP over stdio (JSON-RPC)
     ▼
 cli.mjs ── one per agent
     │  HTTP on 127.0.0.1, with a shared secret
     ▼
 daemon ── one per computer, keeps the browser's connection
     │  WebSocket on 127.0.0.1, signed handshake
     ▼
 extension service worker
     ├── chrome.debugger ──▶ real mouse and keyboard input, screenshots, console, network
     ├── chrome.scripting ─▶ page agent (isolated world, every frame)
     └── overlay ──────────▶ red outline, cursor, Take over / Stop
```

## One click, step by step

The agent calls `chrome_act {kind: "click", ref: "e12"}`.

1. **MCP server** ([`src/mcp/`](../src/mcp)). Checks the arguments against the tool's schema and forwards the call to
   the daemon. Unknown actions and missing arguments stop here, before anything reaches the browser.
2. **Extension** ([`tools/common.ts`](../src/background/tools/common.ts)). Refuses the call if you paused Vixi, took the
   tab over or pressed Stop, or if the tab is on an address Vixi may never touch. Otherwise the tab joins the red
   Vixi group and gets the outline.
3. **Page agent** ([`page/agent.js`](../src/page/agent.js)). Looks up `e12`, scrolls it into view, and checks what is
   on top of it. If something covers it, the call fails with `covered` and names what is in the way, instead of
   clicking the wrong thing.
4. **Input** ([`tools/cdp.ts`](../src/background/tools/cdp.ts)). `Input.dispatchMouseEvent` over the Chrome DevTools
   Protocol. The page sees `isTrusted: true` events, as from a real mouse, which synthetic JavaScript clicks are not.
5. **Result.** Vixi waits briefly for the page to settle, then says what it clicked and whether the address changed, a
   dialog opened or a new tab appeared. Secrets are redacted in one place as the result leaves the extension.

## The ideas that matter

### Reading a page: an outline instead of HTML

A page's HTML can be hundreds of thousands of tokens. The page agent walks the DOM, including open shadow roots, and
writes one line per useful thing:

```
- textbox "Email" [ref=e4] value="a@b.co"
- button "Place order" [ref=e9]
```

A ref is a `WeakRef` to the element itself, not a selector. It keeps working when the page around it changes, and it
never keeps a removed element alive. By default only things that can be acted on are listed; text and structure are one
option away.

**Iframes** each run their own page agent. A parent frame cannot see inside a cross-origin child, so the frames find each
other with a `postMessage` handshake: the parent asks, the child answers with a random key, and the extension joins the
outlines and adds up the offsets. `f3:e12` is then element 12 in frame 3, and a click lands on the right pixel.

### Working in a tab you are not looking at

Chrome throttles hidden tabs: animations stop, some pages do not draw, and screenshots can hang. The extension turns on
`Emulation.setFocusEmulationEnabled` through the debugger, which makes the page behave as if it were focused. The tab
stays in the background and your own tab stays selected.

### The debugging banner

Chrome shows "Vixi started debugging this browser" while any extension uses the debugger, and resizes every page when that
bar comes or goes. So Vixi stays attached while the agent is working, thinking pauses included, and lets go about 10
minutes after its last call, or when the agent's tabs close.

### Screenshots without a flash

Asking Chrome for a clipped or full-page picture can redraw the page at another size for a frame. Vixi captures what is
already on screen as it is and crops the picture in the extension. Only a picture that reaches past the screen makes the
page redraw. The end-to-end tests watch the frames Chrome draws to keep it that way.

### One browser, several agents

Each agent session starts its own `cli.mjs`. The first one starts a detached daemon that owns the port, so the browser
stays connected when that session ends. Later sessions find it through a file only your user can read
(`bridge.json`), which holds a secret that changes each run. Each session keeps its own current tab.

### Proving who is on the other end

Any program on your computer can listen on a port. When you pair, the extension stores the daemon's public key. On every
connection it sends a random nonce, and the daemon signs the nonce **and its own port number**. The extension sends its
token only after that signature checks out. A program that took the port cannot sign, and cannot pass on a signature the
real daemon made on another port. The messages are in [PROTOCOL.md](PROTOCOL.md).

### Staying in control

The bar with **Take over** and **Stop** lives in a closed shadow root, with inline `!important` styles, so a page's CSS
cannot hide it or move it. A page's script could still delete it from its own document. The extension's toolbar popup is
outside every page, and **Pause** there stops whatever is running.

## Built with

| | |
| --- | --- |
| Extension | Manifest V3, TypeScript, no framework and no runtime dependencies |
| Browser control | `chrome.debugger` (DevTools Protocol 1.3) and `chrome.scripting` |
| MCP server | Node.js, one bundled file; [`ws`](https://github.com/websockets/ws) is its only dependency |
| Cryptography | ECDSA P-256 with SHA-256: `node:crypto` in the daemon, WebCrypto in the extension |
| Build | esbuild |
| Tests | Vitest, and Playwright's Chromium with the built extension and the real server |

## Where to start reading

| To understand | Read |
| --- | --- |
| What each tool accepts | [`src/mcp/tools.ts`](../src/mcp/tools.ts) |
| What happens around every tab tool | `tabTool` in [`src/background/tools/common.ts`](../src/background/tools/common.ts) |
| Snapshots and refs | [`src/page/agent.js`](../src/page/agent.js) |
| Pairing and the handshake | [`src/background/node.ts`](../src/background/node.ts), [`connection.ts`](../src/background/connection.ts), [`src/mcp/bridge.ts`](../src/mcp/bridge.ts) |
| Which addresses are off limits | [`src/background/tools/policy.ts`](../src/background/tools/policy.ts) |
| What gets redacted | [`src/shared/redact.ts`](../src/shared/redact.ts) |
