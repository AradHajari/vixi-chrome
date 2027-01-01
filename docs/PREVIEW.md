# The live preview

While an agent works in a tab or an app, the chat shows it: a card with the real picture of that tab or window, with
Vixi's own border, cursor and bar in it. When the user sees neither the chat nor the real thing, the same picture is in a
small [floating window](#the-floating-window) (with Vixi Computer Use, on macOS and Windows).

## Rules

1. **Real pixels only.** A picture is what the browser or the window server drew. Nothing is painted on top of it later.
2. **One live card at a time.** Work in a new reply gets a new card, and the earlier one [stays as it was](#when-the-work-is-over),
   with its last picture. Claude Code does not say when a reply begins, so there two quick replies can
   [share a card](#which-call-gets-the-card).
3. **No card without work.** Looking up the status or the list of tabs shows nothing.
4. **A missed picture is not the end.** The last one stays. After three seconds the card, or that tab among several, says
   "Reconnecting", or after eight when it has no answer at all.
5. **Private is private at once.** When the user takes over, during a handoff, and on pages and windows Vixi may not read,
   the next answer (well under a second later) has no picture, and the session and the card forget the ones they have. A
   picture that was being made at that moment is thrown away. The same goes for a tab or window that is not Vixi's any more:
   only of one that was closed while Vixi had it does the last picture stay, until there is another. A live card that nobody
   can see, because it is scrolled away or its chat is hidden, keeps none, one that gets no answers drops its last after 30
   seconds, and the session forgets a picture three seconds after the last question. So who comes back to it, or has the next
   card, starts with a new one. The one picture that is kept longer is the last of a card [whose work is
   over](#when-the-work-is-over).
6. **The top line says what the agent is doing**, in the words of Vixi's cursor and bar on the page or window ("Clicking
   Tea"), which are too small to read in a card. It goes back to "Live" about two seconds after the action. The floating
   window has room for one line, so there the words take the place of the title.
7. **Looking does not change the work.** Looking at a tab never attaches the debugger, never keeps a tab in use, and is not
   in the activity log. The cursor glides to its next target as it does in a tab the user has in front.

## Parts

```
agent ────────────tools/call─────▶ MCP server ──calls────▶ Chrome extension
card in the chat ─resources/read─▶ (PreviewSession) ◀─pictures─ or computer daemon
floating window ──look───────────▶
```

| Part | File | Does |
| --- | --- | --- |
| Session | `src/preview/session.ts` | One per MCP connection. Decides which card is live, the stack and its order, and whether a picture may be shown. One loop of captures per view, however many devices look, and none when nobody does. |
| Host side | `src/preview/app.ts` | The MCP Apps surface: which tools have a card, the card's document, and its questions. |
| Card | `src/preview/card.html` | Draws the last answer. Holds no state of its own except which view the user picked. |
| Tabs | `src/mcp/views.ts` | In the process that has the browser: which tabs each connection has used. |
| Capture | `src/background/tools/look.ts` | In the extension: has Chrome send the frames of a tab while somebody looks, and passes on the newest. |

`src/preview/` is the same in Vixi for Chrome and Vixi Computer Use. With `--chrome`, one MCP server has both, and tabs and
windows share one card.

## One question at a time

The card asks `ui://vixi-preview/<session>/look?card=3&viewer=…&version=…&seen=…&has=…`. The answer comes when something
differs from what the card has, or after five seconds. With `has` the card names the tabs and windows it has a picture of:
when one of them has to go, the answer does not wait for the next picture. So a change is on its way as soon as it happens,
a still page sends nothing, and there is no polling interval to tune. A viewer has one question open: the next one ends it.

While things move, pictures are JPEG at quality 90, up to 25 a second for a tab, and no wider than the largest card that
shows them has pixels (`px`): more would only make them late. They travel as base64, as everything in MCP does. Once the
view has looked the same for 0.6 seconds, it follows as PNG with every pixel. A tab's PNG over 3 MB is sent as JPEG at
quality 98 instead, and any picture still over that at half the size. Windows have limits of their own, which
[Vixi Computer Use](https://github.com/AradHajari/vixi-computer) sets. Each picture says how wide the real thing is, so that
a small window is not blown up to the width of the card.

Chrome sends the frames of a tab as it draws them (`Page.startScreencast`), and none while nothing changes. That is also so
in a background tab. The frames of a page or a turn that is over are thrown away: every new one starts them again.

A tab that cannot be reached for a moment, because Chrome has put the extension to sleep or the network is gone, stays in
the stack for 20 seconds. One source or browser that is slow or gone holds up no picture of another.

Every 250 ms the session asks each source for one list: the tabs or windows that are there, and those that have been closed.
What was in it before and is in neither now, somebody else has. So all of it changes in one step: there is no moment in
which it is still to be found out whether an old picture may be seen.

A tab belongs to the connection that was there last with a call, or a step of a batch, that went through. While a
connection's first call in a tab is still running, the tab shows once the browser says the work in it has begun. A batch
that goes through several tabs shows each as it gets there, and ends in the one of its last step that went through. A call
that is refused or fails, or such a step of a batch, takes no tab. While another connection's call that works in a tab is
running, the one that has the tab gets no new picture of it. When the browser was closed and opened again, none of its tabs belongs to
anybody.

## When the work is over

The work of a card is over 90 seconds after the last call, 8 seconds after the agent has closed its last tab, or when the next
reply has its own card. Then the card stays as it was, at the same height: the last picture, still, with the title and "Done".
Of several tabs it is the one that was shown last. There is no picture of the others, so they cannot be turned to any more.

For who scrolls back or opens the chat again, the session keeps one picture per card, in memory only, for as long as the MCP
connection lives, and for the last 20 cards. It is a JPEG 1200 pixels wide, usually under 100 KB; one over 1 MB is not kept. It
is taken one second after a call and again after five, if no other call has started, also when nobody is looking. As long as
the browser sends none, it is asked again every two seconds. So it shows what the agent left. A card that is open when the work
ends stays on the picture it has, which is from that moment and has more pixels.

Until the work is over, the session asks twice a second whether the picture may stay. It is dropped when the user takes over or
has the tab handed to them, when it shows something Vixi may not read, and when somebody else has it. Then one line is left that
says what it was: "Browser · Nightbook · done". So it is when the connection is gone, unless the card was over before and still
has its picture. What happens in a tab after the work is over changes nothing in the card.

A card asks for this picture with `last=1`. Cards from before 1.5.3 do not, and fold into their line as they always did. So does
a new card whose session is older: it is not told of a picture.

## Which call gets the card

T3 Code and Vixi show a card for every finished call of a tool that names a `ui://` document, and read that document once
per call. If the read answers with no document, they show a plain tool row. So every tool that works in a tab or window
names the document, and the session hands it out once per reply (`claim`), when there is a first picture or after 1.5
seconds without one, and not at all when the call has used nothing that can be seen. This is on in every server that T3 Code
or Vixi starts, which has `T3CODE_THREAD_ID` in its environment. `VIXI_PREVIEW_HOST=t3` turns it on elsewhere.

The list of resources is empty. Hosts know the document from the tools, and a model that read it would take the card.

Other hosts read the document once and use it for every call. There only the tools that open something name it, the result
says which card it is (`_meta["vixi/card"]`), and a card that is not the live one takes no space.

A new reply is known by the turn id Codex sends with each call. Claude Code sends none. There, a new card starts when the
last one's work was over (90 seconds without a call, when Vixi lets go of its tabs), or when the user has scrolled on from
the last card and there have been 8 seconds without a call since it came.

## The floating window

It belongs to Vixi Computer Use, which is what can draw on the screen, on a Mac and on Windows, and works for tabs as
well when both run as one server (`--chrome`). As long as there is work, the MCP server says what its agent is in, and
sends pictures only when asked. What is on the screens decides whether it shows: not while the app with the chat is in
front, not while the real window can be seen or the browser window with the tab on top (its `bounds`), not over a film,
slides or a call, and not while the screen is locked, shared or recorded. In a client that shows no card, such as an agent
in a terminal, it shows in front of that too.

It is one window for all chats, never takes the keyboard, and stays in the corner it was dragged to. A click on the picture
brings the real thing forward. × hides it for the rest of the reply.
