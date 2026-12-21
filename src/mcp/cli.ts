// vixi-chrome: a stdio MCP server that drives the user's Chrome through the Vixi extension.
// stdout carries only MCP frames; logs go to stderr.
//   cli.mjs                 stdio MCP; proxies chrome_* to the daemon, starting it when none is running
//   cli.mjs serve           the daemon: owns the bridge port (and the extension's socket) until stopped
//   cli.mjs status          paired browsers and whether the daemon is running
//   cli.mjs unpair <id|all> revokes paired browsers (their tokens stop working)
//   cli.mjs stop            stops the daemon (the next agent call starts it again)
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { serveStdio } from "./mcp";
import { SHUTDOWN, createServer, forward, readBridgeFile } from "./server";
import { DeviceStore, homeDir } from "./store";

const log = (m: string) => process.stderr.write(`[vixi-chrome] ${m}\n`);

/** The daemon outlives this agent session: it gets only what it needs, not the agent's API keys and tokens. */
const daemonEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(HOME|USERPROFILE|PATH|TMPDIR|TEMP|TMP|SystemRoot|LANG|LC_ALL|VIXI_CHROME_HOME|VIXI_CHROME_PORT)$/.test(k),
    ),
  );

const spawnDaemon = () => {
  const child = spawn(process.execPath, [process.argv[1]!, "serve"], {
    detached: true,
    stdio: "ignore",
    env: daemonEnv(),
    cwd: homedir(),
  });
  child.on("error", (e) => log(`daemon spawn failed: ${e.message}`));
  child.unref();
};

function onSignal(stop: () => void) {
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

async function serve() {
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void server.close().finally(() => process.exit(0));
  };
  const server = createServer({ log, onShutdown: stop });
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
  onSignal(stop);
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

async function stopDaemon(): Promise<boolean> {
  const owner = readBridgeFile(homeDir());
  if (!owner) return false;
  await forward(owner, SHUTDOWN, {}, 3_000);
  return true;
}

async function admin(cmd: string, arg: string | undefined) {
  const store = new DeviceStore(homeDir());
  const out = (s: string) => process.stdout.write(`${s}\n`);
  if (cmd === "status") {
    const owner = readBridgeFile(store.dir);
    out(owner ? `daemon: running (pid ${owner.pid}, port ${owner.port}, ${owner.version ?? "?"})` : "daemon: not running");
    const { devices, defaultDeviceId } = store.read();
    if (!devices.length) out("no paired browsers");
    for (const d of devices)
      out(`${d.deviceId}  ${d.label}  paired ${d.pairedAt}${d.deviceId === defaultDeviceId ? "  (default)" : ""}`);
    return;
  }
  if (cmd === "unpair") {
    const { devices } = store.read();
    const gone = devices.filter((d) => arg === "all" || d.deviceId === arg || d.label === arg);
    if (!arg || !gone.length) {
      out(arg ? `no paired browser matches "${arg}"` : "usage: cli.mjs unpair <deviceId|label|all>");
      process.exitCode = 1;
      return;
    }
    for (const d of gone) store.remove(d.deviceId);
    // A connected browser keeps its socket until it reconnects; restarting the daemon cuts it now.
    await stopDaemon();
    out(`unpaired ${gone.map((d) => d.label).join(", ")}`);
    return;
  }
  out((await stopDaemon()) ? "daemon stopped" : "daemon: not running");
}

const cmd = process.argv[2];
void (cmd === "serve"
  ? serve()
  : cmd === "status" || cmd === "unpair" || cmd === "stop"
    ? admin(cmd, process.argv[3])
    : stdio());
