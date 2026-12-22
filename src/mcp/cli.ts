// vixi-chrome: a stdio MCP server that drives the user's Chrome through the Vixi extension.
// As an MCP server, stdout carries only MCP frames; logs go to stderr.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { serveStdio } from "./mcp";
import { SHUTDOWN, UNPAIR, VERSION, createServer, forward, readBridgeFile } from "./server";
import { DeviceStore, homeDir } from "./store";

const USAGE = `vixi-chrome ${VERSION}
  cli.mjs                          the MCP server, for your agent to start (stdio)
  cli.mjs status                   the paired browsers, and whether the daemon is running
  cli.mjs unpair <id|label|all>    revoke a paired browser
  cli.mjs stop                     stop the daemon (the next agent call starts it again)
  cli.mjs serve                    run the daemon in the foreground`;

const log = (m: string) => process.stderr.write(`[vixi-chrome] ${m}\n`);

/** The daemon outlives this agent session: it gets only what it needs, not the agent's API keys and tokens. */
const daemonEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|PATH|TMPDIR|TEMP|TMP|SystemRoot|LANG|LC_ALL|VIXI_CHROME_HOME|VIXI_CHROME_PORT)$/i.test(
        k,
      ),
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

/** null: no daemon is running; otherwise how the stop request went ("ok" once it agreed to exit). */
async function stopDaemon() {
  const owner = readBridgeFile(homeDir());
  return owner ? (await forward(owner, SHUTDOWN, {}, 3_000)).kind : null;
}

async function admin(cmd: string, arg: string | undefined) {
  const store = new DeviceStore(homeDir());
  const out = (s: string) => process.stdout.write(`${s}\n`);
  if (cmd === "status") {
    const owner = readBridgeFile(store.dir);
    out(`vixi-chrome ${VERSION}`);
    out(
      owner
        ? `daemon: running (pid ${owner.pid}, port ${owner.port}, ${owner.version ?? "?"})`
        : "daemon: not running",
    );
    const { devices, defaultDeviceId } = store.read();
    if (!devices.length) out("no paired browsers");
    for (const d of devices)
      out(
        `${d.deviceId}  ${d.label}  paired ${d.pairedAt}${d.deviceId === defaultDeviceId ? "  (default)" : ""}`,
      );
    return;
  }
  if (cmd === "unpair") {
    const { devices } = store.read();
    const gone = devices.filter((d) => arg === "all" || d.deviceId === arg || d.label === arg);
    if (!arg || !gone.length) {
      out(
        arg ? `no paired browser matches "${arg}"` : "usage: cli.mjs unpair <deviceId|label|all>",
      );
      process.exitCode = 1;
      return;
    }
    // The running daemon unpairs them itself, so their sockets close as revoked; an older one is restarted instead.
    const owner = readBridgeFile(store.dir);
    const ids = gone.map((d) => d.deviceId);
    if (!owner || (await forward(owner, UNPAIR, { deviceIds: ids }, 3_000)).kind !== "ok") {
      for (const id of ids) store.remove(id);
      if (owner) await stopDaemon();
    }
    out(`unpaired ${gone.map((d) => d.label).join(", ")}`);
    return;
  }
  const stopped = await stopDaemon();
  if (stopped && stopped !== "ok") process.exitCode = 1;
  out(
    !stopped
      ? "daemon: not running"
      : stopped === "ok"
        ? "daemon stopped"
        : `could not stop the daemon (${stopped})`,
  );
}

const cmd = process.argv[2];
if (cmd === undefined) void stdio();
else if (cmd === "serve") void serve();
else if (cmd === "status" || cmd === "unpair" || cmd === "stop") void admin(cmd, process.argv[3]);
else {
  process.stdout.write(`${USAGE}\n`);
  if (!/^(--?h(elp)?|help)$/.test(cmd)) process.exitCode = 1;
}
