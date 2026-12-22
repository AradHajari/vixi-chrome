// One job for a coding agent (Google's `agy` CLI) whose only tools are those of one MCP server, so it cannot reach a file, a
// shell or the web in any other way.
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

/** It has no switch for its own tools, so a hook turns them down. It hands over tool schemas and pictures as files, though. */
const gate = `
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
const { name = "", args = {} } = JSON.parse(readFileSync(0, "utf8")).toolCall ?? {};
const own = /antigravity-cli\\/(mcp\\/only_|brain\\/)/.test(resolve(args.Path ?? args.AbsolutePath ?? ""));
const allowed = name === "call_mcp_tool" || (own && /^(read|view)_file$/.test(name));
console.log(JSON.stringify(allowed ? { decision: "allow" } : { decision: "deny", reason: "Only the browser tools are available here." }));
`;

function read(event, result) {
  const step = event.step_update;
  if (step && step.state !== "ACTIVE") {
    if (step.step_type === "agent_response") {
      result.requests += 1;
      result.tokens.input += step.usage?.input_tokens ?? 0;
      result.tokens.cached += step.usage?.cache_read_tokens ?? 0;
      result.tokens.output += step.usage?.output_tokens ?? 0;
    }
    if (step.tool_name === "call_mcp_tool") {
      result.calls += 1;
      result.toolSeconds += step.duration_seconds ?? 0;
      if (step.state === "ERROR") result.errors += 1;
    }
  }
  if (event.result) result.answer = event.result.response;
}

/** Leaves what happened in `out` as events.jsonl and stderr.txt, and resolves to a summary of it. */
export function runAgent({ out, model, prompt, server: { command, args }, seconds }) {
  rmSync(out, { recursive: true, force: true });
  const work = join(out, "work");
  const plugin = join(work, ".agents/plugins/only");
  mkdirSync(plugin, { recursive: true });
  const hook = { type: "command", command: `'${process.execPath}' ./gate.mjs` };
  for (const [file, content] of Object.entries({
    "plugin.json": { name: "only" },
    "mcp_config.json": { mcpServers: { browser: { command, args } } },
    "hooks.json": { gate: { PreToolUse: [{ matcher: "*", hooks: [hook] }] } },
  }))
    writeFileSync(join(plugin, file), JSON.stringify(content));
  writeFileSync(join(plugin, "gate.mjs"), gate);

  const child = spawn(
    "agy",
    [
      `--print=${prompt}`,
      "--output-format=stream-json",
      `--model=${model}`,
      "--disable-slash-commands",
      `--settings=${JSON.stringify({ permissions: { allow: ["mcp(only_browser/*)"] } })}`,
    ],
    { cwd: work, stdio: ["ignore", "pipe", "pipe"] },
  );
  const started = Date.now();
  const events = createWriteStream(join(out, "events.jsonl"));
  child.stderr.pipe(createWriteStream(join(out, "stderr.txt")));
  const tokens = { input: 0, cached: 0, output: 0 };
  const result = { calls: 0, errors: 0, requests: 0, toolSeconds: 0, tokens, answer: "" };
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      const event = JSON.parse(line);
      events.write(`${JSON.stringify({ at: Date.now() - started, ...event })}\n`);
      read(event, result);
    } catch {
      // Not an event.
    }
  });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      result.timedOut = true;
      child.kill("SIGINT");
      setTimeout(() => child.kill("SIGKILL"), 4000).unref();
    }, seconds * 1000);
    child.on("close", () => {
      clearTimeout(timer);
      events.end();
      resolve({ ...result, seconds: (Date.now() - started) / 1000 });
    });
  });
}
