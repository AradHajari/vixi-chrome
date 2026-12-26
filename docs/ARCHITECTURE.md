# How Vixi for Chrome works

Vixi for Chrome lets a coding agent work in background tabs in your signed-in Chromium, Firefox or Zen browser.
Four constraints shape the design.

1. A person and several agents can share the same browser.
2. Browsers throttle background tabs and expose different input and capture APIs.
3. A model needs to find a control without reading the entire page on every turn.
4. A signed-in browser gives the agent access to real accounts. Pages and local processes can be hostile.

- [The parts](#the-parts)
- [One click, step by step](#one-click-step-by-step)
- [The server: one daemon, many agents](#the-server-one-daemon-many-agents)
- [The workspace: sharing a browser with its user](#the-workspace-sharing-a-browser-with-its-user)
- [Tabs that open other tabs](#tabs-that-open-other-tabs)
- [Chromium input and debugger sessions](#chromium-input-and-debugger-sessions)
- [Firefox and Zen](#firefox-and-zen)
- [Finding what the agent means](#finding-what-the-agent-means)
- [When to wait](#when-to-wait)
- [Saying what came of it](#saying-what-came-of-it)
- [Reading a page](#reading-a-page)
- [Where the tokens and the seconds go](#where-the-tokens-and-the-seconds-go)
- [Screenshots without a flash](#screenshots-without-a-flash)
- [Security](#security)
- [Tests](#tests)
- [Where to start reading](#where-to-start-reading)

## The parts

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

The extension is TypeScript on Manifest V3 with no runtime dependencies. The server is one bundled Node.js file whose only
dependency is [`ws`](https://github.com/websockets/ws).

## One click, step by step

The agent calls `chrome_act {kind: "click", name: "Rename", near: "report.pdf"}`.

1. **Check the arguments** ([`mcp/mcp.ts`](../src/mcp/mcp.ts)). Unknown arguments, missing required fields and invalid enum values
   are refused before anything reaches the browser.
2. **Choose the browser and tab** ([`mcp/tools.ts`](../src/mcp/tools.ts)). With no browser or tab named, the server
   uses the online default or the only connected browser, then this session's current tab there.
3. **Check permissions** (`tabTool` in [`tools/common.ts`](../src/background/tools/common.ts)). A paused extension,
   a stopped tab, a user takeover or a blocked URL prevents the click. The workspace links the call to the tab so
   **Stop** can cancel it.
4. **Find the element, and wait until it is ready** ([`tools/target.ts`](../src/background/tools/target.ts)). The page is
   searched for the control called "Rename" in the entry that says "report.pdf". It is scrolled into view, and the page is
   asked what is on top at that point. While the element is missing, moving, disabled or covered, Vixi looks again for a
   moment, then fails and says which of these it was.
5. **Click** ([`tools/act.ts`](../src/background/tools/act.ts)). On Chromium the pointer follows a moving target.
   The debugger sends trusted mouse events through `Input.dispatchMouseEvent`. If the page reports that the press
   landed elsewhere, the call fails with `missed`. Without a debugger the page script dispatches synthetic input.
6. **Report.** Vixi waits briefly for the page to settle, checks the tab's address again and reports changes. With
   the debugger attached it can also report failed requests. The extension redacts known secret patterns in the result.

## The server: one daemon, many agents

An MCP client usually starts a child process for the life of a session. Keeping the browser connection in that
process would disconnect the browser whenever the session ended.

Instead, the first stdio process starts a detached daemon. Other sessions find it through `bridge.json`, a private
file containing the port, version and a secret that changes on each start. When a newer client finds an older daemon,
it asks the daemon to shut down and starts the new version.

The stdio process reads uploads using its own working directory, permissions and upload roots. With SSH, this process
runs on the browser host. The detached daemon starts in the user's home directory and inherits only paths, locale,
temporary directory and system settings plus `VIXI_CHROME_HOME` and `VIXI_CHROME_PORT`.

Each `cli.mjs` session has a separate current tab for each browser. If that tab is already gone **before dispatch**,
the server tries the session's other owned tabs, most recent first. If none remain, it returns `no_tab`. A tab closing
during the call never triggers a retry on another tab. Sessions share access to explicitly named tabs.

Within a session, calls naming different tab IDs can run in parallel. Calls for the same tab normally run in order.
A call that depends on the current tab waits for earlier tab work and holds up later calls. A dialog response can
skip the queue after three seconds to unblock the page ([`lanes.ts`](../src/mcp/lanes.ts)).

## The workspace: sharing a browser with its user

[`workspace.ts`](../src/background/workspace.ts) keeps one record per tab Vixi works in, and is the only file that changes
them. It decides whose a tab is, whether Vixi may act on it, where new tabs open, and what the page shows.

**Whose tab it is.** A tab Vixi opens is `owned`. By default it opens in the background and joins a red **Vixi** group
in its window or Zen Space. An agent can name a user tab explicitly. Vixi marks it while in use and leaves it in place.

**Tab states**

| State | Means | Ends |
| --- | --- | --- |
| `active` | A call is running, or ran in the last 15 seconds. Red border and cursor. | Goes `idle` |
| `idle` | The border dims. | After 90 seconds without a call, Vixi removes the overlay |
| `stopped` | The user pressed **Stop**. Running calls ended; new ones fail with `user_stopped`. | **Let Vixi continue**, or after 2 minutes |
| `takeover` | The user pressed **Take over**. Calls fail with `user_took_over`; the debugger is gone. | **Hand back to Vixi**, or after 15 minutes |

Two rules keep this right while many calls run at once:

- *State changes before the first `await`.* JavaScript does not interrupt a function between awaits, so a call that arrives
  while a tab is being released, which takes several browser calls, already sees the new state. The release checks
  once more before it takes the border down, because the tab may have been claimed again meanwhile.
- *Work that looks before it acts runs one at a time.* Opening a tab means "find the window and the group, else make them".
  Two at once would each find nothing and make two. Opens go through one queue, and grouping through one per window.

The extension stores records in `chrome.storage.session` so they survive a background restart. A watchdog alarm
sweeps stale records when timers have been lost.

**Stopping a call.** Stop can arrive between keystrokes or halfway through a drag. The workspace aborts the linked
call and detaches the debugger. Input loops check cancellation between steps. On detach Vixi tries to release held
keys and buttons. It cannot undo events the page has already received.

**Where a new tab opens.** Vixi prefers a window with its own tabs, then one with an active session, then the last
focused normal window. Within a set of candidates it prefers the current tab's window. It excludes incognito, popup
and app windows. After 30 minutes of inactivity a tab leaves the group to avoid cluttering Chrome's bookmarks bar.

**While the user drags a tab**, in any window, Chrome refuses to create, close, select or group tabs. It does so before it has
done anything, so `afterDrag` in [`tabs.ts`](../src/background/tools/tabs.ts) tries again until they let go, for up to 10
seconds. Every change a call makes to tabs goes through it. Each try looks up the windows and groups anew, because the drag
may have moved or closed them.

**What the page shows.** The border, the cursor and the bar with **Take over** and **Stop** are one script, injected into
the tabs in the list and into no other tab. It draws in a closed shadow root on `<html>`, outside `<body>`, so page styles do
not reach it and page reads do not see it. A page that comes back from the back/forward cache, or that outlived a reload of the
extension, missed the message to take the border down, so the script also checks for itself and removes itself.

A click meant for the page can land where the bar is. While input is being sent, the bar therefore lets clicks through. A
long drawing would make Stop useless that way, so the extension also says where the strokes go, and the bar stays usable
unless one passes under it.

## Tabs that open other tabs

A link with `target="_blank"` can bring a new tab to the front while the user is typing. Vixi needs to identify the
agent's popup before it can restore the user's tab. Chromium provides an extra signal through the debugger.

Chrome can report this sequence for a click in a background tab.

```
Page.windowOpen   url=/next                       (DevTools event, from the agent's tab)
tabs.onCreated    openerTabId=<the user's tab>    url=""    active=true
tabs.onActivated  <the new tab>
```

The opener is wrong: Chrome names the tab that was selected in the window, not the one that was clicked. The address is
still empty. Going by `openerTabId`, a tab the agent opened would be the user's; going by "a tab appeared while the agent
clicked", a tab the user opened at that moment would be the agent's.

`watchPopups` matches the two events. Every `Page.windowOpen` from the agent's tab counts for one new tab, and a tab with the
wrong opener is taken only against such an event, and only if its address, where there is one, is the same. The two can
arrive in either order. A tab the user opens has no such event and is left alone. The tab the user goes back to is the one
they selected last, even if that was during the click. For `window.open` with a size, which makes a window of its own, the
user's window gets the focus back. Without the debugger, Vixi can match a direct opener but cannot use
`Page.windowOpen` to resolve a misleading one.

## Chromium input and debugger sessions

`chrome.debugger` gives an extension the DevTools Protocol for one tab. Vixi uses it for mouse and keyboard input,
screenshots, scripts, and the console and network logs.

It also solves the background problem. In a hidden tab Chrome stops animation frames, slows timers and may never finish a
screenshot. `Emulation.setFocusEmulationEnabled` makes the page behave as though it were in front, while the tab stays where
it is and the user's stays selected.

**The debugging bar.** Chrome shows the bar in every window. When it appears or disappears, pages resize and may
visibly redraw. To avoid repeated redraws, Vixi keeps the debugger attached between calls. It normally detaches
when the workspace releases a user tab after 90 seconds. For a Vixi-owned tab it can stay attached until the
debugger has been quiet across all tabs for two minutes. Stop, Take over, Pause and Disconnect release it immediately.

**Closing the bar.** Cancel and × both detach the debugger with `canceled_by_user`. Vixi waits a minute before
trying to attach again. The agent can still use scripted actions. To stop it, use the controls in the tab or popup.

**Interrupted input.** [`withCdpAction`](../src/background/tools/common.ts) can use a scripted fallback before the
debugger action calls `commit()`. After that point, a lost debugger session or a closed tab can leave the outcome
uncertain. Vixi returns `outcome_unknown` instead of replaying the input. Inspect the page before trying again.

- [`lockSession`](../src/background/tools/cdp.ts) pins the action to a debugger session ID. The lock is reference
  counted so overlapping actions can finish in either order. A later command cannot silently attach a replacement
  session while the lock is held.
- [`browser.fill`](../src/background/tools/act.ts) shares the same `committed` reference across the outer call and
  its field scopes. Even if the outer tab-close signal wins the race, it sees that input began. An uncertain outcome
  stops the fill and the enclosing batch, even with `continueOnError`.
- [`heldButtons`](../src/background/tools/extra.ts) records the tab and debugger session that accepted each button
  state. Detaching or closing the tab clears it. A later session cannot inherit a drag.

**Service worker restarts.** An existing debugger session can survive a restart. Attaching again
fails with the same "already attached" as for someone else's. Vixi then sends a harmless command. Only the owner's commands
go through, so the answer tells which it is.

**Drawing goes by the clock, and slows down for curves.** Chrome gives a page one mouse move per frame, the latest, and
answers a move once the page has had it. Waiting for every answer costs a frame per point, so a stroke meant to take 150 ms
took three seconds. Waiting for none turns a quick circle into an octagon, because the moves in between are dropped. So the
moves are sent at the times they are due, and Vixi waits only for those that hold the shape: the fewest points between which
straight lines stay within one pixel of the path (Douglas-Peucker). A straight stroke needs two and takes the time asked
for; a tight spiral needs many and takes a little longer.

**A drag checks what it is about to pick up.** Google Sheets lays an empty element, a pane, over each chart. A chart moves only
once it is selected, and only a click on that pane selects it, so a plain drag was sent, was reported as done, and moved
nothing. Vixi looks at the element under the starting point. If it is empty and exactly covers the one beneath, it gets a
click first, and the result says `selected_first`. Many pages also ignore the first few pixels of a drag, to tell it from a
click, and count the distance from there. So the first move is a small nudge, and the object ends where it was asked to.

**Keys held during a click or a drag are really pressed.** A mouse event carries flags for Shift, Ctrl, Alt and Cmd, and most pages
read those. Some editors watch the keyboard instead, so a Shift+drag that only set the flag selected nothing in them.

## Firefox and Zen

[`npm run build:firefox`](../scripts/build.mjs) builds **Vixi Browser** in `dist-firefox/`. Its Manifest V3 event
page uses `background.scripts`, with no `debugger` permission. The Gecko ID is `vixi-browser@tavix.dev` and the minimum
Firefox version is 140. An explicit extension-page CSP (`script-src 'self'`) keeps Gecko from upgrading the daemon's
loopback `ws://` connection to `wss://`. The unsigned build loads as a temporary add-on until browser restart.

- **Browser identity.** Zen can report “Firefox” in both the user agent and the browser name. Before registering,
  Vixi awaits [`browser.runtime.getBrowserInfo()`](../src/background/config.ts) and checks for a `zen` property.
  That yields `browser: "zen"` and a default label such as “Zen on macOS”.
- **Zen Spaces.** [`allKnownTabs`](../src/background/tools/tabs.ts) uses `tabs.get(id)` to recover owned tabs omitted
  by `tabs.query({})` after a Space switch. The workspace reuses a `tabGroups` group only if a query finds visible
  members, so an empty result from a hidden Space cannot draw a new tab out of the current one.
- **Overlay timing.** Gecko can inject the [overlay](../src/page/overlay.ts) before `<html>` exists. A
  `MutationObserver` waits for `document.documentElement` and disconnects when it appears or the overlay unmounts.
  Appending to `document` itself could replace the page root.
- **Keepalive.** WebSocket traffic alone can leave the event page idle. The [20-second heartbeat](../src/background/connection.ts)
  also calls `runtime.getPlatformInfo()` on Gecko to keep long waits and handoffs alive.
- **Input and capture.** Clicks, typing and drags use synthetic DOM events, which a page can ignore. Background
  screenshots use [`tabs.captureTab(tabId)`](#screenshots-without-a-flash). Raw mouse input, drawing, dialog handling,
  arbitrary JavaScript, DevTools logs and network-idle waits require the Chromium debugger and return `not_allowed`.

## Finding what the agent means

An agent can name an element by the words on it, as a person would: `name`, and where several have that name, `near` for
words beside the right one. That saves the snapshot it would otherwise need first. It also makes a new kind of mistake
possible, clicking the wrong thing without knowing it. The rules ([`page/agent.js`](../src/page/agent.js), `byName`) are
therefore strict, and an answer that says no costs one call:

- **Whole words.** "Subscribe" is not "Unsubscribe", and "Item 1" is not "Item 10". An exact match goes before a partial
  one, and an answer that took a partial one says so (`matched`).
- **`near` means the same entry.** The words must be in the same table row, list entry or card, or in the heading over it,
  and not in the one next to it. That holds also when only one element has the name: with "Delete" on Production's row
  only, `near: "Staging"` is an error.
- **No guessing.** If several fit, the call fails with `ambiguous` and lists a `ref` and the surroundings of each. The next
  call can use one, without another snapshot. If none fits, it lists the closest names on the page.
- **An option comes from the list that was opened.** Vixi notes what was on the page before a list opens. An option is one
  inside the list that the control points to, or else something that came up since. The same word in a tree or table
  elsewhere is not an option.

Lists, dates and checkboxes are drawn by the page on most sites. `select` and `fill` work the way a user does: open the list,
scroll it until the row is there, click it, and type if the list searches. They were checked on the public demos of MUI, Ant
Design, Radix, shadcn/ui, Headless UI, Chakra, Angular Material, React Aria, react-select and Select2.

## When to wait

A missing element may appear a moment later. Vixi waits within the call so the agent can act without spending
another turn checking the page.

| Stage | What Vixi waits for | Time limit |
| --- | --- | ---: |
| Finding a target | Visible, stable and enabled element | 2 s, or 5 s while the page loads or waits for data |
| Checking for obstructions | A covering element to move away | 1 s on a settled page |
| Reporting an action or reading after it | Document load and relevant request completions | 3 s for data, 10 s while loading |
| Moving to the next action in a batch | A short pause to detect navigation, then any new document | 50 ms initial pause, up to 10 s while loading |

The debugger tracks relevant data requests and excludes streams, long polls and images. Without it, Vixi can
observe tab loading and DOM conditions, but cannot wait for network idle.

`chrome_batch` runs up to 50 steps in one round trip. Each step waits for its own target. A click on “Rename”
can follow a click that opens a menu even if the menu takes a moment to appear. The server checks each step's
top-level arguments before dispatch. Stop, Take over and `outcome_unknown` end the batch even with
`continueOnError`.

## Saying what came of it

"Clicked" does not mean that anything happened, and an agent that believes it did goes on with a false picture. So an action
looks at the result and says what it found:

- `checked`, after a click on a checkbox, switch or radio button, and a note when the click did not change it.
- `value`, when a field holds something else than what was typed: a mask, a length limit, a page that refused it. A select
  whose page puts the old value back is an error.
- `appeared`: a dialog, an alert or a message that came up. This is usually how a page says that a form was not accepted.
- `failed_requests`: `POST /orders 422`. The page may show nothing at all.
- `new_tabs`, `dialog_open`, and `user_activity` when the user did something in the tab since the last call.

What is as expected is left out, so most answers are one short line.

## Reading a page

The page agent walks the DOM, including open shadow roots, and writes one line for each thing that can be used:

```
- textbox "Email" [ref=e4] value="a@b.co"
- button "Place order" [ref=e9]
```

On five public pages, the text of the whole page in this form took 53,508 tokens, where Playwright MCP's snapshot took
124,492 ([method and results](COMPARISON.md)). The default leaves out what cannot be acted on, and is smaller again.

**Named parts have a ref too.** A region, group or form with a label gets one, even though it cannot be clicked.
The agent can then read only that part, or drop a card into a column that has nothing in it yet.

**`find` answers with the line, not the page.** It returns the elements that match and a little of the text around each. For a
match in a table, that is the whole row, because the value next to it is usually what was asked for.

**Opening and reading is one call.** With `snapshot: true`, `chrome_open` and `chrome_navigate` return the outline along with
the new page, once it has loaded and has its data.

**A ref is the element itself.** `e9` maps to a `WeakRef`, not to a selector. It still works when the page around the button
changes, it cannot come to mean another button, and it does not keep a removed one in memory.

**Iframes** each run their own page agent. A parent page cannot look into a frame from another site, but each window may see
which one it is among the frames of the page around it. So a frame says "the third of five", the page says the same of an
`<iframe>`, and the two belong together. With the tree known, the outlines are joined and the offsets added up. `f3:e12` is
element 12 in frame 3, and a click on it lands on the right pixel of the page. A page cannot change these places, and where
two frames could be meant neither is placed. Before a click, each page around the frame is asked whether that `<iframe>` is
on top at that point.

Up to 1.3.0 the frames found each other with `postMessage`. The page heard those messages too, and one that acts on every
message it gets, without a look at what is in it, could take Vixi's for one of its own.

**What the user did** is reported too. The page agent counts trusted clicks, keys and scrolls that Vixi did not send. The
next result says that the user used the tab, so the agent reads the page again rather than overwriting their work.

## Where the tokens and the seconds go

The scripted benchmark estimates input tokens for a client that resends the tool list and full history on every request.

```
tool list × (calls + 1) + Σ (tokens of call i and its result) × (requests after it)
```

- **Tool list.** The 19 tools took 3,985 tokens in the [v1.3.1 measurement](COMPARISON.md#the-tools-themselves).
  Batch steps reuse individual tools' arguments without repeating their entire schemas.
- **Calls.** Each round trip gives the model another turn and adds to the history. Names, stable refs and
  per-step waits let the agent do more in one batch.
- **Results.** Actions normally return a short description of what changed. A batch lists completed steps and
  includes details the agent could not infer, such as where a coordinate click landed. On 439 batches recorded
  from four agents, this reduced reply size by 57%. Use `snapshot: true` to request a fresh outline.
- **Errors.** A failed lookup can include the obstruction or candidate refs so the agent can correct the next call.

[COMPARISON.md](COMPARISON.md) measures the result on eight tasks, next to Playwright MCP and Chrome DevTools MCP.

## Screenshots without a flash

`Page.captureScreenshot` accepts a rectangle and a scale. On a high-density screen, using them makes Chrome draw the page at
another pixel ratio for one frame, and a heavy page visibly flashes. Vixi asks for what is on screen, exactly as it is, and
crops and scales the picture in the extension on an `OffscreenCanvas`. At scale 1, one image pixel is one CSS pixel. For other scales,
divide viewport image coordinates by the reported `scale` before clicking. Only a full-page picture that reaches past the screen makes the page redraw.

The red edge that marks a page Vixi works in must not be in the picture. Hiding it for the capture made the whole page seem
to flicker for the user, so it stays on the screen, and the extension takes it out of the picture afterwards. The edge is one
colour at a known strength for each distance from the side, so the page's own colour under the glow follows from
`pixel = page × (1 − alpha) + red × alpha`. Only the solid line hides anything: the pixels beside it stand in for its 3 px.
The bar and the cursor cannot be worked out this way. They fade out for the capture itself and are back before the picture is
encoded. If the edge is not where the sums expect it, because a dialog of the page lies over it, for example, the picture is
taken again with everything hidden.

End-to-end tests watch every frame Chrome draws during a capture. They fail if a frame has a different size or lacks the red
edge, or if the picture differs from one taken without the overlay.

**Capture by tab ID.** Vixi never calls `captureVisibleTab`. That API captures whichever tab is selected in a window
and can return another tab's pixels if the user switches tabs. Chromium without a debugger returns `not_allowed`.

On Firefox and Zen, [`captureTabById`](../src/background/tools/screenshot.ts) calls `tabs.captureTab(tabId)` and
checks the tab's URL on both sides of the capture. If the known URLs differ, Vixi discards the image and reports
`outcome_unknown`. It uses `window.innerWidth` when available to account for zoom. A `fullPage: true` request
returns the current viewport with a note and leaves the scroll position unchanged.

## Security

[SECURITY.md](../SECURITY.md) lists what is protected and what is not. The parts that shaped the design:

**Any program can listen on a port.** When the daemon is not running, another program can take its port and wait for the
extension to hand over its token. So the server goes first. At pairing the extension stores the daemon's public key. On each
connection it sends a random nonce, and the daemon signs the nonce *and its own port number* with ECDSA P-256. The token
is sent only after the signature checks out. Without the port in it, a program on another port could pass the challenge on
to the real daemon and use its answer.

**Navigation can race a check.** A tab can change documents between the extension's URL check and a page script
running. Vixi checks tab addresses before and after page actions. The page agent also checks the address in the
document where it runs, including in frames.

**Redaction.** The page agent masks sensitive fields and keeps text field values out of control names. The log
filters mask recognizable tokens and sensitive headers. A shared pass redacts URLs in tool results. Screenshots
show visible content and `chrome_evaluate` returns script output without the shared filter.

**Uploads.** A page can ask the model to upload a private key. The stdio process resolves symlinks, checks
[upload roots](../SECURITY.md#uploads) and rejects hidden path components below the root. Batches exclude
`evaluate`, uploads and closing tabs so clients can require separate approval for those calls.

## Tests

- **445 unit tests** (Vitest) cover the parts with logic of their own: the workspace, popup matching, routing, the
  handshake, the address policy, redaction, input/capture safety regressions ([`test/safety.test.ts`](../test/safety.test.ts)),
  the page agent and the overlay in a simulated DOM.
- **49 end-to-end tests** run the built Chromium extension against the real server. They check injection
  scope, popup focus restoration, Stop during a batch, screenshot flicker and token protection when another
  process takes the daemon port.
  Test pages include moving buttons, duplicate labels, fields that revert to an old value and sensitive text.
- **Benchmarks** ([`bench/`](../bench)) do the same tasks and reads with other browser MCP servers, at pinned versions, and
  check on the page whether each task was done. They find our mistakes too: that `find` left out the value next to a match in
  a table, that an empty column could not be named as a place to drop a card, and that Vixi's messages between frames reached
  the page.

These counts are for v1.4.0. [CI](../.github/workflows/ci.yml) runs formatting, type checking, both extension builds
and both test suites on Node.js 22 and 24 for pushes to `main` and pull requests. Gecko-specific unit tests use
simulated browser APIs. The end-to-end suite runs in Chromium.

## Where to start reading

| To understand | Read |
| --- | --- |
| What each tool accepts, and which tab it goes to | [`src/mcp/tools.ts`](../src/mcp/tools.ts) |
| What happens around every call on a tab | `tabTool` in [`src/background/tools/common.ts`](../src/background/tools/common.ts) |
| Tabs, windows, popups, Stop and Take over | [`src/background/workspace.ts`](../src/background/workspace.ts) |
| The debugger's life | [`src/background/tools/cdp.ts`](../src/background/tools/cdp.ts) |
| Finding an element and waiting for it, and what an action does | [`src/background/tools/target.ts`](../src/background/tools/target.ts), [`src/background/tools/act.ts`](../src/background/tools/act.ts), [`src/background/tools/settle.ts`](../src/background/tools/settle.ts) |
| Batches, drawing, handing a tab to the user | [`src/background/tools/extra.ts`](../src/background/tools/extra.ts) |
| Outlines and refs, and frames | [`src/page/agent.js`](../src/page/agent.js), [`src/background/tools/frames.ts`](../src/background/tools/frames.ts) |
| Pairing and the handshake | [`src/background/connection.ts`](../src/background/connection.ts), [`src/mcp/bridge.ts`](../src/mcp/bridge.ts), [PROTOCOL.md](PROTOCOL.md) |
| Which addresses are off limits, and what is redacted | [`src/background/tools/policy.ts`](../src/background/tools/policy.ts), [`src/shared/redact.ts`](../src/shared/redact.ts) |
