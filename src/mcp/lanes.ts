// The order of one agent's calls. A model may send several at once ("wait for the list, take a screenshot"), and MCP lets
// them run side by side: the screenshot would then be of the page before the wait. Calls that name different tabs do run
// side by side. A call without `tab` is about the current tab, which any earlier call may have opened or changed: it takes
// its turn after all of them, and the later ones after it.

/** An open dialog may be what an earlier call hangs on: an answer to it waits no longer than this. */
const DIALOG_WAIT_MS = 3000;
/** Neither about a tab nor changing which is the current one. */
const ANY_TIME = new Set(["chrome_status", "chrome_connect", "chrome_set_default", "chrome_tabs"]);

const aborted = (signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) resolve();
    else signal?.addEventListener("abort", () => resolve(), { once: true });
  });

export function createLanes() {
  /** The calls that have not ended, each with its tab; null: whichever is the current one. */
  const open = new Set<{ tab: string | null; done: Promise<unknown> }>();

  /** Runs `run` when it is the call's turn, or at once when `signal` has ended the wait. */
  return function inTurn<T>(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    if (ANY_TIME.has(name)) return run();
    const given = String(args.tab ?? "");
    const steps = Array.isArray(args.steps) ? (args.steps as { args?: { tab?: unknown } }[]) : [];
    // A tab that opens is nobody else's yet. One named by its title may be any of them, and the steps of a batch can name
    // others than the batch does.
    const tab =
      name === "chrome_open"
        ? "new"
        : /^\d+$/.test(given) && !steps.some((step) => step?.args?.tab != null)
          ? given
          : null;
    const before = [...open]
      .filter((c) => tab === null || c.tab === null || (c.tab === tab && tab !== "new"))
      .map((c) => c.done);
    const turn = before.length
      ? Promise.race([
          Promise.all(before),
          aborted(signal),
          ...(name === "chrome_dialog" ? [new Promise((r) => setTimeout(r, DIALOG_WAIT_MS))] : []),
        ])
      : Promise.resolve();
    const result = turn.then(run);
    const call = { tab, done: result.catch(() => undefined) };
    open.add(call);
    void call.done.then(() => open.delete(call));
    return result;
  };
}
