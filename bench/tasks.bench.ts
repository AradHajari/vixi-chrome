// The same small tasks, done with three browser MCP servers: how many calls, how many tokens, how long, and did it work.
//   npm run bench:tasks            (writes bench/results/tasks.json)
// No model takes part. Each task is the shortest sequence of calls we found for that server, using what it does best (form
// filling, search, scripts, batches), and only refs its own earlier results gave. Whether it worked is read from the page afterwards.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { root, startVixi, textOf, type Result } from "../e2e/harness";
// @ts-expect-error plain ESM helpers shared with bench/schema.mjs
import { connect } from "./mcp-client.mjs";
// @ts-expect-error plain ESM helpers shared with bench/schema.mjs
import { countTokens, resultTokens, toolListTokens } from "./tokens.mjs";

const RUNS = Number(process.env.BENCH_RUNS ?? 3);
const PLAYWRIGHT = "@playwright/mcp@0.0.88";
const DEVTOOLS = "chrome-devtools-mcp@1.17.0";

type Args = Record<string, unknown>;
type Call = (name: string, args?: Args) => Promise<Result>;

/** One server doing one task: every call an agent would make is counted; what the benchmark checks for itself is not. */
class Session {
  calls = 0;
  ms = 0;
  /** Tokens of each call and its result, in order. */
  sizes: number[] = [];
  private said = "";
  constructor(private send: Call) {}
  /** Makes a call and returns its text. A refused call is an answer like any other: the agent reads it and goes on. */
  async do(name: string, args: Args = {}) {
    const started = performance.now();
    const r = await this.send(name, args);
    this.ms += performance.now() - started;
    this.calls++;
    this.sizes.push(countTokens(JSON.stringify({ name, arguments: args })) + resultTokens(r));
    this.said += textOf(r);
    return textOf(r);
  }
  saw = (text: string) => this.said.includes(text);
}

interface Server {
  name: string;
  toolList: number;
  call: Call;
  /** Runs a script in the page the task ended on; not counted. */
  evaluate: (script: string) => Promise<string>;
  reset: () => Promise<void>;
  tasks: Record<string, (s: Session, url: string) => Promise<void>>;
}

const find = (text: string, pattern: RegExp) => {
  const m = pattern.exec(text);
  if (!m) throw new Error(`${pattern} is not in:\n${text}`);
  return m[1]!;
};
// How each server writes the handle of a named control.
const vixiRef = (t: string, name: string) =>
  find(t, new RegExp(`${name}"[^\\n]*?\\[ref=([\\w:]+)\\]`));
const pwRef = vixiRef;
const uid = (t: string, name: string) => find(t, new RegExp(`uid=(\\S+) \\w+ "${name}"`));

/** What the page must show, or the agent must have read, for a task to count as done. */
const TASKS: Record<string, { page: string; script: string; wants: string; reads?: string }> = {
  "Fill in and send a form of 7 fields": {
    page: "signup",
    script: "JSON.stringify(window.sent)",
    wants:
      '{"first":"Ada","last":"Byron","company":"Engines","city":"London","size":"12","plan":"Team","terms":"on"}',
    reads: "KX-12-Team",
  },
  "Rename a file through a menu that opens late": {
    page: "menu",
    script: "document.querySelector('.name').textContent",
    wants: "plan.xlsx",
    reads: "plan.xlsx",
  },
  "Find one value on a long page": {
    page: "handbook",
    script: "'read'",
    wants: "read",
    reads: "340 s",
  },
  "Use a form inside another site's frame": {
    page: "checkout",
    script: "document.getElementById('total').textContent",
    wants: "New total: $38.40",
    reads: "38.40",
  },
  "Drag a card to another column": {
    page: "board",
    script: "document.getElementById('card').parentElement.id",
    wants: "doing",
  },
  "Follow a link into a new tab and act there": {
    page: "orders",
    script: "document.querySelector('button').textContent",
    wants: "Approved",
    reads: "1,284.50",
  },
  "Click a button under a cookie banner": {
    page: "cookies",
    script: "window.log.join()",
    wants: "reject,join",
  },
  "Use a button after the list was redrawn": {
    page: "inbox",
    script: "window.archived.join()",
    wants: "Ben: invoice",
  },
};
const [FORM, MENU, FIND, FRAME, DRAG, POPUP, COVERED, STALE] = Object.keys(TASKS) as string[];
const person = { first: "Ada", last: "Byron", company: "Engines", city: "London", size: "12" };
const labels = {
  first: "First name",
  last: "Last name",
  company: "Company",
  city: "City",
  size: "Team size",
};
const fields = Object.entries(labels) as [keyof typeof person, string][];

