# Security

Vixi for Chrome hands an AI agent your real, signed-in browser: Chromium, Firefox or Zen. Anyone who can use the server can
act in every browser paired with it, so pair only with a server you trust. This page says what Vixi protects and what it
cannot.

## Reporting a vulnerability

Please report privately via **GitHub → Security → Report a vulnerability** on this repository. Do not open a public
issue. Include steps to reproduce, the browser and extension versions, and the daemon version
(`node dist-mcp/cli.mjs status` shows it while the daemon is running). You will get an answer within a week.

## What it protects

### Pairing and local processes

- **Web pages cannot issue browser commands.** The daemon listens only on `127.0.0.1`, checks the loopback `Host` and port,
  sends no CORS headers and takes POSTs only as JSON. POSTs and WebSocket upgrades need no `Origin` at all or a bare extension
  origin (`chrome-extension://`, `moz-extension://` or `safari-web-extension://` with an ID and no path or credentials).
- **Pairing needs your click.** The pairing script runs only on top-level `http://127.0.0.1` and `http://localhost` pages and
  accepts an offer only for the page's own origin. A code works once and expires after 10 minutes.
- **A program that takes the port cannot obtain the pairing token.** The extension pins the server's P-256 public key at pairing. Before it sends
  its token, the server must sign a fresh nonce and its port. An impostor cannot collect the token or revoke the pairing. If
  the key at an address changes, check the server before you **Disconnect** and pair again.
- **Secrets stay private to your user.** Token hashes, the server's key and a per-run client secret are in `VIXI_CHROME_HOME`
  (default `~/.vixi/chrome-extension`), a `0700` directory with `0600` files.
- **The daemon does not inherit your agent's API keys.** It starts in your home directory with only system, path, locale and
  temp variables, plus `VIXI_CHROME_HOME` and `VIXI_CHROME_PORT`.

### Tabs and page actions

- **Agents do not grab the tab in front.** Each session has its own current tab per browser. This is a default, not a wall: an
  agent can list your tabs and work in one by naming it.
- **Some addresses are off limits:** Vixi's own server, known cloud metadata and link-local addresses, and scripting on
  protected pages such as `file:`, `chrome://`, `about:` and extension stores. The address is checked before and after each
  action, and page scripts check again inside the document. Other localhost and LAN sites are allowed.
- **Arguments are checked before anything runs.** Closing a tab needs an explicit target. Every step of a batch is checked
  before the first one is sent, and a batch cannot run `evaluate`, upload files or close tabs.
- **Stop** and **Take over** end the work in one tab and refuse further actions there, closing it included. **Pause** does it
  for the whole extension. All three let go of the debugger. None can undo a click or request already sent.
- **Page styles cannot easily hide the bar.** It sits in a closed shadow root with inline styles. During `chrome_handoff` it
  shows the page's hostname next to the agent's message. Still check the address bar before you type anything sensitive.

### Interrupted actions and screenshots

Once a debugger action starts sending input, losing the debugger or the tab stops it with `outcome_unknown`. Vixi does not
replay it, by script or on another tab. A form fill or batch stops too, even with `continueOnError`. Earlier steps may have
taken effect, so look at the page before trying again.

Screenshots always target one tab by ID. Vixi never uses `captureVisibleTab`, which could capture the tab you just switched
to. Firefox and Zen use `tabs.captureTab(tabId)`; if the tab's known URL changes during the capture, Vixi discards the image and
returns `outcome_unknown`. Chromium without a debugger refuses to capture.

### Uploads

Files are read on the machine that runs `cli.mjs`, by that process: at most 10 files and 50 MiB in total. Paths must be
absolute. Symlinks are resolved, and dotfiles and dot-folders under an allowed folder are refused.

The allowed folders are the temp directory, `~/Downloads` and the working directory, unless that is a filesystem root, your
home directory or a parent of it. `VIXI_CHROME_UPLOAD_ROOTS` replaces them all.

### Redaction

Vixi masks common secrets in text results. This is pattern matching: a secret shown as ordinary page text, or under a name
nothing suggests is secret, can still get through. **Screenshots show whatever is visible, and `chrome_evaluate` returns
whatever its script does. Neither is redacted.**

- **Pages:** password, card, one-time-code and token-like fields are masked in snapshots and reads. Text field contents are left
  out of element names, and sensitive attributes such as `data-token` are masked in HTML.
- **URLs:** OAuth codes, signatures, SAML data, token-like parameters, long query values and nested redirect URLs are redacted,
  also in links, frame sources, page text and logs.
- **DevTools:** sensitive headers such as `Authorization` and `Cookie` are masked, and URLs in `Location` and `Referer` are
  redacted. Known tokens and keys are removed from logs, secret-named values are masked in bodies, and a request body that
  looks like it holds credentials is not shown.

## What it does not protect

- **The agent acts as you.** A page can try to talk the model into sharing data or doing something irreversible. Vixi tells the
  model to distrust page content and to ask before sending, buying, deleting or sharing, but no instruction makes a model
  immune. Use a client that asks for approval.
- **A page can remove or imitate the bar.** If it looks wrong, pause or disconnect from the toolbar popup, which pages cannot
  reach.
- **`chrome_evaluate` is on by default on Chromium.** It runs JavaScript the agent writes. Turn it off in the extension's options
  if you do not need it. Firefox and Zen do not have it.
- **Malware running as your user** can read your browser profile anyway; Vixi does not try to defend against it.
- **Closing Chrome's debugging bar does not stop the agent.** Cancel or × detaches the debugger for a minute, but the agent can
  still read pages and use scripted input. Use **Stop** in the tab or **Pause** in the toolbar popup.
- **A remote agent can do everything a local one can.** A restricted SSH key limits which command runs, but that command
  reaches every paired browser and the upload folders. For a host you trust less, pair a separate profile with its own daemon
  and narrow upload folders. See [Agent on another machine](README.md#agent-on-another-machine-tailscale--ssh).
