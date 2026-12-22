# Security

Vixi for Chrome hands an AI agent your real, signed-in browser. This page says what it protects, against whom, and
what it cannot protect.

## Reporting a vulnerability

Please report privately via **GitHub → Security → Report a vulnerability** on this repository. Do not open a public
issue. Include steps to reproduce and the version (`node dist-mcp/cli.mjs status` prints it). You will get an answer
within a week.

## What it protects

**Web pages.** A page you visit must not be able to reach or steer Vixi.
- The daemon listens on loopback only, answers only its own loopback `Host` names (no DNS rebinding), sends no CORS
  headers, refuses WebSocket upgrades and pairing requests from web origins, and takes POSTs only as JSON.
- The pairing content script runs only on `http://127.0.0.1` and `http://localhost` pages, accepts an offer only for the
  page's own origin, and pairing always needs your click in the extension. A page cannot move a paired browser to
  another server, and a server whose key changed is refused until you press **Disconnect** yourself.
- Page styles cannot hide or move Vixi's bar (closed shadow root, inline `!important` styles).
- Tools refuse Vixi's own server (under every loopback spelling of its port), cloud metadata and link-local
  addresses, `file:` pages and pages Chrome forbids extensions (`chrome://`, the Web Store, other extensions).
- The server's instructions tell the model that page content is untrusted, and to ask you before anything irreversible.

**Other local processes and squatters on the port.**
- The daemon has a P-256 identity key; the extension pins its public half at pairing and sends its token only after
  the server signs a fresh nonce together with the port it listens on. A process that takes the port gets no token, cannot
  relay a signature the real server made on another port, and cannot revoke the pairing.
- The daemon's files (`VIXI_CHROME_HOME`, default `~/.vixi/chrome-extension`) are created 0700/0600 with exclusive
  random temp names; the CLI talks to the daemon with a per-run secret.
- The detached daemon starts in your home folder with only `HOME`, `PATH`, temp and locale variables and
  `VIXI_CHROME_*`: not the agent's API keys.

**Over-reach by the agent or a compromised MCP client.**
- Arguments are checked against each tool's schema: unknown actions are refused, a close needs a tab id. Batches run
  only plain page steps (no `evaluate`, no uploads).
- Uploads read only from the working directory (unless it is or contains your home folder), the temp dir, `~/Downloads`
  or `VIXI_CHROME_UPLOAD_ROOTS`; never through dot-folders or dotfiles, after resolving symlinks; at most 10 files and
  10 MB; read by the client's own process, not the shared daemon.
- Secrets are kept out of the model's context, with two exceptions: `chrome_evaluate`, whose result is whatever the
  agent's own script returned, and screenshots, which show whatever is visible on the page.
  - Passwords, card numbers, one-time codes and token-like fields (by type, autocomplete, name, label or placeholder)
    are masked in snapshots and reads, as are token-like attributes (`data-token`, a CSRF `<meta>`) in element HTML.
  - OAuth codes, signatures, SAML data, token-named and very long query values are redacted from every URL in every
    tool result: tab addresses, link targets and iframe sources in snapshots, attributes in HTML, URLs in page text and
    logs, relative links, the fragment and URLs nested in a redirect parameter.
  - DevTools data hides `Authorization`, `Cookie` and token-, key-, auth- or session-named headers, and redacts the URLs in
    `Location` and `Referer`. Bearer tokens, JWTs and well-known API keys are removed from console messages and
    headers; secret-named JSON, form and HTML values from response bodies; and a request body that looks like it holds
    credentials is not shown at all.
  - This is pattern matching: a secret shown as ordinary page text, or under a name nothing suggests is secret, can
    still be read.
- Tools act on the agent's own current tab by default, never on whatever tab you are looking at. Tabs you open while
  the agent clicks stay yours.
- **Pause** cancels the call that is running, a batch included, and refuses new ones. **Stop** and **Take over** do the same
  for one tab, and closing the tab is refused too.
- `chrome_handoff` shows the page's real hostname next to the agent's message, so a message cannot pretend to be
  another site.

## What it does not protect

- **The agent acts as you.** Anything you can do on a signed-in site, an agent with these tools can do. A page can try
  to talk the model into something (prompt injection). Vixi warns the model
  about page content, but it cannot make a model immune. Use clients that ask before destructive tools, watch the red Vixi tab group,
  and use **Pause**, **Stop** or **Disconnect** whenever you want.
- **A page can remove Vixi's bar and outline** from its own document with a script. The toolbar popup and the red tab group
  are outside the page's reach: trust those.
- **`chrome_evaluate` is on by default**: it runs JavaScript the agent writes in the page. Turn it off in the
  extension's options if you do not want that.
- **Malware running as your user** can read your browser profile anyway; Vixi does not try to defend against it.
- **Chrome's debugger banner** ("… started debugging this browser") appears while Vixi uses the debugger. That is
  Chrome telling you the truth; Vixi does not hide it. Chrome shows it on every tab, not only Vixi's, and resizes the
  page when it comes or goes, so Vixi keeps it steady while the agent works and lets it go about 10 minutes after the
  agent's last call or when the agent's tabs are closed. **Stop**, **Pause** and **Disconnect** let it go at once.
  Pressing **Cancel** on it stops Vixi on that tab.
