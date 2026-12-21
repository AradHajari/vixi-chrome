import { describe, expect, it } from "vitest";
import type { Status } from "../src/shared/types";
import { connectionView } from "../src/shared/view";

const base: Status = {
  phase: "online",
  paused: false,
  deviceId: "d",
  deviceName: "Chrome on Mac",
  server: "http://localhost:3773",
  offer: null,
  registered: true,
  activity: null,
  error: null,
  connectedSince: 1,
  reason: null,
  lastTest: null,
};

describe("connectionView: always one state with one next step, never a raw error", () => {
  const cases: Array<[string, Partial<Status>, boolean, string]> = [
    ["connected", {}, true, "connected"],
    ["running but not registered yet", { registered: false }, true, "connecting"],
    ["connecting", { phase: "connecting" }, true, "connecting"],
    ["just dropped (no reason yet)", { phase: "offline", reason: null }, true, "connecting"],
    ["network down", { phase: "offline", reason: "network" }, true, "offline"],
    ["browser reports offline", { phase: "offline", reason: null }, false, "offline"],
    [
      "server down",
      { phase: "offline", reason: "server", error: "Cannot reach Vixi AI (503: boom)" },
      true,
      "offline",
    ],
    ["signed out", { phase: "unpaired" }, true, "signedout"],
    ["revoked", { phase: "revoked", error: "Disconnected: raw" }, true, "signedout"],
    ["paused", { paused: true }, true, "paused"],
    ["pairing", { phase: "pairing" }, true, "pairing"],
  ];
  for (const [name, patch, onLine, state] of cases) {
    it(name, () => {
      const v = connectionView({ ...base, ...patch }, onLine);
      expect(v.state).toBe(state);
      if (state !== "pairing") expect(v.next.length).toBeGreaterThan(10);
      expect(v.next + v.title + v.line).not.toMatch(/503|boom|raw|Error|undefined/);
    });
  }
  it("names the browser when connected", () => {
    expect(connectionView(base).title).toBe("Connected as Chrome on Mac");
    expect(connectionView(base).line).toBe("Vixi is ready");
  });
});
