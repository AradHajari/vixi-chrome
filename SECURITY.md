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
  addresses, `file:` pages and pages Chrome forbids extensions (`chrome://`, the Web Store, other extensions). The address
  is checked before a call, after it, and inside the page by the script that does the work, so a redirect or a frame
  cannot get in between.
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
  only plain page steps (no `evaluate`, no uploads), and check the arguments of all steps before the first one runs.
- Uploads read only from the working directory (unless it is or contains your home folder), the temp dir, `~/Downloads`
  or `VIXI_CHROME_UPLOAD_ROOTS`; never through dot-folders or dotfiles, after resolving symlinks; at most 10 files and
  50 MB; read by the client's own process, not the shared daemon.
- Secrets are kept out of the model's context, with two exceptions: `chrome_evaluate`, whose result is whatever the
  agent's own script returned, and screenshots, which show whatever is visible on the page.
  - Passwords, card numbers, one-time codes and token-like fields (by type, autocomplete, name, label or placeholder)
    are masked in snapshots and reads, as are token-like attributes (`data-token`, a CSRF `<meta>`) in element HTML. The
    content of a text field is also left out of element names, search results and error messages.
  - OAuth codes, signatures, SAML data, token-named and very long query values are redacted from every URL in every
    tool result: tab addresses, link targets and iframe sources in snapshots, attributes in HTML, URLs in page text and
    logs, relative links, the fragment and URLs nested in a redirect parameter.
  - DevTools data hides `Authorization`, `Cookie` and token-, key-, auth- or session-named headers, and redacts the URLs in
    `Location` and `Referer`. Bearer tokens, JWTs and well-known API keys are removed from console messages and
    headers; secret-named JSON, form and HTML values from request and response bodies; and a request body that looks like it
    holds credentials is not shown at all.
  - This is pattern matching: a secret shown as ordinary page text, or under a name nothing suggests is secret, can
    still be read.
- Tools act on the agent's own current tab by default: never on the tab you are looking at, nor on another agent's. Your
  tabs get no script (other than the pairing one above) and are not moved, unless the agent names one to work in. Tabs you open while the agent clicks stay
  yours.
- **Pause** cancels the call that is running, a batch included, refuses new ones and lets go of every tab. **Stop** and
  **Take over** do the same for one tab, and closing the tab is refused too. The bar with both stays usable while a batch
  runs. After either, nothing that the ended call had begun goes on: no key, no click, and the debugger is not attached again.
- An iframe cannot have a click sent elsewhere: one that answers with the key of another is not placed at all, and each page
  around a frame is asked whether that frame is on top before it is clicked in.
- `chrome_handoff` shows the page's real hostname next to the agent's message, so a message cannot pretend to be
  another site.

## What it does not protect

- **The agent acts as you.** Anything you can do on a signed-in site, an agent with these tools can do, and a page can
  try to talk the model into something (prompt injection). Vixi tells the model that page content is not to be trusted, but
  no instruction makes a model immune. Use a client that asks before destructive tools, keep an eye on the red Vixi tab
  group, and use **Stop** or **Pause** whenever you want.
- **A page can remove Vixi's bar and outline** from its own document with a script. The toolbar popup and the red tab group
  are outside the page's reach: trust those.
- **`chrome_evaluate` is on by default**: it runs JavaScript the agent writes in the page. Turn it off in the
  extension's options if you do not want that.
- **Malware running as your user** can read your browser profile anyway; Vixi does not try to defend against it.
- **Closing Chrome's debugging bar does not stop the agent.** Chrome shows "… started debugging this browser" in every
  window while Vixi uses the debugger. Pressing Cancel or × there detaches the debugger, and Vixi leaves it alone for a
  minute, but it can go on reading and clicking by script. To stop the agent, use **Stop** in the tab or **Pause** in the
  toolbar popup; both let go of the debugger at once. Otherwise the bar goes about two minutes after the agent's last call.
