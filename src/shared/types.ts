// Types shared by the service worker, the popup and the options page.

export type Phase = "unpaired" | "pairing" | "connecting" | "online" | "offline" | "revoked";

export interface PairOffer {
  code: string;
  server: string;
  /** Epoch ms after which the offer is dropped (pairing codes are short-lived). */
  expiresAt?: number;
}

export interface Status {
  phase: Phase;
  paused: boolean;
  deviceId: string | null;
  deviceName: string;
  /** Vixi server origin this browser is (or will be) paired with. */
  server: string;
  registered: boolean;
  /** A one-click pairing link seen on a Vixi page, waiting for the user to confirm it in the popup / options page. */
  offer: PairOffer | null;
  /** Set while a tool call runs. */
  activity: { tool: string; tabTitle: string | null } | null;
  error: string | null;
  connectedSince: number | null;
  /** Why the last connection attempt failed, in a few kinds the popup can phrase (never a raw error string). */
  reason: "network" | "server" | null;
  /** The popup's "Test connection": the last result. */
  lastTest: { ok: boolean; at: number } | null;
}

export type Request =
  | { type: "status" }
  | { type: "pair"; server: string; code: string }
  | { type: "acceptOffer" }
  | { type: "dismissOffer" }
  | { type: "pairOffer"; code: string; server: string }
  | { type: "pairLinkOffer"; code: string; server: string; origin: string }
  | { type: "disconnect" }
  | { type: "setPaused"; paused: boolean }
  | { type: "settingsChanged" }
  | { type: "reconnect" }
  | { type: "testConnection" };

export const STATUS_KEY = "status";
export const SETTINGS_KEY = "settings";
export const OFFER_KEY = "pairOffer";
