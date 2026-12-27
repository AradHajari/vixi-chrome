// The MCP server for one agent, next to the daemon that has the browser. cli.ts runs it on stdio; Vixi Computer Use takes
// it into its own server (`mcp --chrome <this file>`), so that tabs and windows share one preview.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { createServer } from "./server";

export const log = (m: string) => process.stderr.write(`[vixi-chrome] ${m}\n`);

/** The daemon outlives this agent session: it gets only what it needs, not the agent's API keys and tokens. */
const daemonEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|PATH|TMPDIR|TEMP|TMP|SystemRoot|LANG|LC_ALL|VIXI_CHROME_HOME|VIXI_CHROME_PORT)$/i.test(
        k,
      ),
    ),
  );

/**
 * An app such as T3 Code ends whatever an agent's session has started, once that session is over, and finds it by its
 * parents. So a shell starts the daemon and is gone at once: the daemon belongs to every session, not to this one.
 */
const spawnDaemon = () => {
  const daemon = [process.execPath, fileURLToPath(new URL("./cli.mjs", import.meta.url)), "serve"];
  const [file, ...args] =
    process.platform === "win32" ? daemon : ["/bin/sh", "-c", '"$@" &', "sh", ...daemon];
  const child = spawn(file!, args, {
    detached: true,
    stdio: "ignore",
    env: daemonEnv(),
    cwd: homedir(),
  });
  child.on("error", (e) => log(`daemon spawn failed: ${e.message}`));
  child.unref();
};

/** `preview: false`: whoever takes it in shows the preview, from `source`. */
export function startChrome(o: { preview?: boolean } = {}) {
  const server = createServer({
    ...o,
    log,
    ...(process.env.VIXI_CHROME_INPROCESS === "1" ? {} : { spawnDaemon }),
  });
  void server.start();
  return server;
}
