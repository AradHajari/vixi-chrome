// vixi-chrome: a stdio MCP server that drives the user's Chrome through the Vixi extension, without the Vixi server.
// stdout carries only MCP frames; logs go to stderr.
//   cli.mjs        stdio MCP; proxies chrome_* to the daemon, starting it when none is running
//   cli.mjs serve  the daemon: owns the bridge port (and the extension's socket) until SIGINT/SIGTERM
import { spawn } from "node:child_process";
import { serveStdio } from "./mcp";
import { createServer } from "./server";

const log = (m: string) => process.stderr.write(`[vixi-chrome] ${m}\n`);

const spawnDaemon = () => {
  const child = spawn(process.execPath, [process.argv[1]!, "serve"], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.on("error", (e) => log(`daemon spawn failed: ${e.message}`));
  child.unref();
};

function onSignal(stop: () => void) {
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

async function serve() {
  const server = createServer({ log });
  await server.start();
  if (server.role !== "owner") {
    // Lost a start race or a daemon is already up: give the winner a moment to publish bridge.json.
    for (let i = 0; i < 20 && !server.hasOwner(); i++) await new Promise((r) => setTimeout(r, 100));
    const ok = server.hasOwner();
    log(
      ok
        ? "another vixi-chrome daemon already owns the port"
        : `port ${server.bridge.port} is held by another program`,
    );
    await server.close();
    process.exit(ok ? 0 : 1);
  }
  onSignal(() => void server.close().finally(() => process.exit(0)));
}

async function stdio() {
  const server = createServer({
    log,
    ...(process.env.VIXI_CHROME_INPROCESS === "1" ? {} : { spawnDaemon }),
  });
  void server.start();
  const done = serveStdio(server.handle, process.stdin, process.stdout);
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void server.close().finally(() => process.exit(0));
  };
  onSignal(stop);
  await done;
  stop();
}

void (process.argv[2] === "serve" ? serve() : stdio());
