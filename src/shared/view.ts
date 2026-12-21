// What the popup says about the connection. One pure function from the worker's Status to one of seven states, each with a
// short line for the header, a title and ONE plain-words next step. Never a raw error string: the worker's `reason` kinds
// are phrased here. All words live in STRINGS so a translation only has to replace this table (the popup had no i18n before).
import type { Status } from "./types";

export type ViewState = "connected" | "connecting" | "offline" | "signedout" | "paused" | "pairing";
export type Tone = "success" | "warn" | "neutral";

export interface View {
  state: ViewState;
  /** The few words beside the logo (the e2e tests and the store screenshots read it). */
  line: string;
  tone: Tone;
  title: string;
  /** What to do next, in plain words ("" when there is nothing to do). */
  next: string;
}

export const STRINGS = {
  connectedLine: "Vixi is ready",
  connectedTitle: (name: string) => `Connected as ${name}`,
  connectedNext: "Ask Vixi to do something in your browser. You can pause it any time.",
  connectingLine: "Connecting…",
  connectingTitle: "Connecting to Vixi",
  connectingNext: "This usually takes a few seconds. Nothing to do.",
  startingLine: "Vixi is starting",
  startingTitle: "Connected, Vixi is getting ready",
  startingNext: "Hold on, Vixi is registering this browser.",
  offlineLine: "Offline",
  offlineTitle: "Can't reach Vixi",
  offlineNetworkNext:
    "Check your internet connection. This browser reconnects by itself, or press Reconnect to try now.",
  offlineServerNext: "Vixi is not answering right now. This browser keeps trying by itself.",
  signedoutLine: "Signed out",
  signedoutTitle: "This browser is not connected",
  signedoutNext:
    "Ask your agent to connect Chrome and open the link it gives you, or enter the server and code below.",
  revokedNext:
    "This browser was unpaired on the server. Ask your agent to connect Chrome again for a new code.",
  pausedLine: "Paused",
  pausedTitle: "Vixi is paused",
  pausedNext: "Vixi cannot use this browser. Turn Pause off to let it continue.",
  pairingLine: "Pairing…",
  testOk: "Connection is working",
  testFailed: "No answer. Trying to reconnect.",
} as const;

export function connectionView(s: Status, onLine = true): View {
  const S = STRINGS;
  if (s.phase === "unpaired" || s.phase === "revoked") {
    return {
      state: "signedout",
      line: S.signedoutLine,
      tone: "neutral",
      title: S.signedoutTitle,
      next: s.phase === "revoked" ? S.revokedNext : S.signedoutNext,
    };
  }
  if (s.phase === "pairing")
    return { state: "pairing", line: S.pairingLine, tone: "warn", title: S.pairingLine, next: "" };
  if (s.paused)
    return {
      state: "paused",
      line: S.pausedLine,
      tone: "warn",
      title: S.pausedTitle,
      next: S.pausedNext,
    };
  if (s.phase === "online") {
    return s.registered
      ? {
          state: "connected",
          line: S.connectedLine,
          tone: "success",
          title: S.connectedTitle(s.deviceName),
          next: S.connectedNext,
        }
      : {
          state: "connecting",
          line: S.startingLine,
          tone: "warn",
          title: S.startingTitle,
          next: S.startingNext,
        };
  }
  if (s.phase === "connecting")
    return {
      state: "connecting",
      line: S.connectingLine,
      tone: "warn",
      title: S.connectingTitle,
      next: S.connectingNext,
    };
  // phase "offline": a drop a moment ago (no reason yet) still reads as connecting; a known failure reads as offline.
  const reason = !onLine ? "network" : s.reason;
  if (!reason)
    return {
      state: "connecting",
      line: S.connectingLine,
      tone: "warn",
      title: S.connectingTitle,
      next: S.connectingNext,
    };
  const next = reason === "server" ? S.offlineServerNext : S.offlineNetworkNext;
  return { state: "offline", line: S.offlineLine, tone: "warn", title: S.offlineTitle, next };
}
