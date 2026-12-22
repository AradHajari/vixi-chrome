# Security

Vixi for Chrome connects an AI agent to your real, signed-in browser. This document describes the threat model, the
controls enforced in code, and the boundaries Vixi cannot guarantee.

## Reporting a vulnerability

Please report security issues privately via **GitHub → Security → Report a vulnerability** on this repository. Do not
open a public issue. Include reproduction steps and the version (`node dist-mcp/cli.mjs status`).

## Threat Model & Defenses

### 1. Untrusted Web Pages
A malicious site open in the browser must not be able to connect to the local daemon, hijack pairing, hide Vixi's
controls, or pivot to internal metadata services.

- **Loopback HTTP & WebSocket isolation (`src/mcp/bridge.ts`):** listens exclusively on `127.0.0.1`, validates the
  `Host` header against loopback names (blocking DNS rebinding), omits all CORS headers, rejects browser `Origin`
  headers on `POST` and WebSocket upgrades, and requires `application/json` on `POST`.
- **One-click pairing confinement (`src/content/pair.ts`, `src/background/config.ts`):** the pairing content script runs
  only on `http://127.0.0.1/*` and `http://localhost/*`, accepts offers only for the page's own origin, and never pairs
  automatically — the user must click **Connect** in the extension popup. A page cannot silently move a paired browser
  to another server, and a changed server key is rejected until the user manually clicks **Disconnect**.
- **Isolated indicator (`src/page/overlay.ts`, `src/background/workspace.ts`):** Vixi injects its overlay strictly into
  tabs actively tracked by `Workspace` (no global `<all_urls>` content script). The overlay renders inside a closed
  Shadow DOM with a constructable stylesheet and `all: initial !important` host styles so page CSS cannot obscure or
  reposition the bar.
- **Three-layer URL & SSRF policy (`src/background/tools/policy.ts`):** blocks the paired daemon's own origin (across
  all loopback spellings: `localhost`, `127.0.0.0/8`, `[::1]`, `0.0.0.0`, `[::]`, IPv4-mapped IPv6), cloud metadata and
  link-local ranges (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::/32`, `100.100.100.200`, `192.0.0.192`, including
  non-canonical IPv4 and expanded IPv6 forms), `file:`, and Chrome-restricted pages. Checked pre-call, post-navigation,
  and in-document via regex-literal guards immune to `RegExp` shadowing.

### 2. Local Port Squatters & Other Processes
Any unprivileged process on the same host can bind an unused loopback port.

- **Server-first ECDSA P-256 handshake (`src/background/connection.ts`, `src/mcp/store.ts`):** the daemon maintains a
  P-256 identity key (`server-key.pem`, mode `0600`, created atomically via `linkSync`). The extension pins the public
  JWK at pairing and requires a fresh ECDSA signature over `vixi-chrome server hello <nonce> port <port>` before sending
  its bearer token. A squatter cannot capture the token, cannot relay a signature from another port, and cannot revoke a
  pairing with forged close codes.
- **Filesystem & process isolation (`src/mcp/cli.ts`, `src/mcp/server.ts`):** `VIXI_CHROME_HOME` is created `0700` and
  its files (`tokens.json`, `server-key.pem`, `bridge.json`) are written atomically as `0600` with exclusive random temp
  names. The detached daemon spawns in `homedir()` with a minimal allowlisted environment, never inheriting the agent's
  API keys.

### 3. Agent Over-Reach & Secret Leakage
A prompt-injected agent or buggy client must stay within explicit bounds and avoid pulling raw credentials into LLM
context.

- **Strict schemas & tool gating (`src/mcp/mcp.ts`, `src/mcp/tools.ts`):** `checkArgs` enforces required fields, enums,
  types, and `additionalProperties: false`. `chrome_batch` cannot run `evaluate`, `upload`, or `close`, preventing
  clients' per-tool approval prompts from being bypassed.
- **Client-side upload sandbox (`src/mcp/upload.ts`):** uploads are read inside the caller's `cli.mjs` shim (never the
  shared daemon), constrained after `realpathSync` symlink resolution to allowed roots (`cwd` unless broad/home/root,
  `tmpdir`, `~/Downloads`, or `VIXI_CHROME_UPLOAD_ROOTS`), reject any hidden file or dot-directory (`.ssh`, `.aws`,
  `.env`, `.git`), and cap at 10 files / 10 MB total.
- **Workspace & session isolation (`src/background/workspace.ts`, `src/mcp/tools.ts`):** each MCP session defaults only
  to its own opened/targeted tabs — never another session's tabs and never the user's active tab. User-opened tabs are
  never adopted or moved into Vixi's tab group.
- **Redaction pipeline (`src/shared/redact.ts`, `src/background/tools/logs.ts`):** every tool result except
  `chrome_evaluate` is scrubbed before leaving the extension. Masks password/card/OTP/token fields and secret HTML
  attributes; redacts OAuth codes, SAML payloads, tokens, and long opaque query/fragment parameters (including nested
  redirect URLs); strips `Authorization`, `Cookie`, and token/key/session headers; removes Bearer tokens, JWTs, and
  well-known API keys from console output and response bodies; and suppresses credential-like request bodies. Bounded
  regex quantifiers + `clipWhole()` prevent ReDoS on untrusted pages.
- **Human-in-the-loop controls:** **Pause** and **Disconnect** (in the extension toolbar popup, outside page reach)
  immediately abort all running calls and detach all debuggers. **Stop** and **Take over** (on the tab's bar) abort
  calls on that tab and block further tool actions until resumed. `chrome_handoff` displays the browser's verified
  `location.hostname` alongside the agent's prompt so an agent cannot spoof another site.

## What Vixi Cannot Protect

- **The agent acts with your browser session.** Anything you can do while signed in, an agent with these tools can do.
  Web pages can attempt prompt injection; Vixi instructs models to treat page content as untrusted and confirm
  irreversible actions, but cannot make an LLM immune. Pair with MCP client confirmation rules on destructive tools.
- **In-page scripts can remove the overlay host element.** Because the overlay lives in the page DOM, page JavaScript
  could delete it. Always treat the red **"Vixi"** tab group and the extension toolbar popup as the authoritative
  out-of-page indicators.
- **`chrome_evaluate` and screenshots bypass text redaction.** `chrome_evaluate` returns whatever script value the
  agent requested (can be disabled in extension options), and `chrome_screenshot` captures visible pixels on screen.
- **Same-user local malware** can already read the Chrome profile and `~/.vixi/chrome-extension` directly.
- **Chrome's debugger banner (`"… started debugging this browser"`):** Chrome renders this warning across all tabs
  whenever `chrome.debugger` is attached. Vixi keeps the debugger attached briefly while work is active (up to 2 minutes
  of idle on owned tabs) to prevent repeated viewport resizing, and detaches immediately on **Stop**, **Pause**, or
  **Disconnect**. Dismissing Chrome's banner enters a 60-second debugger cooldown on that tab without falsely aborting
  non-debugger operations; use the tab's **Stop** button or toolbar **Pause** to halt the agent.
