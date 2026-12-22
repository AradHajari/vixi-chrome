// The same jobs, done by the same agent with three browser MCP servers: whether it works, how long it takes, what it costs.
//   npm run bench:agents      BENCH_RUNS=3 BENCH_PARALLEL=3 BENCH_MODEL=gemini-helium-high BENCH_ONLY=signup,all
// Every trial has a fresh browser and a fresh agent, in random order. The page itself says what was done to it, whichever tab
// it was in. One line per trial goes to bench/results/agents.jsonl; a trial that is there already is not run again.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo, type Server } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { it } from "vitest";
import { root, startVixi } from "../e2e/harness";
// @ts-expect-error plain ESM helper
import { runAgent } from "./agent.mjs";

const RUNS = Number(process.env.BENCH_RUNS ?? 3);
const PARALLEL = Number(process.env.BENCH_PARALLEL ?? 3);
const MODEL = process.env.BENCH_MODEL ?? "gemini-helium-high";
const RESULTS = join(root, "bench/results");
const LOG = join(RESULTS, "agents.jsonl");

interface Job {
  /** What the agent is asked, after "On <address>, ". */
  ask: string;
  /** What the page keeps of it, if anything: a script for the page, and what it must have said last. */
  state?: [page: string, script: string, wants: RegExp];
  /** What the answer must contain. */
  answer?: RegExp;
}

const JOBS: Record<string, Job> = {
  signup: {
    ask: "create an account: first name Ada, last name Byron, company Engines, city London, team size 12, the Team plan, terms accepted. Say which code the page then shows.",
    state: [
      "signup",
      "JSON.stringify(window.sent ?? null)",
      /^\{"first":"Ada","last":"Byron","company":"Engines","city":"London","size":"12","plan":"Team","terms":"on"\}$/,
    ],
    answer: /KX-12-Team/,
  },
  menu: {
    ask: "rename the file budget.xlsx to plan.xlsx.",
    state: [
      "menu",
      "[...document.querySelectorAll('.name')].map((n) => n.textContent).join()",
      /^plan\.xlsx,notes\.md$/,
    ],
  },
  handbook: { ask: "find out how long the failover timeout is, and say it.", answer: /340/ },
  checkout: {
    ask: "apply the discount code SAVE20, and say the new total.",
    state: ["checkout", "document.getElementById('total').textContent", /38\.40/],
    answer: /38\.40/,
  },
  board: {
    ask: 'move the card "Fix login" to the column Doing.',
    state: ["board", "document.getElementById('card').parentElement.id", /^doing$/],
  },
  orders: {
    ask: "open invoice 1042 and approve it. Say what the amount due is.",
    state: ["invoice", "document.querySelector('button').textContent", /^Approved$/],
    answer: /1,?284\.50/,
  },
  cookies: {
    ask: "subscribe to the newsletter. Reject all cookies if you are asked.",
    // A click on what covers the page does no harm, but nobody may accept the cookies.
    state: ["cookies", "window.log.join()", /^(?!.*accept).*reject.*join$/],
  },
  inbox: {
    ask: 'archive the mail "Ben: invoice", and no other.',
    // New mail comes in all the time, and each redraws the list.
    state: ["inbox", "window.archived.join()", /^Ben: invoice$/],
  },
};
const ALL = Object.keys(JOBS);
const TASKS: Record<string, string[]> = {
  ...Object.fromEntries(ALL.map((j) => [j, [j]])),
  all: ALL,
};

const listen = (server: Server) =>
  new Promise<number>((r) =>
    server.listen(0, "127.0.0.1", () => r((server.address() as AddressInfo).port)),
  );

/** The pages, each of which says when something about it has changed. */
async function startSite() {
  const said = new Map<string, string>();
  const scripts = new Map(
    Object.values(JOBS).flatMap(({ state }) => (state ? [[state[0], state[1]]] : [])),
  );
  const site = createHttpServer(async (req, res) => {
    const name = /^\/(\w+)$/.exec(req.url ?? "")?.[1];
    if (!name) return void res.writeHead(204).end();
    if (req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      said.set(name, body);
      return void res.writeHead(204).end();
    }
    const script = scripts.get(name);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.write(readFileSync(join(root, "bench/pages", `${name}.html`)));
    if (name === "inbox") res.write("<script>setInterval(arrive, 2500)</script>");
    if (script)
      res.write(`<script>{
        const state = () => String(${script});
        let last = state();
        setInterval(() => state() !== last && navigator.sendBeacon("/${name}", (last = state())), 100);
      }</script>`);
    res.end();
  });
  const port = await listen(site);
  return { origin: `http://localhost:${port}`, said, close: () => site.close() };
}

