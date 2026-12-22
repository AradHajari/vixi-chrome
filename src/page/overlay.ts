// The "Vixi is using this tab" indicator. Bundled as a classic script (IIFE) and injected by background/workspace.ts into
// the top frame of the tabs Vixi is using, and no others.
//
// - One host <div> on <html> with a CLOSED shadow root: page CSS and scripts cannot reach it, and it sits outside
//   <body>, so the page agent's snapshot / text never see it.
// - The host and the red outline are pointer-events:none: the user keeps working in the tab (control is shared, not
//   locked). Only the bar's buttons take clicks, and the extension switches even those off while it dispatches
//   trusted input (setInteractive(false)) so a click under the bar is never swallowed.
// - Styles go through a constructable stylesheet (CSSOM), which strict page CSPs do not block.
// - Brand: the Vixi symbol (four rounded squares + red eight-point star; white squares on the dark bar), colours
//   #0B0B10 / #EF4036.
// - The AI cursor (op "cursor"): a pointer-events:none arrow with a label pill ("Clicking Sign in") that glides to what
//   Vixi is about to click / double click / right click / hover / drag, ripples on a click, and otherwise RESTS in the bottom-right
//   corner with a status label ("Reading the page", "Typing", "Scrolling" ...), returning there after each mouse action; it fades
//   out a few quiet seconds after the last message. It lives in the same closed shadow root, so it never takes a click.
import {
  CURSOR_STRINGS,
  HANDOFF_STRINGS,
  pickLocale,
  RTL,
  STRINGS,
  type CursorKey,
  type HandoffKey,
  type Key,
} from "./overlay-i18n";
import { EDGE_GLOW_CSS, EDGE_LINE_CSS, type Edge } from "../shared/edge";

export type OverlayState = "active" | "idle" | "takeover" | "stopped";
export type CursorAction =
  "move" | "click" | "dblclick" | "rightclick" | "type" | "scroll" | "hover" | "drag";
