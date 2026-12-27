/**
 * What a batch step may run, checked by the MCP server and again by the extension. Tools a client may want to approve one by
 * one (evaluate, upload, close) are left out, so a batch cannot be used to get around that approval.
 */
export const BATCH_STEPS: ReadonlySet<string> = new Set([
  "navigate",
  "click",
  "type",
  "fill",
  "press",
  "hover",
  "select",
  "scroll",
  "drag",
  "form_input",
  "mouse",
  "draw",
  "wait",
  "dialog",
  "snapshot",
  "screenshot",
  "text",
  "find",
]);

export const MAX_BATCH = 50;
