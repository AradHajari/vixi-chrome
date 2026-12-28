# How Vixi for Chrome works

```
 coding agent
     │  MCP over stdio
     ▼
 cli.mjs ─────────── one per agent session
     │  HTTP on 127.0.0.1, with a secret from a private file
     ▼
 daemon ──────────── shared by clients using the same port and data directory
     │  WebSocket on 127.0.0.1, server identity checked before login
     ▼
 extension background script (Chromium service worker or Gecko event page)
     ├── tabs, tabGroups ────────▶ tab ownership and grouping        (workspace.ts)
     ├── chrome.debugger ────────▶ Chromium input, capture and logs  (tools/cdp.ts)
     ├── tabs.captureTab ────────▶ Gecko viewport capture            (tools/screenshot.ts)
     └── scripting ───────────────▶ outlines, targets and DOM input   (page/agent.js)
                                   border, cursor and controls       (page/overlay.ts)
```

The extension is Manifest V3 TypeScript with no runtime dependencies. The server is one bundled Node.js file that needs
only [`ws`](https://github.com/websockets/ws).

## One click, step by step

The agent calls `chrome_act {kind: "click", name: "Rename", near: "report.pdf"}`.

1. **Check the arguments** ([`mcp.ts`](../src/mcp/mcp.ts)). Unknown or missing arguments and bad enum values never reach
   the browser.
2. **Choose the browser and tab** ([`mcp/route.ts`](../src/mcp/route.ts)): this session's current tab, in the browser it
   worked in last. Browsers number their tabs from the start each time, so a number from before a restart is refused until
   the agent has read the new list.
3. **Check permissions** (`tabTool` in [`common.ts`](../src/background/tools/common.ts)). Pause, Stop, Take over or a
   blocked URL ends the call here.
4. **Find the element and wait until it is ready** ([`target.ts`](../src/background/tools/target.ts)): "Rename" in the
   entry that says "report.pdf", scrolled into view, still, enabled and not covered.
5. **Click** ([`act.ts`](../src/background/tools/act.ts)). On Chromium the pointer follows a moving target and the
   debugger sends trusted events (`Input.dispatchMouseEvent`). A press that lands elsewhere fails with `missed`. Without
   a debugger the page script sends synthetic events.
6. **Report.** Vixi lets the page settle, checks the address again and returns what changed, with known secrets
   redacted.

## The server: one daemon, many agents

MCP clients start one process per session, which would take the browser connection down with it. So the first process
starts a detached daemon, and later ones find it through `bridge.json`, a private file with the port, version and a
secret that changes on each start. A newer client asks an older daemon to shut down and starts its own version.

The stdio process reads uploads itself, with its own working directory, permissions and upload roots. The daemon gets
only a [restricted environment](../SECURITY.md#pairing-and-local-processes).

**Routing.** Each session has a current tab per browser: the one it opened or used last, or after closing that itself, the
one it used before. If the current tab has gone, the call fails with `no_tab`, and the session has none until the agent names or
opens one. It is never swapped for another: what is meant for one tab, such as a text for a form, must not end up in a
different one. Any session can use a tab it names.

**Order** ([`lanes.ts`](../src/mcp/lanes.ts)). Within a session, calls naming different tab IDs run in parallel and
calls for one tab take turns. A call that relies on the current tab waits for earlier tab work and holds up later calls.
A dialog response skips the queue after three seconds, since the dialog may be what blocks it.

## The workspace: sharing a browser with its user

[`workspace.ts`](../src/background/workspace.ts) keeps one record per tab Vixi works in, and only it changes them. A tab
Vixi opens is `owned`: it opens in the background and joins the red **Vixi** group of its window or Zen Space. A user
tab that an agent names is marked while in use and stays where it is.

| State      | Means                                                                      | Ends                                                     |
| ---------- | -------------------------------------------------------------------------- | -------------------------------------------------------- |
| `active`   | A call is running, or ran in the last 15 seconds. Red border and cursor    | Goes `idle`                                              |
| `idle`     | The border dims                                                            | Overlay removed 90 seconds after the last call           |
| `stopped`  | **Stop** pressed. Running calls ended; new ones fail with `user_stopped`   | **Let Vixi continue** or **Dismiss**, or after 2 minutes |
| `takeover` | **Take over** pressed. Debugger detached; calls fail with `user_took_over` | **Hand back to Vixi**, or after 15 minutes               |

Two rules keep this right while many calls run at once:

- _State changes before the first `await`._ Releasing a tab takes several browser calls, and a call arriving meanwhile
  must see the new state. The release checks again before it takes the border down, in case the tab was reclaimed.
- _Look-then-act work runs one at a time._ Two opens at once would each find no Vixi group and make two. Opens share one
  queue; grouping has one per window.

Records live in `chrome.storage.session` to survive a background restart, and a watchdog alarm sweeps stale ones if
timers were lost.

**Stopping a call** can happen between keystrokes or halfway through a drag. The workspace aborts it and detaches the
debugger, input loops check for cancellation between steps, and Vixi tries to release held keys and buttons.

**New tabs** open in a window that already has Vixi tabs, else one with an active session, else the last focused one.
Among equals, the current tab's window wins. Incognito, popup and app windows never qualify.

**Unused tabs** do not pile up. A tab that an agent opens in the background is _spare_ at first: its address would bring back
the same. It stops being spare, for good, as soon as

- the agent uses any tool there but those that read, scroll, hover, wait or go to another address;
- a script of the agent's does more than read. Chrome itself finds that out: it runs the script with `throwOnSideEffect`,
  which stops it before it changes or declares anything or waits for something. If it is stopped, the tab is no longer
  spare, and only then the script runs without that. (So a script that only asks whether somebody has just clicked,
  `navigator.userActivation`, hears "no" there);
- another session uses the tab;
- the user has it in front, pins it or moves it to another group or none, or it plays sound, if only for a moment.

Every half minute the workspace closes the spare tabs that have not been used for 5 minutes and whose session has used
another tab of its own since. The last one of a session closes after 30 minutes. Their pages cannot ask to stay open, since
Chrome allows that only after a click or a key, or a script that runs as if there had been one, and all of those end being
spare. Tabs that pages open are never spare, and those of a server that does not name the session are not closed this way.
A tab is spare while it loads, too: if its call is cancelled, it closes at once unless the user has been there.

An agent that names one of the last 50 closed tabs is told the address to open again. Any tab that is not spare
leaves the group after 30 unused minutes and stays open. (Chrome saves a group that is still there when its window closes,
and shows it in the bookmarks bar.) After a restart of the browser or an update of the extension nobody knows what the tabs
in the group were for, so they too only leave it. After **Pause** or **Disconnect** it touches no tab.

**While the user drags a tab**, Chrome refuses to create, close, select or group tabs in any window. `afterDrag`
([`tabs.ts`](../src/background/tools/tabs.ts)) retries for up to 10 seconds, looking up windows and groups anew each
time.

**The overlay** (border, cursor and bar) is injected only into workspace tabs. It draws in a closed shadow root on
`<html>`, outside `<body>`, so page styles do not reach it and page reads do not see it. A page from the back/forward
cache, or one that outlived an extension reload, misses the cleanup message, so the script also checks and removes
itself. The bar lets clicks through while input is sent, since the target may lie under it. During a long drawing it
stays usable unless a stroke passes under it.

## Tabs that open other tabs

A `target="_blank"` link can bring a new tab to the front while the user is typing. To give them their tab back, Vixi
must know whose popup it is. For a click in a background tab Chrome can report:

```
Page.windowOpen   url=/next                       (DevTools event, from the agent's tab)
tabs.onCreated    openerTabId=<the user's tab>    url=""    active=true
tabs.onActivated  <the new tab>
```

The opener is wrong (Chrome names the selected tab, not the clicked one) and the address is empty. So `watchPopups`
matches the first two events, in either order. Each `Page.windowOpen` accounts for one new tab, and a tab with the wrong
opener is claimed only against one, with the same address if it has any. A tab the user opens has no such event and is
left alone.

Focus returns to the tab the user selected last, even if that was during the click, and to their window if `window.open`
made its own. Without the debugger, Vixi can match only a correct opener.

## Chromium input and debugger sessions

In a hidden tab Chrome stops animation frames, slows timers and may never finish a screenshot. The debugger's
`Emulation.setFocusEmulationEnabled` makes the page behave as if in front, while the user's tab stays selected.

**The debugging bar.** Pages resize whenever Chrome's bar appears or disappears, so Vixi keeps the debugger attached
between calls. It normally detaches when the workspace releases a user tab after 90 seconds, or, for its own tabs, once
the debugger has been quiet everywhere for two minutes. Stop, Take over, Pause and Disconnect detach at once. If the
user closes the bar (`canceled_by_user`), Vixi waits a minute before attaching to that tab again.

**Interrupted input.** [`withCdpAction`](../src/background/tools/common.ts) may fall back to scripted input only until
the action calls `commit()`. After that, losing the debugger or tab returns `outcome_unknown`, and nothing is replayed.

- [`lockSession`](../src/background/tools/cdp.ts) pins the action to one debugger session ID, so no later command
  silently attaches a replacement. It is reference counted, so overlapping actions can finish in either order.
- [`browser.fill`](../src/background/tools/act.ts) shares one `committed` reference with its fields. Even if the
  tab-close signal wins the race, the call knows input began, and the fill and its batch stop.
- [`heldButtons`](../src/background/tools/extra.ts) ties each held button to the tab and session that accepted it.
  Detaching or closing the tab clears it, so a later session cannot inherit a drag.

**Service worker restarts.** A debugger session can outlive the worker, and attaching again fails with the same "already
attached" as for someone else's. A harmless command tells which it is: only the owner's go through.

**Drawing goes by the clock.** Chrome gives a page one mouse move per frame, then answers. Waiting for every answer
turned a 150 ms stroke into three seconds; waiting for none drops moves and turns a circle into an octagon. So Vixi
sends moves when they are due and waits only for the fewest that keep straight lines within one pixel of the path
(Douglas-Peucker). A straight stroke needs two; a tight spiral takes a little longer.

**A drag checks what it picks up.** Google Sheets lays an empty pane over each chart, and only a click on it makes the
chart movable. If the element at the start is empty and exactly covers the one beneath, Vixi clicks it first and reports
`selected_first`. Many pages also ignore a drag's first few pixels, so the first move is a small nudge and the object
ends where it was asked to.

**Modifier keys are really pressed.** Some editors ignore the Shift, Ctrl, Alt and Cmd flags on mouse events and watch
the keyboard, so clicks and drags send key events too.

## Firefox and Zen

[`npm run build:firefox`](../scripts/build.mjs) builds **Vixi Browser** (`vixi-browser@tavix.dev`, Firefox 140+), a
Manifest V3 event page (`background.scripts`) without the `debugger` permission. What that rules out is in the
[capability table](PROTOCOL.md#browser-capabilities).

- **Loopback.** An explicit extension-page CSP (`script-src 'self'`) keeps Gecko from upgrading the daemon's `ws://` to
  `wss://`.
- **Telling Zen apart.** Zen can call itself "Firefox" in its user agent and browser name. Before registering, Vixi
  awaits [`runtime.getBrowserInfo()`](../src/background/config.ts) and checks for a `zen` property, giving
  `browser: "zen"` and a label such as "Zen on macOS".
- **Zen Spaces.** `tabs.query({})` can omit tabs after a Space switch, so
  [`allKnownTabs`](../src/background/tools/tabs.ts) recovers owned ones with `tabs.get(id)`. A group is reused only if a
  query finds visible members, so a hidden Space cannot pull a new tab out of the current one.
- **Early injection.** The [overlay](../src/page/overlay.ts) can arrive before `<html>` exists, and appending to
  `document` could replace the page root. A `MutationObserver` waits for `document.documentElement`, and disconnects
  then or on unmount.
- **Keepalive.** WebSocket traffic alone can leave the event page idle, so the
  [20-second heartbeat](../src/background/connection.ts) also calls `runtime.getPlatformInfo()`. That keeps long waits
  and handoffs alive.

## Finding what the agent means

Naming an element saves a snapshot but risks a wrong click nobody notices. A refusal costs one call, so the rules
(`byName` in [`agent.js`](../src/page/agent.js)) are strict:

- **Whole words.** "Subscribe" is not "Unsubscribe", and "Item 1" is not "Item 10". Exact matches go first; a partial
  one is reported as `matched`.
- **`near` means the same entry:** its table row, list entry or card, or the heading over it. With "Delete" on
  Production's row only, `near: "Staging"` is an error.
- **No guessing.** Several matches fail with `ambiguous`, listing up to six candidates by `ref` and surroundings. If
  nothing matches, the error may suggest up to three close names.
- **Options come from the opened list:** inside the list the control points to, or something that appeared since. The
  same word in a tree or table elsewhere does not count.

For lists, dates and checkboxes drawn by the page, `select` and `fill` do what a user does: open the list, scroll to the
row, click it, and type if the list searches. Checked on the public demos of MUI, Ant Design, Radix, shadcn/ui, Headless
UI, Chakra, Angular Material, React Aria, react-select and Select2.

## When to wait

Waiting inside the call saves the agent a turn when something is only late.

| Stage                                    | What Vixi waits for                        |                                         Time limit |
| ---------------------------------------- | ------------------------------------------ | -------------------------------------------------: |
| Finding a target by name or selector     | Visible, stable and enabled element        | 2 s, or 5 s while the page loads or waits for data |
| Checking for obstructions                | A covering element to move away            |        1 s on a settled page, longer on a busy one |
| Reporting an action, or reading after it | Document load and relevant requests        |                   3 s for data, 10 s while loading |
| Moving to the next step of a batch       | Signs of navigation, then any new document |                    50 ms, up to 10 s while loading |

A `ref` that is gone fails at once, since waiting cannot bring it back. The debugger tracks data requests, leaving out
streams, long polls and images. Without it, Vixi sees tab loading and DOM conditions but not network idle.

Each step of a [batch](PROTOCOL.md#batches) waits for its own target, so "Rename" can follow the click that opens a slow
menu.

## Reading a page

The page agent walks the DOM, including open shadow roots, and writes one line for each thing that can be used:

```
- textbox "Email" [ref=e4] value="a@b.co"
- button "Place order" [ref=e9]
```

- **Scoped reads.** Labelled regions, groups and forms get a ref too. The agent can read only that part, or drop a card
  into a column that is still empty.
- **`find` returns lines, not the page:** each match with a little text around it, or its whole table row, where the
  wanted value usually is.
- **Open and read in one call.** With `snapshot: true`, `chrome_open` and `chrome_navigate` return the outline once the
  page has its data.
- **A ref is the element itself**, held in a `WeakRef`. It survives changes around the element, never comes to mean
  another one, and does not keep a removed one in memory. Refs belong to one document and frame, and start over when a
  page gets a new page agent.
- **Iframes** each run their own page agent. A frame can see that it is, say, the third of five, and its parent says the
  same of each `<iframe>`, so they are paired without messages the page could hear. Where positions are unclear, a frame
  is placed by URL if exactly one fits, and otherwise left out. Offsets are added up, so a click on `f3:e12` (element 12
  in frame 3) lands on the right pixel, once each surrounding page confirms that the `<iframe>` is on top there.
- **What the user did.** Trusted clicks, keys and scrolls that Vixi did not send are reported as `user_activity`, so the
  agent reads again instead of overwriting the user's work.

Actions return only [what the agent could not expect](PROTOCOL.md#action-results), and so does each batch step. On 439
batches from four agents, that made replies 57% smaller. [COMPARISON.md](COMPARISON.md) has token counts against other
servers.

## Screenshots without a flash

Passing `Page.captureScreenshot` a rectangle and scale makes Chrome draw one frame at another pixel ratio on a
high-density screen, and a heavy page visibly flashes. Vixi captures the screen at its native ratio, then crops and
scales on an `OffscreenCanvas`. At scale 1, one image pixel is one CSS pixel; otherwise divide image coordinates by the
reported `scale` before clicking. Only a full-page picture that reaches past the screen makes the page redraw.

**The red edge** stays on screen, since hiding it looked like flicker, and is removed from the picture afterwards. Its
strength at each distance from the side is known, so the page under the glow follows from
`pixel = page × (1 − alpha) + red × alpha`. Only the solid 3 px line hides anything, and is approximated from the pixels
beside it. The bar and cursor fade out for the capture. If the edge is not where the sums expect it, for example under a
page's dialog, the picture is taken again with everything hidden.

**Capture is by tab ID.** Vixi never calls `captureVisibleTab`, which takes whichever tab is selected. Chromium without
a debugger returns `not_allowed`. On Firefox and Zen, [`captureTabById`](../src/background/tools/screenshot.ts) calls
`tabs.captureTab(tabId)` and compares the tab's URL before and after. If it changed, the image is discarded and the call
returns `outcome_unknown`. It uses `window.innerWidth` when available to account for zoom.

## Security decisions

[SECURITY.md](../SECURITY.md) lists what is protected and what is not. Two decisions shaped the code:

- **The server proves itself first.** It signs the extension's nonce _and its own port_
  ([handshake](PROTOCOL.md#challenge-and-response-vixi-browser-2)). Without the port, an impostor could pass the
  challenge on to the real daemon and use its answer.
- **Addresses are checked inside the document too**, including in frames, because a tab can navigate between the
  extension's check and the page script.

## Tests

Unit tests cover the parts with logic of their own, with simulated browser APIs for Gecko. End-to-end tests run the
built Chromium extension against the real server: they start an impostor on the daemon's port, and check every frame
drawn during a capture for a changed size or a missing red edge. [CONTRIBUTING.md](../CONTRIBUTING.md) has the commands.

## Where to start reading

- **The tools and their arguments:** [`tools.ts`](../src/mcp/tools.ts)
- **Which browser and tab a call goes to:** [`route.ts`](../src/mcp/route.ts)
- **What happens around every call on a tab:** `tabTool` in [`common.ts`](../src/background/tools/common.ts)
- **Tabs, windows, popups, Stop and Take over:** [`workspace.ts`](../src/background/workspace.ts)
- **The debugger's life:** [`cdp.ts`](../src/background/tools/cdp.ts)
- **Finding, waiting for and acting on an element:** [`target.ts`](../src/background/tools/target.ts),
  [`act.ts`](../src/background/tools/act.ts), [`settle.ts`](../src/background/tools/settle.ts)
- **Batches, drawing and handoff:** [`extra.ts`](../src/background/tools/extra.ts)
- **Outlines, refs and frames:** [`agent.js`](../src/page/agent.js), [`frames.ts`](../src/background/tools/frames.ts)
- **Pairing and the handshake:** [`connection.ts`](../src/background/connection.ts), [`bridge.ts`](../src/mcp/bridge.ts)
- **Blocked addresses and redaction:** [`policy.ts`](../src/background/tools/policy.ts),
  [`redact.ts`](../src/shared/redact.ts)