/** A rectangle in viewport CSS px. */
export interface Area {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
export interface OverlayMsg {
  type: "vixi:overlay";
  op: "set" | "still" | "hide" | "show" | "interactive" | "remove" | "cursor" | "handoff";
  /** still: someone is looking at the tab, so the bar and the cursor fade out and do not vanish. */
  watched?: boolean;
  /** cursor: target in viewport CSS px (omitted: stay where the cursor is, or the middle of the viewport). */
  x?: number;
  y?: number;
  /** cursor: what Vixi is doing (default "move"). */
  action?: CursorAction;
  /** cursor: the label as a table key + argument (localised here). */
  labelKey?: CursorKey;
  labelArg?: string;
  /** cursor, action "scroll": which way the chevron points. */
  dir?: "up" | "down";
  /** cursor: the real pointer is moving (a stroke being drawn): follow it at an even pace, no glide or ripple, and go
   * back to rest only once the updates stop. */
  live?: boolean;
  /** cursor: get there quickly (a step of a batch, where the real click waits for it). */
  brief?: boolean;
  state?: OverlayState;
  interactive?: boolean;
  /** interactive: false, only if the bar is in one of these. */
  areas?: Area[];
  /** handoff: show (true) or clear (false) the "Your turn" banner; `message` is the agent's ask, shown as text. */
  open?: boolean;
  message?: string;
}

interface Api {
  version: number;
  /**
   * "cursor" answers how long the glide takes, so the extension can time the real input after it. "still" answers when a
   * picture can be taken, and with the red edge that will be in it.
   */
  apply: (m: OverlayMsg) => { ms: number } | Promise<{ edge: Edge | null }> | void;
}

const VERSION = 2;
// The AI cursor's behaviour: it RESTS in the bottom-right corner
// with a status label; a mouse action (click, double click, right click, hover, drag) glides it to the target and, about BACK_MS
// after the action, back to rest; a few quiet seconds (FADE_MS) after the last message it fades out.
const REST_INSET = 24; // px from the viewport edge to the arrow's far corner
const ARROW_REACH = 18; // the arrow's body reaches this far right of / below its tip
const NARROW = 640; // below this width the bar spans the bottom: rest sits above it
const BAR_CLEAR = 60;
const BACK_MS = 600;
const SAME_SPOT_MS = 80;
const BRIEF_MS = 160;
const LIVE_STEP_MS = 40; // a live update eases over about the time until the next one
const LIVE_HOLD_MS = 900; // a live cursor stays on the stroke this long after the last update
const FADE_MS = 3000;
const STILL_MS = 4000; // a status that lasts this long says "Still working…"
const STATUS_GAP = 2800; // the same status repeated within this gap is one long step (the extension repeats it every 1.5 s)
const ORPHAN_CHECK_MS = 2000;
const STILL_FADE_MS = 90; // the bar and the cursor making way for a screenshot
const PAINT_MS = 80; // two frames, or this long in a tab that draws none
const STILL_MAX_MS = 10_000; // they come back by themselves if nobody says that the picture was taken
const BAR_MAX_WIDTH = 560;
const BAR_REACH = 72; // the bar's height and distance from the bottom edge, with a margin
const POINTER = new Set<CursorAction>([
  "click",
  "dblclick",
  "rightclick",
  "hover",
  "drag",
  "type",
  "scroll",
]);
const g = globalThis as unknown as { __vixiOverlay?: Api };

// The pointer silhouette, 24 x 24, tip at (3, 3).
const ARROW =
  "M3.6 3.1c-1.1-.4-2.1.6-1.7 1.7l6.5 19c.4 1.1 1.9 1.1 2.3 0l3.1-8.2 8.2-3.1c1.1-.4 1.1-1.9 0-2.3L3.6 3.1Z";
const SQUARES =
  "M30 0H94A30 30 0 0 1 124 30V94A30 30 0 0 1 94 124H30A30 30 0 0 1 0 94V30A30 30 0 0 1 30 0ZM322 0H386A30 30 0 0 1 416 30V94A30 30 0 0 1 386 124H322A30 30 0 0 1 292 94V30A30 30 0 0 1 322 0ZM30 292H94A30 30 0 0 1 124 322V386A30 30 0 0 1 94 416H30A30 30 0 0 1 0 386V322A30 30 0 0 1 30 292ZM322 292H386A30 30 0 0 1 416 322V386A30 30 0 0 1 386 416H322A30 30 0 0 1 292 386V322A30 30 0 0 1 322 292Z";
const STAR =
  "M145 21L197.58 177.06A11 11 0 0 0 218.42 177.06L271 21L271 94A51 51 0 0 0 322 145L395 145L238.94 197.58A11 11 0 0 0 238.94 218.42L395 271L322 271A51 51 0 0 0 271 322L271 395L218.42 238.94A11 11 0 0 0 197.58 238.94L145 395L145 322A51 51 0 0 0 94 271L21 271L177.06 218.42A11 11 0 0 0 177.06 197.58L21 145L94 145A51 51 0 0 0 145 94L145 21Z";

// Inlined because a shadow root in someone else's page cannot load the extension's stylesheet (shared/ui.css). The bar is
// dark in both colour schemes.
const CSS = `
:host { all: initial;
  --stage-bg: #0b0b10; --stage-fg: #f5f5f7; --muted: #a1a1aa; --logo-star: #ef4036; --danger: #ff6369; --danger-soft: rgb(255 99 105 / 0.16);
  --hairline: rgb(255 255 255 / 0.1); --hover: rgb(255 255 255 / 0.07); --pressed: rgb(255 255 255 / 0.12);
  --r-full: 999px; --h-sm: 28px;
  --e-2: 0 0 0 1px var(--hairline), 0 12px 32px -8px rgb(0 0 0 / 0.7);
  --ease-out: cubic-bezier(0.2, 0.8, 0.2, 1); --ease-spring: cubic-bezier(0.34, 1.4, 0.64, 1); --t-1: 120ms; --t-2: 200ms; --t-3: 320ms; }
* { box-sizing: border-box; }
/* The red edge: a steady line plus a soft glow while Vixi is acting (shared/edge.ts). It does not animate, and nothing blurs
   the page behind it: over heavy pages (Word, Docs, canvases) both make Chrome repaint the whole tab, which flashes. */
.frame, .frame::after { position: fixed; inset: 0; pointer-events: none; }
.frame { z-index: 2147483646; ${EDGE_LINE_CSS} transition: opacity var(--t-3) var(--ease-out); }
.frame::after { content: ""; ${EDGE_GLOW_CSS} }
.frame.idle { opacity: .45; }
.frame.idle::after { opacity: 0; }
.frame.takeover, .frame.stopped { opacity: 0; }
@keyframes vx-rise { from { opacity: 0; transform: translate3d(0, 8px, 0); } }
@keyframes vx-fade { from { opacity: 0; } }
.dock { position: fixed; inset-inline: 0; bottom: 16px; display: flex; justify-content: center; z-index: 2147483647; pointer-events: none;
  font: 500 13px/18px "Inter", ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", sans-serif; }
.bar { display: flex; align-items: center; gap: 12px; min-height: 44px; padding: 8px 8px 8px 16px; max-width: min(92vw, ${BAR_MAX_WIDTH}px); white-space: nowrap;
  background: var(--stage-bg);
  color: var(--stage-fg); border-radius: var(--r-full); box-shadow: var(--e-2); }
[dir=rtl] .bar { padding: 8px 16px 8px 8px; }
.logo { width: 20px; height: 20px; flex: none; display: block; }
.text { display: flex; flex-direction: column; min-width: 0; }
.title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; }
.btns { display: flex; gap: 4px; }
button { all: unset; box-sizing: border-box; cursor: pointer; pointer-events: auto; display: inline-flex; align-items: center; min-height: var(--h-sm);
  padding: 0 12px; border-radius: var(--r-full); font-weight: 500; background: var(--hover); color: var(--stage-fg);
  transition: background-color var(--t-1) ease, transform var(--t-2) var(--ease-spring); }
button:hover, button:focus-visible { background: var(--pressed); }
button:active { transform: scale(0.96); transition-duration: 80ms; }
button:focus-visible { outline: 2px solid var(--stage-fg); outline-offset: 1px; }
button.danger { background: var(--danger-soft); color: var(--danger); }
button.danger:hover, button.danger:focus-visible { background: color-mix(in oklab, var(--danger) 28%, transparent); }
/* After a few quiet seconds the bar shrinks to the logo; hover or focus brings the words and buttons back. */
.dock.compact .bar { padding: 12px; gap: 0; pointer-events: auto; }
.dock.compact .text, .dock.compact .btns { display: none; }
.dock.compact:hover .bar, .dock.compact:focus-within .bar { padding: 8px 8px 8px 16px; gap: 12px; }
[dir=rtl].dock.compact:hover .bar, [dir=rtl].dock.compact:focus-within .bar { padding: 8px 16px 8px 8px; }
.dock.compact:hover .text, .dock.compact:hover .btns, .dock.compact:focus-within .text, .dock.compact:focus-within .btns { display: flex; }
.dock.locked .bar, .dock.locked button { pointer-events: none; }
@media (prefers-reduced-motion: no-preference) {
  .bar { animation: vx-rise var(--t-3) var(--ease-out) both; }
  .dock.compact:hover .text, .dock.compact:hover .btns, .dock.compact:focus-within .text, .dock.compact:focus-within .btns { animation: vx-fade var(--t-2) var(--ease-out) both; }
}
@media (prefers-reduced-motion: reduce) { .frame, button { transition: none; } button:active { transform: none; } }
/* browser.handoff: the agent hands the tab to the user until they press Continue. */
.handoff { position: fixed; inset-inline: 0; top: 16px; display: flex; justify-content: center; z-index: 2147483647; pointer-events: none;
  font: 500 13px/18px "Inter", ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", sans-serif; }
.handoff[hidden] { display: none; }
.handoff .bar { pointer-events: auto; white-space: normal; }
.handoff button { background: var(--logo-star); color: #fff; }
.handoff .site { font-weight: 700; margin-inline-end: 6px; }

/* The AI cursor (gradient arrow, white edge, label pill), made safe for any page. */
.cur { position: fixed; left: 0; top: 0; z-index: 2147483647; pointer-events: none; opacity: 0; will-change: transform;
  font: 600 12px/16px "Inter", ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", sans-serif;
  transition: transform var(--dur, 380ms) cubic-bezier(0.22, 1, 0.36, 1), opacity 260ms var(--ease-out); }
.cur.on { opacity: 1; }
.cur.live { transition: transform var(--dur, 40ms) linear, opacity 260ms var(--ease-out); }
.frame.off, .dock.off { display: none; }
/* While a screenshot is taken: the bar and the cursor are out of the picture, the red edge stays and holds still. */
.dock, .handoff { transition: opacity 160ms var(--ease-out); }
.dock[data-still], .handoff[data-still] { opacity: 0; transition-duration: ${STILL_FADE_MS}ms; }
.cur[data-still] { opacity: 0; transition-duration: var(--dur, 380ms), ${STILL_FADE_MS}ms; }
[data-still=now] { transition: none !important; }
.frame[data-still] { transition: none; }
.cur-arrow { position: absolute; left: -3px; top: -3px; width: 24px; height: 24px; overflow: visible; transform-origin: 3px 3px;
  filter: drop-shadow(0 1px 1.5px rgb(0 0 0 / 0.4)) drop-shadow(0 5px 10px rgb(0 0 0 / 0.28)); }
.cur-tag { position: absolute; top: 20px; left: 14px; display: inline-flex; align-items: center; gap: 5px; max-width: 280px; white-space: nowrap;
  border-radius: 999px; padding: 3px 10px; color: #fff; background: #5b4ff5;
  box-shadow: 0 0 0 1px rgb(255 255 255 / 0.3), 0 6px 18px -4px rgb(0 0 0 / 0.5); }
.cur[data-h="left"] .cur-tag { left: auto; right: 10px; }
.cur[data-v="up"] .cur-tag { top: auto; bottom: 14px; }
/* At rest (bottom-right corner) the words sit to the left of the arrow, level with it. */
.cur[data-rest] .cur-tag { left: auto; right: 10px; top: -2px; bottom: auto; }
.cur[data-btn="right"] .cur-ripple { border-style: dashed; }
.cur-text { overflow: hidden; text-overflow: ellipsis; }
.cur-typing, .cur-dir { display: none; flex: none; }
.cur-typing { gap: 2px; align-items: center; }
.cur-typing i { width: 3px; height: 3px; border-radius: 50%; background: currentColor; opacity: 0.35; }
.cur-dir { width: 12px; height: 12px; }
.cur[data-action="type"] .cur-typing { display: inline-flex; }
.cur[data-action="scroll"] .cur-dir { display: block; }
.cur[data-dir="up"] .cur-dir { transform: rotate(180deg); }
.cur-ripple, .cur-halo { position: absolute; left: -14px; top: -14px; width: 28px; height: 28px; border-radius: 50%; opacity: 0; }
.cur-ripple { border: 2px solid #7c6cff; box-shadow: 0 0 0 1px rgb(255 255 255 / 0.6); }
.cur-halo { border: 2px solid #00b8aa; box-shadow: 0 0 0 1px rgb(255 255 255 / 0.5); }
.cur[data-action="hover"] .cur-halo { opacity: 0.9; }
.cur[data-action="drag"] .cur-halo { opacity: 0.9; background: rgb(124 108 255 / 0.28); border-color: #7c6cff; }
.cur[data-action="drag"] .cur-arrow { transform: scale(0.9); }
@keyframes vx-ripple { 0% { transform: scale(0.35); opacity: 0.95; } 100% { transform: scale(1.7); opacity: 0; } }
@keyframes vx-press { 0%, 100% { transform: scale(1); } 40% { transform: scale(0.82); } }
@keyframes vx-dot { 0%, 100% { opacity: 0.35; } 50% { opacity: 1; } }
@keyframes vx-halo { 0%, 100% { opacity: 0.45; } 50% { opacity: 0.9; } }
@keyframes vx-bob { 0%, 100% { translate: 0 -1px; } 50% { translate: 0 2px; } }
@media (prefers-reduced-motion: no-preference) {
  .cur.click .cur-ripple { animation: vx-ripple 650ms var(--ease-out) both; }
  .cur.click .cur-arrow { animation: vx-press 260ms var(--ease-out); }
  /* Looping motion only while the cursor is shown: a hidden one must not keep the compositor busy. */
  .cur.on[data-action="hover"] .cur-halo { animation: vx-halo 1.2s ease-in-out infinite; }
  .cur.on .cur-typing i { animation: vx-dot 1s ease-in-out infinite; }
  .cur.on .cur-typing i:nth-child(2) { animation-delay: 0.15s; }
  .cur.on .cur-typing i:nth-child(3) { animation-delay: 0.3s; }
  .cur.on[data-action="scroll"] .cur-dir { animation: vx-bob 0.8s ease-in-out infinite; }
}
@media (prefers-reduced-motion: reduce) { .cur { transition: opacity 120ms linear; } .cur-typing i { opacity: 0.8; } }
`;

function send(action: string) {
  try {
    void chrome.runtime.sendMessage({ type: "vixi:ui", action });
  } catch {
    /* the extension was reloaded: this page's overlay is orphaned */
  }
}

function build(): Api {
  const loc = pickLocale(
    typeof chrome !== "undefined" && chrome.i18n?.getUILanguage
      ? chrome.i18n.getUILanguage()
      : navigator.language,
  );
  const t = (k: Key) => STRINGS[loc]?.[k] ?? STRINGS.en![k];
  const tc = (k: CursorKey, arg?: string) =>
    (CURSOR_STRINGS[loc]?.[k] ?? CURSOR_STRINGS.en![k]).replace("{0}", () => arg ?? "");

  const host = document.createElement("div");
  host.setAttribute("data-vixi-overlay", "");
  // Out of the page's flow whatever <html> is (flex, grid), and `all: initial !important` so no rule of the page's can fade,
  // move or clip the bar away while its buttons still take clicks.
  host.style.cssText =
    "all: initial !important; display: block !important; position: fixed !important; top: 0 !important; left: 0 !important; width: 0 !important; height: 0 !important; z-index: 2147483647 !important; pointer-events: none !important;";
  const root = host.attachShadow({ mode: "closed" });
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    root.adoptedStyleSheets = [sheet];
  } catch {
    const st = document.createElement("style");
    st.textContent = CSS;
    root.append(st);
  }