let vixi: Awaited<ReturnType<typeof startVixi>>;
let origin: string;
const site = createServer((req, res) => {
  const name = /^\/([a-z]+)$/.exec(req.url ?? "")?.[1];
  if (!name) return void res.writeHead(204).end();
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(readFileSync(join(root, "bench/pages", `${name}.html`)));
});
const servers: Server[] = [];
const closers: Array<() => void> = [];

function vixiServer(): Server {
  let tab = "";
  const open = async (s: Session, url: string) => {
    tab = JSON.parse(await s.do("chrome_open", { url })).tab;
    return s.do("chrome_snapshot");
  };
  const evaluate = async (expression: string) =>
    String(JSON.parse(textOf(await vixi.ok("chrome_evaluate", { expression }))).value);
  return {
    name: "vixi-chrome",
    toolList: 0,
    call: vixi.call,
    evaluate,
    reset: async () => {
      for (const t of JSON.parse(textOf(await vixi.ok("chrome_tabs"))).tabs ?? [])
        if (t.agent ?? t.opened) await vixi.call("chrome_close", { tab: String(t.id ?? t.tab) });
    },
    tasks: {
      [FORM!]: async (s, url) => {
        const page = await open(s, url);
        await s.do("chrome_batch", {
          steps: [
            ...fields.map(([k, label]) => ({
              tool: "type",
              args: { ref: vixiRef(page, label), text: person[k] },
            })),
            { tool: "select", args: { ref: vixiRef(page, "Plan"), label: "Team" } },
            { tool: "click", args: { ref: vixiRef(page, "I accept the terms") } },
            { tool: "click", args: { ref: vixiRef(page, "Create account") } },
            { tool: "wait", args: { text: "Your code" } },
            { tool: "find", args: { query: "Your code" } },
          ],
        });
      },
      [MENU!]: async (s, url) => {
        const page = await open(s, url);
        const menu = await s.do("chrome_batch", {
          steps: [
            { tool: "click", args: { ref: vixiRef(page, "More actions for budget.xlsx") } },
            { tool: "wait", args: { text: "Rename" } },
          ],
          snapshot: true,
        });
        const field = await s.do("chrome_batch", {
          steps: [{ tool: "click", args: { ref: vixiRef(menu, "Rename") } }],
          snapshot: true,
        });
        await s.do("chrome_batch", {
          steps: [
            {
              tool: "type",
              args: { ref: vixiRef(field, "New name"), text: "plan.xlsx", submit: true },
            },
            { tool: "find", args: { query: "plan.xlsx" } },
          ],
        });
      },
      [FIND!]: async (s, url) => {
        await s.do("chrome_open", { url });
        await s.do("chrome_read", { kind: "find", query: "Failover timeout" });
      },
      [FRAME!]: async (s, url) => {
        const page = await open(s, url);
        await s.do("chrome_batch", {
          steps: [
            { tool: "type", args: { ref: vixiRef(page, "Discount code"), text: "SAVE20" } },
            { tool: "click", args: { ref: vixiRef(page, "Apply") } },
            { tool: "find", args: { query: "New total" } },
          ],
        });
      },
      [DRAG!]: async (s, url) => {
        await s.do("chrome_open", { url });
        const page = await s.do("chrome_snapshot", { interactiveOnly: false });
        await s.do("chrome_act", {
          kind: "drag",
          ref: vixiRef(page, "Fix login"),
          to: { ref: vixiRef(page, "Doing") },
        });
      },
      [POPUP!]: async (s, url) => {
        const page = await open(s, url);
        const click = await s.do("chrome_act", {
          kind: "click",
          ref: vixiRef(page, "Open invoice 1042"),
        });
        const opened = find(click, /"new_tabs":\[\{[^}]*?"tab(?:Id|_id)?":"?(\d+)/);
        const invoice = await s.do("chrome_snapshot", { tab: opened, interactiveOnly: false });
        await s.do("chrome_act", { kind: "click", ref: vixiRef(invoice, "Approve") });
      },
      [COVERED!]: async (s, url) => {
        const page = await open(s, url);
        const join = { kind: "click", ref: vixiRef(page, "Subscribe") };
        await s.do("chrome_act", join);
        await s.do("chrome_batch", {
          steps: [
            { tool: "click", args: { ref: vixiRef(page, "Reject all") } },
            { tool: "click", args: { ref: join.ref } },
          ],
        });
      },
      [STALE!]: async (s, url) => {
        const page = await open(s, url);
        await evaluate("(arrive(), true)");
        await s.do("chrome_act", { kind: "click", ref: vixiRef(page, "Archive Ben: invoice") });
        const again = await s.do("chrome_snapshot");
        await s.do("chrome_act", { kind: "click", ref: vixiRef(again, "Archive Ben: invoice") });
      },
    },
  };
}

function playwrightServer(call: Call): Server {
  /** Its answer to an action holds what changed on the page, but not always: then the agent has to look. */
  const see = async (s: Session, answer: string, text: string) =>
    answer.includes(text) ? answer : s.do("browser_find", { text });
  const open = async (s: Session, url: string) => {
    await s.do("browser_navigate", { url });
    return s.do("browser_snapshot");
  };
  const evaluate = async (script: string) =>
    String(
      JSON.parse(
        find(
          textOf(await call("browser_evaluate", { function: `() => ${script}` })),
          /### Result\n(.*)/,
        ),
      ),
    );
  return {
    name: PLAYWRIGHT,
    toolList: 0,
    call,
    evaluate,
    reset: async () => {
      await call("browser_close");
      // It sends only what changed since its last snapshot: a blank page in between makes each run a first read.
      await call("browser_navigate", { url: "about:blank" });
      await call("browser_snapshot");
    },
    tasks: {
      [FORM!]: async (s, url) => {
        const page = await open(s, url);
        await s.do("browser_fill_form", {
          fields: [
            ...fields.map(([k, name]) => ({
              name,
              type: "textbox",
              target: pwRef(page, name),
              value: person[k],
            })),
            { name: "Plan", type: "combobox", target: pwRef(page, "Plan"), value: "Team" },
            {
              name: "Terms",
              type: "checkbox",
              target: pwRef(page, "I accept the terms"),
              value: "true",
            },
          ],
        });
        const sent = await s.do("browser_click", {
          target: find(page, /button "Create account" \[ref=(\w+)\]/),
        });
        if (!sent.includes("Your code"))
          await see(s, await s.do("browser_wait_for", { text: "Your code" }), "KX-12-Team");
      },
      [MENU!]: async (s, url) => {
        const page = await open(s, url);
        const opened = await s.do("browser_click", {
          target: pwRef(page, "More actions for budget.xlsx"),
        });
        const menu = opened.includes('"Rename"')
          ? opened
          : await s.do("browser_wait_for", { text: "Rename" });
        const renaming = await s.do("browser_click", { target: pwRef(menu, "Rename") });
        const field = await see(s, renaming, '"New name"');
        const renamed = await s.do("browser_type", {
          target: pwRef(field, "New name"),
          text: "plan.xlsx",
          submit: true,
        });
        await see(s, renamed.split("### Page")[1] ?? "", "plan.xlsx");
      },
      [FIND!]: async (s, url) => {
        await s.do("browser_navigate", { url });
        await s.do("browser_find", { text: "Failover timeout" });
      },
      [FRAME!]: async (s, url) => {
        const page = await open(s, url);
        await s.do("browser_type", { target: pwRef(page, "Discount code"), text: "SAVE20" });
        await see(s, await s.do("browser_click", { target: pwRef(page, "Apply") }), "38.40");
      },
      [DRAG!]: async (s, url) => {
        const page = await open(s, url);
        await s.do("browser_drag", {
          startTarget: pwRef(page, "Fix login"),
          endTarget: pwRef(page, "Doing"),
        });
      },
      [POPUP!]: async (s, url) => {
        const page = await open(s, url);
        await s.do("browser_click", { target: pwRef(page, "Open invoice 1042") });
        await s.do("browser_tabs", { action: "select", index: 1 });
        const invoice = await s.do("browser_snapshot");
        await s.do("browser_click", { target: pwRef(invoice, "Approve") });
      },
      [COVERED!]: async (s, url) => {
        const page = await open(s, url);
        await s.do("browser_click", { target: pwRef(page, "Subscribe") });
        await s.do("browser_click", { target: pwRef(page, "Reject all") });
        await s.do("browser_click", { target: pwRef(page, "Subscribe") });
      },
      [STALE!]: async (s, url) => {
        const page = await open(s, url);
        await evaluate("(window.arrive(), true)");
        const ref = pwRef(page, "Archive Ben: invoice");
        const first = await s.do("browser_click", { target: ref });
        if (!/not found|stale|error/i.test(first)) return;
        const again = await s.do("browser_snapshot");
        await s.do("browser_click", { target: pwRef(again, "Archive Ben: invoice") });
      },
    },
  };
}

function devtoolsServer(call: Call): Server {
  let pageId = 1;
  const open = async (s: Session, url: string) => {
    await s.do("navigate_page", { pageId, type: "url", url });
    return s.do("take_snapshot", { pageId });
  };
  const evaluate = async (script: string) => {
    const said = textOf(await call("evaluate_script", { pageId, function: `() => ${script}` }));
    return String(JSON.parse(find(said, /```json\n([\s\S]*?)\n```/)));
  };
  return {
    name: DEVTOOLS,
    toolList: 0,
    call,
    evaluate,
    reset: async () => {
      if (pageId !== 1) await call("close_page", { pageId });
      pageId = 1;
      await call("select_page", { pageId });
      await call("navigate_page", { pageId, type: "url", url: "about:blank" });
    },
    tasks: {
      [FORM!]: async (s, url) => {
        const page = await open(s, url);
        await s.do("fill_form", {
          pageId,
          elements: [
            ...fields.map(([k, name]) => ({
              uid: find(page, new RegExp(`uid=(\\S+) (?:textbox|spinbutton) "${name}"`)),
              value: person[k],
            })),
            { uid: uid(page, "Plan"), value: "Team" },
            { uid: uid(page, "I accept the terms"), value: "true" },
          ],
        });
        await s.do("click", { pageId, uid: find(page, /uid=(\S+) button "Create account"/) });
        await s.do("wait_for", { pageId, text: ["Your code"] });
      },
      [MENU!]: async (s, url) => {
        const page = await open(s, url);
        await s.do("click", { pageId, uid: uid(page, "More actions for budget.xlsx") });
        const menu = await s.do("wait_for", { pageId, text: ["Rename"] });
        await s.do("click", { pageId, uid: uid(menu, "Rename") });
        await s.do("type_text", { pageId, text: "plan.xlsx", submitKey: "Enter" });
        await s.do("wait_for", { pageId, text: ["plan.xlsx"] });
      },
      [FIND!]: async (s, url) => {
        // It has no search, but a script can look, which costs far less than reading the whole page.
        await s.do("navigate_page", { pageId, type: "url", url });
        await s.do("evaluate_script", {
          pageId,
          function:
            "() => document.body.innerText.match(/.{0,80}Failover timeout[\\s\\S]{0,80}/)?.[0]",
        });
      },
      [FRAME!]: async (s, url) => {
        const page = await open(s, url);
        await s.do("fill", {
          pageId,
          uid: find(page, /uid=(\S+) textbox "Discount code"/),
          value: "SAVE20",
        });
        await s.do("click", { pageId, uid: uid(page, "Apply"), includeSnapshot: true });
      },
      [DRAG!]: async (s, url) => {
        const page = await open(s, url);
        await s.do("drag", {
          pageId,
          from_uid: uid(page, "Fix login"),
          to_uid: uid(page, "Doing"),
        });
      },
      [POPUP!]: async (s, url) => {
        const page = await open(s, url);
        await s.do("click", { pageId, uid: uid(page, "Open invoice 1042") });
        const pages = await s.do("list_pages");
        pageId = Number(find(pages, /(\d+): [^\n]*\/invoice/));
        const invoice = await s.do("take_snapshot", { pageId });
        await s.do("click", { pageId, uid: uid(invoice, "Approve") });
      },
      [COVERED!]: async (s, url) => {
        const page = await open(s, url);
        await s.do("click", { pageId, uid: uid(page, "Subscribe") });
        await s.do("click", { pageId, uid: uid(page, "Reject all") });
        await s.do("click", { pageId, uid: uid(page, "Subscribe") });
      },
      [STALE!]: async (s, url) => {
        const page = await open(s, url);
        await evaluate("(window.arrive(), true)");
        await s.do("click", { pageId, uid: uid(page, "Archive Ben: invoice") });
        const again = await s.do("take_snapshot", { pageId });
        await s.do("click", { pageId, uid: uid(again, "Archive Ben: invoice") });
      },
    },
  };
}

beforeAll(async () => {
  await new Promise<void>((r) => site.listen(0, r));
  origin = `http://localhost:${(site.address() as AddressInfo).port}`;
  vixi = await startVixi();
  const cwd = mkdtempSync(join(tmpdir(), "vixi-bench-")); // Playwright MCP writes its snapshots to the working directory
  const start = async (pkg: string) => {
    const c = await connect("npx", ["-y", pkg, "--headless", "--isolated"], { cwd });
    closers.push(c.close);
    return c;
  };
  const [pw, cd] = await Promise.all([start(PLAYWRIGHT), start(DEVTOOLS)]);
  const ask = async (method: string) =>
    (await vixi.srv.handle({ jsonrpc: "2.0", id: 0, method, params: {} }))!.result as {
      tools: unknown[];
      instructions: string;
    };
  const own = toolListTokens(
    (await ask("tools/list")).tools,
    (await ask("initialize")).instructions,
  );
  servers.push(
    { ...vixiServer(), toolList: own },
    {
      ...playwrightServer(pw.call),
      toolList: toolListTokens(await pw.listTools(), pw.init.instructions),
    },
    {
      ...devtoolsServer(cd.call),
      toolList: toolListTokens(await cd.listTools(), cd.init.instructions),
    },
  );
});
afterAll(async () => {
  for (const close of closers) close();
  await vixi?.close();
  await new Promise((r) => site.close(r));
});

interface Row {
  task: string;
  server: string;
  /** How many of the runs did the task. The other numbers are medians over them. */
  done: number;
  runs: number;
  calls: number;
  /** Tokens of the calls and their results. */
  tokens: number;
  /** Tokens a model has read by the end, with the tool list and everything so far sent again on each request. */
  contextRead: number;
  ms: number;
  got?: string;
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

it("does the same tasks with each server", async () => {
  const rows: Row[] = [];
  for (const [task, t] of Object.entries(TASKS))
    for (const server of servers) {
      const runs = [];
      for (let run = 0; run < RUNS; run++) {
        await server.reset();
        const s = new Session(server.call);
        let error = "";
        await server.tasks[task]!(s, `${origin}/${t.page}`).catch((e) => (error = String(e)));
        const got = error || (await server.evaluate(t.script).catch(String));
        const ok = got === t.wants && (!t.reads || s.saw(t.reads));
        // A model reads the tool list and everything so far again on each request, and once more to answer.
        const read = s.sizes.reduce(
          (sum, size, i) => sum + size * (s.calls - i),
          server.toolList * (s.calls + 1),
        );
        runs.push({
          ok,
          got,
          calls: s.calls,
          tokens: s.sizes.reduce((a, b) => a + b, 0),
          read,
          ms: s.ms,
        });
      }
      const failed = runs.find((r) => !r.ok);
      rows.push({
        task,
        server: server.name,
        done: runs.filter((r) => r.ok).length,
        runs: RUNS,
        calls: median(runs.map((r) => r.calls)),
        tokens: median(runs.map((r) => r.tokens)),
        contextRead: median(runs.map((r) => r.read)),
        ms: Math.round(median(runs.map((r) => r.ms))),
        ...(failed ? { got: failed.got.slice(0, 200) } : {}),
      });
    }
  const totals = servers.map((server) => {
    const own = rows.filter((r) => r.server === server.name);
    const sum = (k: "calls" | "tokens" | "contextRead" | "ms") => own.reduce((n, r) => n + r[k], 0);
    return {
      server: server.name,
      toolList: server.toolList,
      tasksDone: own.filter((r) => r.done === r.runs).length,
      calls: sum("calls"),
      tokens: sum("tokens"),
      contextRead: sum("contextRead"),
      ms: sum("ms"),
    };
  });
  // The same page as each server hands it to the model.
  const signup = `${origin}/signup`;
  const reads = new Map<string, Result>();
  for (const [i, open, args, read, readArgs] of [
    [0, "chrome_open", { url: signup }, "chrome_snapshot", {}],
    [1, "browser_navigate", { url: signup }, "browser_snapshot", {}],
    [2, "navigate_page", { pageId: 1, type: "url", url: signup }, "take_snapshot", { pageId: 1 }],
  ] as const) {
    await servers[i]!.reset();
    await servers[i]!.call(open, args);
    reads.set(servers[i]!.name, await servers[i]!.call(read, readArgs));
  }
  const sample = Object.fromEntries(
    [...reads].map(([name, r]) => [name, { tokens: resultTokens(r), text: textOf(r) }]),
  );
  const out = join(root, "bench/results");
  mkdirSync(out, { recursive: true });
  writeFileSync(
    join(out, "tasks.json"),
    JSON.stringify({ date: new Date().toISOString(), totals, rows, sample }, null, 2) + "\n",
  );
  console.table(rows);
  console.table(totals);
  expect(rows.filter((r) => r.server === "vixi-chrome" && r.done < r.runs)).toEqual([]);
});