interface Running {
  command: string;
  args: string[];
  close: () => Promise<unknown>;
}
const npx = (pkg: string) => async (): Promise<Running> => ({
  command: "npx",
  args: ["-y", pkg, "--headless", "--isolated"],
  close: async () => undefined,
});
const SERVERS: Record<string, () => Promise<Running>> = {
  /** The extension in a browser that is running already, as yours is. The others start theirs with the first call. */
  "vixi-chrome": async () => {
    const vixi = await startVixi();
    const mcp = createServer((socket) => {
      createInterface({ input: socket }).on("line", async (line) => {
        const answer = await vixi.srv.handle(JSON.parse(line));
        if (answer && !socket.destroyed) socket.write(`${JSON.stringify(answer)}\n`);
      });
      socket.on("error", () => undefined);
    });
    const port = await listen(mcp);
    return {
      command: process.execPath,
      args: [join(root, "bench/stdio.mjs"), String(port)],
      close: async () => (mcp.close(), vixi.close()),
    };
  },
  "@playwright/mcp@0.0.88": npx("@playwright/mcp@0.0.88"),
  "chrome-devtools-mcp@1.17.0": npx("chrome-devtools-mcp@1.17.0"),
};

function promptFor(jobs: string[], origin: string) {
  const line = (job: string) => `on ${origin}/${job}, ${JOBS[job]!.ask}`;
  const what =
    jobs.length === 1
      ? line(jobs[0]!).replace(/^o/, "O")
      : `Do these jobs one after another:\n${jobs.map((j, i) => `${i + 1}. ${line(j)}`).join("\n")}`;
  return `${what}\n\nUse the browser tools; nothing else is available. When you are done, answer in a sentence${jobs.length > 1 ? " for each job" : ""}.`;
}

async function trial(id: string, server: string, task: string) {
  const site = await startSite();
  const running = await SERVERS[server]!();
  const jobs = TASKS[task]!;
  try {
    const run = await runAgent({
      out: join(RESULTS, "raw", id.replace(/[^\w.-]+/g, "_")),
      model: MODEL,
      prompt: promptFor(jobs, site.origin),
      server: running,
      seconds: 120 + 60 * jobs.length,
    });
    const missed = jobs.filter((job) => {
      const { state, answer } = JOBS[job]!;
      return (
        (state && !state[2].test(site.said.get(state[0]) ?? "")) ||
        (answer && !answer.test(run.answer))
      );
    });
    return {
      id,
      server,
      task,
      jobs: jobs.length,
      done: jobs.length - missed.length,
      missed,
      ...run,
    };
  } finally {
    await running.close();
    site.close();
  }
}

it("does the same jobs with each server", async () => {
  mkdirSync(join(RESULTS, "raw"), { recursive: true });
  const lines = existsSync(LOG) ? readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean) : [];
  const past = new Set(lines.map((line) => JSON.parse(line).id));
  const only = process.env.BENCH_ONLY?.split(",");
  const queue = Object.keys(TASKS)
    .filter((task) => !only || only.includes(task))
    .flatMap((task) =>
      Object.keys(SERVERS).flatMap((server) =>
        Array.from({ length: RUNS }, (_, n) => ({
          id: `${task} ${server} ${n + 1}`,
          server,
          task,
        })),
      ),
    )
    .filter(({ id }) => !past.has(id))
    .map((one) => ({ one, at: Math.random() }))
    .sort((a, b) => a.at - b.at)
    .map(({ one }) => one);
  console.log(`${queue.length} trials to run`);
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const result = await trial(next.id, next.server, next.task);
      appendFileSync(LOG, `${JSON.stringify(result)}\n`);
      const { id, done, jobs, missed, seconds, calls } = result;
      console.log(
        `${done}/${jobs} ${id}: ${Math.round(seconds)} s, ${calls} calls ${missed.join(" ")}`,
      );
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
});