  // The outline and the bar stay off until the first "set": a cursor op alone shows only the cursor.
  const frame = document.createElement("div");
  frame.className = "frame active off";
  frame.setAttribute("aria-hidden", "true");
  const dock = document.createElement("div");
  dock.className = "dock off";
  dock.setAttribute("role", "status");
  dock.setAttribute("dir", RTL.has(loc) ? "rtl" : "ltr");
  const bar = document.createElement("div");
  bar.className = "bar";
  const ns = "http://www.w3.org/2000/svg";
  const logo = document.createElementNS(ns, "svg");
  logo.setAttribute("viewBox", "0 0 416 416");
  logo.setAttribute("class", "logo");
  logo.setAttribute("aria-hidden", "true");
  const sq = document.createElementNS(ns, "path");
  sq.setAttribute("d", SQUARES);
  sq.setAttribute("fill", "#FFFFFF"); // --logo-ink on a dark surface
  const star = document.createElementNS(ns, "path");
  star.setAttribute("d", STAR);
  star.setAttribute("fill", "#EF4036");
  logo.append(sq, star);
  const text = document.createElement("div");
  text.className = "text";
  const title = document.createElement("span");
  title.className = "title";
  text.append(title);
  const btns = document.createElement("div");
  btns.className = "btns";
  bar.append(logo, text, btns);
  dock.append(bar);
  const cursor = buildCursor(ns);
  const th = (k: HandoffKey, arg?: string) =>
    (HANDOFF_STRINGS[loc]?.[k] ?? HANDOFF_STRINGS.en![k] ?? "").replace("{0}", () => arg ?? "");
  const handoff = document.createElement("div");
  handoff.className = "handoff";
  handoff.hidden = true;
  handoff.setAttribute("role", "alert");
  handoff.setAttribute("dir", RTL.has(loc) ? "rtl" : "ltr");
  const handoffBar = document.createElement("div");
  handoffBar.className = "bar";
  const handoffText = document.createElement("span");
  handoffText.className = "title";
  const handoffBtn = document.createElement("button");
  handoffBtn.type = "button";
  handoffBtn.textContent = th("continue");
  handoffBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    handoff.hidden = true;
    send("handoff-continue");
  });
  // The site this request is for, from the page itself: the agent's message is its own text and could claim any site.
  const handoffSite = document.createElement("b");
  handoffSite.className = "site";
  handoffBar.append(logo.cloneNode(true), handoffSite, handoffText, handoffBtn);
  handoff.append(handoffBar);
  root.append(frame, dock, cursor.el, handoff);

  const button = (label: string, action: string, cls = "") => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    if (cls) b.className = cls;
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      send(action);
    });
    return b;
  };

  let state: OverlayState = "active";
  let compactTimer: ReturnType<typeof setTimeout> | null = null;
  let mounted = false;

  // An updated or reloaded extension can no longer reach this page: the indicator takes itself down.
  let orphanCheck: ReturnType<typeof setInterval> | null = null;
  const unmount = () => {
    if (orphanCheck) clearInterval(orphanCheck);
    orphanCheck = null;
    if (compactTimer) clearTimeout(compactTimer);
    cursor.hide();
    handoff.hidden = true;
    host.remove();
    mounted = false;
  };
  const mount = () => {
    orphanCheck ??= setInterval(() => {
      if (!chrome.runtime?.id) unmount();
    }, ORPHAN_CHECK_MS);
    if (mounted && host.isConnected) return;
    (document.documentElement || document).append(host);
    mounted = true;
  };

  const render = (m: OverlayMsg) => {
    state = m.state ?? state;
    frame.className = `frame ${state}`;
    dock.classList.remove("off");
    // The user has the tab, or Vixi is waiting: the cursor goes away with the activity.
    if (state !== "active") cursor.hide();
    btns.textContent = "";
    if (state === "active" || state === "idle") {
      title.textContent = t("using");
      btns.append(button(t("takeover"), "takeover"), button(t("stop"), "stop", "danger"));
    } else if (state === "takeover") {
      title.textContent = t("control");
      btns.append(button(t("handback"), "handback"));
    } else {
      title.textContent = t("stopped");
      btns.append(button(t("resume"), "handback"), button(t("dismiss"), "dismiss"));
    }
    dock.setAttribute("aria-label", title.textContent);
    // After a few quiet seconds the bar shrinks to the logo (hover or focus brings it back).
    if (compactTimer) clearTimeout(compactTimer);
    dock.classList.remove("compact");
    if (state === "idle") dock.classList.add("compact");
    else if (state === "active")
      compactTimer = setTimeout(() => dock.classList.add("compact"), 9000);
  };

  let stillTimer: ReturnType<typeof setTimeout> | null = null;
  const parts = [frame, dock, cursor.el, handoff];
  const moveOn = () => {
    if (stillTimer) clearTimeout(stillTimer);
    stillTimer = null;
    for (const p of parts) p.removeAttribute("data-still");
  };
  /** Holds still for a screenshot. Resolves once the page is drawn without the bar and the cursor. */
  const still = async (watched: boolean): Promise<{ edge: Edge | null }> => {
    if (!mounted) return { edge: null };
    moveOn();
    for (const p of parts) p.setAttribute("data-still", watched ? "" : "now");
    stillTimer = setTimeout(moveOn, STILL_MAX_MS);
    if (watched) await new Promise((r) => setTimeout(r, STILL_FADE_MS));
    await new Promise<void>((r) => {
      requestAnimationFrame(() => requestAnimationFrame(() => r()));
      setTimeout(r, PAINT_MS);
    });
    // At another strength (Vixi was idle), or in a page zoomed with two fingers, it is not where the sums expect it.
    const drawn = state === "active" && (window.visualViewport?.scale ?? 1) === 1;
    return { edge: drawn ? { width: frame.clientWidth, height: frame.clientHeight } : null };
  };

  /** Whether `a` reaches the bar at its widest (it opens when the pointer is over it). */
  const touchesBar = (a: Area) => {
    const half = Math.min(window.innerWidth * 0.92, BAR_MAX_WIDTH) / 2;
    const middle = window.innerWidth / 2;
    return (
      a.bottom >= window.innerHeight - BAR_REACH &&
      a.right >= middle - half &&
      a.left <= middle + half
    );
  };

  return {
    version: VERSION,
    apply(m) {
      switch (m.op) {
        case "set":
          mount();
          render(m);
          break;
        case "still":
          return still(m.watched === true);
        case "hide":
          // For pictures the red edge cannot be taken out of. visibility keeps its layers and animations as they are, so
          // showing it again repaints nothing else on the page (display: none rebuilt them, and the page flashed).
          host.style.setProperty("visibility", "hidden", "important");
          break;
        case "show":
          moveOn();
          host.style.setProperty("visibility", "visible", "important");
          break;
        case "interactive":
          dock.classList.toggle(
            "locked",
            m.interactive === false && (!m.areas || m.areas.some(touchesBar)),
          );
          break;
        case "cursor":
          // Not while the user has the tab or Vixi was stopped.
          if (state === "takeover" || state === "stopped") return { ms: 0 };
          mount();
          return { ms: cursor.show(m) };
        case "handoff":
          mount();
          handoffSite.textContent = location.hostname;
          handoffText.textContent = m.message
            ? th("yourTurnMsg", m.message.slice(0, 300))
            : th("yourTurn");
          handoff.hidden = m.open === false;
          break;
        case "remove":
          unmount();
          break;
      }
    },
  };

  /** The AI cursor layer: arrow + label pill + click ripple / hover halo / typing dots, moved with transform only. */
  function buildCursor(svgNs: string) {
    const el = document.createElement("div");
    el.className = "cur";
    el.setAttribute("aria-hidden", "true");
    el.setAttribute("dir", RTL.has(loc) ? "rtl" : "ltr");
    const halo = document.createElement("span");
    halo.className = "cur-halo";
    const ripple = document.createElement("span");
    ripple.className = "cur-ripple";
    const arrow = document.createElementNS(svgNs, "svg");
    arrow.setAttribute("viewBox", "0 0 24 24");
    arrow.setAttribute("class", "cur-arrow");
    const defs = document.createElementNS(svgNs, "defs");
    const grad = document.createElementNS(svgNs, "linearGradient");
    for (const [k, v] of Object.entries({
      id: "vx-g",
      x1: "3",
      y1: "3",
      x2: "19",
      y2: "20",
      gradientUnits: "userSpaceOnUse",
    }))
      grad.setAttribute(k, v);
    for (const [off, col] of [
      ["0", "#00b8aa"],
      [".45", "#5b4ff5"],
      ["1", "#9d90ff"],
    ] as const) {
      const stop = document.createElementNS(svgNs, "stop");
      stop.setAttribute("offset", off);
      stop.setAttribute("stop-color", col);
      grad.append(stop);
    }
    defs.append(grad);
    const shape = document.createElementNS(svgNs, "path");
    shape.setAttribute("d", ARROW);
    shape.setAttribute("fill", "url(#vx-g)");
    shape.setAttribute("stroke", "#fff");
    shape.setAttribute("stroke-width", "1.8");
    shape.setAttribute("stroke-linejoin", "round");
    arrow.append(defs, shape);
    const tag = document.createElement("span");
    tag.className = "cur-tag";
    const dir = document.createElementNS(svgNs, "svg");
    dir.setAttribute("viewBox", "0 0 12 12");
    dir.setAttribute("class", "cur-dir");
    const chev = document.createElementNS(svgNs, "path");
    chev.setAttribute("d", "M2.5 4.5 6 8l3.5-3.5");
    chev.setAttribute("fill", "none");
    chev.setAttribute("stroke", "currentColor");
    chev.setAttribute("stroke-width", "1.8");
    chev.setAttribute("stroke-linecap", "round");
    chev.setAttribute("stroke-linejoin", "round");
    dir.append(chev);
    const text = document.createElement("span");
    text.className = "cur-text";
    const typing = document.createElement("span");
    typing.className = "cur-typing";
    typing.append(
      document.createElement("i"),
      document.createElement("i"),
      document.createElement("i"),
    );
    tag.append(dir, text, typing);
    el.append(halo, ripple, arrow, tag);

    let cx = -1; // where the cursor is now (-1: it has not been shown yet)
    let cy = -1;
    let fade: ReturnType<typeof setTimeout> | null = null;
    let later: ReturnType<typeof setTimeout>[] = [];
    let statusKey = ""; // the status step in progress (its label), and since when: a long one says "Still working…"
    let statusSince = 0;
    let statusAt = 0;
    let statusMsg: OverlayMsg | null = null; // what to say again once an action is done and the cursor is back at rest
    const reduced = () => !!globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
    const size = () => ({
      w: window.innerWidth || document.documentElement.clientWidth,
      h: window.innerHeight || document.documentElement.clientHeight,
    });
    const place = (x: number, y: number, ms: number) => {
      el.style.setProperty("--dur", `${ms}ms`);
      el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      cx = x;
      cy = y;
    };
    /** The resting spot: the bottom-right corner (clear of the bar on a narrow viewport). */
    const rest = () => {
      const { w, h } = size();
      return {
        x: Math.max(0, w - REST_INSET - ARROW_REACH),
        y: Math.max(0, h - REST_INSET - ARROW_REACH - (w < NARROW ? BAR_CLEAR : 0)),
      };
    };
    /** At a target the label goes to the side with room: left of the cursor near the right edge, above it near the bottom. */
    const flip = (x: number, y: number) => {
      const { w: vw, h: vh } = size();
      const w = tag.offsetWidth;
      const h = tag.offsetHeight;
      el.setAttribute("data-h", x + 14 + w + 8 > vw && x - 10 - w >= 4 ? "left" : "right");
      el.setAttribute("data-v", y + 20 + h + 8 > vh && y - 14 - h >= 4 ? "up" : "down");
    };
    const wait = (fn: () => void, ms: number) => {
      if (ms <= 0) fn();
      else later.push(setTimeout(fn, ms));
    };
    const glideMs = (x: number, y: number) => {
      const dist = cx < 0 ? 0 : Math.hypot(x - cx, y - cy);
      return reduced() || dist < 2 ? 0 : Math.round(clamp(260 + dist * 0.35, 260, 450));
    };
    const glide = (x: number, y: number, brief?: boolean) => {
      const ms = Math.min(glideMs(x, y), brief ? BRIEF_MS : Infinity);
      place(x, y, ms);
      return ms;
    };
    const click = () => {
      el.classList.remove("click");
      void el.offsetWidth; // restart the ripple
      el.classList.add("click");
    };
    const label = (m: OverlayMsg) => {
      const raw = m.labelKey
        ? tc(m.labelKey, m.labelArg == null ? undefined : String(m.labelArg).slice(0, 80))
        : "";
      return raw.trim().slice(0, 120);
    };
    const clear = () => {
      if (fade) clearTimeout(fade);
      fade = null;
      for (const id of later) clearTimeout(id);
      later = [];
    };
    const hide = () => {
      clear();
      statusKey = "";
      statusMsg = null;
      el.classList.remove("on", "click", "live");
    };
    const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
    /** Sits at rest in the corner with `m`'s words (a status), or "Working…" when nothing was said yet. */
    const settle = (m: OverlayMsg | null, ms: number) => {
      const r = rest();
      el.classList.remove("live");
      el.setAttribute("data-rest", "");
      el.setAttribute(
        "data-action",
        m?.action === "type" || m?.action === "scroll" ? m.action : "move",
      );
      if (m?.dir) el.setAttribute("data-dir", m.dir);
      else el.removeAttribute("data-dir");
      text.textContent = m ? label(m) : tc("working");
      place(r.x, r.y, ms);
    };
    const show = (m: OverlayMsg): number => {
      const { w: vw, h: vh } = size();
      const action: CursorAction = m.action ?? "move";
      // An action on something glides to it. One on the page as a whole (reading, waiting, a key press) rests in the corner.
      const pointer = (POINTER.has(action) || action === "move") && finite(m.x) && finite(m.y);
      clear();
      el.classList.remove("click");
      const appearing = !el.classList.contains("on");
      if (appearing) {
        // First appearance (or back after fading out): at rest in the corner, then it glides from there.
        const r = rest();
        el.setAttribute("data-rest", "");
        place(r.x, r.y, 0);
        void el.offsetWidth;
        el.classList.add("on");
      }
      if (!pointer) {
        const now = Date.now();
        const key = `${m.labelKey ?? ""}|${m.labelArg ?? ""}`;
        if (key !== statusKey || now - statusAt > STATUS_GAP) {
          statusKey = key;
          statusSince = now;
        }
        statusAt = now;
        statusMsg = m;
        const longRun = m.labelKey !== "waiting" && m.labelKey !== "stillWorking";
        const say = (still: boolean) => {
          settle(still ? { ...m, labelKey: "stillWorking", labelArg: undefined } : m, 0);
        };
        const r = rest();
        const ms = glideMs(r.x, r.y);
        settle(m, ms);
        if (longRun && now - statusSince >= STILL_MS) say(true);
        else if (longRun) wait(() => say(true), STILL_MS - (now - statusSince));
        fade = setTimeout(hide, ms + FADE_MS);
        return ms;
      }
      const x = clamp(m.x!, 0, Math.max(0, vw - 2));
      const y = clamp(m.y!, 0, Math.max(0, vh - 2));
      el.removeAttribute("data-rest");
      el.classList.toggle("live", m.live === true && !reduced());
      text.textContent = label(m);
      el.setAttribute("data-action", action);
      if (m.dir) el.setAttribute("data-dir", m.dir);
      else el.removeAttribute("data-dir");
      el.setAttribute("data-btn", action === "rightclick" ? "right" : "left");
      if (m.live) {
        // A live pointer that was not showing appears where the pointer is (a 40 ms dash from the corner reads as a glitch).
        place(x, y, reduced() || appearing ? 0 : LIVE_STEP_MS);
        flip(x, y);
        wait(() => {
          el.classList.remove("live");
          const r = rest();
          const ms = glideMs(r.x, r.y);
          settle(statusMsg, ms);
          fade = setTimeout(hide, ms + FADE_MS);
        }, LIVE_HOLD_MS);
        return 0;
      }
      let total = glide(x, y, m.brief);
      flip(x, y);
      if (action === "click" || action === "dblclick" || action === "rightclick") {
        wait(click, total);
        // Already there (the same button clicked again): a moment between clicks, or the ripples run into one.
        if (total === 0 && !reduced()) total = SAME_SPOT_MS;
      }
      if (action === "dblclick") wait(click, total + (reduced() ? 0 : 170));
      // Then back to rest in the corner (with the status it had before, or "Working…"), and fade a few quiet seconds later.
      const back =
        total + (reduced() ? 0 : BACK_MS) + (action === "dblclick" && !reduced() ? 170 : 0);
      wait(() => {
        const r = rest();
        const ms = glideMs(r.x, r.y);
        el.classList.remove("click");
        settle(statusMsg, ms);
        fade = setTimeout(hide, ms + FADE_MS);
      }, back);
      return total;
    };
    window.addEventListener("resize", () => {
      if (el.hasAttribute("data-rest") && el.classList.contains("on")) {
        const r = rest();
        place(r.x, r.y, 0);
      }
    });
    return { el, show, hide };
  }
}

