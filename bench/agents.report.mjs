// The tables of docs/COMPARISON.md, from what bench/agents.bench.ts has written:
//   node bench/agents.report.mjs [bench/results/agents.jsonl]
import { readFileSync } from "node:fs";

/** Dollars for a million tokens of Gemini Helium, list prices of December 22, 2026. */
const PRICE = { input: 1.5, cached: 0.075, output: 7.5 };
const SERVERS = ["vixi-chrome", "@playwright/mcp", "chrome-devtools-mcp"];

const trials = readFileSync(process.argv[2] ?? "bench/results/agents.jsonl", "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));

const sum = (values) => values.reduce((a, b) => a + b, 0);
function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  return (
    (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.ceil((sorted.length - 1) / 2)]) / 2
  );
}
const spread = (values, show) =>
  `${show(median(values))} (${show(Math.min(...values))}–${show(Math.max(...values))})`;
const tokens = (trial) => sum(Object.values(trial.tokens));
const dollars = (trial) =>
  sum(Object.keys(PRICE).map((kind) => trial.tokens[kind] * PRICE[kind])) / 1e6;

function table(head, rows) {
  const line = head.map((_, column) => (column ? "---:" : "---"));
  console.log(`${[head, line, ...rows].map((row) => `| ${row.join(" | ")} |`).join("\n")}\n`);
}
const each = (pick, show) =>
  SERVERS.map((server) => show(trials.filter((t) => t.server.startsWith(server) && pick(t))));

for (const [title, pick] of [
  ["One job at a time", (t) => t.task !== "all"],
  ["All eight in one go", (t) => t.task === "all"],
]) {
  const rows = {
    "Jobs done": (ts) => `${sum(ts.map((t) => t.done))} of ${sum(ts.map((t) => t.jobs))}`,
    "Seconds, median (range)": (ts) =>
      spread(
        ts.map((t) => t.seconds),
        Math.round,
      ),
    "Tool calls, median (range)": (ts) =>
      spread(
        ts.map((t) => t.calls),
        String,
      ),
    "Calls that failed": (ts) =>
      `${sum(ts.map((t) => t.errors))} of ${sum(ts.map((t) => t.calls))}`,
    "Tokens, median": (ts) => `${Math.round(median(ts.map(tokens)) / 1000)}k`,
    "API cost, median": (ts) => `$${median(ts.map(dollars)).toFixed(3)}`,
  };
  table(
    [title, ...SERVERS],
    Object.entries(rows).map(([name, show]) => [name, ...each(pick, show)]),
  );
}

const jobs = [...new Set(trials.map((t) => t.task))].filter((task) => task !== "all").toSorted();
table(
  ["Seconds / calls, median of 3", ...SERVERS],
  jobs.map((job) => [
    job,
    ...each(
      (t) => t.task === job,
      (ts) => `${Math.round(median(ts.map((t) => t.seconds)))} / ${median(ts.map((t) => t.calls))}`,
    ),
  ]),
);
