// The browser.* tools (docs/PROTOCOL.md), implemented with chrome.tabs/windows/tabGroups, chrome.scripting
// (page agent, every frame) and chrome.debugger (trusted input, screenshots, evaluate, DevTools logs) with fallbacks
// when the debugger cannot be used.
//
// This file: tabs, open, close, navigate, snapshot, text, scroll, evaluate and wait. act.ts has what acts on an element
// (click, type, press, select, hover, form_input, fill), screenshot.ts the pictures, devtools.ts dom / find / console /
// network / dialog / drag / upload, extra.ts batch, draw, mouse and handoff. Every tool that works in a tab goes through
// `tabTool` (common.ts): the workspace enforces policy and the user's controls (Stop / Take over) and shows the indicator
// without stealing focus.
import { redactUrl, redactUrlFields } from "../../shared/redact";
import { type ToolArgs, ToolError, type ToolFn } from "../dispatcher";
import { GROUP_TITLE } from "../workspace";
import { actTools } from "./act";
import {
  type ToolDeps,
  allowDialog,
  byScript,
  capJson,
  closeTab,
  cdpWheel,
  decorate,
  leaveBlocked,
  requestsSince,
  needsDebugger,
  num,
  isIllegalReturn,
  scriptPlan,
  str,
  tabInfo,
  tabTool,
  withCdpAction,
} from "./common";
import type { CdpManager } from "./cdp";
import { agentCall, agentCallAll, frameOf } from "./page";
import { ready, refOf } from "./target";
import { frameUnder, snapshotWithFrames, textWithFrames } from "./frames";
import { LABEL_MS, cursorWords } from "../../page/overlay-i18n";
import { type Target, aim, hostLabel } from "./cursor";
import { devtoolsTools } from "./devtools";
import { extraTools, outline } from "./extra";
import { normalizeUrl } from "./url";
import { PAGE_GUARD_ERROR, assertAllowedUrl, blockedError, pageGuardPrefix } from "./policy";
import { lookTools } from "./look";
import { screenshotTools } from "./screenshot";
import { isUsable, settled } from "./settle";
import {
  allKnownTabs,
  groupList,
  isRestrictedUrl,
  navigateAndWait,
  showsErrorPage,
  sleep,
  tabUrl,
} from "./tabs";

export { MAX_EVAL_BYTES, MAX_SCREENSHOT_B64 } from "./common";
export type { ToolDeps } from "./common";

const WHEEL_READ_MS = 80;
const WHEEL_READS = 7;

/** Wheel deltas (CSS px) of a scroll call with a point: `amount` ticks of 100 px (default 3) in `direction`, or dx / dy. null: top / bottom or no movement. */
function wheelOf(args: ToolArgs): { dx: number; dy: number } | null {
  const dy = num(args.dy);
  const dx = num(args.dx);
  if (dy != null || dx != null) return { dx: dx ?? 0, dy: dy ?? 0 };
  const px = Math.round((num(args.amount) ?? 3) * 100);
  switch (str(args.direction)) {
    case "down":
      return { dx: 0, dy: px };
    case "up":
      return { dx: 0, dy: -px };
    case "right":
      return { dx: px, dy: 0 };
    case "left":
      return { dx: -px, dy: 0 };
    default:
      return null;
  }
}

/** No model can use more, and a batch of such reads still fits in one frame. */
const MAX_CHARS = 200_000;
const maxChars = (args: ToolArgs, usual: number) => {
  const asked = num(args.max_chars) ?? 0;
  return asked > 0 ? Math.min(asked, MAX_CHARS) : usual;
};

interface Evaluated {
  result: {
    type: string;
    value?: unknown;
    description?: string;
    unserializableValue?: string;
    objectId?: string;
  };
  exceptionDetails?: { text?: string; exception?: { description?: string } };
}

/** Hands on what a script has answered, unless there is something to wait for. */
const AT_ONCE =
  "function () { 'use strict'; if (typeof this.then === 'function') throw 0; return this; }";