if (!g.__vixiOverlay || g.__vixiOverlay.version !== VERSION) {
  // Built by the first message that shows something.
  let built: Api | null = null;
  const api: Api = {
    version: VERSION,
    apply(m) {
      if (!built && (m.op === "remove" || m.op === "show" || m.op === "still")) return;
      built ??= build();
      return built.apply(m);
    },
  };
  Object.defineProperty(g, "__vixiOverlay", {
    value: api,
    configurable: true,
    enumerable: false,
    writable: false,
  });
  chrome.runtime.onMessage.addListener((m: OverlayMsg, _sender, respond) => {
    if (!m || m.type !== "vixi:overlay") return false;
    const r = g.__vixiOverlay?.apply(m);
    if (r instanceof Promise) {
      void r.then((v) => respond({ ok: true, ...v }));
      return true; // answered later
    }
    respond({ ok: true, ...(r ?? {}) });
    return false;
  });
  // A document that loads while Vixi is driving the tab asks the extension for the current state. One the user comes back
  // to asks again if it has the indicator: a "remove" cannot reach a page in the back/forward cache or a frozen tab.
  const sync = async () => {
    let st: OverlayMsg | null = null;
    try {
      st = (await chrome.runtime.sendMessage({ type: "vixi:hello" })) as OverlayMsg | null;
    } catch {
      /* the extension was reloaded */
    }
    api.apply(st?.type === "vixi:overlay" ? st : { type: "vixi:overlay", op: "remove" });
  };
  const resync = () => {
    if (built && document.visibilityState === "visible") void sync();
  };
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) resync();
  });
  document.addEventListener("visibilitychange", resync);
  void sync();
}
