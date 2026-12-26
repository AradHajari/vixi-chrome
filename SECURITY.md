# Security

Vixi gives an agent access to a signed-in Chromium, Firefox or Zen profile. Only pair a browser with a server
you trust. Anyone who can use that server can ask it to act in any paired browser.

## Reporting a vulnerability

Please report privately via **GitHub → Security → Report a vulnerability** on this repository. Do not open a public
issue. Include steps to reproduce, the browser and extension versions, and the daemon version
(`node dist-mcp/cli.mjs status` shows it while the daemon is running). You will get an answer within a week.

## What it protects

### Pairing and local processes

- The daemon listens only on `127.0.0.1`. It checks the loopback `Host` and port, sends no CORS headers and accepts
  only JSON for POSTs. POSTs and WebSocket upgrades require an absent `Origin` or a bare extension origin
  (`chrome-extension://`, `moz-extension://` or `safari-web-extension://` with an ID and no path or credentials).
- The pairing script runs only on top-level `http://127.0.0.1` and `http://localhost` pages. It accepts offers only for
  the page's own origin. You confirm pairing in the extension. A code works once and expires after 10 minutes.
- The extension pins the server's P-256 public key at pairing. On each connection it checks a signature over a fresh
  nonce and the listening port before sending its token. A process that takes the port cannot collect the token or
  revoke the pairing by closing the socket. If the key changes at the same address, verify the server before you
  **Disconnect** and pair again.
- The daemon stores token hashes, its key and a per-run client secret in `VIXI_CHROME_HOME` (default
  `~/.vixi/chrome-extension`). It creates the directory with mode `0700` and files with `0600`. It starts in the user's
  home directory with an allowlist of system, path, locale and temporary directory variables plus `VIXI_CHROME_HOME`
  and `VIXI_CHROME_PORT`.

### Tabs and page actions

- Each session has its own current tab per browser. Vixi never chooses a tab simply because it is in front. An agent
  can still list tabs and name an existing one. Session defaults do not restrict access.
- Page tools check addresses before and after acting. Page scripts check again inside the document. Vixi blocks its
  own server, known cloud metadata and link-local addresses, and scripting on protected pages such as `file:`,
  `chrome://`, `about:` and extension stores. Other localhost and LAN sites remain accessible.
- The MCP server checks tool arguments. Closing a tab requires an explicit target. The server checks every batch
  step's schema before dispatch. Batches exclude `evaluate`, uploads and closing tabs.
- **Stop** and **Take over** cancel work in one tab and prevent further actions there, including closing it.
  **Pause** applies to the whole extension. These controls release the debugger. They cannot undo clicks, requests
  or other effects already sent to a page.
- The overlay uses a closed shadow root and inline styles to resist page CSS. During `chrome_handoff` it displays
  the page's hostname beside the agent's message. Check the browser address bar before entering sensitive information.

### Interrupted actions and screenshots

If the debugger session or tab disappears after a debugger action commits to sending input, Vixi reports
`outcome_unknown`. It does not replay the action by script or on another tab. This stops a form fill or batch
even with `continueOnError`. Inspect the page before retrying. Earlier steps may already have taken effect.

Screenshots target a specific tab. Vixi never falls back to `captureVisibleTab`, which could capture a different
tab if you switched tabs. Firefox and Zen use `tabs.captureTab(tabId)`. If the known URLs before and after the
capture differ, Vixi discards the image and returns `outcome_unknown`. Chromium without a debugger refuses capture.

### Uploads

The stdio process reads files on the machine running `cli.mjs`. It accepts up to 10 files totalling 50 MiB.
The default roots are the temporary directory, `~/Downloads` and the working directory unless it is a filesystem
root, the home directory or an ancestor of it. Set `VIXI_CHROME_UPLOAD_ROOTS` to replace those defaults.
Vixi requires absolute paths, resolves symlinks and rejects dotfiles and dot-directories beneath the allowed root.

### Redaction

Vixi masks common secret patterns in text results. A secret shown as ordinary page text or under an unfamiliar
field name can still get through. **Screenshots show visible content, and `chrome_evaluate` returns script output
without this redaction.**

- Snapshots and reads mask password, card, one-time-code and token-like fields. The page agent omits text field
  contents from element names and masks sensitive attributes such as `data-token` in HTML.
- URL redaction covers OAuth codes, signatures, SAML data, token-like parameters, long query values and nested
  redirect URLs. It also applies to links, frame sources, page text and logs.
- DevTools results mask sensitive headers, including `Authorization` and `Cookie`, and redact URLs in `Location`
  and `Referer`. Vixi filters recognizable tokens and keys in logs, masks secret-named values in bodies and
  withholds request bodies that appear to contain credentials.

## What it does not protect

- **The agent acts as you.** A page may try to trick the model into sharing data or taking an irreversible
  action. Vixi tells the model to treat page content as untrusted and ask before sending, buying, deleting or
  sharing. Those instructions depend on the model following them. Use a client that asks for approval.
- **A page can remove or imitate the overlay.** Use the browser toolbar popup to pause or disconnect Vixi if
  the page controls look wrong.
- **`chrome_evaluate` is on by default on Chromium.** It runs JavaScript supplied by the agent. Disable it in
  the extension options if you do not need it. Firefox and Zen lack the debugger API it requires.
- **Malware running as your user** can read your browser profile anyway; Vixi does not try to defend against it.
- **Closing Chrome's debugging bar does not stop the agent.** Cancel or × detaches the debugger for a minute.
  Later calls can still read pages or use scripted input. Use **Stop** in the tab or **Pause** in the toolbar popup.
- **A remote agent has the same browser access as a local one.** A restricted SSH key limits which command runs,
  but that command can use every paired browser and read files from its upload roots. Pair a dedicated profile
  with a separate daemon and narrow upload roots for a less trusted host. See
  [Agent on another machine](README.md#agent-on-another-machine-tailscale--ssh).
