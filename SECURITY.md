# Security

Whoever can use the Vixi server can act as you, on every site you are signed in to, in every browser paired with it.
Pair only with a server you trust.

## Reporting a vulnerability

Report privately through **GitHub → Security → Report a vulnerability** on this repository, not in a public issue.
Include steps to reproduce and the browser, extension and daemon versions (`node dist-mcp/cli.mjs status` shows the
daemon's while it runs). You will get an answer within a week.

## What can still go wrong

- **A page can talk the model into something.** Vixi tells it to distrust page content and to ask before sending,
  buying, deleting or sharing, but no instruction makes a model immune. Use a client that asks for your approval.
- **`chrome_evaluate` runs JavaScript the agent writes.** It is on by default on Chromium and can be turned off in the
  extension's options. Firefox and Zen do not have it.
- **A remote agent can do everything a local one can.** A restricted SSH key still reaches every paired browser and the
  upload folders. For a host you trust less, use
  [a separate profile and server](README.md#agent-on-another-machine-tailscale--ssh) with narrow upload folders.
- **Malware running as your user** can read your browser profile anyway, and Vixi does not defend against it.

## Pairing and local processes

- **Web pages cannot send browser commands.** The daemon listens only on `127.0.0.1`, checks `Host` and `Origin`, and
  sends no CORS headers ([exact rules](docs/PROTOCOL.md#loopback-http-127001port)).
- **Pairing needs your click.** The pairing script runs only on top-level `http://127.0.0.1` and `http://localhost`
  pages, and accepts an offer only for the page's own origin. A code works once and expires after 10 minutes.
- **A program that takes the port cannot get the token** or revoke the pairing. The extension pins the server's public
  key at pairing, and the server must sign a fresh nonce and its port on each connection. If the key at an address
  changes, check the server before you disconnect and pair again.
- **Secrets are readable only by your user.** Token hashes, the server's key and a per-run client secret are `0600`
  files in `VIXI_CHROME_HOME`, a `0700` directory.
- **The daemon does not inherit your agent's API keys.** It starts in your home directory with only system, path, locale
  and temp variables, plus `VIXI_CHROME_HOME` and `VIXI_CHROME_PORT`.

## Tabs and actions

- **Each session has its own current tab per browser.** This is a default, not a wall: an agent can list your tabs and
  work in one it names. Closing a tab always needs an explicit target.
- **Some addresses are blocked:** Vixi's own server, and known cloud metadata and link-local addresses. They are checked
  before and after each action, and again inside the document. Other localhost and LAN sites are allowed.
- **Protected pages cannot be read or scripted:** `file:`, `chrome://`, `about:`, extension stores and the like. An
  agent can still open `about:blank`, and close a tab that shows a protected page.
- **Batches are checked first.** Every step's top-level arguments are validated before any step runs. A batch cannot run
  `evaluate`, upload files or close tabs, so your client can ask about those separately.
- **Stop** (2 minutes) and **Take over** (15 minutes) end the work in one tab and refuse further actions there, closing
  it included. After Stop, both **Let Vixi continue** and **Dismiss** end the hold at once. **Pause** covers the whole
  browser. **Disconnect** also forgets the pairing, and asks the server to revoke it if it can be reached. All release
  the debugger. None can undo a click or request already sent.
- **Vixi closes tabs by itself** only if an agent opened them, did nothing but read there and has not used them for a while,
  and you have never looked at them ([the exact rule](docs/ARCHITECTURE.md#the-workspace-sharing-a-browser-with-its-user)). None while Vixi is paused.
- **Closing Chrome's debugging bar is not Stop.** Each affected tab goes without the debugger for a minute, but reading
  and scripted input still work there, and other tabs can go on using it.
- **The bar in the page can be faked.** Its closed shadow root keeps page styles out, but a page can still remove or
  copy it. If it looks wrong, use the toolbar popup, which pages cannot reach. `chrome_handoff` shows the page's
  hostname, but check the address bar before you type anything sensitive.
- **Interrupted input is never replayed.** If the debugger or tab is lost after debugger input starts, the action stops
  with `outcome_unknown`, along with the form fill or batch around it. A scripted action can return `invalid` or
  `no_tab` instead. Earlier steps are not rolled back, so look at the page first.
- **Screenshots target one tab by ID**, never the tab in front. If the address changes during a capture on Firefox or
  Zen, the image is discarded. Chromium without a debugger refuses to capture.

## The live preview

In T3 Code, Vixi and other apps that show MCP Apps, the chat has [a live picture](docs/PREVIEW.md) of the tab your agent
works in.

- **Everyone who has the chat open sees it**, on every device: your phone too, if the chat is open there. It is the tab
  as you would see it, signed in and **not redacted**.
- **Take over**, **Stop**, a handoff, and pages that Vixi may not read (incognito tabs, `chrome://`) remove the picture
  at once. It returns when Vixi works in the tab again.
- **Vixi writes no picture to disk** and sends them nowhere but to the app with the chat, over the connection that runs the
  agent's tools. The agent's model does not get them. Its own screenshots are separate.
- Only tabs an agent has worked in are shown, and live only while it does, until 90 seconds after its last call.
- **The last picture stays in the chat** when the work is over, one per card. The agent's server keeps it in memory, for the
  last 20 cards and until the chat's agent stops. There is none of a tab that you had taken over or been handed, that Vixi may
  not read, or that somebody else had by then. It is what the agent left, or in a card that
  was open, what that showed last.

## Uploads

The `cli.mjs` process reads the files, on the machine it runs on: at most 10 files and 50 MiB in total. Paths must be
absolute. Symlinks are resolved first, and dotfiles and dot-folders under an allowed folder are refused.

The allowed folders are the temp directory, `~/Downloads` and the working directory, unless that is a filesystem root,
your home directory or a parent of it. `VIXI_CHROME_UPLOAD_ROOTS` replaces them all.

## Redaction

Vixi masks common secrets in text results by pattern. A secret shown as ordinary page text, or under a name that does
not suggest one, can get through. **Screenshots and `chrome_evaluate` results are not redacted.**

- **Pages:** password, card, one-time-code and token-like fields are masked. Text field contents are left out of element
  names, and sensitive attributes such as `data-token` are masked in HTML.
- **URLs:** OAuth codes, signatures, SAML data, token-like parameters, long query values and nested redirect URLs are
  redacted, also in links, frame sources, page text and logs.
- **DevTools:** headers such as `Authorization` and `Cookie` are masked, and URLs in `Location` and `Referer` redacted.
  Known tokens and keys are removed from logs, and secret-named values are masked in bodies. A request body that looks
  like it holds credentials is not shown.