/**
 * What a script answers, if it only reads. Chrome itself finds out: it runs it no further than to its first side effect, and
 * waiting for something or declaring a `const` counts as one. Nothing for one that does more, fails or answers with a
 * promise.
 */
async function readWith(
  cdp: CdpManager,
  tabId: number,
  expression: string,
): Promise<Evaluated | undefined> {
  const run = async (method: string, params: object) => {
    const r = await cdp.send<Evaluated>(tabId, method, { ...params, throwOnSideEffect: true });
    return r.exceptionDetails ? undefined : r;
  };
  try {
    const r = await run("Runtime.evaluate", { expression: pageGuardPrefix() + expression });
    const objectId = r?.result.objectId;
    if (!objectId) return r;
    return await run("Runtime.callFunctionOn", {
      ...{ objectId, functionDeclaration: AT_ONCE, returnByValue: true },
    }).finally(
      () => void cdp.send(tabId, "Runtime.releaseObject", { objectId }).catch(() => undefined),
    );
  } catch {
    return undefined;
  }
}

export function createChromeTools(d: ToolDeps): Record<string, ToolFn> {
  const { cdp, workspace } = d;

  const tools: Record<string, ToolFn> = {
    "browser.tabs": async () => {
      await workspace.load();
      const mine = await workspace.ownedIds();
      const [tabs, focused, groups] = await Promise.all([
        allKnownTabs(mine),
        chrome.windows.getLastFocused().catch(() => null),
        chrome.tabGroups ? chrome.tabGroups.query({}).catch(() => []) : Promise.resolve([]),
      ]);
      const gt = new Map(groups.map((g) => [g.id, g.title ?? ""]));
      return {
        browser: d.browserName,
        tabs: tabs
          .filter((t) => t.id != null && t.id >= 0)
          .map((t) => ({
            tab: String(t.id),
            window: String(t.windowId),
            index: t.index,
            url: redactUrl(tabUrl(t)),
            title: t.title ?? "",
            // Only what is true, to keep a long tab list short.
            ...(t.active ? { active: true } : {}),
            ...(t.pinned ? { pinned: true } : {}),
            ...(t.audible ? { audible: true } : {}),
            ...(t.incognito ? { incognito: true } : {}),
            ...(t.groupId != null && t.groupId >= 0 ? { group: gt.get(t.groupId) ?? "" } : {}),
            ...(mine.has(t.id!) ? { agent: true } : {}),
            ...(workspace.stateOf(t.id!) ? { state: workspace.stateOf(t.id!) } : {}),
          })),
        groups: groupList(tabs, groups),
        focused_window: focused?.id != null ? String(focused.id) : null,
      };
    },

    "browser.open": async (args, ctx) => {
      const url = normalizeUrl(args.url);
      const foreground = args.foreground === true;
      const anchorTabId = num(args.anchor_tab);
      const words = cursorWords("open", hostLabel(url));
      let createdId = -1;
      const load = navigateAndWait(
        async () => {
          const created = await workspace.openTab(url, {
            foreground,
            anchorTabId,
            signal: ctx.signal,
            session: ctx.session,
          });
          createdId = created.id!;
          workspace.say(createdId, ctx.session, words, Infinity);
          return createdId;
        },
        { signal: ctx.signal, usable: (id) => isUsable(d, id) },
      );
      const t = await load
        .finally(() => workspace.hasDone(createdId, ctx.session))
        .catch(async (e: unknown) => {
          if (createdId >= 0) await workspace.discard(createdId);
          throw e;
        });
      await leaveBlocked(d, t, createdId, true);
      if (await showsErrorPage(t)) {
        await closeTab(d, createdId).catch(() => undefined);
        throw new ToolError(
          "unreachable",
          "The site didn't load (the address may be mistyped, or the site is down or offline).",
        );
      }
      if (t) await settled({ d, t: { ...t, id: createdId }, signal: ctx.signal }, 0);
      const now = await chrome.tabs.get(createdId).catch(() => t);
      await leaveBlocked(d, now, createdId, true); // a script of the page may have gone on to another address
      const res = { ...tabInfo(now, createdId), opened: true, group: GROUP_TITLE };
      const out = await decorate(d, createdId, res, true, requestsSince(d, createdId, 0));
      workspace.leave(createdId, ctx.session, true);
      if (args.snapshot !== true) return out;
      return { ...(out as object), snapshot: await outline(all, { tab: createdId }, ctx) };
    },

    "browser.close": tabTool(
      d,
      "browser.close",
      { restricted: true, noAttach: true, noActivity: true, dialogOk: true, closeOwn: true },
      async (_a, s) => {
        await closeTab(d, s.t.id, s.signal);
        return { closed: true, tab_closed: true };
      },
    ),

    "browser.navigate": tabTool(d, "browser.navigate", {}, async (args, s) => {
      const id = s.t.id;
      const action = str(args.action);
      let act: () => Promise<number>;
      if (args.url != null && args.url !== "") {
        const url = normalizeUrl(args.url);
        act = async () => {
          await chrome.tabs.update(id, { url });
          return id;
        };
      } else if (action === "back" || action === "forward" || action === "reload") {
        act = async () => {
          if (action === "reload") {
            await chrome.tabs.reload(id, { bypassCache: args.hard === true });
            return id;
          }
          const step = action === "back" ? -1 : 1;
          // chrome.tabs.goBack skips entries Chrome marks "skippable" (pages that navigated without a user
          // gesture, e.g. every extension-driven navigation); the debugger's history walks the real list.
          await withCdpAction(
            s,
            `navigate ${action}`,
            async (commit) => {
              const h = await cdp.send<{ currentIndex: number; entries: Array<{ id: number }> }>(
                id,
                "Page.getNavigationHistory",
              );
              const entry = h.entries[h.currentIndex + step];
              if (!entry)
                throw new ToolError(
                  "invalid",
                  `${action}: there is no ${action === "back" ? "previous" : "next"} page in this tab's history`,
                );
              commit();
              await cdp.send(id, "Page.navigateToHistoryEntry", { entryId: entry.id });
            },
            async () => {
              try {
                await (step < 0 ? chrome.tabs.goBack(id) : chrome.tabs.goForward(id));
              } catch {
                const cur = await workspace.resolveTab(id).catch(() => null);
                if (cur) assertAllowedUrl(tabUrl(cur));
                await chrome.scripting
                  .executeScript({
                    target: { tabId: id },
                    world: "MAIN",
                    func: (n: number) => history.go(n),
                    args: [step],
                  })
                  .catch((e: Error) => {
                    throw new ToolError("invalid", `${action}: ${e.message}`);
                  });
              }
            },
          );
          return id;
        };
      } else throw new ToolError("invalid", "pass url, or action back / forward / reload");
      await aim(s, "navigate", args);
      s.signal.throwIfAborted();
      const readyAt = () => (cdp.isAttached(id) ? cdp.log(id).domReadyAt : 0);
      const before = readyAt();
      const loaded = await navigateAndWait(act, {
        signal: s.signal,
        usable: () => readyAt() !== before && isUsable(d, id),
      });
      await leaveBlocked(d, loaded, id, false);
      // In a batch the next step waits for what it needs.
      const go = s.ctx.batch?.more && args.snapshot !== true;
      const there = tabInfo(go ? loaded : await settled(s, s.since), id);
      if (s.ctx.batch && !go) s.ctx.batch.settled = true;
      if (args.snapshot !== true) return there;
      return { ...there, snapshot: await outline(all, { tab: id }, s.ctx) };
    }),

    "browser.snapshot": tabTool(d, "browser.snapshot", {}, async (args, s) => {
      const max = maxChars(args, 20_000);
      const { frameId, args: fa } = frameOf(args);
      const r = await agentCall<{
        url: string;
        title: string;
        snapshot: string;
        truncated: boolean;
        iframes?: number;
      }>(
        s.t.id,
        "snapshot",
        {
          max_chars: max,
          ref: fa.ref,
          selector: fa.selector,
          filter: args.interactiveOnly === true ? "interactive" : args.filter,
          depth: num(args.depth),
        },
        frameId,
      );
      const exp =
        args.frames === false || frameId !== 0
          ? null
          : await snapshotWithFrames(s.t.id, r, max, {
              filter: args.interactiveOnly === true ? "interactive" : str(args.filter) || undefined,
              depth: num(args.depth),
            }).catch(() => null);
      return {
        tab: String(s.t.id),
        url: redactUrl(r.url),
        title: r.title,
        snapshot: exp ? exp.snapshot : r.snapshot,
        truncated: exp ? exp.truncated : r.truncated,
        ...(exp?.frames ? { frames_included: true } : {}),
      };
    }),

    "browser.text": tabTool(d, "browser.text", {}, async (args, s) => {
      const max = maxChars(args, 40_000);
      const { frameId, args: fa } = frameOf(args);
      const r = await agentCall<{
        url: string;
        title: string;
        text: string;
        truncated: boolean;
        total_chars?: number;
        next_offset?: number;
        iframes?: number;
      }>(
        s.t.id,
        "text",
        {
          max_chars: max,
          ref: fa.ref,
          selector: fa.selector,
          offset: num(args.offset),
          main: args.main === true,
        },
        frameId,
      );
      const scoped = args.ref != null || args.selector != null;
      let text = r.text;
      let truncated = r.truncated;
      if (args.frames !== false && frameId === 0 && !scoped && r.iframes && !num(args.offset)) {
        const x = await textWithFrames(s.t.id, r.text, max).catch(() => null);
        if (x) {
          text = x.text;
          truncated = truncated || x.truncated;
        }
      }
      return {
        tab: String(s.t.id),
        url: redactUrl(r.url),
        title: r.title,
        text,
        truncated,
        total_chars: r.total_chars,
        next_offset: r.next_offset,
        ...((r as { main?: string }).main ? { main: (r as { main?: string }).main } : {}),
      };
    }),

    "browser.scroll": tabTool(d, "browser.scroll", {}, async (args, s) => {
      if (args.name) {
        const named = await ready(s, args, { exists: true, evenOff: true, still: true });
        args = { ...args, ref: refOf(named) };
      }
      const { frameId, args: fa } = frameOf(args);
      const id = s.t.id;
      const at =
        fa.ref == null && !fa.selector && num(args.x) != null && num(args.y) != null
          ? { x: num(args.x)!, y: num(args.y)! }
          : null;
      const over =
        at ??
        (frameId || (fa.ref == null && !fa.selector)
          ? null
          : await agentCall<Target & { in_viewport: boolean }>(id, "resolve", {
              ref: fa.ref,
              selector: fa.selector,
              measure: true,
            }).then(
              (r) => (r.in_viewport ? r : null),
              () => null,
            ));
      await aim(s, "scroll", args, over);
      // The page an iframe shows scrolls on its own: what is under the point is asked there.
      const under =
        at && !frameId ? await frameUnder(id, at.x, at.y) : { frameId, x: at?.x, y: at?.y };
      const call = {
        direction: args.direction,
        to: args.to,
        dy: num(args.dy),
        dx: num(args.dx),
        ref: fa.ref,
        selector: fa.selector,
        x: under.x,
        y: under.y,
        amount: num(args.amount),
      };
      // A wheel at a point is a real wheel there (pages that listen to it, virtual lists, maps), then the pane's position is read back.
      const wheel = at ? wheelOf(args) : null;
      if (at && wheel) {
        type Pos = Record<"scroll_x" | "scroll_y", number> &
          Record<"at_top" | "at_bottom" | "at_left" | "at_right", boolean> & { moved?: boolean };
        const position = () =>
          agentCall<Pos>(id, "scroll", { x: under.x, y: under.y, dy: 0 }, under.frameId);
        const before = await withCdpAction(
          s,
          "scroll",
          async (commit) => {
            const p = await position().catch(() => null);
            s.signal.throwIfAborted();
            commit();
            await cdpWheel(cdp, id, at.x, at.y, wheel.dx, wheel.dy);
            await sleep(WHEEL_READ_MS, s.signal);
            return { p };
          },
          async () => null,
        );
        if (before) {
          const same = (a: Pos, b: Pos) => a.scroll_x === b.scroll_x && a.scroll_y === b.scroll_y;
          const { p: start } = before;
          let after = await position();
          delete after.moved; // of the read itself, which moves nothing
          if (start) {
            // Smooth scrolling (Linux, Windows) takes a few hundred ms: read until it has arrived. With no way to go in that
            // direction there is nothing to wait for.
            const room =
              (wheel.dy > 0 && !start.at_bottom) ||
              (wheel.dy < 0 && !start.at_top) ||
              (wheel.dx > 0 && !start.at_right) ||
              (wheel.dx < 0 && !start.at_left);
            // In a hidden tab Chrome may draw nothing of an iframe from another site, and a wheel lands only with a frame that is
            // drawn: a picture makes it draw one.
            if (room && same(after, start))
              await cdp
                .send(id, "Page.captureScreenshot", { format: "jpeg", quality: 1 })
                .catch(() => undefined);
            for (let last = start, reads = 0; reads < WHEEL_READS; reads++) {
              if (same(after, start) ? !room : same(after, last)) break;
              last = after;
              await sleep(WHEEL_READ_MS, s.signal);
              after = await position();
            }
            after.moved = !same(after, start);
          }
          return { ...after, wheel: true };
        }
      }
      return byScript(s, "scroll", { ref: str(fa.ref) || undefined, frameId: under.frameId }, call);
    }),

    "browser.evaluate": tabTool(d, "browser.evaluate", {}, async (args, s) => {
      if (!(await d.allowEvaluate()))
        throw new ToolError(
          "not_allowed",
          "page scripts are turned off in Vixi for Chrome options",
        );
      const id = s.t.id;
      const expression = str(args.expression);
      if (!expression.trim()) throw new ToolError("invalid", "expression is required");
      // Meanwhile the cursor shows what the script clicks, and that does not count as the user's doing.
      await agentCall(id, "scripted", { ms: 300_000 }).catch(() => undefined);
      const value = await allowDialog(
        withCdpAction(
          s,
          "evaluate",
          async (commit) => {
            const run = async (plan: { expression: string; repl: boolean }) => {
              s.signal.throwIfAborted();
              commit();
              const r = await cdp.send<Evaluated>(id, "Runtime.evaluate", {
                // The guard runs in the same document as the script, so a navigation between the tab check and this call cannot get around it.
                expression: pageGuardPrefix() + plan.expression,
                returnByValue: !plan.repl,
                awaitPromise: true,
                userGesture: true,
                ...(plan.repl ? { replMode: true } : {}),
              });
              const { objectId } = r.result;
              if (!objectId || r.exceptionDetails) return r;
              // REPL mode waits for the script, but not for a promise it ends with, as in "(async () => { await … })()".
              return cdp
                .send<Evaluated>(id, "Runtime.callFunctionOn", {
                  objectId,
                  functionDeclaration: "(value) => value",
                  arguments: [{ objectId }],
                  returnByValue: true,
                  awaitPromise: true,
                })
                .finally(
                  () =>
                    void cdp.send(id, "Runtime.releaseObject", { objectId }).catch(() => undefined),
                );
            };
            let r = workspace.isSpare(id) ? await readWith(cdp, id, expression) : undefined;
            if (!r) {
              s.signal.throwIfAborted();
              workspace.keep(id);
              r = await run(scriptPlan(expression));
              if (isIllegalReturn(r.exceptionDetails?.exception?.description))
                r = await run(scriptPlan(expression, true));
            }
            if (r.exceptionDetails) {
              if ((r.exceptionDetails.exception?.description ?? "").includes(PAGE_GUARD_ERROR))
                throw blockedError();
              throw new ToolError(
                "invalid",
                `page script error: ${(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "exception").slice(0, 2000)}`,
              );
            }
            if (r.result.unserializableValue != null) return r.result.unserializableValue;
            return r.result.type === "undefined" ? null : (r.result.value ?? null);
          },
          // No injected-script fallback: Chrome Web Store policy forbids eval() of a string that came from the network, and
          // only the Debugger API is exempt.
          async () => needsDebugger(cdp, id, "browser.evaluate"),
        ),
      ).finally(() => void agentCall(id, "scripted", { ms: 0 }).catch(() => undefined));
      return capJson(value === undefined ? null : value);
    }),

    "browser.wait": async (args, ctx) => {
      const timeout =
        typeof args.timeout_ms === "number" && args.timeout_ms > 0
          ? Math.min(args.timeout_ms, 120_000)
          : 10_000;
      const started = Date.now();
      const conds = ["text", "selector", "gone", "url_contains", "network_idle"].filter(
        (k) => args[k] != null && args[k] !== false,
      );
      if (!conds.length) {
        const ms = num(args.ms);
        const wait = async (s: { signal: AbortSignal }) => {
          await sleep(Math.max(0, Math.min(ms ?? 0, 120_000)), s.signal);
          return { found: true, waited_ms: Date.now() - started };
        };
        if (ms == null)
          return tabTool(d, "browser.wait", {}, async (_a, s) => {
            const t = await settled(s, 0);
            return { ...tabInfo(t, s.t.id), ...requestsSince(d, s.t.id, s.since) };
          })(args, ctx);
        // Only time has to pass: there need not be a tab, but if there is one, it shows that Vixi is waiting.
        if (args.tab == null) return wait(ctx);
        return tabTool(d, "browser.wait", { restricted: true, dialogOk: true }, (_a, s) => wait(s))(
          args,
          ctx,
        );
      }
      return tabTool(d, "browser.wait", {}, async (a, s) => {
        const id = s.t.id;
        for (;;) {
          let ok = true;
          let detail: Record<string, unknown> = {};
          try {
            // What is in a frame of the page counts too.
            const onPage = async (what: ToolArgs) =>
              (await agentCall<{ found: boolean }>(id, "check", what)).found ||
              (await agentCallAll<{ found: boolean }>(id, "check", what).catch(() => [])).some(
                (f) => f.result.found,
              );
            if (a.text != null) ok = await onPage({ text: a.text });
            if (ok && a.selector != null) ok = await onPage({ selector: a.selector });
            if (ok && a.gone != null) ok = !(await onPage({ selector: a.gone }));
          } catch (e) {
            if (
              e instanceof ToolError &&
              (e.code === "invalid" || e.code === "no_tab" || e.code === "restricted_url") &&
              /bad selector|no_tab|restricted|pass text/i.test(`${e.code} ${e.message}`)
            )
              throw e;
            ok = false; // page in between documents: keep waiting
          }
          const cur = await workspace.resolveTab(id);
          if (a.url_contains != null) ok = ok && tabUrl(cur).includes(str(a.url_contains));
          if (a.network_idle === true) {
            // Only an attached debugger sees requests; without one, "nothing in flight" would be a guess.
            if (!(await cdp.ensure(id))) needsDebugger(cdp, id, "network_idle");
            const log = cdp.log(id);
            const quiet =
              log.inflight.size === 0 && Date.now() - Math.max(log.lastNetAt, log.attachedAt) > 600;
            ok = ok && quiet;
            detail = { inflight: log.inflight.size };
          }
          const waited = Date.now() - started;
          if (ok || waited >= timeout)
            return {
              found: ok,
              waited_ms: waited,
              ...detail,
              url: redactUrl(tabUrl(cur)),
              title: cur.title ?? "",
            };
          await sleep(Math.min(waited < 2000 ? 100 : 250, timeout - waited), s.signal);
        }
      })(args as ToolArgs, ctx);
    },
  };
  const all: Record<string, ToolFn> = {
    ...tools,
    ...actTools(d),
    ...screenshotTools(d),
    ...devtoolsTools(d),
  };
  Object.assign(all, extraTools(d, all));
  // browser.evaluate returns exactly what the model's own script asked for; every other result is scrubbed here.
  for (const [name, fn] of Object.entries(all))
    if (name !== "browser.evaluate")
      all[name] = async (args, ctx) => redactUrlFields(await fn(args, ctx));
  // Without the debugger, as in Firefox, there is nothing to look with.
  return Object.assign(all, cdp.supported ? lookTools(d) : {});
}

export { isRestrictedUrl };
