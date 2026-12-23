# How Vixi for Chrome works

Vixi for Chrome lets a coding agent work in the Chrome you are already using, in tabs you are not looking at. Doing that
well comes down to four problems:

1. The agent and the user share one browser, and neither may get in the other's way.
2. Chrome slows down tabs nobody is looking at, and tells extensions little about what happens in them.
3. A web page is far too large to hand to a language model as it is.
4. The browser is signed in to real accounts, and web pages and other local programs are not to be trusted.

This document explains how each one is solved, and why it is solved that way.

- [The parts](#the-parts)
- [One click, step by step](#one-click-step-by-step)
- [The server: one daemon, many agents](#the-server-one-daemon-many-agents)
- [The workspace: sharing a browser with its user](#the-workspace-sharing-a-browser-with-its-user)
- [Tabs that open other tabs](#tabs-that-open-other-tabs)
- [The debugger: real input in a background tab](#the-debugger-real-input-in-a-background-tab)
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
 daemon ──────────── one per computer; owns the port and the connection to the browser
     │  WebSocket on 127.0.0.1; the daemon signs a challenge before the extension says anything
     ▼
 extension service worker
     ├── chrome.tabs, tabGroups ──▶ where tabs open, and whose they are   (workspace.ts)
     ├── chrome.debugger ─────────▶ mouse and keys, screenshots, logs     (tools/cdp.ts)
     └── chrome.scripting ────────▶ page agent: outline, element lookup   (page/agent.js)
                                    overlay: border, cursor, Stop         (page/overlay.ts)
```

The extension is TypeScript on Manifest V3 with no runtime dependencies. The server is one bundled Node.js file whose only
dependency is [`ws`](https://github.com/websockets/ws).

## One click, step by step

The agent calls `chrome_act {kind: "click", name: "Rename", near: "report.pdf"}`.

1. **Check the arguments** ([`mcp/mcp.ts`](../src/mcp/mcp.ts)). Unknown fields, missing fields and values outside an enum
   are refused before anything reaches the browser.
2. **Choose the browser and tab** ([`mcp/tools.ts`](../src/mcp/tools.ts)). No tab was named, so it is the one this agent
   used last. It is never another agent's tab, and never the tab the user is looking at.
3. **Ask for permission** (`tabTool` in [`tools/common.ts`](../src/background/tools/common.ts)). The call is refused if the
   user paused Vixi, pressed **Stop** or **Take over** on the tab, or if the address is one Vixi may not touch. Otherwise
   the tab gets the red border, and the call is tied to it: pressing Stop from here on ends the call at once.
4. **Find the element, and wait until it is ready** ([`tools/target.ts`](../src/background/tools/target.ts)). The page is
   searched for the control called "Rename" in the entry that says "report.pdf". It is scrolled into view, and the page is
   asked what is on top at that point. While the element is missing, moving, disabled or covered, Vixi looks again for a
   moment, then fails and says which of these it was.
5. **Click** ([`tools/act.ts`](../src/background/tools/act.ts)). The pointer goes there first. If the element has moved
   meanwhile, the pointer follows it. Then `Input.dispatchMouseEvent` presses the button, through the Chrome DevTools
   Protocol. The page receives events with `isTrusted: true`, as from a real mouse; events made by a script do not have
   that, and many sites ignore them. If something else got the press after all, the call fails with `missed`.
6. **Report.** Vixi waits until the page has loaded and has the answers to its requests, then says what came of the click.
   The address is checked again, because the click may have led somewhere forbidden, and secrets are removed as the result
   leaves the extension.

## The server: one daemon, many agents

An MCP client starts its server as a child process and kills it when the session ends. If that process held the
connection to Chrome, the browser would go offline with every session, and two agents could not use it together.

So `cli.mjs` is two programs. The one the client starts speaks MCP and nothing else. The first one to run starts a second,
detached process, the daemon, which owns the port and the browser. The others find it through `bridge.json`, a file only
the user can read, which holds the port and a secret that changes on every start. After an update, the first new `cli.mjs`
sees the version in that file, shuts the old daemon down and starts its own.

Two things stay out of the daemon on purpose:

- **Files to upload** are read by the agent's own process. That one has the agent's working directory and permissions; the
  shared daemon has neither.
- **The environment.** The daemon starts with `HOME`, `PATH`, temp and locale variables and `VIXI_CHROME_*`. An agent's API
  keys do not end up in a process that outlives it.

Each `cli.mjs` has a session id. The daemon keeps the current tab per session and browser, so two agents calling
`chrome_snapshot` without a tab each get their own. If an agent's tab is closed, its next most recent tab takes over; when
none is left, the call fails and says so. It never falls back to a tab of someone else's.

A model may send several calls at once. Those for different tabs run side by side. Those for one tab, or for "the current tab",
run in the order they were sent ([`lanes.ts`](../src/mcp/lanes.ts)): a screenshot sent after a wait shows the page after it.

## The workspace: sharing a browser with its user

[`workspace.ts`](../src/background/workspace.ts) keeps one record per tab Vixi works in, and is the only file that changes
them. It decides whose a tab is, whether Vixi may act on it, where new tabs open, and what the page shows.

**Whose tab it is.** A tab Vixi opened is `owned`: it opens in the background and joins one red tab group named "Vixi". A tab
the user opened is worked in only if the agent names it. It is marked while in use, and it keeps its group and its place.

**Whether Vixi may act on it.**

| State | Means | Ends |
| --- | --- | --- |
| `active` | A call is running, or ran in the last 15 seconds. Red border and cursor. | Goes `idle` |
| `idle` | Quiet. The border is dimmed. | 90 seconds after the last call, everything is removed from the page |
| `stopped` | The user pressed **Stop**. Running calls ended; new ones fail with `user_stopped`. | **Let Vixi continue**, or after 2 minutes |
| `takeover` | The user pressed **Take over**. Calls fail with `user_took_over`; the debugger is gone. | **Hand back**, or after 15 minutes |

Two rules keep this right while many calls run at once:

- *State changes before the first `await`.* JavaScript does not interrupt a function between awaits, so a call that arrives
  while a tab is being released, which takes several messages to Chrome, already sees the new state. The release checks
  once more before it takes the border down, because the tab may have been claimed again meanwhile.
- *Work that looks before it acts runs one at a time.* Opening a tab means "find the window and the group, else make them".
  Two at once would each find nothing and make two. Opens go through one queue, and grouping through one per window.

Chrome stops an extension's service worker after about 30 seconds without events. The records are written to
`chrome.storage.session` and read back on the next event, and a one-minute alarm does what the lost timers would have done.

**Stop means nothing more happens.** A call can be anywhere when the user presses it: between two keys, halfway through a
drag. Ending the call is not enough, because what it had already begun would go on. So every step that changes the page first
checks that the call is still wanted, the debugger is let go of and refuses what still comes from that call, and a mouse
button or key that is down is released, or the user's next move would be a drag.

**Where a new tab opens**, in this order: a window that already has Vixi's tabs; a window Vixi is working in, such as the
one with the user's tab the agent was asked to use; the window the user focused last. If the user moves to another window,
the agent's tabs do not follow. Incognito, popup and app windows are never used. A tab that was not used for 30 minutes leaves
the Vixi group, because Chrome keeps a group that is still there when its window closes in the bookmarks bar.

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

An agent's click on a link with `target="_blank"` opens a tab, and Chrome selects it: the user is typing, and suddenly
looks at something else. Vixi has to notice the tab, decide that it is the agent's, and give the user theirs back.

The second part is the hard one. This is what Chrome reports for a click in a background tab:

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
user's window gets the focus back.

## The debugger: real input in a background tab

`chrome.debugger` gives an extension the DevTools Protocol for one tab. Vixi uses it for mouse and keyboard input,
screenshots, scripts, and the console and network logs.

It also solves the background problem. In a hidden tab Chrome stops animation frames, slows timers and may never finish a
screenshot. `Emulation.setFocusEmulationEnabled` makes the page behave as though it were in front, while the tab stays where
it is and the user's stays selected.

**It has a price.** While any extension uses the debugger, Chrome shows "started debugging this browser" at the top of every
window. An extension cannot limit it to one tab. The bar takes up space, so every page is resized when it comes and when it
goes, and heavy pages visibly redraw. It should come once and go once. Vixi stays attached to a tab in use, including while
the model thinks. It lets go of a tab it opened two minutes after its last call in any tab, and of the user's own sooner. Stop, Take over, Pause and Disconnect
let go at once.

**It can be taken away.** When the user presses Cancel or the × on that bar, Chrome detaches the debugger and reports
`canceled_by_user` for both. Most people press the × to be rid of the bar, not to stop the work, so Vixi leaves the debugger
alone for a minute instead of ending the call; Stop is in the tab's own bar. Meanwhile clicks, typing and reads go through
`chrome.scripting`. What cannot, such as drawing or running a script, fails and says in how many seconds it can be used again.

**It outlives the service worker.** After a restart the extension's own debugger session is still there, and attaching again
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

A model takes seconds between calls, and it cannot tell "not yet" from "never". Finding out costs it a whole turn. So Vixi
waits where a person would, and never for a fixed time that has to fit every page:

| Before and after | Waits for | At most |
| --- | --- | ---: |
| An action | its element to be there, still, switched on and shown | 2 s, or 5 s while the page is loading or waits for data |
| | what covers it to go away | 1 s: what stays longer is a banner, not a spinner |
| The answer to an action | the page to load, and the requests the action set off to be answered | 3 s, or 10 s for a new page |
| A step that reads, after one that acted | the same | the same |
| The next step of a batch | 50 ms, to see whether a navigation begins, and then for the new page | 10 s |

Requests that never end, such as a stream or a long poll, are not waited for, nor are pictures.

`chrome_batch` runs up to 50 steps in one call, so filling in a form takes one round trip and not twenty. Because every step
waits for its own element, no step has to wait after the one before. "Open the menu, click Rename" works when the menu takes
a moment to appear, and costs no time when it does not. Every step takes the same path as a single call, with the same
checks. All arguments are checked before the first step runs, and pressing Stop between two steps ends the batch, even one
told to continue after errors.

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

A model remembers nothing between requests. Its client sends the tool list, every call and every result again each time, so
what a task costs to read is

```
tool list × (calls + 1) + Σ (tokens of call i and its result) × (requests after it)
```

Every part of it is a design decision:

- **The tool list** is in every request, so it is kept short: 19 tools, 3,985 tokens. The steps of `chrome_batch` take the
  same arguments as the single tools and refer to them, rather than repeating their schemas.
- **The number of calls** counts twice, in tokens and in seconds, because the model thinks for seconds before each. Batches
  are therefore the largest saving there is, and most of the engineering above exists so that one can run to its end:
  elements named by their words instead of a snapshot first, steps that wait for their own target, refs that survive
  changes, and answers that say what happened, so that no second look is needed.
- **The size of a result.** An action answers with one line: what was hit, and what changed. It does not attach the page.
  `chrome_batch` with `snapshot: true` does, when the agent knows that it will want to look. A batch names the steps that
  were done and adds only what the agent did not know: where a click by coordinates landed, a value the page changed, an
  error. On 439 batches recorded from four agents at work, that took 57% off the replies.
- **Failing with a way out.** An error says what is in the way, or which refs would have fitted, so that the next call can be
  the right one.

[COMPARISON.md](COMPARISON.md) measures the result on eight tasks, next to Playwright MCP and Chrome DevTools MCP.

## Screenshots without a flash

`Page.captureScreenshot` accepts a rectangle and a scale. On a high-density screen, using them makes Chrome draw the page at
another pixel ratio for one frame, and a heavy page visibly flashes. Vixi asks for what is on screen, exactly as it is, and
crops and scales the picture in the extension on an `OffscreenCanvas`. One pixel of the result is one CSS pixel, so a point
read off the picture is a point to click. Only a full-page picture that reaches past the screen makes the page redraw.

The red edge that marks a page Vixi works in must not be in the picture. Hiding it for the capture made the whole page seem
to flicker for the user, so it stays on the screen, and the extension takes it out of the picture afterwards. The edge is one
colour at a known strength for each distance from the side, so the page's own colour under the glow follows from
`pixel = page × (1 − alpha) + red × alpha`. Only the solid line hides anything: the pixels beside it stand in for its 3 px.
The bar and the cursor cannot be worked out this way. They fade out for the capture itself and are back before the picture is
encoded. If the edge is not where the sums expect it, because a dialog of the page lies over it, for example, the picture is
taken again with everything hidden.

End-to-end tests watch every frame Chrome draws during a capture. They fail if a frame has a different size or lacks the red
edge, or if the picture differs from one taken without the overlay.

## Security

[SECURITY.md](../SECURITY.md) lists what is protected and what is not. The parts that shaped the design:

**Any program can listen on a port.** When the daemon is not running, another program can take its port and wait for the
extension to hand over its token. So the server goes first. At pairing the extension stores the daemon's public key. On each
connection it sends a random nonce, and the daemon signs the nonce *and its own port number* with ECDSA P-256. The token
is sent only after the signature checks out. Without the port in it, a program on another port could pass the challenge on
to the real daemon and use its answer.

**A check and an action can see different pages.** A tab may navigate between "is this address allowed?" and the script that
runs next. The address is checked before and after each call, and again inside the document, by the same injected function
that does the work. A frame or a redirect cannot slip in between.

**Secrets are removed in one place.** Every tool result passes one function on its way out of the extension, whichever tool
made it. It masks password, card and one-time-code fields, and tokens in addresses, headers and logs. `chrome_evaluate` is
the exception: it returns what the agent's own script returned, and can be turned off.

**What a field holds is not its name.** To find elements by their words and to describe them in errors, the page agent reads
names all over the page. The content of a text field is kept out of every one of those paths, not only out of the outline: a
token in a `<textarea>` would otherwise show up as the name of the button around it.

**An agent acts on text it reads.** A page can ask the model to upload `~/.ssh/id_ed25519`. Uploads therefore come only from a
few folders, after symlinks are resolved, and never through a name that starts with a dot. `chrome_batch` does not run
scripts, uploads or closing tabs, so a client that asks the user before those tools cannot be bypassed with a batch.

## Tests

- **Unit tests** (Vitest) cover the parts with logic of their own: the workspace, popup matching, routing, the handshake, the
  address policy, redaction, the page agent and the overlay in a simulated DOM.
- **End-to-end tests** run the built extension in a real Chromium, paired with the real server. They check what only a browser
  can show: that the user's tabs get no script, that a popup gives the tab back, that Stop works in the middle of a batch,
  that a screenshot neither resizes the page nor makes it flicker, and that a program squatting on the port gets nothing.
  One page is made of traps: a button that moves, a row without the button asked for, a list whose options also stand
  elsewhere, a select that goes back to its old value, a secret in a text field.
- **Benchmarks** ([`bench/`](../bench)) do the same tasks and reads with other browser MCP servers, at pinned versions, and
  check on the page whether each task was done. They find our mistakes too: that `find` left out the value next to a match in
  a table, that an empty column could not be named as a place to drop a card, and that Vixi's messages between frames reached
  the page.

Type checking, formatting, unit and end-to-end tests run on every push, on Node.js 22 and 24.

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
